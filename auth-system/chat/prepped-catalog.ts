/**
 * Read-only access to the Prepped API (class names, exam dates, mock-exam counts).
 * Used by the server (with a READ-ONLY key, cached) and by sync-prepped.ts.
 */
export const PREPPED_API = process.env.PREPPED_API_BASE || "https://wfpcnohqzhpewhctratd.supabase.co/functions/v1"

export interface PreppedClassInfo {
  classSlug: string
  className: string
  examDate: string | null
  examCount: number
  freeCount: number
  /** Notes module slug from the class's notes_url (first path segment), if it points at the notes site. */
  notesModule: string | null
}

/** "https://management.koeni.dev/Entrepreneurship/?utm…" → "Entrepreneurship" (notes hosts only). */
export function notesModuleFromUrl(url: unknown): string | null {
  if (typeof url !== "string" || !url) return null
  try {
    const u = new URL(url)
    if (!/(^|\.)koeni\.dev$/.test(u.hostname) || u.hostname === "exams.koeni.dev") return null
    const first = u.pathname.split("/").filter(Boolean)[0]
    return first ? decodeURIComponent(first) : null
  } catch {
    return null
  }
}

async function get(endpoint: string, key: string, signal?: AbortSignal): Promise<any[]> {
  const res = await fetch(`${PREPPED_API}/${endpoint}`, { headers: { "x-api-key": key }, signal })
  if (!res.ok) throw new Error(`${endpoint}: HTTP ${res.status}`)
  const data = await res.json()
  if (!Array.isArray(data)) throw new Error(`${endpoint}: unexpected response`)
  return data
}

/** classSlug → info. Only GET list endpoints are called. */
export async function fetchPreppedCatalog(key: string, signal?: AbortSignal): Promise<Map<string, PreppedClassInfo>> {
  const [classes, groups, exams] = await Promise.all([
    get("list-classes", key, signal),
    get("list-groups", key, signal),
    get("list-exams", key, signal),
  ])
  const groupToClass = new Map(groups.map((g) => [g.id, g.class_id]))
  const counts = new Map<string, { n: number; free: number }>()
  for (const e of exams) {
    const cid = groupToClass.get(e.group_id)
    if (!cid) continue
    const c = counts.get(cid) ?? { n: 0, free: 0 }
    c.n++
    if (e.is_free) c.free++
    counts.set(cid, c)
  }
  const out = new Map<string, PreppedClassInfo>()
  for (const cls of classes) {
    if (typeof cls.slug !== "string") continue
    const c = counts.get(cls.id) ?? { n: 0, free: 0 }
    out.set(cls.slug, {
      classSlug: cls.slug,
      className: String(cls.name ?? cls.slug),
      examDate: typeof cls.exam_date === "string" ? cls.exam_date : null,
      examCount: c.n,
      freeCount: c.free,
      notesModule: notesModuleFromUrl(cls.notes_url),
    })
  }
  return out
}

// ---------------------------------------------------------------------------
// Server-side cache (read-only key from PREPPED_READ_API_KEY)
// ---------------------------------------------------------------------------
const TTL_MS = 6 * 3600_000
const RETRY_MS = 10 * 60_000
let cache: { at: number; data: Map<string, PreppedClassInfo> } | null = null
let lastFailureAt = 0
let inflight: Promise<void> | null = null

/** Returns cached live data (or null) immediately; refreshes in the background when stale. */
export function getLiveCatalog(): Map<string, PreppedClassInfo> | null {
  const key = process.env.PREPPED_READ_API_KEY
  if (!key) return null
  const stale = !cache || Date.now() - cache.at > TTL_MS
  const mayRetry = Date.now() - lastFailureAt > RETRY_MS
  if (stale && mayRetry && !inflight) {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 5000)
    inflight = fetchPreppedCatalog(key, controller.signal)
      .then((data) => {
        cache = { at: Date.now(), data }
      })
      .catch((err) => {
        lastFailureAt = Date.now()
        console.error("[Chat] Prepped catalog refresh failed:", (err as Error).message)
      })
      .finally(() => {
        clearTimeout(timer)
        inflight = null
      })
  }
  return cache?.data ?? null
}

/** Await the first load (used at startup so the first status call already has live data). */
export async function warmLiveCatalog(): Promise<void> {
  getLiveCatalog()
  if (inflight) await inflight
}
