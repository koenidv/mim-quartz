import { QuartzEmitterPlugin } from "../types"
import { FilePath } from "../../util/path"
import fs from "fs/promises"
import path from "path"
import crypto from "crypto"
import type { Element, Root, RootContent } from "hast"
import {
  CHAT_INDEX_VERSION,
  GENERAL_MODULE,
  type ChatChunk,
  type ChatIndexFile,
  type ChatModule,
  type ChatNote,
} from "../../../auth-system/chat/types"

// ---------------------------------------------------------------------------
// Tunables
// ---------------------------------------------------------------------------
export const MIN_CHUNK = 2400
export const TARGET_MAX = 3600
export const HARD_MAX = 4000
export const OVERLAP = 200

const EMAIL_REGEX = /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/

// ---------------------------------------------------------------------------
// hast -> blocks
// ---------------------------------------------------------------------------
export type Block =
  | { type: "heading"; level: number; id: string; text: string }
  | { type: "text"; text: string }

const SKIP_TAGS = new Set([
  "script",
  "style",
  "svg",
  "img",
  "picture",
  "video",
  "audio",
  "iframe",
  "noscript",
  "button",
  "nav",
  "head",
  "template",
])
const SKIP_CLASSES = new Set([
  "law-disclaimer",
  "sr-only",
  "katex-html",
  "secure-callout-island",
  "callout-fold",
  "toc",
  "page-footer",
])
const BLOCK_TAGS = new Set([
  "p",
  "div",
  "ul",
  "ol",
  "blockquote",
  "table",
  "thead",
  "tbody",
  "tfoot",
  "section",
  "article",
  "details",
  "summary",
  "figure",
  "figcaption",
  "hr",
  "dl",
  "dt",
  "dd",
  "aside",
  "header",
  "footer",
  "main",
])

function classes(el: Element): string[] {
  const c = el.properties?.className
  if (Array.isArray(c)) return c.map(String)
  if (typeof c === "string") return c.split(/\s+/)
  return []
}

function hasProp(el: Element, key: string): boolean {
  const v = (el.properties ?? {})[key]
  return v !== undefined && v !== false
}

/** Is this element something we must never index? (UI, noise, restricted content) */
function shouldSkip(el: Element): boolean {
  if (SKIP_TAGS.has(el.tagName)) return true
  if (classes(el).some((c) => SKIP_CLASSES.has(c))) return true
  // footnote back-references and in-text reference markers
  if (hasProp(el, "dataFootnoteBackref") || hasProp(el, "dataFootnoteRef")) return true
  if (el.tagName === "a" && el.properties?.role === "anchor") return true
  // SECURITY (defense in depth): the SecureCallouts transformer already replaces restricted
  // callouts by an empty island; if one ever slipped through un-replaced, drop it here.
  if (el.tagName === "blockquote") {
    const meta = el.properties?.dataCalloutMetadata ?? el.properties?.["data-callout-metadata"]
    if ((typeof meta === "string" || typeof meta === "number") && EMAIL_REGEX.test(String(meta)))
      return true
  }
  if (hasProp(el, "dataCalloutId") || hasProp(el, "data-callout-id")) return true
  return false
}

function textContent(node: any): string {
  if (node.type === "text") return node.value
  if (node.children) return node.children.map(textContent).join("")
  return ""
}

function findTex(node: any): string | undefined {
  if (node.type !== "element") return undefined
  if (node.tagName === "annotation" && node.properties?.encoding === "application/x-tex") {
    return textContent(node)
  }
  for (const c of node.children ?? []) {
    const r = findTex(c)
    if (r !== undefined) return r
  }
  return undefined
}

/**
 * Quartz renders KaTeX with `output: "html"` (no MathML, hence no TeX annotation), so in the
 * real build the TeX source is unavailable. Fall back to the visible text of the rendered math.
 */
function mathSource(node: any): string | undefined {
  const tex = findTex(node)
  const t = (
    tex ??
    textContent(node)
      .replace(/[​⁡⁢]/g, "")
      .replace(/\s+/g, " ")
  ).trim()
  return t || undefined
}

function clean(s: string): string {
  return s
    .replace(/[ \t ]+/g, " ")
    .replace(/ ?\n ?/g, "\n")
    .trim()
}

