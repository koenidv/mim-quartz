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
  userPerMinute: envInt("CHAT_PER_MINUTE_LIMIT", 4),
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

/** "Ask Flo in Prepped": own tier limits and own global caps (counters live in chat_daily.source = 'prepped'). */
export const preppedLimits = {
  enabled: (process.env.PREPPED_CHAT_ENABLED ?? "false").toLowerCase() === "true",
  tierDaily: {
    free: envInt("PREPPED_CHAT_LIMIT_FREE", 10),
    class: envInt("PREPPED_CHAT_LIMIT_CLASS", 40),
    all: envInt("PREPPED_CHAT_LIMIT_ALL", 80),
  } as Record<string, number>,
  globalDailyRequests: envInt("PREPPED_CHAT_GLOBAL_DAILY_LIMIT", 600),
  globalDailyInputTokens: envInt("PREPPED_CHAT_GLOBAL_DAILY_INPUT_TOKENS", 6_000_000),
  globalDailyOutputTokens: envInt("PREPPED_CHAT_GLOBAL_DAILY_OUTPUT_TOKENS", 600_000),
}

export type ChatSourceName = "notes" | "prepped"

function caps(source: ChatSourceName) {
  return source === "prepped"
    ? {
        requests: preppedLimits.globalDailyRequests,
        input: preppedLimits.globalDailyInputTokens,
        output: preppedLimits.globalDailyOutputTokens,
      }
    : {
        requests: limitsConfig.globalDailyRequests,
        input: limitsConfig.globalDailyInputTokens,
        output: limitsConfig.globalDailyOutputTokens,
      }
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
  await setSetting(pool, "chat_paused", paused)
}

