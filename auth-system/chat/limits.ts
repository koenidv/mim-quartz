/**
 * Abuse controls for the paid Gemini key. Every check here runs BEFORE any Gemini call,
 * so rejected requests cost nothing.
 *
 * Single-process assumptions: per-minute windows and in-flight sets are in memory
 * (the auth server runs as one Node process). Daily counters live in Postgres.
 */
import type pg from "pg"
import crypto from "crypto"
import type { ChatErrorCode } from "./types"

type Pool = Pick<pg.Pool, "query">

function envInt(name: string, fallback: number): number {
  const v = parseInt(process.env[name] || "", 10)
  return Number.isFinite(v) && v >= 0 ? v : fallback
}

export const limitsConfig = {
  enabled: (process.env.CHAT_ENABLED ?? "true").toLowerCase() !== "false",
  userDaily: envInt("CHAT_DAILY_LIMIT", 10),
  userPerMinute: envInt("CHAT_PER_MINUTE_LIMIT", 2),
  globalDailyRequests: envInt("CHAT_GLOBAL_DAILY_LIMIT", 300),
  globalDailyInputTokens: envInt("CHAT_GLOBAL_DAILY_INPUT_TOKENS", 3_000_000),
  globalDailyOutputTokens: envInt("CHAT_GLOBAL_DAILY_OUTPUT_TOKENS", 300_000),
  globalConcurrency: envInt("CHAT_GLOBAL_CONCURRENCY", 4),
  maxQuestionChars: 1000,
  maxHistoryTurns: 4,
  maxHistoryChars: 4000,
  maxOutputTokens: envInt("CHAT_MAX_OUTPUT_TOKENS", 900),
  upstreamTimeoutMs: 30_000,
}

/** Today's date (Europe/Berlin) computed in SQL so all counters agree. */
const TODAY = `(now() AT TIME ZONE 'Europe/Berlin')::date`

// ---------------------------------------------------------------------------
// Admin notifications (ntfy). The topic is public-ish: never include emails.
// ---------------------------------------------------------------------------
const notifiedKeys = new Set<string>()
const lastNotifyAt = new Map<string, number>()

export async function notifyAdmin(title: string, body: string, dedupeKey?: string, minIntervalMs = 0) {
  if (dedupeKey) {
    if (notifiedKeys.has(dedupeKey)) return
    notifiedKeys.add(dedupeKey)
  }
  if (minIntervalMs > 0) {
    const last = lastNotifyAt.get(title) ?? 0
    if (Date.now() - last < minIntervalMs) return
    lastNotifyAt.set(title, Date.now())
  }
  try {
    await fetch(process.env.NTFY_URL || "https://ntfy.sh/koeni-mgmt-access", {
      method: "POST",
      body,
      headers: { Title: title, Priority: "high", Tags: "robot" },
    })
  } catch (err) {
    console.error("[Chat] notifyAdmin failed:", (err as Error).message)
  }
}

export function anonId(email: string): string {
  return crypto.createHash("sha256").update(email.toLowerCase().trim()).digest("hex").slice(0, 8)
}

// ---------------------------------------------------------------------------
// Kill switch
// ---------------------------------------------------------------------------
export async function isPaused(pool: Pool): Promise<boolean> {
  if (!limitsConfig.enabled) return true
  const r = await pool.query("SELECT value FROM settings WHERE key = 'chat_paused'")
  return r.rows[0]?.value === "true"
}

