/**
 * Ask Flo statistics: per-answer metadata (`chat_events`), rejection counters (`chat_rejections`) and
 * per-answer feedback (`chat_answer_feedback`). Metadata only: no question/answer text is ever stored
 * (the optional feedback comment is the only free text). Writes are best-effort and must never break answering.
 */
import type pg from "pg"
import crypto from "crypto"
import type { ChatSourceName } from "./limits"

type Pool = Pick<pg.Pool, "query">

export type ChatOutcome = "ok" | "truncated" | "aborted" | "timeout" | "upstream_error" | "no_sources"
export type ChatMode = "chat" | "explain"

/** First 16 hex chars of sha256(principal). Never store or show the raw email / sub. */
export function principalHash(principal: string): string {
  return crypto.createHash("sha256").update(principal).digest("hex").slice(0, 16)
}

export function priceConfig() {
  return {
    inPerM: parseFloat(process.env.CHAT_PRICE_INPUT_PER_M || "0.10"),
    outPerM: parseFloat(process.env.CHAT_PRICE_OUTPUT_PER_M || "0.40"),
  }
}

/** Same pricing as the /admin/chat estimate (USD per 1M tokens). */
export function costUsd(inputTokens: number, outputTokens: number, price = priceConfig()): number {
  return (inputTokens / 1e6) * price.inPerM + (outputTokens / 1e6) * price.outPerM
}

export interface OutcomeInput {
  truncated: boolean
  /** An error was thrown out of the stream (Gemini error, abort, timeout...). */
  failed: boolean
  timedOut: boolean
  clientGone: boolean
  nSources: number
}

/** Pure: classify how an answer ended. */
export function classifyOutcome(i: OutcomeInput): ChatOutcome {
  if (i.truncated) return "truncated"
  if (i.failed) {
    if (i.timedOut) return "timeout"
    if (i.clientGone) return "aborted"
    return "upstream_error"
  }
  if (i.clientGone) return "aborted"
  return i.nSources === 0 ? "no_sources" : "ok"
}

export interface ChatEventInput {
  source: ChatSourceName
  mode: ChatMode
  tier: string
  principal: string // raw; hashed here
  classSlug?: string | null
  module?: string | null
  questionId?: string | null
  turn: number
  outcome: ChatOutcome
  errorCode?: string | null
  latencyMs: number
  ttftMs?: number | null
  inputTokens: number
  outputTokens: number
  nSources: number
  nImages: number
  chosenCorrect?: boolean | null
}

export interface AnswerMetrics {
  latencyMs: number
  ttftMs: number | null
  inputTokens: number
  outputTokens: number
  nSources: number
  nImages: number
  turn: number
}

/** Pure: the `metrics` object of the SSE done event. */
export function buildMetrics(e: ChatEventInput): AnswerMetrics {
  return {
    latencyMs: e.latencyMs,
    ttftMs: e.ttftMs ?? null,
    inputTokens: e.inputTokens,
    outputTokens: e.outputTokens,
    nSources: e.nSources,
    nImages: e.nImages,
    turn: e.turn,
  }
}

const int = (n: number) => Math.max(0, Math.min(2_000_000_000, Math.round(Number.isFinite(n) ? n : 0)))

/** Returns the new row id (as a string), or null on any failure/timeout. Never throws, never waits > 2 s. */
export async function recordChatEvent(pool: Pool, e: ChatEventInput): Promise<string | null> {
  try {
    const q = pool
      .query(
        `INSERT INTO chat_events (source, mode, tier, principal, class_slug, module, question_id, turn, outcome, error_code,
           latency_ms, ttft_ms, input_tokens, output_tokens, cost_usd, n_sources, n_images, chosen_correct)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18) RETURNING id`,
        [
          e.source,
          e.mode,
          e.tier,
          principalHash(e.principal),
          e.classSlug ?? null,
          e.module ?? null,
          e.questionId ?? null,
          int(e.turn),
          e.outcome,
          e.errorCode ?? null,
          int(e.latencyMs),
          e.ttftMs == null ? null : int(e.ttftMs),
          int(e.inputTokens),
          int(e.outputTokens),
          costUsd(e.inputTokens, e.outputTokens).toFixed(6),
          int(e.nSources),
          int(e.nImages),
          e.chosenCorrect ?? null,
        ],
      )
      .then((r) => String(r.rows[0].id))
    const timeout = new Promise<null>((resolve) => setTimeout(() => resolve(null), 2000).unref())
    q.catch(() => {}) // late rejection after the timeout must not be unhandled
    return await Promise.race([q, timeout])
  } catch (err) {
    console.error("[Chat] stats event failed:", (err as Error).message)
    return null
  }
}