async function setSetting(pool: Pool, key: string, on: boolean) {
  await pool.query(
    `INSERT INTO settings (key, value, updated_at) VALUES ($1, $2, now())
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
    [key, on ? "true" : "false"],
  )
}

/** Prepped chat is off unless PREPPED_CHAT_ENABLED=true; independent of the notes site's `chat_paused`. */
export async function isPreppedPaused(pool: Pool): Promise<boolean> {
  if (!preppedLimits.enabled) return true
  const r = await pool.query("SELECT value FROM settings WHERE key = 'prepped_chat_paused'")
  return r.rows[0]?.value === "true"
}

export async function setPreppedPaused(pool: Pool, paused: boolean) {
  await setSetting(pool, "prepped_chat_paused", paused)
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

/**
 * `principal` is the chat_usage key: the user's email for the notes site, `prepped:<sub>` for Prepped
 * (can't collide with an email). `exempt` = exempt from the daily cap (notes admins).
 */
export async function getRemaining(pool: Pool, principal: string, dailyLimit: number, exempt = false): Promise<number> {
  if (exempt) return dailyLimit
  const r = await pool.query(`SELECT count FROM chat_usage WHERE email = $1 AND day = ${TODAY}`, [principal])
  return Math.max(0, dailyLimit - (r.rows[0]?.count ?? 0))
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
export async function acquire(
  pool: Pool,
  principal: string,
  dailyLimit: number,
  opts: { source?: ChatSourceName; exempt?: boolean } = {},
): Promise<Grant | Rejection> {
  const source = opts.source ?? "notes"
  const exempt = opts.exempt ?? false
  const email = principal // in-memory keys and chat_usage.email
  const cap = caps(source)
  const tag = source === "prepped" ? " (Prepped)" : ""
  if (await (source === "prepped" ? isPreppedPaused(pool) : isPaused(pool))) {
    return reject(503, "paused", "Ask Flo is taking a break. Please try again later.")
  }

  // 1 request in flight per user (admins too).
  if (inFlightUsers.has(email)) return reject(429, "busy", "Flo is still answering your previous question. Please wait a moment.")

  // Per-minute window (admins too).
  const now = Date.now()
  const window = (minuteWindows.get(email) ?? []).filter((t) => now - t < 60_000)
  if (window.length >= limitsConfig.userPerMinute) {
    const retryAfterSec = Math.ceil((60_000 - (now - window[0])) / 1000)
    return reject(429, "rate_limit", "You're asking quickly. Please wait a few seconds and try again.", { retryAfterSec })
  }

  // Global concurrency.
  if (globalInFlight >= limitsConfig.globalConcurrency) {
    return reject(429, "busy", "Flo is quite busy right now. Please try again in a moment.", { retryAfterSec: 5 })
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
    const g = await pool.query(
      `SELECT requests, input_tokens, output_tokens FROM chat_daily WHERE day = ${TODAY} AND source = $1`,
      [source],
    )
    const row = g.rows[0]
    if (row && (Number(row.input_tokens) >= cap.input || Number(row.output_tokens) >= cap.output)) {
      release()
      void notifyAdmin(`Chat budget exhausted${tag}`, "Daily token budget reached — chat disabled until midnight.", `tokens100:${source}:${new Date().toDateString()}`)
      return reject(503, "global_limit", "Ask Flo has reached its limit for today. Please try again tomorrow.")
    }

    // Global daily requests (atomic, conditional).
    const gr = await pool.query(
      `INSERT INTO chat_daily (day, source, requests) VALUES (${TODAY}, $2, 1)
       ON CONFLICT (day, source) DO UPDATE SET requests = chat_daily.requests + 1
       WHERE chat_daily.requests < $1
       RETURNING requests`,
      [cap.requests, source],
    )
    if (gr.rowCount === 0) {
      release()
      void notifyAdmin(`Chat request cap reached${tag}`, "Global daily request cap reached — chat disabled until midnight.", `req100:${source}:${new Date().toDateString()}`)
      return reject(503, "global_limit", "Ask Flo has reached its limit for today. Please try again tomorrow.")
    }
    const globalRequests = gr.rows[0].requests as number
    if (globalRequests === Math.ceil(cap.requests * 0.8)) {
      void notifyAdmin(`Chat at 80% of daily cap${tag}`, `${globalRequests}/${cap.requests} requests today.`, `req80:${source}:${new Date().toDateString()}`)
    }

    // Per-user daily (atomic, conditional). Admins are exempt from the daily cap only.
    let remaining = dailyLimit
    if (!exempt) {
      const ur = await pool.query(
        `INSERT INTO chat_usage (email, day, count) VALUES ($1, ${TODAY}, 1)
         ON CONFLICT (email, day) DO UPDATE SET count = chat_usage.count + 1
         WHERE chat_usage.count < $2
         RETURNING count`,
        [email, dailyLimit],
      )
      if (ur.rowCount === 0) {
        // Compensate the global counter.
        await pool.query(`UPDATE chat_daily SET requests = GREATEST(requests - 1, 0) WHERE day = ${TODAY} AND source = $1`, [source])
        release()
        void checkRepeatedLimitHits(pool, email, dailyLimit)
        return reject(429, "daily_limit", "You've used all of today's questions.", { remaining: 0 })
      }
      remaining = dailyLimit - (ur.rows[0].count as number)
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
export async function refund(pool: Pool, principal: string, source: ChatSourceName = "notes") {
  await pool.query(`UPDATE chat_usage SET count = GREATEST(count - 1, 0) WHERE email = $1 AND day = ${TODAY}`, [principal])
  await pool.query(`UPDATE chat_daily SET requests = GREATEST(requests - 1, 0) WHERE day = ${TODAY} AND source = $1`, [source])
}

/** Record token usage after a call and alert at 80% of the token budgets. */
export async function recordUsage(pool: Pool, inputTokens: number, outputTokens: number, source: ChatSourceName = "notes") {
  const cap = caps(source)
  const r = await pool.query(
    `INSERT INTO chat_daily (day, source, input_tokens, output_tokens) VALUES (${TODAY}, $3, $1, $2)
     ON CONFLICT (day, source) DO UPDATE SET
       input_tokens = chat_daily.input_tokens + EXCLUDED.input_tokens,
       output_tokens = chat_daily.output_tokens + EXCLUDED.output_tokens
     RETURNING input_tokens, output_tokens`,
    [Math.max(0, Math.round(inputTokens)), Math.max(0, Math.round(outputTokens)), source],
  )
  const row = r.rows[0]
  const inPct = Number(row.input_tokens) / cap.input
  const outPct = Number(row.output_tokens) / cap.output
  if (inPct >= 0.8 || outPct >= 0.8) {
    void notifyAdmin(
      `Chat at 80% of token budget${source === "prepped" ? " (Prepped)" : ""}`,
      `Input ${row.input_tokens}/${cap.input}, output ${row.output_tokens}/${cap.output} tokens today.`,
      `tokens80:${source}:${new Date().toDateString()}`,
    )
  }
}

async function checkRepeatedLimitHits(pool: Pool, email: string, dailyLimit: number) {
  try {
    const r = await pool.query(
      `SELECT count(*)::int AS days FROM chat_usage
       WHERE email = $1 AND count >= $2 AND day > ${TODAY} - 3`,
      [email, dailyLimit],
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
