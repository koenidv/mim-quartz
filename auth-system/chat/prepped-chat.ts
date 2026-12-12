/**
 * "Ask Flo in Prepped": Bearer-token API for exams.koeni.dev (no cookies, no session).
 *   GET  /api/prepped/modules   public
 *   GET  /api/prepped/status    Bearer
 *   POST /api/prepped/chat      Bearer, JSON → SSE (same events as /api/chat)
 * Tokens are issued by Prepped's `ask-flo-token` edge function (see partner-token.ts).
 */
import express from "express"
import type pg from "pg"
import crypto from "crypto"
import type { ChatErrorResponse, PreppedChatRequest, PreppedQuestion } from "./types"
import type { ChatStore } from "./retrieval"
import { isGeminiConfigured } from "./gemini"
import { getRemaining, getResetAt, isPreppedPaused, limitsConfig, preppedLimits } from "./limits"
import {
  buildQuestionBlock,
  isValidOptionOrder,
  buildSystemPrompt,
  buildUserTurn,
  berlinToday,
  sanitizeHistory,
} from "./prompt"
import { getPreppedClassModules } from "./prepped"
import { getPartnerSecret, verifyPartnerToken, type PartnerClaims } from "./partner-token"
import {
  QuestionContextError,
  buildExplainSearchQuery,
  fetchQuestionImages,
  getQuestionContext,
  stripImages,
} from "./question-context"
import { safe } from "./http"
import { sendError, type createAnswerer } from "./answer"
import {
  feedbackAllowed,
  getChatStats,
  recordRejection,
  upsertFeedback,
  validateFeedback,
  type StatsRange,
  type StatsSource,
} from "./stats"

interface Deps {
  pool: pg.Pool
  store: ChatStore
  answerQuestion: ReturnType<typeof createAnswerer>
}

const allowedOrigins = () =>
  (process.env.PREPPED_CHAT_ORIGINS || "https://exams.koeni.dev")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)

function cors(req: express.Request, res: express.Response, next: express.NextFunction) {
  const origin = req.get("origin")
  res.setHeader("Vary", "Origin")
  if (origin && allowedOrigins().includes(origin)) {
    res.setHeader("Access-Control-Allow-Origin", origin)
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
    res.setHeader("Access-Control-Allow-Headers", "Authorization, Content-Type")
    res.setHeader("Access-Control-Expose-Headers", "Retry-After")
    res.setHeader("Access-Control-Max-Age", "600")
  }
  if (req.method === "OPTIONS") return res.sendStatus(204)
  next()
}

function bearer(req: express.Request): string | null {
  const m = /^Bearer\s+(\S+)$/i.exec(req.get("authorization") ?? "")
  return m ? m[1] : null
}

/** Verified claims or an error response already sent. */
function authenticate(req: express.Request, res: express.Response): PartnerClaims | null {
  const secret = getPartnerSecret()
  if (!secret) {
    sendError(res, 503, { error: "paused", message: "The chat isn't available right now." })
    return null
  }
  const token = bearer(req)
  const result = token ? verifyPartnerToken(token, secret) : null
  if (!result || !result.ok) {
    sendError(res, 401, { error: "invalid_token", message: "Invalid or expired token." })
    return null
  }
  return result.claims
}

const sha256 = (s: string) => crypto.createHash("sha256").update(s).digest("hex")