/** Walk a hast tree and produce a flat list of text blocks / headings. */
export function extractBlocks(tree: Root | Element): Block[] {
  const blocks: Block[] = []
  let buf = ""
  let prefix = ""

  const flush = () => {
    const t = clean(buf)
    buf = ""
    if (t) {
      blocks.push({ type: "text", text: prefix + t })
      prefix = ""
    }
  }

  const walk = (node: Root | Element) => {
    for (const child of node.children as RootContent[]) {
      if (child.type === "text") {
        buf += child.value
        continue
      }
      if (child.type !== "element") continue
      if (shouldSkip(child)) continue
      const cls = classes(child)

      // TeX source preserved by rehypePreserveTex (transformers/latex.ts)
      const dataTex = child.properties?.dataTex
      if (cls.includes("tex-src") && typeof dataTex === "string" && dataTex) {
        if (JSON.stringify(child.children).includes("katex-display")) {
          flush()
          blocks.push({ type: "text", text: `$$${dataTex}$$` })
        } else {
          buf += `$${dataTex}$`
        }
        continue
      }

      if (cls.includes("katex-display")) {
        flush()
        const tex = mathSource(child)
        if (tex) blocks.push({ type: "text", text: `$$${tex}$$` })
        continue
      }
      if (cls.includes("katex")) {
        const tex = mathSource(child)
        if (tex) buf += `$${tex}$`
        continue
      }

      const tag = child.tagName
      if (/^h[1-6]$/.test(tag)) {
        flush()
        const text = clean(inlineText(child))
        if (text) {
          blocks.push({
            type: "heading",
            level: Number(tag[1]),
            id: typeof child.properties?.id === "string" ? child.properties.id : "",
            text,
          })
        }
      } else if (tag === "pre") {
        flush()
        const code = textContent(child).replace(/\n+$/, "")
        if (code.trim()) blocks.push({ type: "text", text: "```\n" + code + "\n```" })
      } else if (tag === "tr") {
        flush()
        const cells = (child.children as RootContent[])
          .filter(
            (c): c is Element => c.type === "element" && (c.tagName === "td" || c.tagName === "th"),
          )
          .map((c) => clean(inlineText(c)).replace(/\n/g, " "))
        if (cells.some((c) => c)) blocks.push({ type: "text", text: cells.join(" | ") })
      } else if (tag === "li") {
        flush()
        prefix = "- "
        walk(child)
        flush()
        prefix = ""
      } else if (tag === "br") {
        buf += "\n"
      } else if (BLOCK_TAGS.has(tag)) {
        flush()
        walk(child)
        flush()
      } else {
        walk(child) // inline element
      }
    }
  }

  walk(tree)
  flush()
  return blocks
}

/** Inline text of an element (math as TeX, skipped elements dropped). */
function inlineText(el: Element): string {
  return extractBlocks(el)
    .map((b) => b.text)
    .join(" ")
}

export function blocksToText(blocks: Block[]): string {
  return blocks
    .map((b) => (b.type === "heading" ? `${"#".repeat(b.level)} ${b.text}` : b.text))
    .join("\n\n")
}

// ---------------------------------------------------------------------------
// Chunking
// ---------------------------------------------------------------------------
interface Section {
  heading: string
  anchor: string
  paras: string[]
}

export interface ChunkPiece {
  heading: string
  anchor: string
  text: string
}

/** Split a long paragraph at newline / sentence / whitespace boundaries into pieces <= max chars. */
function hardSplit(text: string, max: number): string[] {
  const out: string[] = []
  let rest = text
  while (rest.length > max) {
    let cut = rest.lastIndexOf("\n", max)
    if (cut < max * 0.5) {
      const m = rest.slice(0, max).search(/[.!?]\s[^.!?]*$/)
      cut = m > max * 0.5 ? m + 1 : -1
    }
    if (cut < max * 0.5) cut = rest.lastIndexOf(" ", max)
    if (cut < max * 0.5) cut = max
    out.push(rest.slice(0, cut).trim())
    rest = rest.slice(cut).trim()
  }
  if (rest) out.push(rest)
  return out
}

function overlapTail(text: string): string {
  if (text.length <= OVERLAP) return text
  const tail = text.slice(-OVERLAP)
  const sp = tail.indexOf(" ")
  return sp >= 0 && sp < 80 ? tail.slice(sp + 1) : tail
}

function splitSection(sec: Section): string[] {
  const paras = sec.paras.flatMap((p) =>
    p.length > TARGET_MAX - OVERLAP ? hardSplit(p, TARGET_MAX - OVERLAP) : [p],
  )
  const pieces: string[] = []
  let cur = ""
  let fresh = true // cur contains only overlap (or nothing)
  for (const p of paras) {
    const joined = cur ? cur + "\n\n" + p : p
    if (joined.length <= TARGET_MAX) {
      cur = joined
      fresh = false
    } else {
      if (!fresh) pieces.push(cur)
      cur = (fresh ? "" : overlapTail(cur) + "\n\n") + p
      fresh = false
    }
  }
  if (!fresh && cur) pieces.push(cur)
  return pieces
}

/**
 * Split a note's blocks into chunks: one per H1-H3 section, tiny sections merged,
 * big ones split at paragraph boundaries with a small overlap.
 */
