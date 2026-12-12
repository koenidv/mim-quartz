/**
 * Exam-question context for "Ask Flo in Prepped": fetched from Prepped's `get-question` endpoint
 * (read-only API key), cached briefly, plus up to two images referenced in the question markdown.
 */
import { PREPPED_API } from "./prepped-catalog"
import type { ImagePart } from "./gemini"
import type { PreppedQuestion } from "./types"

const TTL_MS = 10 * 60_000
const MAX_ENTRIES = 500
const FETCH_TIMEOUT_MS = 5000
const MAX_IMAGES = 2
const MAX_IMAGE_BYTES = 1_000_000
const IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/webp", "image/heic", "image/heif"])

export class QuestionContextError extends Error {
  constructor(
    public kind: "not_found" | "wrong_class" | "upstream" | "unconfigured",
    message: string,
  ) {
    super(message)
  }
}

const cache = new Map<string, { at: number; q: PreppedQuestion }>()

function cachePut(id: string, q: PreppedQuestion) {
  if (cache.size >= MAX_ENTRIES) {
    const now = Date.now()
    for (const [k, v] of cache) if (now - v.at > TTL_MS) cache.delete(k)
    // Still full: drop the oldest insertion.
    if (cache.size >= MAX_ENTRIES) cache.delete(cache.keys().next().value as string)
  }
  cache.set(id, { at: Date.now(), q })
}

function parse(data: any): PreppedQuestion | null {
  if (
    !data ||
    typeof data !== "object" ||
    typeof data.id !== "string" ||
    typeof data.question !== "string"
  )
    return null
  const options: Record<string, string> = {}
  if (data.options && typeof data.options === "object") {
    for (const [k, v] of Object.entries(data.options)) if (typeof v === "string") options[k] = v
  }
  const classSlug = data.class?.slug
  if (typeof data.correct_answer !== "string" || typeof classSlug !== "string") return null
  const m = data.model
  return {
    id: data.id,
    question: data.question,
    options,
    correctAnswer: data.correct_answer,
    explanation: typeof data.explanation === "string" && data.explanation ? data.explanation : null,
    model:
      m && typeof m.content === "string" && m.content
        ? { title: typeof m.title === "string" ? m.title : null, content: m.content }
        : null,
    classSlug,
  }
}

/** Throws QuestionContextError. `cls` is the class slug from the token; a mismatch is rejected. */
export async function getQuestionContext(id: string, cls: string): Promise<PreppedQuestion> {
  let q = cache.get(id)
  if (q && Date.now() - q.at > TTL_MS) {
    cache.delete(id)
    q = undefined
  }
  let question = q?.q
  if (!question) {
    const key = process.env.PREPPED_READ_API_KEY
    if (!key) throw new QuestionContextError("unconfigured", "PREPPED_READ_API_KEY not set")
    let res: Response
    try {
      res = await fetch(`${PREPPED_API}/get-question?id=${encodeURIComponent(id)}`, {
        headers: { "x-api-key": key },
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      })
    } catch (err) {
      throw new QuestionContextError("upstream", `get-question failed: ${(err as Error).message}`)
    }
    if (res.status === 404) throw new QuestionContextError("not_found", "Question not found")
    if (!res.ok) throw new QuestionContextError("upstream", `get-question: HTTP ${res.status}`)
    let parsed: PreppedQuestion | null = null
    try {
      parsed = parse(await res.json())
    } catch {}
    if (!parsed) throw new QuestionContextError("upstream", "get-question: unexpected response")
    cachePut(id, parsed)
    question = parsed
  }
  if (question.classSlug !== cls)
    throw new QuestionContextError("wrong_class", "Question belongs to another class")
  return question
}

/** Test hook. */
export function _clearQuestionCache() {
  cache.clear()
  imageCache.clear()
}

// ---------------------------------------------------------------------------
// Images
// ---------------------------------------------------------------------------
const IMG_MD = /!\[([^\]]*)\]\(\s*(\S+?)(?:\s+"[^"]*")?\s*\)/g

export function markdownImageUrls(q: PreppedQuestion): string[] {
  const texts = [
    q.question,
    ...Object.values(q.options),
    q.explanation ?? "",
    q.model?.content ?? "",
  ]
  const urls: string[] = []
  for (const t of texts)
    for (const m of t.matchAll(IMG_MD)) if (!urls.includes(m[2])) urls.push(m[2])
  return urls
}

/** Replace markdown images by a short placeholder so URLs don't clutter the prompt. */
export function stripImages(text: string): string {
  return text.replace(IMG_MD, (_m, alt) => (alt ? `[image: ${alt}]` : "[image]"))
}

function allowedImageUrl(raw: string): URL | null {
  try {
    const u = new URL(raw)
    const host = new URL(PREPPED_API).host
    if (u.protocol !== "https:" || u.host !== host || !u.pathname.startsWith("/storage/"))
      return null
    return u
  } catch {
    return null
  }
}

const imageCache = new Map<string, { at: number; part: ImagePart | null }>()

async function fetchImage(url: URL): Promise<ImagePart | null> {
  const hit = imageCache.get(url.href)
  if (hit && Date.now() - hit.at < TTL_MS) return hit.part
  let part: ImagePart | null = null
  try {
    const res = await fetch(url, {
      redirect: "error",
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    })
    const type = (res.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase()
    const len = parseInt(res.headers.get("content-length") ?? "", 10)
    if (res.ok && res.body && IMAGE_TYPES.has(type) && !(len > MAX_IMAGE_BYTES)) {
      const chunks: Uint8Array[] = []
      let total = 0
      const reader = res.body.getReader()
      while (true) {
        const { value, done } = await reader.read()
        if (done) break
        total += value.length
        if (total > MAX_IMAGE_BYTES) {
          await reader.cancel().catch(() => {})
          chunks.length = 0
          total = 0
          break
        }
        chunks.push(value)
      }
      if (total > 0) part = { mimeType: type, data: Buffer.concat(chunks).toString("base64") }
    }
  } catch {
    part = null
  }
  if (imageCache.size >= 40) imageCache.delete(imageCache.keys().next().value as string)
  if (part) imageCache.set(url.href, { at: Date.now(), part })
  return part
}

/** Up to 2 images; failures are skipped silently. */
export async function fetchQuestionImages(q: PreppedQuestion): Promise<ImagePart[]> {
  const urls = markdownImageUrls(q)
    .map(allowedImageUrl)
    .filter((u): u is URL => Boolean(u))
    .slice(0, MAX_IMAGES)
  const parts = await Promise.all(urls.map(fetchImage))
  return parts.filter((p): p is ImagePart => Boolean(p))
}

// ---------------------------------------------------------------------------
// Retrieval query for explain mode
// ---------------------------------------------------------------------------
export function buildExplainSearchQuery(
  q: PreppedQuestion,
  chosen: string | undefined,
  userText: string,
): string {
  const parts = [
    stripImages(q.question).slice(0, 800),
    q.options[q.correctAnswer] ? stripImages(q.options[q.correctAnswer]) : "",
    chosen && chosen !== q.correctAnswer && q.options[chosen] ? stripImages(q.options[chosen]) : "",
    q.model ? stripImages(q.model.content).slice(0, 300) : "",
    userText,
  ]
  return parts.filter(Boolean).join("\n").slice(0, 3000)
}
