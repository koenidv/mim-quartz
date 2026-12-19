/**
 * Shared contract for the "Ask Flo" chat and the private MCP server.
 *
 * Used by:
 *  - quartz/plugins/emitters/chatIndex.ts   (writes ChatIndexFile at build time)
 *  - auth-system/chat/*                     (server: retrieval, limits, routes)
 *  - auth-system/mcp.ts                     (MCP tools, via NotesStore)
 *  - quartz/components/scripts/notesChat.inline.ts (client: API + SSE types)
 *
 * Keep this file dependency-free (types only) so it can be imported from both
 * the Quartz build/client bundle and the auth server.
 */

// ---------------------------------------------------------------------------
// Build artifact: public/chat-index.json (outside the served public/out dir)
// ---------------------------------------------------------------------------

export const CHAT_INDEX_VERSION = 1

/** Module = first slug segment, e.g. "Cost-Accounting". Root-level notes use GENERAL_MODULE. */
export const GENERAL_MODULE = "general"

export interface ChatModule {
  /** First slug segment, e.g. "Cost-Accounting" (or GENERAL_MODULE). */
  slug: string
  /** Human title, e.g. "Cost Accounting" (folder name / module note title). */
  title: string
  noteCount: number
  /** Up to 3 short starter questions derived from the module's H2 headings. */
  suggestions: string[]
}

export interface ChatNote {
  /** Full Quartz slug without leading slash, e.g. "Cost-Accounting/Activity-Based-Costing". */
  slug: string
  title: string
  module: string
  /** Markdown-ish plain text of the whole note (used by MCP get_note). */
  text: string
}

export interface ChatChunk {
  /** Stable id: `${slug}#${index}` */
  id: string
  /** sha256 hex of `text` — used as the embedding cache key. */
  hash: string
  slug: string
  title: string
  module: string
  /** Heading path for citations, e.g. "Activity-Based Costing › Cost Drivers". Empty if none. */
  heading: string
  /** Heading anchor id (as rendered by Quartz/rehype-slug) of the deepest heading, or "" */
  anchor: string
  /** Chunk text, roughly 600–900 tokens (≈ 2,400–3,600 chars), small overlap. */
  text: string
}

export interface ChatIndexFile {
  version: typeof CHAT_INDEX_VERSION
  builtAt: string
  modules: ChatModule[]
  notes: ChatNote[]
  chunks: ChatChunk[]
}

// ---------------------------------------------------------------------------
// Retrieval interface (implemented in auth-system/chat/retrieval.ts)
// ---------------------------------------------------------------------------

export interface SearchHit {
  chunk: ChatChunk
  score: number
}

export interface SearchOptions {
  /** Restrict to a module slug; omit / "all" for the whole site. */
  module?: string
  /** Chunks from this note get a small boost. */
  currentSlug?: string
  limit?: number
}

/**
 * Read-only view over the chat index. The MCP server only uses this interface,
 * and keywordSearch never calls Gemini (so a leaked MCP token cannot spend money).
 */
export interface NotesStore {
  getModules(): ChatModule[]
  getNote(slug: string): ChatNote | undefined
  hasModule(slug: string): boolean
  hasNote(slug: string): boolean
  /** BM25-style keyword search over chunks. Pure CPU, no network. */
  keywordSearch(query: string, opts?: SearchOptions): SearchHit[]
}

// ---------------------------------------------------------------------------
// HTTP API (all routes require an approved/admin session)
// ---------------------------------------------------------------------------

/** "all" or a ChatModule.slug */
export type ChatScope = string

/** A Prepped class matched to a notes module (synced from the Prepped API). */
export interface PreppedModule {
  /** Class page on Prepped, with utm params. */
  url: string
  /** Prepped class name, e.g. "Strategic & International Management". */
  className: string
  /** ISO date (YYYY-MM-DD) of the exam, or null. May be in the past → don't show a countdown. */
  examDate: string | null
  /** Number of mock exams on Prepped for this class. */
  examCount: number
  /** How many of them are free to try. */
  freeCount: number
}

export interface PreppedInfo {
  /** User owns the All Access Pass → show soft "Open in Prepped" instead of a pitch. */
  hasAllAccessPass: boolean
  /** Personal promo code (from the access-granted campaign), if any. */
  promoCode: string | null
  /** Generic Prepped URL (with utm params) — used for the limit-reached CTA. */
  homeUrl: string
  /** moduleSlug → Prepped class. Unmapped modules show no module CTA. */
  modules: Record<string, PreppedModule>
}

