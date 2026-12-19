/**
 * The shared "answer one question" pipeline used by POST /api/chat (notes site) and
 * POST /api/prepped/chat (Prepped): limits → retrieval → Gemini stream → VerbatimGuard → accounting.
 * Refunds, token accounting, aborts and timeouts live here only.
 */
import type express from "express"
import type pg from "pg"
import type { PostHog } from "posthog-node"
import type {
  ChatErrorResponse,
  ChatHistoryTurn,
  ChatSource,
  ChatStreamEvent,
  ChatChunk,
} from "./types"
import { ChatStore, capContext } from "./retrieval"
import { GeminiError, embedBatch, streamGenerate, type ImagePart } from "./gemini"
import {
  acquire,
  getResetAt,
  limitsConfig,
  notifyUpstreamProblem,
  recordUsage,
  refund,
  type ChatSourceName,
} from "./limits"
import { VerbatimGuard } from "./prompt"
import {
  buildMetrics,
  classifyOutcome,
  recordChatEvent,
  recordRejection,
  type ChatEventInput,
  type ChatMode,
} from "./stats"

export function sendError(
  res: express.Response,
  status: number,
  body: ChatErrorResponse,
  retryAfterSec?: number,
) {
  if (retryAfterSec) res.setHeader("Retry-After", String(retryAfterSec))
  res.status(status).json(body)
}

export interface AnswerJob {
  source: ChatSourceName
  mode: ChatMode
  tier: string
  /** chat_usage key: email (notes) or `prepped:<sub>` */
  principal: string
  dailyLimit: number
  /** Exempt from the daily cap (notes admins). */
  exempt: boolean
  classSlug?: string | null
  module?: string | null
  questionId?: string | null
  turn: number
  chosenCorrect?: boolean | null
  /** Text used for the query embedding + keyword search. */
  searchQuery: string
  scope: string
  currentSlug?: string
  searchLimit: number
  history: ChatHistoryTurn[]
  buildSystem: () => string
  buildUserText: (chunks: ChatChunk[]) => string
  images?: ImagePart[]
  distinctId: string
  /** Extra PostHog properties on `chat_question`. */
  phProps: Record<string, unknown>
}