export function chunkNote(title: string, blocks: Block[]): ChunkPiece[] {
  // 1. sections
  const sections: Section[] = []
  const stack: { level: number; text: string }[] = []
  let cur: Section = { heading: "", anchor: "", paras: [] }
  const pushCur = () => {
    if (cur.paras.length) sections.push(cur)
  }
  for (const b of blocks) {
    if (b.type === "heading" && b.level <= 3) {
      pushCur()
      while (stack.length && stack[stack.length - 1].level >= b.level) stack.pop()
      stack.push({ level: b.level, text: b.text })
      // Title is a separate field (UI/prompt show "title › heading"), so leave it out here
      // and drop consecutive duplicates.
      const norm = (s: string) => s.trim().toLowerCase()
      const names = stack
        .map((s) => s.text)
        .filter((n, i, arr) => norm(n) !== norm(title) && (i === 0 || norm(n) !== norm(arr[i - 1])))
      cur = {
        heading: names.join(" › "),
        anchor: b.id,
        paras: [`${"#".repeat(b.level)} ${b.text}`],
      }
    } else if (b.type === "heading") {
      cur.paras.push(`${"#".repeat(b.level)} ${b.text}`)
    } else {
      cur.paras.push(b.text)
    }
  }
  pushCur()

  // 2. split big sections
  type Item = { heading: string; anchor: string; text: string; mergeable: boolean }
  const items: Item[] = []
  for (const s of sections) {
    const text = s.paras.join("\n\n")
    if (text.length <= TARGET_MAX) {
      items.push({ heading: s.heading, anchor: s.anchor, text, mergeable: true })
    } else {
      for (const t of splitSection(s))
        items.push({ heading: s.heading, anchor: s.anchor, text: t, mergeable: false })
    }
  }

  // 3. merge tiny neighbours
  const out: ChunkPiece[] = []
  let acc: Item | null = null
  for (const it of items) {
    if (
      acc &&
      acc.mergeable &&
      it.mergeable &&
      acc.text.length < MIN_CHUNK &&
      acc.text.length + 2 + it.text.length <= TARGET_MAX
    ) {
      acc.text += "\n\n" + it.text
    } else {
      if (acc) out.push({ heading: acc.heading, anchor: acc.anchor, text: acc.text })
      acc = { ...it }
    }
  }
  if (acc) out.push({ heading: acc.heading, anchor: acc.anchor, text: acc.text })
  return out.filter((c) => c.text.trim().length > 0)
}

// ---------------------------------------------------------------------------
// Suggestions
// ---------------------------------------------------------------------------
const GENERIC = new Set([
  "summary",
  "overview",
  "introduction",
  "intro",
  "exam",
  "exams",
  "sources",
  "source",
  "resources",
  "resource",
  "notes",
  "note",
  "literature",
  "slides",
  "videos",
  "video",
  "todo",
  "to do",
  "questions",
  "question",
  "references",
  "reference",
  "further reading",
  "conclusion",
  "contents",
  "table of contents",
  "agenda",
  "outline",
  "links",
  "footnotes",
  "exercises",
  "exercise",
  "practice",
  "examples",
  "example",
  "quiz",
  "tags",
  "related",
  "definition",
  "definitions",
  "key takeaways",
  "takeaways",
  "preface",
  "appendix",
  "recap",
  "motivation",
])

export function cleanTopic(raw: string): string {
  return raw
    .replace(/^[^\p{L}\p{N}]+/u, "")
    .replace(/^\s*(\d+[.)]|[ivx]+[.)]|[a-z][.)])\s+/i, "")
    .replace(/[:.\s]+$/, "")
    .trim()
}

export function isGoodTopic(raw: string): boolean {
  const t = cleanTopic(raw)
  if (t.length < 3 || t.length > 60) return false
  if (GENERIC.has(t.toLowerCase())) return false
  if (/\b(summary|exams?|solutions?|transcript|takeaways?)\b/i.test(t)) return false
  if (/^(lecture|session|week|chapter|part|unit|slide)s?\b[\s\d.:-]*$/i.test(t)) return false
  if (!/[a-z]{3}/i.test(t)) return false
  return true
}

export interface SuggestionNote {
  title: string
  slug: string
  h2: string[]
}

