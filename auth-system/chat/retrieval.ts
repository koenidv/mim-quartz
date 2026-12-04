/**
 * Loads public/chat-index.json (written by the ChatIndexEmitter at build time), keeps
 * chunk embeddings in memory, and serves hybrid (embedding + BM25) search.
 *
 * Embeddings are cached in Postgres by (chunk hash, model), so a rebuild only embeds
 * changed chunks. Keyword search is pure CPU and is what the MCP server uses.
 */
import fs from "fs"
import type pg from "pg"
import type {
  ChatChunk,
  ChatIndexFile,
  ChatModule,
  ChatNote,
  NotesStore,
  SearchHit,
  SearchOptions,
} from "./types"
import { CHAT_INDEX_VERSION } from "./types"
import { EMBED_MODEL, embedBatch, isGeminiConfigured } from "./gemini"

type Pool = Pick<pg.Pool, "query">

// ---------------------------------------------------------------------------
// BM25
// ---------------------------------------------------------------------------
const STOPWORDS = new Set(
  (
    "the a an and or of to in on for is are was were be been it its this that these those with as at by from " +
    "what which who whom how why when where do does did can could should would will about into than then there " +
    "explain define describe tell me please my your our you i we they he she them his her " +
    "der die das und oder ist sind ein eine einer eines zu im in den dem des mit von für auf was wie wer warum"
  ).split(/\s+/),
)

export function tokenize(text: string): string[] {
  return (text.toLowerCase().normalize("NFKD").replace(/[̀-ͯ]/g, "").match(/[\p{L}\p{N}]+/gu) ?? []).filter(
    (t) => t.length > 1 && !STOPWORDS.has(t),
  )
}

class Bm25 {
  private tf: Map<string, number>[] = []
  private len: number[] = []
  private df = new Map<string, number>()
  private avgLen = 1
  constructor(docs: string[]) {
    for (const d of docs) {
      const toks = tokenize(d)
      const m = new Map<string, number>()
      for (const t of toks) m.set(t, (m.get(t) ?? 0) + 1)
      this.tf.push(m)
      this.len.push(toks.length)
      for (const t of m.keys()) this.df.set(t, (this.df.get(t) ?? 0) + 1)
    }
    this.avgLen = this.len.reduce((a, b) => a + b, 0) / Math.max(1, this.len.length) || 1
  }
  score(queryTokens: string[], i: number): number {
    const k1 = 1.4,
      b = 0.75,
      N = this.tf.length
    let s = 0
    const tf = this.tf[i]
    for (const q of new Set(queryTokens)) {
      const f = tf.get(q)
      if (!f) continue
      const df = this.df.get(q) ?? 0
      const idf = Math.log(1 + (N - df + 0.5) / (df + 0.5))
      s += idf * ((f * (k1 + 1)) / (f + k1 * (1 - b + (b * this.len[i]) / this.avgLen)))
    }
    return s
  }
}

// ---------------------------------------------------------------------------
// Store
// ---------------------------------------------------------------------------
interface Loaded {
  mtimeMs: number
  file: ChatIndexFile
  notesBySlug: Map<string, ChatNote>
  modulesBySlug: Map<string, ChatModule>
  bm25: Bm25
  /** chunk index → unit embedding (missing until embedded) */
  vectors: (Float32Array | undefined)[]
}

export class ChatStore implements NotesStore {
  private loaded: Loaded | null = null
  private embedding = false

  constructor(
    private indexPath: string,
    private pool: Pool,
  ) {}

  /** Reloads when the file changed (cheap stat; called on every request). */
  refresh(): Loaded | null {
    let mtimeMs: number
    try {
      mtimeMs = fs.statSync(this.indexPath).mtimeMs
    } catch {
      return this.loaded
    }
    if (this.loaded?.mtimeMs === mtimeMs) return this.loaded
    try {
      const file = JSON.parse(fs.readFileSync(this.indexPath, "utf-8")) as ChatIndexFile
      if (file.version !== CHAT_INDEX_VERSION) throw new Error(`unsupported version ${file.version}`)
      const loaded: Loaded = {
        mtimeMs,
        file,
        notesBySlug: new Map(file.notes.map((n) => [n.slug, n])),
        modulesBySlug: new Map(file.modules.map((m) => [m.slug, m])),
        bm25: new Bm25(file.chunks.map((c) => `${c.title} ${c.heading} ${c.text}`)),
        vectors: new Array(file.chunks.length),
      }
      // Carry over vectors for unchanged chunks.
      if (this.loaded) {
        const prev = new Map<string, Float32Array>()
        this.loaded.file.chunks.forEach((c, i) => {
          const v = this.loaded!.vectors[i]
          if (v) prev.set(c.hash, v)
        })
        file.chunks.forEach((c, i) => (loaded.vectors[i] = prev.get(c.hash)))
      }
      this.loaded = loaded
      console.log(`[Chat] Loaded index: ${file.notes.length} notes, ${file.chunks.length} chunks`)
      void this.ensureEmbeddings()
    } catch (err) {
      console.error("[Chat] Failed to load chat index:", (err as Error).message)
    }
    return this.loaded
  }

  isReady(): boolean {
    return this.refresh() !== null
  }