/** GET /api/chat/status */
export interface ChatStatusResponse {
  enabled: boolean
  /** Admin pressed "pause" or CHAT_ENABLED=false. */
  paused: boolean
  limit: number
  remainingToday: number
  /** ISO timestamp of the next daily reset (midnight Europe/Berlin). */
  resetAt: string
  isAdmin: boolean
  modules: ChatModule[]
  prepped: PreppedInfo
  /** True if the user already left feature feedback today. */
  feedbackGivenToday: boolean
}

export interface ChatHistoryTurn {
  role: "user" | "model"
  text: string
}

/** POST /api/chat  (Content-Type: application/json, same-origin only) → text/event-stream */
export interface ChatRequest {
  question: string
  scope: ChatScope
  /** Slug of the page the user is on (without leading slash), optional. */
  currentSlug?: string
  /** Previous turns, oldest first. Server keeps at most 4 turns / 4,000 chars. */
  history?: ChatHistoryTurn[]
}

/** A retrieved excerpt. The model cites these inline as "[n]". */
export interface ChatSource {
  n: number
  slug: string
  title: string
  heading: string
  anchor: string
}

export type ChatErrorCode =
  | "unauthenticated"
  | "forbidden"
  | "paused"
  | "daily_limit"
  | "rate_limit"
  | "busy"
  | "global_limit"
  | "bad_request"
  | "upstream"
  | "invalid_token"

export interface ChatAnswerMetrics {
  latencyMs: number
  ttftMs: number | null
  inputTokens: number
  outputTokens: number
  nSources: number
  nImages: number
  turn: number
}

/**
 * Server-sent events on POST /api/chat. Each SSE message is `data: <json>\n\n`.
 * Order: sources → delta* → done   (or error at any point, which ends the stream)
 */
export type ChatStreamEvent =
  | { type: "sources"; items: ChatSource[] }
  | { type: "delta"; text: string }
  | { type: "done"; remaining: number; truncated: boolean; answerId?: string; metrics?: ChatAnswerMetrics }
  | { type: "error"; code: ChatErrorCode; message: string; remaining?: number; resetAt?: string; answerId?: string }

/**
 * Non-2xx JSON error body for pre-stream rejections (401/403/400/429/503).
 * Same codes as the SSE error event.
 */
export interface ChatErrorResponse {
  error: ChatErrorCode
  message: string
  remaining?: number
  resetAt?: string
  /** Seconds until the request can be retried (rate_limit / busy). Also sent as Retry-After header. */
  retryAfterSec?: number
  /**
   * Only on 403 "forbidden" for a logged-in user without access: whether they already
   * requested access (→ "pending" state) or not (→ "Request access" button, POST /request-access).
   */
  accessRequested?: boolean
}

/** Where the "Sign in" button sends logged-out users (returns to the current page via Referer). */
export const CHAT_LOGIN_URL = "/auth/google"
/** Form endpoint (application/x-www-form-urlencoded POST, same-origin) that requests access. */
export const CHAT_REQUEST_ACCESS_URL = "/request-access"

/** POST /api/chat/feedback — feedback about the FEATURE, never about messages. */
export interface ChatFeedbackRequest {
  /** 1–5 */
  rating: number
  /** ≤ 1,000 chars */
  comment?: string
  scope?: ChatScope
}

export type PreppedTouchpoint = "after_answer" | "limit_reached" | "empty_state" | "in_answer"

/** POST /api/chat/cta — counts Prepped CTA impressions/clicks (no message content). */
export interface ChatCtaEvent {
  touchpoint: PreppedTouchpoint
  module: string
  event: "shown" | "clicked"
}

// ---------------------------------------------------------------------------
// Ask Flo in Prepped (exams.koeni.dev). Bearer-token API, see partner-token.ts
// ---------------------------------------------------------------------------
export type PreppedTier = "free" | "class" | "all"

/** An exam question attached to a Prepped chat thread (fetched from Prepped's get-question). */
export interface PreppedQuestion {
  id: string
  question: string
  options: Record<string, string>
  correctAnswer: string
  explanation: string | null
  model: { title: string | null; content: string } | null
  classSlug: string
}

/** POST /api/prepped/chat */
export interface PreppedChatRequest {
  question: string
  history?: ChatHistoryTurn[]
  /** Only with a token that carries `qid`; one of the question's option keys. */
  chosenAnswer?: string
  /** Original option keys in the order Prepped displays them (labelled A, B, C…); a permutation of the non-empty keys. */
  optionOrder?: string[]
}