/** Fire-and-forget counter for a rejected request. */
export function recordRejection(pool: Pool, source: ChatSourceName, code: string, tier: string): void {
  pool
    .query(
      `INSERT INTO chat_rejections (day, source, code, tier, count)
       VALUES ((now() AT TIME ZONE 'Europe/Berlin')::date, $1, $2, $3, 1)
       ON CONFLICT (day, source, code, tier) DO UPDATE SET count = chat_rejections.count + 1`,
      [source, String(code).slice(0, 40), String(tier).slice(0, 20)],
    )
    .catch((err) => console.error("[Chat] stats rejection failed:", (err as Error).message))
}

// ---------------------------------------------------------------------------
// Feedback
// ---------------------------------------------------------------------------
export const FEEDBACK_REASONS = ["wrong", "unclear", "too_long", "off_topic", "missing_notes"] as const
export type FeedbackReason = (typeof FEEDBACK_REASONS)[number]
export const FEEDBACK_COMMENT_MAX = 500
export const FEEDBACK_PER_HOUR = 60

export interface ValidFeedback {
  answerId: string
  rating: "up" | "down"
  reasons: FeedbackReason[]
  comment: string | null
}

/** Pure validation of the POST /api/prepped/feedback body. */
export function validateFeedback(
  body: unknown,
): { ok: true; value: ValidFeedback } | { ok: false; message: string } {
  const b = (body && typeof body === "object" ? body : {}) as Record<string, unknown>
  if (typeof b.answerId !== "string" || !/^[1-9]\d{0,17}$/.test(b.answerId))
    return { ok: false, message: "Invalid answerId." }
  if (b.rating !== "up" && b.rating !== "down") return { ok: false, message: "Invalid rating." }
  let reasons: FeedbackReason[] = []
  if (b.reasons !== undefined) {
    if (!Array.isArray(b.reasons) || b.reasons.length > FEEDBACK_REASONS.length)
      return { ok: false, message: "Invalid reasons." }
    for (const r of b.reasons) {
      if (typeof r !== "string" || !(FEEDBACK_REASONS as readonly string[]).includes(r))
        return { ok: false, message: "Invalid reasons." }
      if (!reasons.includes(r as FeedbackReason)) reasons.push(r as FeedbackReason)
    }
  }
  let comment: string | null = null
  if (b.comment !== undefined && b.comment !== null) {
    if (typeof b.comment !== "string") return { ok: false, message: "Invalid comment." }
    const c = b.comment.replace(/\u0000/g, "").trim()
    if (c.length > FEEDBACK_COMMENT_MAX) return { ok: false, message: "Comment too long." }
    comment = c || null
  }
  // Reasons/comment only make sense with a thumbs down.
  if (b.rating === "up") {
    reasons = []
    comment = null
  }
  return { ok: true, value: { answerId: b.answerId, rating: b.rating, reasons, comment } }
}

/** True when the answer exists, is a Prepped answer and belongs to this principal; then upserts the rating. */
export async function upsertFeedback(pool: Pool, principal: string, f: ValidFeedback): Promise<boolean> {
  const r = await pool.query(
    `INSERT INTO chat_answer_feedback (answer_id, rating, reasons, comment)
     SELECT e.id, $3, $4::text[], $5 FROM chat_events e
     WHERE e.id = $1 AND e.source = 'prepped' AND e.principal = $2
     ON CONFLICT (answer_id) DO UPDATE SET rating = EXCLUDED.rating, reasons = EXCLUDED.reasons,
       comment = EXCLUDED.comment, updated_at = now()
     RETURNING answer_id`,
    [f.answerId, principalHash(principal), f.rating, f.reasons, f.comment],
  )
  return (r.rowCount ?? 0) > 0
}

const feedbackSeen = new Map<string, number>()
/** In-memory 60/hour per principal. Returns false when over the limit. */
export function feedbackAllowed(principal: string, now = Date.now()): boolean {
  const key = `${principalHash(principal)}:${Math.floor(now / 3_600_000)}`
  const n = (feedbackSeen.get(key) ?? 0) + 1
  feedbackSeen.set(key, n)
  if (feedbackSeen.size > 5000) {
    feedbackSeen.clear()
    feedbackSeen.set(key, n)
  }
  return n <= FEEDBACK_PER_HOUR
}
export function _resetFeedbackLimiter() {
  feedbackSeen.clear()
}

