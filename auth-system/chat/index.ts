/**
 * "Ask Flo" routes. All routes require an approved/admin session.
 * See auth-system/chat/types.ts for the contract and limits.ts for abuse controls.
 */
import express from "express"
import type pg from "pg"
import type { PostHog } from "posthog-node"
import crypto from "crypto"
import type {
  ChatCtaEvent,
  ChatErrorResponse,
  ChatFeedbackRequest,
  ChatRequest,
  ChatSource,
  ChatStatusResponse,
  ChatStreamEvent,
} from "./types"
import { ChatStore, capContext } from "./retrieval"
import { GeminiError, embedBatch, isGeminiConfigured, streamGenerate } from "./gemini"
import {
  acquire,
  getRemaining,
  getResetAt,
  isPaused,
  limitsConfig,
  notifyUpstreamProblem,
  recordUsage,
  refund,
} from "./limits"
import { berlinToday, buildSystemPrompt, buildUserTurn, sanitizeHistory, VerbatimGuard } from "./prompt"
import { getPreppedInfo, getPreppedModulesSummary, hasPreppedModule, preppedExamDate } from "./prepped"
import { safe, isSameOrigin } from "./http"
import { warmLiveCatalog } from "./prepped-catalog"
import { gradeContext, loadGradeStats } from "./grades"

type Pool = pg.Pool

interface Deps {
  pool: Pool
  store: ChatStore
  phClient: PostHog
  baseUrl: string
}

function userId(email: string) {
  return crypto.createHash("sha256").update(email.toLowerCase().trim()).digest("hex")
}

function sendError(res: express.Response, status: number, body: ChatErrorResponse, retryAfterSec?: number) {
  if (retryAfterSec) res.setHeader("Retry-After", String(retryAfterSec))
  res.status(status).json(body)
}

/** Approved/admin session required. */
function requireApproved(req: express.Request, res: express.Response, next: express.NextFunction) {
  if (!req.isAuthenticated()) return sendError(res, 401, { error: "unauthenticated", message: "Please log in." })
  const role = (req.user as any)?.role
  if (role !== "approved" && role !== "admin") {
    return sendError(res, 403, {
      error: "forbidden",
      message: "Access required.",
      accessRequested: Boolean((req.user as any)?.access_requested),
    })
  }
  next()
}

/** CSRF / cross-site protection for state-changing routes. */
function requireSameOriginJson(allowedOrigin: string) {
  return (req: express.Request, res: express.Response, next: express.NextFunction) => {
    if (!isSameOrigin(req, allowedOrigin)) {
      return sendError(res, 403, { error: "forbidden", message: "Cross-origin request blocked." })
    }
    if (!req.is("application/json")) {
      return sendError(res, 400, { error: "bad_request", message: "Expected JSON." })
    }
    next()
  }
}