export function registerPreppedChatRoutes(app: express.Express, deps: Deps) {
  const { pool, store, answerQuestion } = deps
  const json = express.json({ limit: "16kb" })

  /** Modules of the chat index that are mapped to a Prepped class. */
  const mappedClasses = () => getPreppedClassModules().filter((c) => store.hasModule(c.moduleSlug))
  const isAvailable = async () => {
    try {
      return (
        Boolean(getPartnerSecret()) &&
        store.isReady() &&
        isGeminiConfigured() &&
        !(await isPreppedPaused(pool))
      )
    } catch {
      return false // fail closed
    }
  }

  app.use("/api/prepped", cors)

  let modulesCache: { t: number; body: unknown } | null = null
  app.get(
    "/api/prepped/modules",
    safe(async (_req, res) => {
      if (!modulesCache || Date.now() - modulesCache.t > 15_000) {
        const available = await isAvailable()
        modulesCache = {
          t: Date.now(),
          body: {
            available,
            classes: available
              ? mappedClasses().map(({ classSlug, moduleSlug, title }) => ({
                  classSlug,
                  moduleSlug,
                  title,
                }))
              : [],
          },
        }
      }
      res.setHeader("Cache-Control", "public, max-age=300")
      res.json(modulesCache.body)
    }),
  )

  app.get(
    "/api/prepped/status",
    safe(async (req, res) => {
      const claims = authenticate(req, res)
      if (!claims) return
      const limit = preppedLimits.tierDaily[claims.tier]
      const [available, remaining, resetAt] = await Promise.all([
        isAvailable(),
        getRemaining(pool, `prepped:${claims.sub}`, limit),
        getResetAt(pool),
      ])
      res.setHeader("Cache-Control", "private, no-store")
      res.json({
        available: available && mappedClasses().some((c) => c.classSlug === claims.cls),
        tier: claims.tier,
        limit,
        remainingToday: remaining,
        resetAt,
      })
    }),
  )

  const requireJson: express.RequestHandler = (req, res, next) =>
    req.is("application/json")
      ? next()
      : sendError(res, 400, { error: "bad_request", message: "Expected JSON." })
  const jsonErrors: express.ErrorRequestHandler = (err, _req, res, next) => {
    if (res.headersSent) return next(err)
    const tooBig = err?.type === "entity.too.large"
    sendError(res, tooBig ? 413 : 400, {
      error: "bad_request",
      message: tooBig ? "Request too large." : "Invalid JSON.",
    })
  }

  app.post(
    "/api/prepped/chat",
    requireJson,
    json,
    jsonErrors,
    safe(async (req, res) => {
      const bad = (message: string, status = 400, tier = "unknown") => {
        recordRejection(pool, "prepped", status === 404 ? "not_found" : "bad_request", tier)
        return sendError(res, status, { error: "bad_request", message } as ChatErrorResponse)
      }
      if (!preppedLimits.enabled || (await isPreppedPaused(pool).catch(() => true))) {
        recordRejection(pool, "prepped", "paused", "unknown")
        return sendError(res, 503, {
          error: "paused",
          message: "The chat isn't available right now.",
        })
      }
      const claims = authenticate(req, res)
      if (!claims) {
        recordRejection(pool, "prepped", "invalid_token", "unknown")
        return
      }

      // ---- Validate input BEFORE touching any limit or the API ----
      const body = (req.body ?? {}) as Partial<PreppedChatRequest>
      const question = typeof body.question === "string" ? body.question.trim() : ""
      if (!question || question.length > limitsConfig.maxQuestionChars) {
        return bad(`Questions must be 1–${limitsConfig.maxQuestionChars} characters.`, 400, claims.tier)
      }
      const history = sanitizeHistory(
        body.history,
        limitsConfig.maxHistoryTurns,
        limitsConfig.maxHistoryChars,
      )
      const chosen = body.chosenAnswer
      if (chosen !== undefined && (typeof chosen !== "string" || !/^[a-f]$/.test(chosen)))
        return bad("Invalid chosenAnswer.", 400, claims.tier)
      if (chosen !== undefined && !claims.qid)
        return bad("chosenAnswer needs a question thread.", 400, claims.tier)

      const optionOrder = body.optionOrder
      if (
        optionOrder !== undefined &&
        (!claims.qid || !Array.isArray(optionOrder) || optionOrder.length > 10)
      ) {
        return bad("Invalid optionOrder.", 400, claims.tier)
      }

      const mapping = mappedClasses().find((c) => c.classSlug === claims.cls)
      if (!mapping) return bad("No notes for this class", 404, claims.tier)
      if (!store.isReady() || !isGeminiConfigured()) {
        return sendError(res, 503, {
          error: "paused",
          message: "The chat isn't available right now.",
        })
      }

      let pq: PreppedQuestion | undefined
      if (claims.qid) {
        try {
          pq = await getQuestionContext(claims.qid, claims.cls)
        } catch (err) {
          if (err instanceof QuestionContextError) {
            if (err.kind === "not_found" || err.kind === "wrong_class")
              return bad("Question not found.", err.kind === "not_found" ? 404 : 400)
            console.error("[Chat] prepped question context:", err.message)
          }
          return sendError(res, 502, {
            error: "upstream",
            message: "Couldn't load the question, please try again.",
          })
        }
        if (chosen !== undefined && !(chosen in pq.options && pq.options[chosen]?.trim()))
          return bad("Invalid chosenAnswer.")
        if (optionOrder !== undefined && !isValidOptionOrder(optionOrder, pq))
          return bad("Invalid optionOrder.")
      }

      const images = pq ? await fetchQuestionImages(pq) : []
      const limit = preppedLimits.tierDaily[claims.tier]
      const scopeTitle =
        store.getModules().find((m) => m.slug === mapping.moduleSlug)?.title ?? mapping.title

      await answerQuestion(res, {
        source: "prepped",
        mode: pq ? "explain" : "chat",
        tier: claims.tier,
        principal: `prepped:${claims.sub}`,
        dailyLimit: limit,
        exempt: false,
        classSlug: claims.cls,
        module: mapping.moduleSlug,
        questionId: claims.qid ?? null,
        turn: Math.floor(history.length / 2),
        chosenCorrect: pq && chosen ? chosen === pq.correctAnswer : null,
        searchQuery: pq ? buildExplainSearchQuery(pq, chosen, question) : question,
        scope: mapping.moduleSlug,
        searchLimit: pq ? 6 : 8,
        history,
        buildSystem: () =>
          buildSystemPrompt(scopeTitle, {
            surface: "prepped",
            hasQuestion: Boolean(pq),
            today: berlinToday(),
          }),
        buildUserText: (chunks) =>
          buildUserTurn(
            question,
            chunks,
            pq ? buildQuestionBlock(pq, chosen, stripImages, optionOrder) : undefined,
          ),
        images,
        distinctId: sha256(claims.sub),
        phProps: {
          tier: claims.tier,
          class: claims.cls,
          has_question: Boolean(pq),
          images: images.length,
        },
      })
    }),
  )

  app.post(
    "/api/prepped/feedback",
    requireJson,
    json,
    jsonErrors,
    safe(async (req, res) => {
      const claims = authenticate(req, res)
      if (!claims) return
      const principal = `prepped:${claims.sub}`
      if (!feedbackAllowed(principal)) {
        return sendError(res, 429, {
          error: "rate_limit",
          message: "Too many feedback submissions, please try again later.",
        })
      }
      const v = validateFeedback(req.body)
      if (!v.ok) {
        return sendError(res, 400, { error: "bad_request", message: v.message })
      }
      const saved = await upsertFeedback(pool, principal, v.value)
      if (!saved) {
        return sendError(res, 404, { error: "bad_request", message: "Answer not found." })
      }
      res.json({ ok: true })
    }),
  )

  app.get(
    "/api/prepped/admin/stats",
    safe(async (req, res) => {
      const secret = getPartnerSecret()
      const token = bearer(req)
      if (!secret || !token) return res.sendStatus(401)
      const a = Buffer.from(token)
      const b = Buffer.from(secret)
      if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return res.sendStatus(401)

      const range = (typeof req.query.range === "string" ? req.query.range : "month") as StatsRange
      const source = (typeof req.query.source === "string" ? req.query.source : "all") as StatsSource
      const data = await getChatStats(pool, { range, source })
      res.setHeader("Cache-Control", "private, no-store")
      res.json(data)
    }),
  )
}