export function createAnswerer(deps: { pool: pg.Pool; store: ChatStore; phClient: PostHog }) {
  const { pool, store, phClient } = deps

  return async function answerQuestion(res: express.Response, job: AnswerJob): Promise<void> {
    // ---- Limits (all before any Gemini call) ----
    const grant = await acquire(pool, job.principal, job.dailyLimit, {
      source: job.source,
      exempt: job.exempt,
    }).catch((err) => {
      console.error("[Chat] acquire failed:", (err as Error).message)
      return null
    })
    if (!grant) return sendError(res, 500, { error: "upstream", message: "Please try again." })
    if (!grant.ok) {
      recordRejection(pool, job.source, grant.code, job.tier)
      const resetAt =
        grant.code === "daily_limit" ? await getResetAt(pool).catch(() => undefined) : undefined
      return sendError(
        res,
        grant.status,
        { error: grant.code, message: grant.message, remaining: grant.remaining, resetAt, retryAfterSec: grant.retryAfterSec },
        grant.retryAfterSec,
      )
    }

    // ---- Stream ----
    const started = Date.now()
    const controller = new AbortController()
    let timedOut = false
    let clientGone = false
    const timeout = setTimeout(() => {
      timedOut = true
      controller.abort()
    }, limitsConfig.upstreamTimeoutMs)
    // Client went away → stop paying for tokens nobody reads.
    res.on("close", () => {
      if (!res.writableEnded) {
        clientGone = true
        controller.abort()
      }
    })

    res.status(200)
    res.setHeader("Content-Type", "text/event-stream; charset=utf-8")
    res.setHeader("Cache-Control", "no-cache, no-transform")
    res.setHeader("X-Accel-Buffering", "no")
    res.flushHeaders()
    const send = (ev: ChatStreamEvent) => {
      if (!res.writableEnded) res.write(`data: ${JSON.stringify(ev)}\n\n`)
    }

    let inputTokens = 0
    let outputTokens = 0
    let usageSeen = false
    let produced = ""
    let truncated = false
    let generateSent = false
    let promptChars = 0
    let firstTokenAt: number | null = null
    let nSources = 0
    let failed = false
    let errorCode: string | null = null
    let eventRecorded = false

    const makeEventInput = (): ChatEventInput => ({
      source: job.source,
      mode: job.mode,
      tier: job.tier,
      principal: job.principal,
      classSlug: job.classSlug ?? null,
      module: job.module ?? null,
      questionId: job.questionId ?? null,
      turn: job.turn,
      outcome: classifyOutcome({ truncated, failed, timedOut, clientGone, nSources }),
      errorCode,
      latencyMs: Date.now() - started,
      ttftMs: firstTokenAt !== null ? firstTokenAt - started : null,
      inputTokens,
      outputTokens,
      nSources,
      nImages: job.images?.length ?? 0,
      chosenCorrect: job.chosenCorrect ?? null,
    })

    try {
      // One query embedding (cheap); fall back to keyword-only on failure.
      let qVec: number[] | null = null
      try {
        ;[qVec] = await embedBatch([job.searchQuery], "RETRIEVAL_QUERY", controller.signal)
        inputTokens += Math.ceil(job.searchQuery.length / 4)
      } catch (err) {
        if (err instanceof GeminiError) notifyUpstreamProblem(err.status)
        if (controller.signal.aborted) throw err
      }
      const hits = store.hybridSearch(job.searchQuery, qVec, {
        module: job.scope,
        currentSlug: job.currentSlug,
        limit: job.searchLimit,
      })
      const chunks = capContext(hits)
      nSources = chunks.length
      const sources: ChatSource[] = chunks.map((c, i) => ({
        n: i + 1,
        slug: c.slug,
        title: c.title,
        heading: c.heading,
        anchor: c.anchor,
      }))
      send({ type: "sources", items: sources })

      const system = job.buildSystem()
      const contents = [
        ...job.history,
        {
          role: "user" as const,
          text: job.buildUserText(chunks),
          images: job.images?.length ? job.images : undefined,
        },
      ]
      const guardV = new VerbatimGuard(chunks)

      promptChars = system.length + contents.reduce((n, c) => n + c.text.length, 0)
      generateSent = true
      for await (const delta of streamGenerate(
        {
          system,
          contents,
          maxOutputTokens: limitsConfig.maxOutputTokens,
          signal: controller.signal,
        },
        (u) => {
          usageSeen = true
          inputTokens += u.inputTokens
          outputTokens += u.outputTokens
        },
      )) {
        if (firstTokenAt === null && delta.length > 0) firstTokenAt = Date.now()
        produced += delta
        if (guardV.push(delta)) {
          truncated = true
          controller.abort()
          break
        }
        send({ type: "delta", text: delta })
      }
      if (truncated) send({ type: "delta", text: "\n\n…" })
      if (generateSent && !usageSeen) {
        inputTokens += Math.ceil(promptChars / 4)
        outputTokens += Math.ceil(produced.length / 4)
      }
      const ev = makeEventInput()
      const answerId = await recordChatEvent(pool, ev)
      eventRecorded = true
      send({
        type: "done",
        remaining: grant.remaining,
        truncated,
        ...(answerId ? { answerId } : {}),
        metrics: buildMetrics(ev),
      })
    } catch (err) {
      failed = true
      const aborted = controller.signal.aborted
      if (err instanceof GeminiError) {
        errorCode = `gemini_${err.status}`
        console.error(`[Chat] Gemini error ${err.status}: ${err.message}`)
        notifyUpstreamProblem(err.status)
      } else {
        errorCode = timedOut ? "timeout" : clientGone ? "aborted" : "upstream"
        if (!aborted) console.error("[Chat] stream failed:", (err as Error).message)
      }
      // Refund ONLY when Gemini rejected the request (non-2xx → not billed) before any output.
      // Client aborts / timeouts are never refunded (they could be used to dodge the caps).
      const refunded = err instanceof GeminiError && !produced
      if (refunded) await refund(pool, job.principal, job.source).catch(() => {})
      if (!truncated) {
        send({
          type: "error",
          code: "upstream",
          message: aborted
            ? "The answer took too long."
            : "Something went wrong, please try again.",
          remaining: refunded ? grant.remaining + 1 : grant.remaining,
        })
      }
    } finally {
      clearTimeout(timeout)
      grant.release()
      // If the stream was cut before usage metadata arrived, estimate so the budget stays honest.
      if (generateSent && !usageSeen && !eventRecorded) {
        inputTokens += Math.ceil(promptChars / 4)
        outputTokens += Math.ceil(produced.length / 4)
      }
      if (!eventRecorded) await recordChatEvent(pool, makeEventInput())
      if (inputTokens || outputTokens)
        await recordUsage(pool, inputTokens, outputTokens, job.source).catch(() => {})
      if (!res.writableEnded) res.end()
      phClient.capture({
        distinctId: job.distinctId,
        event: "chat_question",
        properties: {
          ...job.phProps,
          source: job.source,
          scope: job.scope,
          remaining: grant.remaining,
          latencyMs: Date.now() - started,
          truncated,
        },
      })
    }
  }
}