export function registerChatRoutes(app: express.Express, deps: Deps) {
  const { pool, store, phClient } = deps
  const allowedOrigin = new URL(deps.baseUrl).origin
  const json = express.json({ limit: "16kb" })
  const guard = [requireApproved, requireSameOriginJson(allowedOrigin), json]

  // Warm the index (+ embeddings) at startup.
  store.refresh()
  void warmLiveCatalog()

  // -------------------------------------------------------------------------
  // Public (no auth): is the feature on at all? Paused / disabled → the UI hides every entry
  // point (launcher, banner, panel). Cached briefly so page views don't each hit the DB.
  let availability: { t: number; value: boolean } | null = null
  app.get("/api/chat/available", safe(async (_req, res) => {
    if (!availability || Date.now() - availability.t > 15_000) {
      let value = false
      try {
        value = store.isReady() && isGeminiConfigured() && !(await isPaused(pool))
      } catch {
        value = false // fail closed
      }
      availability = { t: Date.now(), value }
    }
    res.setHeader("Cache-Control", "no-store")
    res.json({ available: availability.value })
  }))

  // -------------------------------------------------------------------------
  app.get("/api/chat/status", requireApproved, async (req, res) => {
    const user = req.user as any
    const isAdmin = user.role === "admin"
    try {
      const [paused, remaining, resetAt, prepped, fb] = await Promise.all([
        isPaused(pool),
        getRemaining(pool, user.email, isAdmin),
        getResetAt(pool),
        getPreppedInfo(pool, user.email),
        pool.query(
          `SELECT 1 FROM chat_feedback WHERE email = $1 AND created_at > now() - interval '1 day' LIMIT 1`,
          [user.email],
        ),
      ])
      const body: ChatStatusResponse = {
        enabled: store.isReady() && isGeminiConfigured(),
        paused,
        limit: limitsConfig.userDaily,
        remainingToday: remaining,
        resetAt,
        isAdmin,
        modules: store.getModules(),
        prepped,
        feedbackGivenToday: (fb.rowCount ?? 0) > 0,
      }
      res.setHeader("Cache-Control", "private, no-store")
      res.json(body)
    } catch (err) {
      console.error("[Chat] status failed:", (err as Error).message)
      sendError(res, 500, { error: "upstream", message: "Status unavailable." })
    }
  })

  // -------------------------------------------------------------------------
  app.post("/api/chat", ...guard, async (req, res) => {
    const user = req.user as any
    const isAdmin = user.role === "admin"
    const body = (req.body ?? {}) as Partial<ChatRequest>

    // ---- Validate input BEFORE touching any limit or the API ----
    const question = typeof body.question === "string" ? body.question.trim() : ""
    if (!question || question.length > limitsConfig.maxQuestionChars) {
      return sendError(res, 400, { error: "bad_request", message: `Questions must be 1–${limitsConfig.maxQuestionChars} characters.` })
    }
    const scope = typeof body.scope === "string" ? body.scope : "all"
    if (scope !== "all" && !store.hasModule(scope)) {
      return sendError(res, 400, { error: "bad_request", message: "Unknown scope." })
    }
    const currentSlug =
      typeof body.currentSlug === "string" && store.hasNote(body.currentSlug) ? body.currentSlug : undefined
    const history = sanitizeHistory(body.history, limitsConfig.maxHistoryTurns, limitsConfig.maxHistoryChars)
    if (!store.isReady() || !isGeminiConfigured()) {
      return sendError(res, 503, { error: "paused", message: "The chat isn't available right now." })
    }

    // ---- Limits (all before any Gemini call) ----
    const grant = await acquire(pool, user.email, isAdmin).catch((err) => {
      console.error("[Chat] acquire failed:", (err as Error).message)
      return null
    })
    if (!grant) return sendError(res, 500, { error: "upstream", message: "Please try again." })
    if (!grant.ok) {
      const resetAt = grant.code === "daily_limit" ? await getResetAt(pool).catch(() => undefined) : undefined
      return sendError(
        res,
        grant.status,
        { error: grant.code, message: grant.message, remaining: grant.remaining, resetAt },
        grant.retryAfterSec,
      )
    }

    // ---- Stream ----
    const started = Date.now()
    const controller = new AbortController()
    const timeout = setTimeout(() => controller.abort(), limitsConfig.upstreamTimeoutMs)
    // Client went away → stop paying for tokens nobody reads.
    res.on("close", () => {
      if (!res.writableEnded) controller.abort()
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
    try {
      // One query embedding (cheap); fall back to keyword-only on failure.
      let qVec: number[] | null = null
      try {
        ;[qVec] = await embedBatch([question], "RETRIEVAL_QUERY", controller.signal)
        inputTokens += Math.ceil(question.length / 4)
      } catch (err) {
        if (err instanceof GeminiError) notifyUpstreamProblem(err.status)
        if (controller.signal.aborted) throw err
      }
      const hits = store.hybridSearch(question, qVec, { module: scope, currentSlug, limit: 8 })
      const chunks = capContext(hits)
      const sources: ChatSource[] = chunks.map((c, i) => ({
        n: i + 1,
        slug: c.slug,
        title: c.title,
        heading: c.heading,
        anchor: c.anchor,
      }))
      send({ type: "sources", items: sources })

      const scopeTitle =
        scope === "all" ? "all notes" : store.getModules().find((m) => m.slug === scope)?.title ?? scope
      const moduleScope = scope !== "all" ? scope : null
      const system = buildSystemPrompt(scopeTitle, {
        preppedMapped: Boolean(moduleScope && hasPreppedModule(moduleScope)),
        preppedModules: moduleScope ? undefined : getPreppedModulesSummary(),
        today: berlinToday(),
        examDate: moduleScope ? preppedExamDate(moduleScope) : null,
        gradeStats: gradeContext(loadGradeStats(), moduleScope),
      })
      const contents = [...history, { role: "user" as const, text: buildUserTurn(question, chunks) }]
      const guardV = new VerbatimGuard(chunks)

      promptChars = system.length + contents.reduce((n, c) => n + c.text.length, 0)
      generateSent = true
      for await (const delta of streamGenerate(
        { system, contents, maxOutputTokens: limitsConfig.maxOutputTokens, signal: controller.signal },
        (u) => {
          usageSeen = true
          inputTokens += u.inputTokens
          outputTokens += u.outputTokens
        },
      )) {
        produced += delta
        if (guardV.push(delta)) {
          truncated = true
          controller.abort()
          break
        }
        send({ type: "delta", text: delta })
      }
      if (truncated) send({ type: "delta", text: "\n\n…" })
      send({ type: "done", remaining: grant.remaining, truncated })
    } catch (err) {
      const aborted = controller.signal.aborted
      if (err instanceof GeminiError) {
        console.error(`[Chat] Gemini error ${err.status}: ${err.message}`)
        notifyUpstreamProblem(err.status)
      } else if (!aborted) {
        console.error("[Chat] stream failed:", (err as Error).message)
      }
      // Refund ONLY when Gemini rejected the request (non-2xx → not billed) before any output.
      // Client aborts / timeouts are never refunded (they could be used to dodge the caps).
      const refunded = err instanceof GeminiError && !produced
      if (refunded) await refund(pool, user.email).catch(() => {})
      if (!truncated) {
        send({
          type: "error",
          code: "upstream",
          message: aborted ? "The answer took too long." : "Something went wrong, please try again.",
          remaining: refunded ? grant.remaining + 1 : grant.remaining,
        })
      }
    } finally {
      clearTimeout(timeout)
      grant.release()
      // If the stream was cut before usage metadata arrived, estimate so the budget stays honest.
      if (generateSent && !usageSeen) {
        inputTokens += Math.ceil(promptChars / 4)
        outputTokens += Math.ceil(produced.length / 4)
      }
      if (inputTokens || outputTokens) await recordUsage(pool, inputTokens, outputTokens).catch(() => {})
      if (!res.writableEnded) res.end()
      phClient.capture({
        distinctId: userId(user.email),
        event: "chat_question",
        properties: { scope, remaining: grant.remaining, latencyMs: Date.now() - started, truncated },
      })
    }
  })

  // -------------------------------------------------------------------------
  app.post("/api/chat/feedback", ...guard, safe(async (req, res) => {
    const user = req.user as any
    const b = (req.body ?? {}) as Partial<ChatFeedbackRequest>
    const rating = Number(b.rating)
    if (!Number.isInteger(rating) || rating < 1 || rating > 5) {
      return sendError(res, 400, { error: "bad_request", message: "Rating must be 1–5." })
    }
    const comment = typeof b.comment === "string" ? b.comment.replace(/\u0000/g, "").trim().slice(0, 1000) : null
    const scope = typeof b.scope === "string" && (b.scope === "all" || store.hasModule(b.scope)) ? b.scope : null
    const recent = await pool.query(
      `SELECT 1 FROM chat_feedback WHERE email = $1 AND created_at > now() - interval '1 day' LIMIT 1`,
      [user.email],
    )
    if ((recent.rowCount ?? 0) > 0) {
      return sendError(res, 429, { error: "rate_limit", message: "Thanks — you already sent feedback today." })
    }
    await pool.query("INSERT INTO chat_feedback (email, rating, comment, scope) VALUES ($1, $2, $3, $4)", [
      user.email,
      rating,
      comment || null,
      scope,
    ])
    phClient.capture({ distinctId: userId(user.email), event: "chat_feedback", properties: { rating, scope } })
    res.json({ ok: true })
  }))

  // -------------------------------------------------------------------------
  const ctaSeen = new Map<string, number>() // per-user throttle for CTA counters
  app.post("/api/chat/cta", ...guard, safe(async (req, res) => {
    const user = req.user as any
    const b = (req.body ?? {}) as Partial<ChatCtaEvent>
    const touchpoints = ["after_answer", "limit_reached", "empty_state", "in_answer"]
    if (!b.touchpoint || !touchpoints.includes(b.touchpoint) || (b.event !== "shown" && b.event !== "clicked")) {
      return sendError(res, 400, { error: "bad_request", message: "Invalid CTA event." })
    }
    const module = typeof b.module === "string" && (b.module === "all" || store.hasModule(b.module)) ? b.module : "all"
    // Throttle: max 30 CTA events per user per hour (counters, not security-critical).
    const key = `${user.email}:${Math.floor(Date.now() / 3600_000)}`
    const n = (ctaSeen.get(key) ?? 0) + 1
    ctaSeen.set(key, n)
    if (ctaSeen.size > 5000) ctaSeen.clear()
    if (n > 30) return res.json({ ok: true })
    const col = b.event === "shown" ? "shown" : "clicked"
    await pool.query(
      `INSERT INTO chat_cta (day, touchpoint, module, ${col}) VALUES ((now() AT TIME ZONE 'Europe/Berlin')::date, $1, $2, 1)
       ON CONFLICT (day, touchpoint, module) DO UPDATE SET ${col} = chat_cta.${col} + 1`,
      [b.touchpoint, module],
    )
    phClient.capture({
      distinctId: userId(user.email),
      event: b.event === "shown" ? "prepped_cta_shown" : "prepped_cta_clicked",
      properties: { touchpoint: b.touchpoint, module },
    })
    res.json({ ok: true })
  }))
}
