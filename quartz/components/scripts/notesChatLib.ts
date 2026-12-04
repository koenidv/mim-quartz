import type { ChatStreamEvent } from "../../../auth-system/chat/types"

/**
 * Incremental SSE parser. Feed it the accumulated buffer; it returns the complete events found
 * and the unconsumed remainder (an incomplete trailing message) to prepend to the next chunk.
 */
export function parseSSEChunk(buffer: string): { events: ChatStreamEvent[]; rest: string } {
  const normalized = buffer.replace(/\r\n/g, "\n").replace(/\r/g, "\n")
  const parts = normalized.split("\n\n")
  const rest = parts.pop() ?? ""
  const events: ChatStreamEvent[] = []
  for (const block of parts) {
    const data: string[] = []
    for (const line of block.split("\n")) {
      if (line.startsWith("data:")) data.push(line.slice(5).replace(/^ /, ""))
    }
    if (data.length === 0) continue
    try {
      const parsed = JSON.parse(data.join("\n"))
      if (parsed && typeof parsed.type === "string") events.push(parsed as ChatStreamEvent)
    } catch {
      // ignore malformed message
    }
  }
  return { events, rest }
}

export const MATH_OPEN = ""
export const MATH_CLOSE = ""

/**
 * Replace $$…$$ and $…$ with private-use placeholders so markdown can't mangle them.
 * `items` receives the raw text (including delimiters) at the placeholder's index.
 */
export function extractMath(text: string): { text: string; items: string[] } {
  const items: string[] = []
  const put = (raw: string) => `${MATH_OPEN}${items.push(raw) - 1}${MATH_CLOSE}`
  let out = text.replace(/\$\$([\s\S]+?)\$\$/g, (m) => put(m))
  out = out.replace(/(?<![\\$\w])\$(?![\s$])([^\n$]*?[^\s\\$])\$(?![\w$])/g, (m) => put(m))
  return { text: out, items }
}

/** Strip accidental prompt-tag citations like "[grade_statistics]" or "[3, grade_statistics]". */
export function cleanCitationTags(text: string): string {
  return (text ?? "")
    .replace(/\[\s*grade_statistics\s*\]/gi, "")
    .replace(/\[([^\]]*?),\s*grade_statistics\s*\]/gi, "[$1]")
    .replace(/\[\s*grade_statistics\s*,\s*([^\]]*?)\]/gi, "[$1]")
}

/** Citation numbers like "[1]", "[2, 3]" → [1] / [2,3]. */
export const CITATION_RE = /\[(\d{1,2}(?:\s*,\s*\d{1,2})*)\]/g

export function citedNumbers(text: string): number[] {
  const seen: number[] = []
  for (const m of cleanCitationTags(text).matchAll(CITATION_RE)) {
    for (const part of m[1].split(",")) {
      const n = parseInt(part.trim(), 10)
      if (!seen.includes(n)) seen.push(n)
    }
  }
  return seen
}


/* ------------------------------------------------------------------ */
/* Prepped promo helpers (pure, tested)                               */
/* ------------------------------------------------------------------ */

const ISO_DAY_RE = /^(\d{4})-(\d{2})-(\d{2})$/

/** Calendar date ("YYYY-MM-DD") of `now` in the given IANA time zone. */
export function dateKeyInZone(now: Date, timeZone = "Europe/Berlin"): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(now)
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? ""
  return `${get("year")}-${get("month")}-${get("day")}`
}

function dayNumber(key: string): number | null {
  const m = ISO_DAY_RE.exec(key)
  if (!m) return null
  const t = Date.UTC(+m[1], +m[2] - 1, +m[3])
  return Number.isFinite(t) ? Math.round(t / 86_400_000) : null
}

/**
 * Whole calendar days from today (Europe/Berlin) until `examDate` (YYYY-MM-DD).
 * 0 = today, 1 = tomorrow. Returns null for missing/invalid or past dates (→ no countdown).
 */
export function daysUntilExam(
  examDate: string | null | undefined,
  now: Date = new Date(),
  timeZone = "Europe/Berlin",
): number | null {
  if (!examDate) return null
  const exam = dayNumber(examDate)
  const today = dayNumber(dateKeyInZone(now, timeZone))
  if (exam === null || today === null) return null
  const diff = exam - today
  return diff >= 0 ? diff : null
}