  /** Load cached vectors from Postgres and embed whatever is missing. */
  async ensureEmbeddings(): Promise<void> {
    if (this.embedding) return
    const loaded = this.loaded
    if (!loaded) return
    this.embedding = true
    try {
      const missingIdx = loaded.file.chunks.map((_, i) => i).filter((i) => !loaded.vectors[i])
      if (missingIdx.length === 0) return
      const hashes = missingIdx.map((i) => loaded.file.chunks[i].hash)
      const r = await this.pool.query(
        "SELECT hash, embedding FROM chat_embeddings WHERE model = $1 AND hash = ANY($2::text[])",
        [EMBED_MODEL, hashes],
      )
      const cached = new Map<string, number[]>(r.rows.map((row: any) => [row.hash, row.embedding]))
      const toEmbed: number[] = []
      for (const i of missingIdx) {
        const v = cached.get(loaded.file.chunks[i].hash)
        if (v) loaded.vectors[i] = Float32Array.from(v)
        else toEmbed.push(i)
      }
      if (toEmbed.length === 0 || !isGeminiConfigured()) {
        console.log(`[Chat] Embeddings: ${missingIdx.length - toEmbed.length} from cache, ${toEmbed.length} missing${isGeminiConfigured() ? "" : " (no GEMINI_API_KEY → keyword search only)"}`)
        return
      }
      // Safety cap: never embed more than this many chunks in one run (protects against bugs/loops).
      const maxPerRun = parseInt(process.env.CHAT_MAX_EMBED_PER_RUN || "6000", 10)
      const batch = toEmbed.slice(0, maxPerRun)
      let done = 0
      for (let s = 0; s < batch.length; s += 100) {
        if (this.loaded !== loaded) return // index reloaded meanwhile; next refresh continues
        const idx = batch.slice(s, s + 100)
        const texts = idx.map((i) => {
          const c = loaded.file.chunks[i]
          return `${c.title}${c.heading ? " — " + c.heading : ""}\n\n${c.text}`
        })
        const vecs = await embedBatch(texts, "RETRIEVAL_DOCUMENT")
        for (let k = 0; k < idx.length; k++) {
          loaded.vectors[idx[k]] = Float32Array.from(vecs[k])
          await this.pool.query(
            `INSERT INTO chat_embeddings (hash, model, embedding) VALUES ($1, $2, $3::real[])
             ON CONFLICT (hash, model) DO NOTHING`,
            [loaded.file.chunks[idx[k]].hash, EMBED_MODEL, vecs[k]],
          )
        }
        done += idx.length
      }
      console.log(`[Chat] Embedded ${done} new chunks (${missingIdx.length - toEmbed.length} from cache)`)
    } catch (err) {
      console.error("[Chat] Embedding failed (keyword search still works):", (err as Error).message)
    } finally {
      this.embedding = false
    }
  }

  // --- NotesStore ---------------------------------------------------------
  getModules(): ChatModule[] {
    return this.refresh()?.file.modules ?? []
  }
  getNote(slug: string): ChatNote | undefined {
    return this.refresh()?.notesBySlug.get(slug)
  }
  hasModule(slug: string): boolean {
    return this.refresh()?.modulesBySlug.has(slug) ?? false
  }
  hasNote(slug: string): boolean {
    return this.refresh()?.notesBySlug.has(slug) ?? false
  }

  keywordSearch(query: string, opts: SearchOptions = {}): SearchHit[] {
    return this.rank(query, null, opts)
  }

  /** Hybrid search. `queryVector` comes from one RETRIEVAL_QUERY embedding (optional). */
  hybridSearch(query: string, queryVector: number[] | null, opts: SearchOptions = {}): SearchHit[] {
    return this.rank(query, queryVector, opts)
  }

  private rank(query: string, queryVector: number[] | null, opts: SearchOptions): SearchHit[] {
    const loaded = this.refresh()
    if (!loaded) return []
    const limit = Math.min(Math.max(opts.limit ?? 8, 1), 20)
    const scope = opts.module && opts.module !== "all" ? opts.module : null
    const qTokens = tokenize(query)
    const chunks = loaded.file.chunks

    const kw: number[] = new Array(chunks.length).fill(0)
    let maxKw = 0
    for (let i = 0; i < chunks.length; i++) {
      if (scope && chunks[i].module !== scope) continue
      kw[i] = loaded.bm25.score(qTokens, i)
      if (kw[i] > maxKw) maxKw = kw[i]
    }

    const qv = queryVector ? Float32Array.from(queryVector) : null
    const scored: SearchHit[] = []
    for (let i = 0; i < chunks.length; i++) {
      const c = chunks[i]
      if (scope && c.module !== scope) continue
      const kwNorm = maxKw > 0 ? kw[i] / maxKw : 0
      let score: number
      const v = loaded.vectors[i]
      if (qv && v) {
        let dot = 0
        for (let d = 0; d < v.length; d++) dot += v[d] * qv[d]
        score = dot + 0.25 * kwNorm
      } else {
        score = kwNorm
      }
      if (opts.currentSlug && c.slug === opts.currentSlug) score += 0.05
      if (score > 0) scored.push({ chunk: c, score })
    }
    scored.sort((a, b) => b.score - a.score)

    // Diversity: at most 3 chunks per note.
    const perNote = new Map<string, number>()
    const out: SearchHit[] = []
    for (const hit of scored) {
      const n = perNote.get(hit.chunk.slug) ?? 0
      if (n >= 3) continue
      perNote.set(hit.chunk.slug, n + 1)
      out.push(hit)
      if (out.length >= limit) break
    }
    return out
  }
}

/** Keep the prompt context bounded (~8k tokens ≈ 32k chars) regardless of chunk sizes. */
export function capContext(hits: SearchHit[], maxChars = 32_000): ChatChunk[] {
  const out: ChatChunk[] = []
  let total = 0
  for (const h of hits) {
    const len = h.chunk.text.length
    if (total + len > maxChars) {
      if (out.length === 0) out.push({ ...h.chunk, text: h.chunk.text.slice(0, maxChars) })
      break
    }
    out.push(h.chunk)
    total += len
  }
  return out
}