/** Deterministic: up to 3 starter questions, spread evenly across the module's notes. */
export function deriveSuggestions(notes: SuggestionNote[]): string[] {
  const sorted = [...notes].sort((a, b) => a.slug.localeCompare(b.slug))
  const seen = new Set<string>()
  const cands: string[] = []
  const add = (q: string, key: string) => {
    key = key.toLowerCase()
    if (seen.has(key)) return false
    seen.add(key)
    cands.push(q)
    return true
  }
  const leftovers: string[] = []
  // pass 1: one topic per note (first good H2, else the title)
  for (const n of sorted) {
    const good = n.h2.filter(isGoodTopic).map(cleanTopic)
    let used = false
    for (const h of good) {
      if (!used) used = add(`Explain ${h}`, h)
      else leftovers.push(h)
    }
    if (!used && isGoodTopic(n.title)) add(`What is ${cleanTopic(n.title)}?`, cleanTopic(n.title))
  }
  // pass 2: more topics only if needed
  if (cands.length < 3) for (const l of leftovers) add(`Explain ${l}`, l)
  if (cands.length <= 3) return cands.slice(0, 3)
  const step = cands.length / 3
  return [0, 1, 2].map((i) => cands[Math.floor(i * step)])
}

// ---------------------------------------------------------------------------
// Index building
// ---------------------------------------------------------------------------
export interface IndexInput {
  slug: string
  title: string
  /** Original folder name of the module (first path segment of the source file), if any. */
  folder?: string
  blocks: Block[]
}

export function buildIndex(
  inputs: IndexInput[],
  builtAt = new Date().toISOString(),
): ChatIndexFile {
  const sorted = [...inputs].sort((a, b) => (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0))
  const notes: ChatNote[] = []
  const chunks: ChatChunk[] = []
  const mods = new Map<string, { title: string; count: number; sug: SuggestionNote[] }>()

  for (const inp of sorted) {
    const segs = inp.slug.split("/")
    const module = segs.length >= 2 ? segs[0] : GENERAL_MODULE
    const text = blocksToText(inp.blocks)
    if (!text.trim()) continue
    notes.push({ slug: inp.slug, title: inp.title, module, text })

    chunkNote(inp.title, inp.blocks).forEach((p, i) => {
      chunks.push({
        id: `${inp.slug}#${i}`,
        hash: crypto.createHash("sha256").update(p.text).digest("hex"),
        slug: inp.slug,
        title: inp.title,
        module,
        heading: p.heading,
        anchor: p.anchor,
        text: p.text,
      })
    })

    let m = mods.get(module)
    if (!m) {
      m = {
        title: module === GENERAL_MODULE ? "General" : (inp.folder ?? segs[0].replace(/-/g, " ")),
        count: 0,
        sug: [],
      }
      mods.set(module, m)
    }
    m.count++
    m.sug.push({
      slug: inp.slug,
      title: inp.title,
      h2: inp.blocks
        .filter((b) => b.type === "heading" && b.level === 2)
        .map((b) => b.text),
    })
  }

  const modules: ChatModule[] = [...mods.entries()]
    .map(([slug, m]) => ({
      slug,
      title: m.title,
      noteCount: m.count,
      suggestions: deriveSuggestions(m.sug),
    }))
    .sort((a, b) => a.title.localeCompare(b.title) || a.slug.localeCompare(b.slug))

  return { version: CHAT_INDEX_VERSION, builtAt, modules, notes, chunks }
}

// ---------------------------------------------------------------------------
// Emitter
// ---------------------------------------------------------------------------
function titleFromSlug(slug: string): string {
  return (slug.split("/").pop() ?? slug).replace(/-/g, " ")
}

export const ChatIndexEmitter: QuartzEmitterPlugin = () => {
  return {
    name: "ChatIndexEmitter",
    async emit(ctx, content, _resources) {
      const inputs: IndexInput[] = []
      for (const [tree, file] of content) {
        const slug = file.data.slug as string | undefined
        if (!slug || slug === "index") continue
        const fp = (file.data.relativePath ?? file.data.filePath ?? "") as string
        if (!/\.md$/i.test(fp)) continue
        const fm = file.data.frontmatter as Record<string, unknown> | undefined
        if (fm?.chat === false || fm?.chat === "false") continue
        const rel = fp.split("/")
        inputs.push({
          slug,
          title: (fm?.title as string | undefined) || titleFromSlug(slug),
          folder: rel.length >= 2 ? rel[0] : undefined,
          blocks: extractBlocks(tree as Root),
        })
      }

      const index = buildIndex(inputs)
      const outputDir = ctx.argv.output ?? ctx.cfg.configuration.outputDir ?? "public"
      const target = path.join(path.dirname(path.resolve(outputDir)), "chat-index.json")
      await fs.mkdir(path.dirname(target), { recursive: true })
      const json = JSON.stringify(index)
      await fs.writeFile(target, json)
      console.log(
        `[ChatIndex] ${index.notes.length} notes, ${index.chunks.length.toLocaleString("en-US")} chunks, ${(Buffer.byteLength(json) / 1e6).toFixed(1)} MB → ${path.relative(process.cwd(), target)}`,
      )
      return [target as FilePath]
    },
  }
}