export async function setPaused(pool: Pool, paused: boolean) {
  await pool.query(
    `INSERT INTO settings (key, value, updated_at) VALUES ('chat_paused', $1, now())
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
    [paused ? "true" : "false"],
  )
}

// ---------------------------------------------------------------------------
// Acquire / release
// ---------------------------------------------------------------------------
const inFlightUsers = new Set<string>()
let globalInFlight = 0
const minuteWindows = new Map<string, number[]>()

export interface Rejection {
  ok: false
  status: number
  code: ChatErrorCode
  message: string
  remaining?: number
  retryAfterSec?: number
}

export interface Grant {
  ok: true
  /** Questions left today AFTER this one (Infinity for admins → reported as limit). */
  remaining: number
  release: () => void
}

function reject(status: number, code: ChatErrorCode, message: string, extra: Partial<Rejection> = {}): Rejection {
  return { ok: false, status, code, message, ...extra }
}

export async function getRemaining(pool: Pool, email: string, isAdmin: boolean): Promise<number> {
  if (isAdmin) return limitsConfig.userDaily
  const r = await pool.query(`SELECT count FROM chat_usage WHERE email = $1 AND day = ${TODAY}`, [email])
  return Math.max(0, limitsConfig.userDaily - (r.rows[0]?.count ?? 0))
}

export async function getResetAt(pool: Pool): Promise<string> {
  const r = await pool.query(
    `SELECT ((date_trunc('day', now() AT TIME ZONE 'Europe/Berlin') + interval '1 day') AT TIME ZONE 'Europe/Berlin') AS reset_at`,
  )
  return new Date(r.rows[0].reset_at).toISOString()
}

/**
 * Reserve capacity for one question. Order matters: cheap in-memory checks first,
 * then DB counters (which are incremented atomically and compensated on failure).
 */
export async function acquire(pool: Pool, email: string, isAdmin: boolean): Promise<Grant | Rejection> {
  if (await isPaused(pool)) return reject(503, "paused", "The chat is paused right now.")

  // 1 request in flight per user (admins too).
  if (inFlightUsers.has(email)) return reject(429, "busy", "One question at a time.")

  // Per-minute window (admins too).
  const now = Date.now()
  const window = (minuteWindows.get(email) ?? []).filter((t) => now - t < 60_000)
  if (window.length >= limitsConfig.userPerMinute) {
    const retryAfterSec = Math.ceil((60_000 - (now - window[0])) / 1000)
    return reject(429, "rate_limit", "Slow down a little.", { retryAfterSec })
  }

  // Global concurrency.
  if (globalInFlight >= limitsConfig.globalConcurrency) {
    return reject(429, "busy", "The chat is busy, try again in a moment.", { retryAfterSec: 5 })
  }

  // Reserve in-memory slots synchronously before any await, so parallel requests can't slip through.
  inFlightUsers.add(email)
  globalInFlight++
  let released = false
  const release = () => {
    if (released) return
    released = true
    inFlightUsers.delete(email)
    globalInFlight = Math.max(0, globalInFlight - 1)
  }

  try {
    // Global daily token budgets.
    const g = await pool.query(`SELECT requests, input_tokens, output_tokens FROM chat_daily WHERE day = ${TODAY}`)
    const row = g.rows[0]
    if (
      row &&
      (Number(row.input_tokens) >= limitsConfig.globalDailyInputTokens ||
        Number(row.output_tokens) >= limitsConfig.globalDailyOutputTokens)
    ) {
      release()
      void notifyAdmin("Chat budget exhausted", "Daily token budget reached — chat disabled until midnight.", `tokens100:${new Date().toDateString()}`)
      return reject(503, "global_limit", "The chat is resting for today.")
    }

    // Global daily requests (atomic, conditional).
    const gr = await pool.query(
      `INSERT INTO chat_daily (day, requests) VALUES (${TODAY}, 1)
       ON CONFLICT (day) DO UPDATE SET requests = chat_daily.requests + 1
       WHERE chat_daily.requests < $1
       RETURNING requests`,
      [limitsConfig.globalDailyRequests],
    )
    if (gr.rowCount === 0) {
      release()
      void notifyAdmin("Chat request cap reached", "Global daily request cap reached — chat disabled until midnight.", `req100:${new Date().toDateString()}`)
      return reject(503, "global_limit", "The chat is resting for today.")
    }
    const globalRequests = gr.rows[0].requests as number
    if (globalRequests === Math.ceil(limitsConfig.globalDailyRequests * 0.8)) {
      void notifyAdmin("Chat at 80% of daily cap", `${globalRequests}/${limitsConfig.globalDailyRequests} requests today.`, `req80:${new Date().toDateString()}`)
    }

    // Per-user daily (atomic, conditional). Admins are exempt from the daily cap only.
    let remaining = limitsConfig.userDaily
    if (!isAdmin) {
      const ur = await pool.query(
        `INSERT INTO chat_usage (email, day, count) VALUES ($1, ${TODAY}, 1)
         ON CONFLICT (email, day) DO UPDATE SET count = chat_usage.count + 1
         WHERE chat_usage.count < $2
         RETURNING count`,
        [email, limitsConfig.userDaily],
      )
      if (ur.rowCount === 0) {
        // Compensate the global counter.
        await pool.query(`UPDATE chat_daily SET requests = GREATEST(requests - 1, 0) WHERE day = ${TODAY}`)
        release()
        void checkRepeatedLimitHits(pool, email)
        return reject(429, "daily_limit", "You've used all of today's questions.", { remaining: 0 })
      }
      remaining = limitsConfig.userDaily - (ur.rows[0].count as number)
    } else {
      await pool.query(
        `INSERT INTO chat_usage (email, day, count) VALUES ($1, ${TODAY}, 1)
         ON CONFLICT (email, day) DO UPDATE SET count = chat_usage.count + 1`,
        [email],
      )
    }

    window.push(now)
    minuteWindows.set(email, window)
    return { ok: true, remaining, release }
  } catch (err) {
    release()
    throw err
  }
}

/** Give a question back (e.g. upstream failed before producing anything). */
export async function refund(pool: Pool, email: string) {
  await pool.query(`UPDATE chat_usage SET count = GREATEST(count - 1, 0) WHERE email = $1 AND day = ${TODAY}`, [email])
  await pool.query(`UPDATE chat_daily SET requests = GREATEST(requests - 1, 0) WHERE day = ${TODAY}`)
}

/** Record token usage after a call and alert at 80% of the token budgets. */
export async function recordUsage(pool: Pool, inputTokens: number, outputTokens: number) {
  const r = await pool.query(
    `INSERT INTO chat_daily (day, input_tokens, output_tokens) VALUES (${TODAY}, $1, $2)
     ON CONFLICT (day) DO UPDATE SET
       input_tokens = chat_daily.input_tokens + EXCLUDED.input_tokens,
       output_tokens = chat_daily.output_tokens + EXCLUDED.output_tokens
     RETURNING input_tokens, output_tokens`,
    [Math.max(0, Math.round(inputTokens)), Math.max(0, Math.round(outputTokens))],
  )
  const row = r.rows[0]
  const inPct = Number(row.input_tokens) / limitsConfig.globalDailyInputTokens
  const outPct = Number(row.output_tokens) / limitsConfig.globalDailyOutputTokens
  if (inPct >= 0.8 || outPct >= 0.8) {
    void notifyAdmin(
      "Chat at 80% of token budget",
      `Input ${row.input_tokens}/${limitsConfig.globalDailyInputTokens}, output ${row.output_tokens}/${limitsConfig.globalDailyOutputTokens} tokens today.`,
      `tokens80:${new Date().toDateString()}`,
    )
  }
}

async function checkRepeatedLimitHits(pool: Pool, email: string) {
  try {
    const r = await pool.query(
      `SELECT count(*)::int AS days FROM chat_usage
       WHERE email = $1 AND count >= $2 AND day > ${TODAY} - 3`,
      [email, limitsConfig.userDaily],
    )
    if ((r.rows[0]?.days ?? 0) >= 3) {
      void notifyAdmin(
        "Chat heavy user",
        `User ${anonId(email)} hit the daily limit 3 days in a row. Check /admin/chat.`,
        `heavy:${email}:${new Date().toDateString()}`,
      )
    }
  } catch {}
}

/** Called when Gemini returns auth/quota errors. Throttled to 1/hour. */
export function notifyUpstreamProblem(status: number) {
  if (status === 401 || status === 403 || status === 429) {
    void notifyAdmin("Gemini API problem", `Gemini returned HTTP ${status}. Check key restrictions / quotas.`, undefined, 3_600_000)
  }
}

/** Test hook. */
export function _resetInMemoryState() {
  inFlightUsers.clear()
  globalInFlight = 0
  minuteWindows.clear()
  notifiedKeys.clear()
  lastNotifyAt.clear()
}