// ---------------------------------------------------------------------------
// Admin statistics queries
// ---------------------------------------------------------------------------
export type StatsRange = "today" | "week" | "month" | "all"
export type StatsSource = "all" | "prepped" | "notes"

const RANGE_DAY_SQL: Record<StatsRange, string> = {
  today: `day = (now() AT TIME ZONE 'Europe/Berlin')::date`,
  week: `day > (now() AT TIME ZONE 'Europe/Berlin')::date - 7`,
  month: `day > (now() AT TIME ZONE 'Europe/Berlin')::date - 30`,
  all: `true`,
}

export async function getChatStats(
  pool: Pool,
  opts: { range?: StatsRange; source?: StatsSource } = {},
) {
  const range: StatsRange = opts.range && opts.range in RANGE_DAY_SQL ? opts.range : "month"
  const source: StatsSource =
    opts.source === "prepped" || opts.source === "notes" ? opts.source : "all"

  const params: unknown[] = []
  const sourceCond = (alias = "") => {
    if (source === "all") return "true"
    if (params.length === 0) params.push(source)
    return `${alias ? `${alias}.` : ""}source = $1`
  }
  const dayCond = (alias = "") =>
    alias ? RANGE_DAY_SQL[range].replace(/\bday\b/g, `${alias}.day`) : RANGE_DAY_SQL[range]

  const evWhere = `${dayCond("e")} AND ${sourceCond("e")}`
  const rejWhere = `${dayCond("r")} AND ${sourceCond("r")}`

  const [
    summaryRes,
    rejTotalRes,
    dailyEvRes,
    dailyRejRes,
    byModeRes,
    byTierRes,
    byOutcomeRes,
    byCorrectnessRes,
    byTurnRes,
    byClassRes,
    topQuestionsRes,
    rejectionsRes,
    reasonsRes,
    recentFeedbackRes,
    topUsersRes,
    pausedRes,
  ] = await Promise.all([
    pool.query(
      `SELECT
         count(*)::int AS total_answers,
         count(*) FILTER (WHERE e.outcome = 'ok')::int AS ok_answers,
         count(*) FILTER (WHERE e.outcome = 'truncated')::int AS truncated_answers,
         count(*) FILTER (WHERE e.outcome = 'no_sources')::int AS no_sources_answers,
         count(*) FILTER (WHERE e.outcome IN ('timeout', 'upstream_error', 'aborted'))::int AS error_answers,
         count(DISTINCT e.principal)::int AS unique_users,
         COALESCE(sum(e.input_tokens), 0)::bigint AS total_input_tokens,
         COALESCE(sum(e.output_tokens), 0)::bigint AS total_output_tokens,
         COALESCE(sum(e.cost_usd), 0)::float8 AS total_cost_usd,
         round(avg(e.latency_ms))::int AS avg_latency_ms,
         round(percentile_cont(0.95) WITHIN GROUP (ORDER BY e.latency_ms))::int AS p95_latency_ms,
         round(avg(e.ttft_ms) FILTER (WHERE e.ttft_ms IS NOT NULL))::int AS avg_ttft_ms,
         round(percentile_cont(0.95) WITHIN GROUP (ORDER BY e.ttft_ms) FILTER (WHERE e.ttft_ms IS NOT NULL))::int AS p95_ttft_ms,
         round(avg(e.n_sources)::numeric, 2)::float8 AS avg_sources,
         count(*) FILTER (WHERE e.turn > 0)::int AS follow_up_answers,
         count(*) FILTER (WHERE f.rating = 'up')::int AS feedback_up,
         count(*) FILTER (WHERE f.rating = 'down')::int AS feedback_down
       FROM chat_events e
       LEFT JOIN chat_answer_feedback f ON f.answer_id = e.id
       WHERE ${evWhere}`,
      params,
    ),
    pool.query(
      `SELECT COALESCE(sum(r.count), 0)::int AS total_rejections FROM chat_rejections r WHERE ${rejWhere}`,
      params,
    ),
    pool.query(
      `SELECT
         to_char(e.day, 'YYYY-MM-DD') AS day,
         count(*)::int AS answers,
         count(*) FILTER (WHERE e.outcome IN ('timeout', 'upstream_error', 'aborted'))::int AS errors,
         count(DISTINCT e.principal)::int AS unique_users,
         COALESCE(sum(e.input_tokens), 0)::bigint AS input_tokens,
         COALESCE(sum(e.output_tokens), 0)::bigint AS output_tokens,
         COALESCE(sum(e.cost_usd), 0)::float8 AS cost_usd
       FROM chat_events e
       WHERE ${evWhere}
       GROUP BY e.day
       ORDER BY e.day ASC`,
      params,
    ),
    pool.query(
      `SELECT to_char(r.day, 'YYYY-MM-DD') AS day, COALESCE(sum(r.count), 0)::int AS rejections
       FROM chat_rejections r
       WHERE ${rejWhere}
       GROUP BY r.day`,
      params,
    ),
    pool.query(
      `SELECT
         e.mode,
         count(*)::int AS answers,
         count(DISTINCT e.principal)::int AS unique_users,
         round(avg(e.latency_ms))::int AS avg_latency_ms,
         round(avg(e.ttft_ms) FILTER (WHERE e.ttft_ms IS NOT NULL))::int AS avg_ttft_ms,
         COALESCE(sum(e.cost_usd), 0)::float8 AS cost_usd,
         count(*) FILTER (WHERE f.rating = 'up')::int AS feedback_up,
         count(*) FILTER (WHERE f.rating = 'down')::int AS feedback_down
       FROM chat_events e
       LEFT JOIN chat_answer_feedback f ON f.answer_id = e.id
       WHERE ${evWhere}
       GROUP BY e.mode
       ORDER BY answers DESC`,
      params,
    ),
    pool.query(
      `SELECT
         e.tier,
         count(*)::int AS answers,
         count(DISTINCT e.principal)::int AS unique_users,
         round(avg(e.latency_ms))::int AS avg_latency_ms,
         COALESCE(sum(e.input_tokens), 0)::bigint AS input_tokens,
         COALESCE(sum(e.output_tokens), 0)::bigint AS output_tokens,
         COALESCE(sum(e.cost_usd), 0)::float8 AS cost_usd
       FROM chat_events e
       WHERE ${evWhere}
       GROUP BY e.tier
       ORDER BY answers DESC`,
      params,
    ),
    pool.query(
      `SELECT e.outcome, count(*)::int AS count
       FROM chat_events e
       WHERE ${evWhere}
       GROUP BY e.outcome
       ORDER BY count DESC`,
      params,
    ),
    pool.query(
      `SELECT
         CASE
           WHEN e.chosen_correct IS FALSE THEN 'wrong_answer'
           WHEN e.chosen_correct IS TRUE THEN 'right_answer'
           ELSE 'unanswered_or_chat'
         END AS label,
         count(*)::int AS answers,
         count(*) FILTER (WHERE f.rating = 'up')::int AS feedback_up,
         count(*) FILTER (WHERE f.rating = 'down')::int AS feedback_down
       FROM chat_events e
       LEFT JOIN chat_answer_feedback f ON f.answer_id = e.id
       WHERE ${evWhere}
       GROUP BY 1
       ORDER BY answers DESC`,
      params,
    ),
    pool.query(
      `SELECT LEAST(e.turn, 4)::int AS turn, count(*)::int AS answers
       FROM chat_events e
       WHERE ${evWhere}
       GROUP BY 1
       ORDER BY 1 ASC`,
      params,
    ),
    pool.query(
      `SELECT
         COALESCE(e.class_slug, '—') AS class_slug,
         COALESCE(e.module, '—') AS module,
         count(*)::int AS answers,
         count(DISTINCT e.principal)::int AS unique_users,
         round(avg(e.latency_ms))::int AS avg_latency_ms,
         round(avg(e.ttft_ms) FILTER (WHERE e.ttft_ms IS NOT NULL))::int AS avg_ttft_ms,
         COALESCE(sum(e.input_tokens), 0)::bigint AS input_tokens,
         COALESCE(sum(e.output_tokens), 0)::bigint AS output_tokens,
         COALESCE(sum(e.cost_usd), 0)::float8 AS cost_usd,
         count(*) FILTER (WHERE f.rating = 'up')::int AS feedback_up,
         count(*) FILTER (WHERE f.rating = 'down')::int AS feedback_down
       FROM chat_events e
       LEFT JOIN chat_answer_feedback f ON f.answer_id = e.id
       WHERE ${evWhere}
       GROUP BY 1, 2
       ORDER BY answers DESC`,
      params,
    ),
    pool.query(
      `SELECT
         e.question_id::text AS question_id,
         max(e.class_slug) AS class_slug,
         count(*)::int AS answers,
         count(*) FILTER (WHERE e.chosen_correct IS FALSE)::int AS wrong_answers,
         count(*) FILTER (WHERE e.chosen_correct IS TRUE)::int AS right_answers,
         round(avg(e.latency_ms))::int AS avg_latency_ms,
         count(*) FILTER (WHERE f.rating = 'up')::int AS feedback_up,
         count(*) FILTER (WHERE f.rating = 'down')::int AS feedback_down
       FROM chat_events e
       LEFT JOIN chat_answer_feedback f ON f.answer_id = e.id
       WHERE ${evWhere} AND e.question_id IS NOT NULL
       GROUP BY e.question_id
       ORDER BY answers DESC
       LIMIT 30`,
      params,
    ),
    pool.query(
      `SELECT r.source, r.code, r.tier, COALESCE(sum(r.count), 0)::int AS count
       FROM chat_rejections r
       WHERE ${rejWhere}
       GROUP BY r.source, r.code, r.tier
       ORDER BY count DESC`,
      params,
    ),
    pool.query(
      `SELECT reason, count(*)::int AS count
       FROM chat_answer_feedback f
       JOIN chat_events e ON e.id = f.answer_id
       CROSS JOIN LATERAL unnest(f.reasons) AS reason
       WHERE ${evWhere}
       GROUP BY reason
       ORDER BY count DESC`,
      params,
    ),
    pool.query(
      `SELECT
         f.answer_id::text AS answer_id,
         f.created_at,
         f.rating,
         f.reasons,
         f.comment,
         e.mode,
         e.tier,
         e.class_slug,
         e.module,
         e.question_id::text AS question_id,
         e.chosen_correct,
         e.latency_ms
       FROM chat_answer_feedback f
       JOIN chat_events e ON e.id = f.answer_id
       WHERE ${evWhere}
       ORDER BY f.created_at DESC
       LIMIT 50`,
      params,
    ),
    pool.query(
      `SELECT
         e.principal,
         e.source,
         max(e.tier) AS tier,
         count(*)::int AS answers,
         COALESCE(sum(e.input_tokens), 0)::bigint AS input_tokens,
         COALESCE(sum(e.output_tokens), 0)::bigint AS output_tokens,
         COALESCE(sum(e.cost_usd), 0)::float8 AS cost_usd,
         max(e.created_at) AS last_seen
       FROM chat_events e
       WHERE ${evWhere}
       GROUP BY e.principal, e.source
       ORDER BY answers DESC
       LIMIT 25`,
      params,
    ),
    pool.query(
      `SELECT key, value FROM settings WHERE key IN ('chat_paused', 'prepped_chat_paused')`,
    ),
  ])

  const s = summaryRes.rows[0] ?? {}
  const rejByDay = new Map<string, number>(dailyRejRes.rows.map((r) => [r.day, r.rejections]))
  const dailyMap = new Map<string, any>()
  for (const r of dailyEvRes.rows) {
    dailyMap.set(r.day, {
      day: r.day,
      answers: r.answers,
      errors: r.errors,
      uniqueUsers: r.unique_users,
      inputTokens: Number(r.input_tokens),
      outputTokens: Number(r.output_tokens),
      costUsd: Number(r.cost_usd),
      rejections: rejByDay.get(r.day) ?? 0,
    })
  }
  for (const [day, rejections] of rejByDay) {
    if (!dailyMap.has(day)) {
      dailyMap.set(day, {
        day,
        answers: 0,
        errors: 0,
        uniqueUsers: 0,
        inputTokens: 0,
        outputTokens: 0,
        costUsd: 0,
        rejections,
      })
    }
  }
  const daily = [...dailyMap.values()].sort((a, b) => a.day.localeCompare(b.day))

  const pausedMap = new Map(pausedRes.rows.map((r) => [r.key, r.value === "true"]))
  const totalAnswers = Number(s.total_answers ?? 0)
  const followUpAnswers = Number(s.follow_up_answers ?? 0)

  return {
    range,
    source,
    summary: {
      totalAnswers,
      okAnswers: Number(s.ok_answers ?? 0),
      truncatedAnswers: Number(s.truncated_answers ?? 0),
      noSourcesAnswers: Number(s.no_sources_answers ?? 0),
      errorAnswers: Number(s.error_answers ?? 0),
      uniqueUsers: Number(s.unique_users ?? 0),
      totalInputTokens: Number(s.total_input_tokens ?? 0),
      totalOutputTokens: Number(s.total_output_tokens ?? 0),
      totalCostUsd: Number(s.total_cost_usd ?? 0),
      avgLatencyMs: s.avg_latency_ms ?? null,
      p95LatencyMs: s.p95_latency_ms ?? null,
      avgTtftMs: s.avg_ttft_ms ?? null,
      p95TtftMs: s.p95_ttft_ms ?? null,
      avgSources: s.avg_sources ?? null,
      followUpRate: totalAnswers > 0 ? Math.round((followUpAnswers / totalAnswers) * 1000) / 10 : 0,
      totalRejections: Number(rejTotalRes.rows[0]?.total_rejections ?? 0),
      feedbackUp: Number(s.feedback_up ?? 0),
      feedbackDown: Number(s.feedback_down ?? 0),
      feedbackTotal: Number(s.feedback_up ?? 0) + Number(s.feedback_down ?? 0),
      notesPaused: pausedMap.get("chat_paused") ?? false,
      preppedPaused: pausedMap.get("prepped_chat_paused") ?? false,
    },
    daily,
    byMode: byModeRes.rows.map((r) => ({
      mode: r.mode,
      answers: r.answers,
      uniqueUsers: r.unique_users,
      avgLatencyMs: r.avg_latency_ms,
      avgTtftMs: r.avg_ttft_ms,
      costUsd: Number(r.cost_usd),
      feedbackUp: r.feedback_up,
      feedbackDown: r.feedback_down,
    })),
    byTier: byTierRes.rows.map((r) => ({
      tier: r.tier,
      answers: r.answers,
      uniqueUsers: r.unique_users,
      avgLatencyMs: r.avg_latency_ms,
      inputTokens: Number(r.input_tokens),
      outputTokens: Number(r.output_tokens),
      costUsd: Number(r.cost_usd),
    })),
    byOutcome: byOutcomeRes.rows,
    byCorrectness: byCorrectnessRes.rows.map((r) => ({
      label: r.label,
      answers: r.answers,
      feedbackUp: r.feedback_up,
      feedbackDown: r.feedback_down,
    })),
    byTurn: byTurnRes.rows,
    byClass: byClassRes.rows.map((r) => ({
      classSlug: r.class_slug,
      module: r.module,
      answers: r.answers,
      uniqueUsers: r.unique_users,
      avgLatencyMs: r.avg_latency_ms,
      avgTtftMs: r.avg_ttft_ms,
      inputTokens: Number(r.input_tokens),
      outputTokens: Number(r.output_tokens),
      costUsd: Number(r.cost_usd),
      feedbackUp: r.feedback_up,
      feedbackDown: r.feedback_down,
    })),
    topQuestions: topQuestionsRes.rows.map((r) => ({
      questionId: r.question_id,
      classSlug: r.class_slug,
      answers: r.answers,
      wrongAnswers: r.wrong_answers,
      rightAnswers: r.right_answers,
      avgLatencyMs: r.avg_latency_ms,
      feedbackUp: r.feedback_up,
      feedbackDown: r.feedback_down,
    })),
    rejections: rejectionsRes.rows,
    feedbackSummary: {
      up: Number(s.feedback_up ?? 0),
      down: Number(s.feedback_down ?? 0),
      reasons: reasonsRes.rows,
    },
    recentFeedback: recentFeedbackRes.rows.map((r) => ({
      answerId: r.answer_id,
      createdAt: r.created_at,
      rating: r.rating,
      reasons: r.reasons ?? [],
      comment: r.comment,
      mode: r.mode,
      tier: r.tier,
      classSlug: r.class_slug,
      module: r.module,
      questionId: r.question_id,
      chosenCorrect: r.chosen_correct,
      latencyMs: r.latency_ms,
    })),
    topUsers: topUsersRes.rows.map((r) => ({
      principal: r.principal,
      source: r.source,
      tier: r.tier,
      answers: r.answers,
      inputTokens: Number(r.input_tokens),
      outputTokens: Number(r.output_tokens),
      costUsd: Number(r.cost_usd),
      lastSeen: r.last_seen,
    })),
  }
}