/** The mapped module with the nearest upcoming exam (today counts), or null. */
export function nearestExam<T extends { examDate: string | null }>(
  modules: Record<string, T>,
  now: Date = new Date(),
): { slug: string; module: T; days: number } | null {
  let best: { slug: string; module: T; days: number } | null = null
  for (const [slug, module] of Object.entries(modules ?? {})) {
    const days = daysUntilExam(module.examDate, now)
    if (days === null) continue
    if (!best || days < best.days) best = { slug, module, days }
  }
  return best
}

/**
 * Which Prepped class to tease. An upcoming exam within `maxDays` wins (with a countdown).
 * Otherwise still tease a class — exam dates in Prepped can be outdated (past) while the
 * mock exams stay relevant — picking the one with the most mock exams, without a countdown.
 */
export function pickTeaserClass<T extends { examDate: string | null; examCount: number }>(
  modules: Record<string, T>,
  maxDays: number,
  now: Date = new Date(),
): { slug: string; module: T; days: number | null } | null {
  const next = nearestExam(modules, now)
  if (next && next.days <= maxDays) return next
  let best: { slug: string; module: T; days: null } | null = null
  for (const [slug, module] of Object.entries(modules ?? {})) {
    if (!(module.examCount > 0)) continue
    if (!best || module.examCount > best.module.examCount) best = { slug, module, days: null }
  }
  return best
}

/**
 * Set `utm_content` on an absolute http(s) URL. Anything that isn't http(s) yields "" so the
 * caller can drop the link instead of rendering e.g. a javascript: URL.
 */
export function withUtmContent(url: string, content: string): string {
  try {
    const u = new URL(url)
    if (u.protocol !== "https:" && u.protocol !== "http:") return ""
    u.searchParams.set("utm_content", content)
    return u.toString()
  } catch {
    return ""
  }
}

/** "Strategic & International Management" → "SIM"; short names stay as they are. */
export function shortClassName(name: string, maxLen = 24): string {
  const clean = name.trim()
  if (clean.length <= maxLen) return clean
  const acronym = clean
    .split(/\s+/)
    .filter((w) => /^[A-ZÄÖÜ]/.test(w))
    .map((w) => w[0])
    .join("")
  return acronym.length >= 2 ? acronym : clean
}


/**
 * The model may place a Prepped practice card inside its answer by writing PREPPED_TOKEN on its
 * own line. The UI swaps the first occurrence for a visual card (PREPPED_SLOT is a private-use
 * placeholder that survives markdown + sanitising as its own paragraph); further occurrences and
 * a half-streamed token at the very end are removed.
 */
export const PREPPED_TOKEN = "[[PREPPED]]"
export const PREPPED_SLOT = "\uE020"
const TOKEN_RE = /\[\[\s*PREPPED(?:\s*:\s*([a-zA-Z0-9._-]+))?\s*\]\]/gi

export function hasPreppedToken(text: string): boolean {
  TOKEN_RE.lastIndex = 0
  return TOKEN_RE.test(text ?? "")
}

/** Module slug from the first `[[PREPPED:slug]]` token, if the model specified one. */
export function extractPreppedModule(text: string): string | null {
  TOKEN_RE.lastIndex = 0
  const m = TOKEN_RE.exec(text ?? "")
  return m?.[1] || null
}

export function preparePreppedSlot(text: string, opts: { allowCard: boolean; streaming?: boolean }): string {
  let out = text ?? ""
  if (opts.streaming) {
    // hide a token that is still arriving ("[[PREP…", "[[PREPPED:sim…") at the very end
    const m = out.match(/\[(?:\[(?:\s*P(?:R(?:E(?:P(?:P(?:E(?:D(?:\s*:\s*[^\]\n]*)?)?)?)?)?)?)?)?\s*\]?)?$/i)
    if (m && m[0].length > 0 && !/\]\]$/.test(m[0])) out = out.slice(0, out.length - m[0].length)
  }
  let first = true
  out = out.replace(TOKEN_RE, () => {
    const keep = first && opts.allowCard
    first = false
    return keep ? `\n\n${PREPPED_SLOT}\n\n` : ""
  })
  return out
}

/** Text for copy-to-clipboard: no card token. */
export function stripPreppedToken(text: string): string {
  return (text ?? "").replace(TOKEN_RE, "").replace(/\n{3,}/g, "\n\n").trim()
}
