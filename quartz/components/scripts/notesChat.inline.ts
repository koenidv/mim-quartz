import { Marked } from "marked"
import DOMPurify from "dompurify"
import type {
  ChatCtaEvent,
  ChatErrorCode,
  ChatErrorResponse,
  ChatFeedbackRequest,
  ChatHistoryTurn,
  ChatModule,
  ChatRequest,
  ChatSource,
  ChatStatusResponse,
  PreppedModule,
  PreppedTouchpoint,
} from "../../../auth-system/chat/types"
import { CHAT_LOGIN_URL, CHAT_REQUEST_ACCESS_URL } from "../../../auth-system/chat/types"

import {
  parseSSEChunk,
  extractMath,
  cleanCitationTags,
  CITATION_RE,
  citedNumbers,
  MATH_OPEN,
  MATH_CLOSE,
  daysUntilExam,
  withUtmContent,
  shortClassName,
  preparePreppedSlot,
  hasPreppedToken,
  extractPreppedModule,
  stripPreppedToken,
  PREPPED_SLOT,
} from "./notesChatLib"

/* ------------------------------------------------------------------ */
/* Copy — every user-facing string lives here                          */
/* ------------------------------------------------------------------ */

const COPY = {
  name: "Ask Flo",
  tagline: "Ask anything about my notes.",
  launcher: "Ask Flo",
  launcherAria: "Ask Flo — ask anything about my notes",
  placeholder: "Ask anything about my notes…",
  placeholderPaused: "Ask Flo is taking a break",
  placeholderLimited: "You're out of questions for today",
  disclaimer: "Answers come from Flo's notes and can be wrong.",
  feedbackLink: "How's Ask Flo?",
  newChat: "New chat",
  close: "Close Ask Flo",
  send: "Send",
  stop: "Stop",
  scopeAria: "Search scope",
  scopeModule: "This module",
  scopeAll: "All notes",
  answerBy: "Flo's notes",
  thinking: "Reading the notes",
  sources: "Sources",
  copyAnswer: "Copy answer",
  copied: "Copied",
  stopped: "Stopped.",
  truncated: "Shortened — open the linked notes for the full text.",
  quota: (left: number, limit: number) =>
    `${left} of ${limit} question${limit === 1 ? "" : "s"} left today`,

  emptyKickerModule: "This module",
  emptyKickerAll: "All notes",
  emptyTitleAll: "What do you want to know?",
  emptyLineModule: "Ask anything about this module.",
  emptyLineAll: "Ask anything across all my notes.",
  examChip: "What's likely on the exam?",

  limitTitle: "That's it for today",
  limitText: (limit: number | string, when: string) =>
    `You've used all ${limit} questions for today.${when ? ` New ones arrive at ${when}.` : ""}`,
  pausedTitle: "Ask Flo is taking a break",
  pausedText: "It's paused for now. The notes themselves are all still here — try again a bit later.",

  lockedTitle: "Sign in to ask",
  lockedTitleRequest: "Get access to ask",
  lockedText: "Answers come straight from my notes, with links to the exact sections.",
  lockedTextRequest: "Answers come straight from my notes, with links to the exact sections. Request access once — it takes a click.",
  lockedExamples: ["Explain the WACC", "What is a declaration of intent?", "How does activity-based costing work?"],
  signIn: "Sign in with Google to ask",
  lockedFine: "Free for students with access to the notes.",
  requestAccess: "Request access",
  requesting: "Requesting…",
  pendingTitle: "Your access request is being reviewed",
  pendingText: "You'll get an email as soon as it's approved.",
  unavailableTitle: "Ask Flo can't be reached right now",
  unavailableText: "Please try again in a moment.",
  retry: "Try again",

  feedbackTitleInline: "How's Ask Flo so far?",
  feedbackTitle: "How's Ask Flo?",
  feedbackSub: "Feedback about the feature — your conversations aren't saved.",
  feedbackPlaceholder: "Anything I should improve? (optional)",
  feedbackSend: "Send feedback",
  feedbackThanks: "Thank you!",
  feedbackThanksSub: "Your feedback helps make Ask Flo better.",
  ratings: ["Poor", "Meh", "Okay", "Good", "Great"],

  toastFeedbackFail: "Couldn't send feedback — please try again",
  toastRequestFail: "Couldn't send the request — please try again",
  toastRate: "You're asking quickly — please try again in a few seconds",
  toastBusy: "Flo is still answering — please wait a moment",
  toastGlobal: "Ask Flo is resting for today — back tomorrow",
  toastSession: "Your session has expired — please reload the page",
  toastBadRequest: "That question couldn't be sent",
  errorAnswer: "Something went wrong, please try again.",

  // ---- Prepped ----
  prepped: {
    brand: "Prepped",
    kickerPitch: "Exam practice",
    kickerPass: "All Access Pass",
    countdown: (days: number, cls: string) =>
      days === 0 ? `Your ${cls} exam is today` : days === 1 ? `Your ${cls} exam is tomorrow` : `${days} days until your ${cls} exam`,
    countdownShort: (days: number, cls: string) =>
      days === 0 ? `${cls} exam today` : days === 1 ? `${cls} exam tomorrow` : `${cls} exam in ${days} days`,
    daysBadge: (days: number) => (days === 0 ? "Today" : days === 1 ? "Tomorrow" : `${days} days left`),
    titleNoDate: (cls: string) => `Ready to test yourself on ${cls}?`,
    titlePass: (cls: string) => `Put ${cls} into practice`,
    titleLimit: "Out of questions? Keep the momentum.",
    sub: "Mock exams built from real past papers, so the exam holds no surprises.",
    subPass: "Your All Access Pass includes every mock exam for this class.",
    statExams: (n: number) => (n === 1 ? "mock exam" : "mock exams"),
    statFree: "free to try",
    statClasses: (n: number) => (n === 1 ? "TUM class" : "TUM classes"),
    cta: (cls: string) => `Practice ${cls} exams →`,
    ctaPass: (cls: string) => `Open ${cls} in Prepped →`,
    ctaGeneric: "Browse mock exams →",
    ctaGenericPass: "Open Prepped →",
    genericTitle: "Practice with real-style mock exams",
    codeLabel: "Your code",
    copyCode: "Copy code",
    compactExams: (n: number) => `${n} mock exams`,
    compactFree: (n: number) => `${n} free to try`,
    compactTitleNoDate: (cls: string) => `Test yourself on ${cls}`,
    compactCta: "Practice →",
    compactCtaPass: "Open →",
    dismiss: "Dismiss",
  },
}

/* ------------------------------------------------------------------ */
/* Everything below needs a browser                                    */
/* ------------------------------------------------------------------ */

const KATEX_VERSION = "0.16.11"
const KATEX_JS = `https://cdn.jsdelivr.net/npm/katex@${KATEX_VERSION}/dist/katex.min.js`
const MAX_TURNS = 20
const MAX_CHARS = 1000
const STATUS_TTL = 5 * 60 * 1000
const URGENT_DAYS = 14
/** Viewport width from which the open chat docks as a second column instead of overlaying. */
const DOCK_MQ = "(min-width: 1440px)" // keep in sync with $dock-min in notesChat.scss + NotesChat.tsx
const MOBILE_MQ = "(max-width: 800px)"
const DOCK_CLASS = "askflo-docked"
/** Disables every chat transition for a frame (restored dock after reload, mode switches). */
const NO_ANIM_CLASS = "askflo-no-anim"
/** On <html> while the feature is paused/disabled: hides the launcher, banner and (closed) panel. */
const OFF_CLASS = "askflo-off"
/** Content glide + panel slide (keep in sync with $af-glide in notesChat.scss). */
const GLIDE_MS = 260
/** Sidebar fade before docking / after undocking. */
const FADE_MS = 150

interface Turn {
  role: "user" | "model"
  text: string
  sources?: ChatSource[]
  truncated?: boolean
  stopped?: boolean
}
interface Conv {
  turns: Turn[]
  answers: number
  card: { idx: number; dismissed: boolean } | null
}

const ICONS = {
  spark: `<svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true"><path fill="currentColor" d="M12 2c.5 4.8 2.2 6.5 7 7-4.8.5-6.5 2.2-7 7-.5-4.8-2.2-6.5-7-7 4.8-.5 6.5-2.2 7-7z"/><circle cx="19" cy="18" r="2.2" fill="currentColor"/></svg>`,
  close: `<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18" stroke="currentColor" stroke-width="2" stroke-linecap="round" fill="none"/></svg>`,
  fresh: `<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><path d="M4 20h4L19 9a2.1 2.1 0 0 0-3-3L5 17v3zM14 7l3 3" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" fill="none"/></svg>`,
  send: `<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><path d="M12 19V5M5 12l7-7 7 7" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" fill="none"/></svg>`,
  stop: `<svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true"><rect x="6" y="6" width="12" height="12" rx="2" fill="currentColor"/></svg>`,
  copy: `<svg viewBox="0 0 24 24" width="15" height="15" aria-hidden="true"><rect x="9" y="9" width="11" height="11" rx="2" stroke="currentColor" stroke-width="1.8" fill="none"/><path d="M5 15V6a2 2 0 0 1 2-2h8" stroke="currentColor" stroke-width="1.8" fill="none" stroke-linecap="round"/></svg>`,
  check: `<svg viewBox="0 0 24 24" width="15" height="15" aria-hidden="true"><path d="M5 12.5l4.5 4.5L19 7" stroke="currentColor" stroke-width="2.2" fill="none" stroke-linecap="round" stroke-linejoin="round"/></svg>`,
  clock: `<svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true"><circle cx="12" cy="13" r="8" stroke="currentColor" stroke-width="2" fill="none"/><path d="M12 9v4l2.5 2M9.5 2.5h5" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" fill="none"/></svg>`,
}

function face(score: number): string {
  // 1..5 → mouth curvature from frown to big smile
  const curve = [-7, -3.5, 0, 3.5, 7][score - 1]
  return `<svg viewBox="0 0 32 32" width="30" height="30" aria-hidden="true"><circle cx="16" cy="16" r="13" fill="none" stroke="currentColor" stroke-width="2"/><circle cx="11.5" cy="13" r="1.5" fill="currentColor"/><circle cx="20.5" cy="13" r="1.5" fill="currentColor"/><path d="M10 ${
    score <= 2 ? 23 : 20
  } Q16 ${(score <= 2 ? 23 : 20) + curve} 22 ${
    score <= 2 ? 23 : 20
  }" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>`
}

/* ---------- storage ---------- */
function ssGet(key: string): string | null {
  try {
    return sessionStorage.getItem(key)
  } catch {
    return null
  }
}
function ssSet(key: string, value: string) {
  try {
    sessionStorage.setItem(key, value)
  } catch {}
}
function lsGet(key: string): string | null {
  try {
    return localStorage.getItem(key)
  } catch {
    return null
  }
}
function lsSet(key: string, value: string) {
  try {
    localStorage.setItem(key, value)
  } catch {}
}

/* ---------- state ---------- */
type Mode = "dock" | "overlay" | "sheet"

let status: ChatStatusResponse | null = null
let root: HTMLElement | null = null
let currentModule: string | null = null
let currentSlug = ""
let scopeChoice: "module" | "all" = "all"
let isOpen = false
let streaming = false
let abortCtrl: AbortController | null = null
let pendingSync = false
let pendingPreserveAll = false
let chatNavPending = false
let pendingPrefill: string | null = null
let booted = false
let lastFocus: HTMLElement | null = null
let nudgeVisible = false
const convs = new Map<string, Conv>()
const ctaSeen = new Set<string>()
const refs = {} as Record<string, HTMLElement>
let toastTimer: number | undefined

const scopeKey = () => (scopeChoice === "module" && currentModule ? currentModule : "all")
const moduleInfo = (slug: string | null): ChatModule | undefined =>
  status?.modules.find((m) => m.slug === slug)
const isLimited = () => !!status && !status.isAdmin && status.remainingToday <= 0
const preppedFor = (slug: string | null): PreppedModule | undefined =>
  slug && slug !== "all" ? status?.prepped?.modules?.[slug] : undefined

function loadConv(scope: string): Conv {
  let c = convs.get(scope)
  if (c) return c
  c = { turns: [], answers: 0, card: null }
  const raw = ssGet(`nc:conv:${scope}`)
  if (raw) {
    try {
      const p = JSON.parse(raw)
      if (p && Array.isArray(p.turns)) c = { turns: p.turns, answers: p.answers ?? 0, card: p.card ?? null }
    } catch {}
  }
  convs.set(scope, c)
  return c
}
function saveConv(scope: string) {
  const c = convs.get(scope)
  if (!c) return
  if (c.turns.length > MAX_TURNS) {
    const drop = c.turns.length - MAX_TURNS
    c.turns = c.turns.slice(drop)
    if (c.card) c.card.idx -= drop
    if (c.card && c.card.idx < 0) c.card = null
  }
  ssSet(`nc:conv:${scope}`, JSON.stringify(c))
}

function cacheStatus() {
  if (status) ssSet("nc:status", JSON.stringify({ t: Date.now(), data: status }))
}

type StatusResult =
  | { kind: "ok"; data: ChatStatusResponse }
  | { kind: "signin" }
  | { kind: "forbidden"; accessRequested: boolean }
  | { kind: "error" }

type LockState = "signin" | "pending" | "request" | "unavailable"
let lockState: LockState | null = null

async function loadStatus(): Promise<StatusResult> {
  // Only successful (200) results are cached; 401/403 never are.
  const raw = ssGet("nc:status")
  if (raw) {
    try {
      const p = JSON.parse(raw)
      // A cached paused/disabled status is stale here: bootStatus only runs once the public
      // availability check said the chat is on.
      const stale = !p.data || p.data.paused || !p.data.enabled
      if (!stale && Date.now() - p.t < STATUS_TTL) return { kind: "ok", data: p.data }
    } catch {}
  }
  try {
    const res = await fetch("/api/chat/status", { credentials: "same-origin" })
    if (res.status === 401) return { kind: "signin" }
    if (res.status === 403) {
      let requested = false
      try {
        requested = !!((await res.json()) as ChatErrorResponse).accessRequested
      } catch {}
      return { kind: "forbidden", accessRequested: requested }
    }
    if (!res.ok) return { kind: "error" }
    const data = (await res.json()) as ChatStatusResponse
    ssSet("nc:status", JSON.stringify({ t: Date.now(), data }))
    return { kind: "ok", data }
  } catch {
    return { kind: "error" }
  }
}

/* ---------- small DOM utils ---------- */
function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  cls?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag)
  if (cls) e.className = cls
  if (text !== undefined) e.textContent = text
  return e
}
/** Icon buttons: `svg` is always one of the static ICONS strings above, never data. */
function iconBtn(cls: string, label: string, svg: string): HTMLButtonElement {
  const b = el("button", cls)
  b.type = "button"
  b.setAttribute("aria-label", label)
  b.title = label
  b.innerHTML = svg
  return b
}
function externalLink(cls: string, text: string, href: string): HTMLAnchorElement {
  const a = el("a", cls, text)
  a.href = href
  a.target = "_blank"
  a.rel = "noopener"
  a.dataset.routerIgnore = ""
  return a
}
async function copyWithFeedback(btn: HTMLButtonElement, text: string) {
  try {
    await navigator.clipboard.writeText(text)
    btn.innerHTML = ICONS.check
    btn.classList.add("is-done")
    setTimeout(() => {
      btn.innerHTML = ICONS.copy
      btn.classList.remove("is-done")
    }, 1400)
  } catch {}
}
const reducedMotion = () => window.matchMedia("(prefers-reduced-motion: reduce)").matches
const isMobile = () => window.matchMedia(MOBILE_MQ).matches
const layoutMode = (): Mode => (isMobile() ? "sheet" : window.matchMedia(DOCK_MQ).matches ? "dock" : "overlay")

/* ---------- analytics / CTA ---------- */
type Touchpoint = PreppedTouchpoint
const SERVER_TOUCHPOINTS: ReadonlyArray<Touchpoint> = ["after_answer", "limit_reached", "empty_state", "in_answer"]

function trackCta(touchpoint: Touchpoint, module: string, event: "shown" | "clicked") {
  const key = `${touchpoint}:${module}`
  if (event === "shown") {
    if (ctaSeen.has(key)) return
    ctaSeen.add(key)
  }
  // The server only counts these touchpoints and only for approved users (= status loaded).
  if (status && SERVER_TOUCHPOINTS.includes(touchpoint)) {
    const body: ChatCtaEvent = { touchpoint, module, event }
    try {
      fetch("/api/chat/cta", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
        keepalive: true,
      }).catch(() => {})
    } catch {}
  }
  try {
    ;(window as any).posthog?.capture(`prepped_cta_${event}`, { touchpoint, module })
  } catch {}
}

/* ---------- markdown / math / citations ---------- */
const md = new Marked({ gfm: true, breaks: false })
md.use({
  renderer: {
    // never pass raw HTML through; show it as text
    html({ text }: { text: string }) {
      return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    },
    image({ text }: { text: string }) {
      return text
    },
  },
})

let purifyReady = false
function setupPurify() {
  if (purifyReady) return
  purifyReady = true
  DOMPurify.addHook("afterSanitizeAttributes", (node) => {
    if (node.nodeName !== "A") return
    const href = node.getAttribute("href")
    if (!href) return
    try {
      const u = new URL(href, location.href)
      if (u.origin === location.origin) {
        node.setAttribute("href", u.pathname + u.search + u.hash)
        node.removeAttribute("target")
      } else if (u.protocol === "https:") {
        node.setAttribute("target", "_blank")
        node.setAttribute("rel", "noopener noreferrer")
      } else {
        node.removeAttribute("href")
      }
    } catch {
      node.removeAttribute("href")
    }
  })
}

const katexWaiters: Array<() => void> = []
let katexState: "idle" | "loading" | "ready" | "failed" = "idle"
function ensureKatex(then: () => void) {
  const w = window as any
  if (w.katex) katexState = "ready"
  if (katexState === "ready") return then()
  if (katexState === "failed") return
  if (katexState === "loading") {
    katexWaiters.push(then)
    return
  }
  katexState = "loading"
  const s = document.createElement("script")
  s.src = KATEX_JS
  // Subresource integrity: a tampered CDN copy won't execute.
  s.integrity = "sha384-7zkQWkzuo3B5mTepMUcHkMB5jZaolc2xDwL6VFqjFALcbeS9Ggm/Yr2r3Dy4lfFg"
  s.crossOrigin = "anonymous"
  s.async = true
  s.onload = () => {
    katexState = w.katex ? "ready" : "failed"
    if (katexState === "ready") {
      then()
      katexWaiters.splice(0).forEach((fn) => fn())
    }
  }
  s.onerror = () => {
    katexState = "failed"
  }
  document.head.appendChild(s)
}

function renderMathSpan(span: HTMLElement) {
  const tex = span.dataset.tex ?? ""
  const display = span.dataset.display === "1"
  const katex = (window as any).katex
  if (katex && katexState === "ready") {
    try {
      katex.render(tex, span, { displayMode: display, throwOnError: false, output: "html" })
      span.classList.add("nc-math-done")
      return
    } catch {}
  }
  span.textContent = ""
  const code = el("code", undefined, span.dataset.raw ?? tex)
  span.appendChild(code)
}

function decorate(container: HTMLElement, sources: Map<number, ChatSource>, math: string[]) {
  const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT)
  const nodes: Text[] = []
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    const t = n as Text
    if (/[]|\[\d/.test(t.nodeValue || "")) nodes.push(t)
  }
  const re = new RegExp(`${MATH_OPEN}(\\d+)${MATH_CLOSE}|${CITATION_RE.source}`, "g")
  let hasMath = false
  for (const node of nodes) {
    const inCode = !!node.parentElement?.closest("code, pre")
    const inLink = !!node.parentElement?.closest("a")
    const value = node.nodeValue || ""
    const frag = document.createDocumentFragment()
    let last = 0
    let changed = false
    for (const m of value.matchAll(re)) {
      const idx = m.index ?? 0
      frag.append(value.slice(last, idx))
      last = idx + m[0].length
      if (m[1] !== undefined) {
        const raw = math[parseInt(m[1], 10)] ?? ""
        changed = true
        if (inCode) {
          frag.append(raw)
        } else {
          const display = raw.startsWith("$$")
          const tex = display ? raw.slice(2, -2) : raw.slice(1, -1)
          const span = el("span", display ? "nc-math nc-math-block" : "nc-math")
          span.dataset.tex = tex.trim()
          span.dataset.display = display ? "1" : "0"
          span.dataset.raw = raw
          renderMathSpan(span)
          hasMath = true
          frag.append(span)
        }
      } else {
        const nums = m[2].split(",").map((s) => parseInt(s.trim(), 10))
        const known = nums.filter((n) => sources.has(n))
        if (inCode || inLink || known.length === 0) {
          frag.append(m[0])
        } else {
          changed = true
          for (const n of known) {
            const s = sources.get(n)!
            const a = el("a", "nc-cite", String(n))
            a.href = `/${s.slug}${s.anchor ? "#" + s.anchor : ""}`
            a.title = s.heading ? `${s.title} › ${s.heading}` : s.title
            a.dataset.noPopover = "true"
            const sup = el("sup", "nc-cite-wrap")
            sup.appendChild(a)
            frag.append(sup)
          }
        }
      }
    }
    if (!changed) continue
    frag.append(value.slice(last))
    node.replaceWith(frag)
  }
  if (hasMath && katexState !== "ready" && katexState !== "failed") {
    ensureKatex(() => {
      container.querySelectorAll<HTMLElement>(".nc-math:not(.nc-math-done)").forEach(renderMathSpan)
    })
  }
}

const PURIFY_CFG = {
  ALLOWED_TAGS: [
    "p", "br", "strong", "em", "del", "code", "pre", "ul", "ol", "li", "blockquote", "a",
    "h1", "h2", "h3", "h4", "h5", "h6", "table", "thead", "tbody", "tr", "th", "td", "hr",
    "sub", "sup", "span",
  ],
  ALLOWED_ATTR: ["href", "title", "start"],
  ALLOW_DATA_ATTR: false,
}

/** In-answer Prepped cards, one per answer element (re-used across streaming repaints). */
const inAnswerCards = new WeakMap<HTMLElement, HTMLElement>()

function resolveCardModule(scope: string, text: string, sources: ChatSource[]): string | null {
  if (scope !== "all") return preppedFor(scope) ? scope : null
  const explicit = extractPreppedModule(text)
  if (explicit && preppedFor(explicit)) return explicit
  if (!hasPreppedToken(text)) return null
  const counts = new Map<string, number>()
  for (const s of sources) {
    const mod = s.slug.split("/")[0]
    if (mod && preppedFor(mod)) counts.set(mod, (counts.get(mod) ?? 0) + 1)
  }
  if (counts.size === 1) return counts.keys().next().value ?? null
  return null
}

function renderAnswer(
  target: HTMLElement,
  text: string,
  sources: ChatSource[],
  opts: { allowCard?: boolean; streaming?: boolean } = {},
) {
  setupPurify()
  const slug = scopeKey()
  const cardModule = opts.allowCard ? resolveCardModule(slug, text, sources) : null
  const withSlot = preparePreppedSlot(cleanCitationTags(text), { allowCard: !!cardModule, streaming: opts.streaming })
  const { text: protectedText, items } = extractMath(withSlot)
  const html = md.parse(protectedText, { async: false }) as string
  const clean = DOMPurify.sanitize(html, PURIFY_CFG) as unknown as string
  target.innerHTML = clean
  decorate(target, new Map(sources.map((s) => [s.n, s])), items)
  // The model placed the practice card here: swap the placeholder paragraph for the visual card.
  const slot = Array.from(target.querySelectorAll("p")).find((p) => p.textContent?.trim() === PREPPED_SLOT)
  if (slot) {
    let card = inAnswerCards.get(target) ?? null
    if (!card && cardModule) {
      card = compactPromo("in_answer", cardModule)
      if (card) inAnswerCards.set(target, card)
    }
    if (card) slot.replaceWith(card)
    else slot.remove()
  }
}

/**
 * The model decides where a practice card helps (the prompt asks it to be generous but not to
 * repeat it in back-to-back answers), so every answer that contains the token gets its card.
 */
function inAnswerCardAllowed(_turn?: Turn): boolean {
  return true
}

function placeCaret(body: HTMLElement) {
  body.querySelector(".nc-caret")?.remove()
  const caret = el("span", "nc-caret")
  caret.setAttribute("aria-hidden", "true")
  let host: HTMLElement = body
  while (true) {
    const last = host.lastElementChild as HTMLElement | null
    if (last && /^(P|LI|UL|OL|BLOCKQUOTE|H[1-6])$/.test(last.tagName)) host = last
    else break
  }
  host.appendChild(caret)
}

/* ---------- UI construction ---------- */
function isMac() {
  return /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent)
}

function buildRoot(): HTMLElement {
  const r = el("div", "nc-root")
  r.setAttribute("data-nc", "")
  // Static skeleton only (no data). All dynamic text is set via textContent below.
  r.innerHTML = `
  <button class="nc-launcher" type="button" aria-haspopup="dialog" aria-expanded="false">
    <span class="nc-spark">${ICONS.spark}</span>
    <span class="nc-launcher-label"></span>
    <kbd class="nc-kbd"></kbd>
  </button>
  <div class="nc-backdrop"></div>
  <section class="nc-panel" role="dialog" aria-modal="true" aria-labelledby="nc-title" inert>
    <div class="nc-handle" aria-hidden="true"><span></span></div>
    <div class="nc-header">
      <div class="nc-title-row">
        <div class="nc-brand">
          <span class="nc-mark">${ICONS.spark}</span>
          <div class="nc-brand-text">
            <h2 id="nc-title" class="nc-title"></h2>
            <p class="nc-tagline"></p>
          </div>
        </div>
        <div class="nc-scope" role="radiogroup" hidden>
          <button type="button" role="radio" data-scope="module"></button>
          <button type="button" role="radio" data-scope="all"></button>
        </div>
        <div class="nc-actions"></div>
      </div>
    </div>
    <div class="nc-scroll"><div class="nc-messages" aria-live="polite" aria-relevant="additions text"></div></div>
    <div class="nc-toast" role="status" aria-live="polite"></div>
    <div class="nc-footer">
      <form class="nc-composer" autocomplete="off">
        <textarea class="nc-input" rows="1" maxlength="${MAX_CHARS}"></textarea>
        <button class="nc-send" type="submit"></button>
      </form>
      <div class="nc-meta">
        <div class="nc-quota"><span class="nc-bar"><i></i></span><span class="nc-quota-text"></span></div>
        <div class="nc-counter" aria-hidden="true"></div>
      </div>
      <p class="nc-fine"><span class="nc-fine-text"></span><button type="button" class="nc-linkbtn nc-fb-link"></button></p>
    </div>
  </section>`
  const q = (s: string) => r.querySelector(s) as HTMLElement
  Object.assign(refs, {
    launcher: q(".nc-launcher"),
    backdrop: q(".nc-backdrop"),
    panel: q(".nc-panel"),
    actions: q(".nc-actions"),
    scope: q(".nc-scope"),
    scroll: q(".nc-scroll"),
    messages: q(".nc-messages"),
    toast: q(".nc-toast"),
    form: q(".nc-composer"),
    input: q(".nc-input"),
    send: q(".nc-send"),
    counter: q(".nc-counter"),
    quota: q(".nc-quota"),
    quotaText: q(".nc-quota-text"),
    bar: q(".nc-bar i"),
    fbLink: q(".nc-fb-link"),
    handle: q(".nc-handle"),
  })
  q(".nc-launcher-label").textContent = COPY.launcher
  q(".nc-kbd").textContent = isMac() ? "⌘J" : "Ctrl J"
  refs.launcher.setAttribute("aria-label", COPY.launcherAria)
  q(".nc-title").textContent = COPY.name
  q(".nc-tagline").textContent = COPY.tagline
  refs.scope.setAttribute("aria-label", COPY.scopeAria)
  q('[data-scope="all"]').textContent = COPY.scopeAll
  q(".nc-fine-text").textContent = COPY.disclaimer
  refs.fbLink.textContent = COPY.feedbackLink
  refs.input.setAttribute("aria-label", COPY.placeholder)

  const fresh = iconBtn("nc-icon-btn nc-new", COPY.newChat, ICONS.fresh)
  const close = iconBtn("nc-icon-btn nc-close", COPY.close, ICONS.close)
  refs.actions.append(fresh, close)

  refs.launcher.addEventListener("click", () => openPanel())
  refs.backdrop.addEventListener("click", () => closePanel())
  close.addEventListener("click", () => closePanel())
  fresh.addEventListener("click", () => newChat())
  refs.scope.addEventListener("click", (e) => {
    const b = (e.target as HTMLElement).closest("button[data-scope]") as HTMLElement | null
    if (!b || streaming) return
    const next = b.dataset.scope === "all" ? "all" : "module"
    if (next === scopeChoice) return
    scopeChoice = next
    renderAll()
  })
  refs.fbLink.addEventListener("click", () => showFeedbackCard())
  refs.form.addEventListener("submit", (e) => {
    e.preventDefault()
    if (streaming) return stopStream()
    submitInput()
  })
  refs.send.addEventListener("click", (e) => {
    if (streaming) {
      e.preventDefault()
      stopStream()
    }
  })
  const input = refs.input as HTMLTextAreaElement
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
      e.preventDefault()
      if (!streaming) submitInput()
    }
  })
  input.addEventListener("input", () => {
    autoGrow()
    updateComposer()
  })
  refs.panel.addEventListener("keydown", trapFocus)
  refs.messages.addEventListener("click", (e) => {
    // Only the mobile sheet covers the page: close it when following a link into the notes.
    // Docked / overlay panels stay open so citations navigate the page next to the chat.
    const a = (e.target as HTMLElement).closest("a") as HTMLAnchorElement | null
    if (a && a.origin === location.origin && layoutMode() === "sheet") closePanel(false)
  })
  setupSheetDrag()
  return r
}

function setupSheetDrag() {
  let startY = 0
  let dy = 0
  let dragging = false
  const panel = refs.panel
  const start = (e: TouchEvent) => {
    if (!isMobile()) return
    dragging = true
    startY = e.touches[0].clientY
    dy = 0
    panel.style.transition = "none"
  }
  const move = (e: TouchEvent) => {
    if (!dragging) return
    dy = Math.max(0, e.touches[0].clientY - startY)
    panel.style.transform = `translateY(${dy}px)`
  }
  const end = () => {
    if (!dragging) return
    dragging = false
    panel.style.transition = ""
    panel.style.transform = ""
    if (dy > 110) closePanel()
  }
  for (const t of [refs.handle, refs.panel.querySelector(".nc-header") as HTMLElement]) {
    t.addEventListener("touchstart", start, { passive: true })
    t.addEventListener("touchmove", move, { passive: true })
    t.addEventListener("touchend", end)
    t.addEventListener("touchcancel", end)
  }
}

function trapFocus(e: KeyboardEvent) {
  // The docked column is a non-modal region: Tab moves freely between page and chat.
  if (e.key !== "Tab" || layoutMode() === "dock") return
  const f = Array.from(
    refs.panel.querySelectorAll<HTMLElement>(
      'a[href], button:not([disabled]), textarea:not([disabled]), input:not([disabled]), [tabindex]:not([tabindex="-1"])',
    ),
  ).filter((x) => x.offsetParent !== null)
  if (!f.length) return
  const first = f[0]
  const lastEl = f[f.length - 1]
  if (e.shiftKey && document.activeElement === first) {
    e.preventDefault()
    lastEl.focus()
  } else if (!e.shiftKey && document.activeElement === lastEl) {
    e.preventDefault()
    first.focus()
  }
}

function autoGrow() {
  const t = refs.input as HTMLTextAreaElement
  t.style.height = "auto"
  const max = parseFloat(getComputedStyle(t).lineHeight || "22") * 6 + 4
  t.style.height = Math.min(t.scrollHeight, max) + "px"
  t.style.overflowY = t.scrollHeight > max ? "auto" : "hidden"
}

function updateComposer() {
  const t = refs.input as HTMLTextAreaElement
  const limited = isLimited()
  const paused = !!status?.paused
  const blocked = limited || paused
  t.disabled = streaming || blocked
  t.placeholder = paused ? COPY.placeholderPaused : limited ? COPY.placeholderLimited : COPY.placeholder
  const send = refs.send as HTMLButtonElement
  send.innerHTML = streaming ? ICONS.stop : ICONS.send
  send.setAttribute("aria-label", streaming ? COPY.stop : COPY.send)
  send.title = streaming ? COPY.stop : COPY.send
  send.classList.toggle("is-stop", streaming)
  send.disabled = !streaming && (blocked || t.value.trim().length === 0)
  const len = t.value.length
  refs.counter.textContent = len >= MAX_CHARS - 200 ? `${len} / ${MAX_CHARS}` : ""
  refs.counter.classList.toggle("is-hot", len >= MAX_CHARS - 40)
  refs.messages.setAttribute("aria-busy", streaming ? "true" : "false")
  refs.scope.querySelectorAll("button").forEach((b) => ((b as HTMLButtonElement).disabled = streaming))
}

function renderQuota() {
  if (!status) return
  if (status.isAdmin) {
    refs.quota.hidden = true
    return
  }
  refs.quota.hidden = false
  const left = Math.max(0, status.remainingToday)
  refs.quotaText.textContent = COPY.quota(left, status.limit)
  ;(refs.bar as HTMLElement).style.width = `${status.limit ? Math.round((left / status.limit) * 100) : 0}%`
  refs.quota.classList.toggle("is-empty", left === 0)
  refs.quota.classList.toggle("is-low", left > 0 && left <= Math.max(1, Math.floor(status.limit * 0.2)))
}

function renderHeader() {
  const mod = moduleInfo(currentModule)
  const hasModule = !!(mod && currentModule)
  refs.scope.hidden = !hasModule
  if (hasModule) {
    const b = refs.scope.querySelector('[data-scope="module"]') as HTMLElement
    b.textContent = COPY.scopeModule
    b.title = mod!.title
  }
  const active = scopeKey() === "all" ? "all" : "module"
  refs.scope.querySelectorAll("button").forEach((b) => {
    const on = (b as HTMLElement).dataset.scope === active
    b.classList.toggle("is-active", on)
    b.setAttribute("aria-checked", on ? "true" : "false")
  })
  refs.fbLink.hidden = !!status?.feedbackGivenToday
}

/* ---------- Prepped promos ---------- */
interface PromoData {
  slug: string
  mod: PreppedModule
  cls: string
  days: number | null
  pass: boolean
}
function promoData(slug: string | null): PromoData | null {
  const mod = preppedFor(slug)
  if (!mod || !slug) return null
  return {
    slug,
    mod,
    cls: shortClassName(mod.className || moduleInfo(slug)?.title || slug),
    days: daysUntilExam(mod.examDate),
    pass: !!status?.prepped.hasAllAccessPass,
  }
}

function stat(value: number, label: string): HTMLElement {
  const s = el("div", "nc-stat")
  s.append(el("strong", "nc-stat-num", String(value)), el("span", "nc-stat-label", label))
  return s
}

function promoTicket(code: string): HTMLElement {
  const ticket = el("div", "nc-ticket")
  ticket.append(el("span", "nc-ticket-label", COPY.prepped.codeLabel))
  ticket.append(el("code", "nc-ticket-code", code))
  const cb = iconBtn("nc-icon-btn nc-ticket-copy", COPY.prepped.copyCode, ICONS.copy)
  cb.addEventListener("click", () => copyWithFeedback(cb, code))
  ticket.append(cb)
  return ticket
}

/**
 * Big Prepped card. With `slug` → that class (countdown, counts, class CTA); without → generic
 * Prepped home (only used when the daily limit is reached outside a mapped module).
 */
function promoCard(
  touchpoint: PreppedTouchpoint,
  slug: string | null,
  opts: { onDismiss?: () => void; big?: boolean; title?: string; trackAs?: string } = {},
): HTMLElement | null {
  const prepped = status?.prepped
  if (!prepped) return null
  const P = COPY.prepped
  const data = promoData(slug)
  const pass = !!prepped.hasAllAccessPass
  const trackModule = opts.trackAs ?? data?.slug ?? slug ?? "all"
  const href = withUtmContent(data ? data.mod.url : prepped.homeUrl, touchpoint)
  if (!href) return null

  const card = el("div", "nc-promo nc-card-prepped")
  card.dataset.touchpoint = touchpoint
  if (opts.big) card.classList.add("is-big")
  if (pass) card.classList.add("is-pass")
  const urgent = !!data && data.days !== null && data.days <= URGENT_DAYS
  if (urgent) card.classList.add("is-urgent")

  const top = el("div", "nc-promo-top")
  top.append(el("span", "nc-promo-kicker", pass ? P.kickerPass : `${P.brand} · ${P.kickerPitch}`))
  if (data && data.days !== null) {
    const badge = el("span", "nc-promo-days")
    badge.innerHTML = ICONS.clock
    badge.append(P.daysBadge(data.days))
    top.append(badge)
  }
  card.append(top)

  let title: string
  if (opts.title) title = opts.title
  else if (data && data.days !== null) title = P.countdown(data.days, data.cls)
  else if (data) title = pass ? P.titlePass(data.cls) : P.titleNoDate(data.cls)
  else title = P.genericTitle
  card.append(el("h3", "nc-promo-title", title))
  card.append(el("p", "nc-promo-sub", pass ? P.subPass : P.sub))

  const stats = el("div", "nc-stats")
  if (data) {
    if (data.mod.examCount > 0) stats.append(stat(data.mod.examCount, P.statExams(data.mod.examCount)))
    if (!pass && data.mod.freeCount > 0) stats.append(stat(data.mod.freeCount, P.statFree))
  } else {
    const all = Object.values(prepped.modules ?? {})
    const total = all.reduce((n, m) => n + (m.examCount || 0), 0)
    if (total > 0) stats.append(stat(total, P.statExams(total)), stat(all.length, P.statClasses(all.length)))
  }
  if (stats.childElementCount) card.append(stats)

  const ctaText = data ? (pass ? P.ctaPass(data.cls) : P.cta(data.cls)) : pass ? P.ctaGenericPass : P.ctaGeneric
  const cta = externalLink("nc-promo-cta", ctaText, href)
  cta.addEventListener("click", () => trackCta(touchpoint, trackModule, "clicked"))
  card.append(cta)

  if (prepped.promoCode && !pass) card.append(promoTicket(prepped.promoCode))

  if (opts.onDismiss) {
    const x = iconBtn("nc-icon-btn nc-promo-x", P.dismiss, ICONS.close)
    x.addEventListener("click", () => {
      opts.onDismiss!()
      card.remove()
    })
    card.append(x)
  }
  trackCta(touchpoint, trackModule, "shown")
  return card
}

/**
 * Compact Prepped card: one row on desktop — countdown (or class) + value line on the left, CTA on
 * the right. Used in the empty state and after an answer; the big card is for the limit only.
 */
function compactPromo(
  touchpoint: "after_answer" | "empty_state" | "in_answer",
  slug: string,
  onDismiss?: () => void,
): HTMLElement | null {
  const data = promoData(slug)
  if (!data) return null
  const href = withUtmContent(data.mod.url, touchpoint)
  if (!href) return null
  const P = COPY.prepped
  const card = el("div", "nc-promo nc-promo-compact nc-card-prepped")
  card.dataset.touchpoint = touchpoint
  if (data.pass) card.classList.add("is-pass")
  if (data.days !== null && data.days <= URGENT_DAYS) card.classList.add("is-urgent")

  const icon = el("span", "nc-pc-icon")
  icon.innerHTML = data.days !== null ? ICONS.clock : ICONS.spark
  const text = el("div", "nc-pc-text")
  text.append(
    el(
      "strong",
      "nc-pc-title",
      data.days !== null ? P.countdownShort(data.days, data.cls) : P.compactTitleNoDate(data.cls),
    ),
  )
  const facts: string[] = []
  if (data.mod.examCount > 0) facts.push(P.compactExams(data.mod.examCount))
  if (!data.pass && data.mod.freeCount > 0) facts.push(P.compactFree(data.mod.freeCount))
  facts.unshift(P.brand)
  text.append(el("span", "nc-pc-sub", facts.join(" · ")))
  const cta = externalLink("nc-pc-cta", data.pass ? P.compactCtaPass : P.compactCta, href)
  cta.addEventListener("click", () => trackCta(touchpoint, slug, "clicked"))
  card.append(icon, text, cta)
  if (onDismiss) {
    const x = iconBtn("nc-icon-btn nc-pc-x", P.dismiss, ICONS.close)
    x.addEventListener("click", () => {
      onDismiss()
      card.remove()
    })
    card.append(x)
  }
  trackCta(touchpoint, slug, "shown")
  return card
}

function afterAnswerCard(conv: Conv): HTMLElement | null {
  const scope = scopeKey()
  if (scope === "all" || !preppedFor(scope)) return null
  return compactPromo("after_answer", scope, () => {
    if (conv.card) conv.card.dismissed = true
    saveConv(scope)
  })
}
/* ---------- messages ---------- */
function citedSourceRow(turn: Turn): HTMLElement | null {
  if (!turn.sources?.length) return null
  const nums = citedNumbers(turn.text)
  const bySlug = new Map<string, { s: ChatSource; nums: number[] }>()
  for (const n of nums) {
    const s = turn.sources.find((x) => x.n === n)
    if (!s) continue
    const hit = bySlug.get(s.slug)
    if (hit) hit.nums.push(n)
    else bySlug.set(s.slug, { s, nums: [n] })
  }
  if (!bySlug.size) return null
  const row = el("div", "nc-sources")
  row.append(el("span", "nc-sources-label", COPY.sources))
  const list = el("div", "nc-sources-list")
  for (const { s, nums: ns } of bySlug.values()) {
    const a = el("a", "nc-source")
    a.href = `/${s.slug}${s.anchor ? "#" + s.anchor : ""}`
    a.dataset.noPopover = "true"
    a.title = s.heading ? `${s.title} › ${s.heading}` : s.title
    a.append(el("span", "nc-source-n", ns.join(",")))
    const txt = el("span", "nc-source-text")
    txt.append(el("span", "nc-source-title", s.title))
    if (s.heading) txt.append(el("span", "nc-source-heading", s.heading))
    a.append(txt)
    list.append(a)
  }
  row.append(list)
  return row
}

function buildUserTurn(text: string): HTMLElement {
  const wrap = el("div", "nc-turn nc-turn-user")
  wrap.append(el("div", "nc-bubble", text))
  return wrap
}

function buildAnswerTurn(turn: Turn | null): { wrap: HTMLElement; body: HTMLElement } {
  const wrap = el("div", "nc-turn nc-turn-model")
  const by = el("div", "nc-by")
  const mark = el("span", "nc-by-mark")
  mark.innerHTML = ICONS.spark
  by.append(mark, el("span", "nc-by-name", COPY.answerBy))
  const body = el("div", "nc-answer")
  wrap.append(by, body)
  if (turn) finalizeAnswer(wrap, body, turn)
  return { wrap, body }
}

function finalizeAnswer(wrap: HTMLElement, body: HTMLElement, turn: Turn) {
  renderAnswer(body, turn.text, turn.sources ?? [], { allowCard: inAnswerCardAllowed(turn) })
  wrap.querySelectorAll(".nc-sources, .nc-note, .nc-answer-actions").forEach((n) => n.remove())
  if (turn.truncated || turn.stopped) {
    wrap.append(el("p", "nc-note", turn.stopped ? COPY.stopped : COPY.truncated))
  }
  const src = citedSourceRow(turn)
  if (src) wrap.append(src)
  const actions = el("div", "nc-answer-actions")
  const copy = iconBtn("nc-icon-btn nc-copy", COPY.copyAnswer, ICONS.copy)
  copy.addEventListener("click", () => copyWithFeedback(copy, stripPreppedToken(turn.text)))
  actions.append(copy)
  wrap.append(actions)
}

function emptyState(): HTMLElement {
  const scope = scopeKey()
  const mod = scope === "all" ? undefined : moduleInfo(scope)
  const box = el("div", "nc-empty")
  box.append(el("span", "nc-kicker", mod ? COPY.emptyKickerModule : COPY.emptyKickerAll))
  box.append(el("h3", "nc-empty-title", mod ? mod.title : COPY.emptyTitleAll))
  box.append(el("p", "nc-empty-line", mod ? COPY.emptyLineModule : COPY.emptyLineAll))
  const chips = el("div", "nc-chips")
  for (const s of mod?.suggestions ?? []) chips.append(chipBtn(s, () => sendQuestion(s)))
  const mapped = !!(mod && preppedFor(mod.slug))
  if (mod && mapped && !isLimited() && !status?.paused) {
    const c = chipBtn(COPY.examChip, () => {
      trackCta("empty_state", mod.slug, "clicked")
      sendQuestion(COPY.examChip)
    })
    c.classList.add("nc-chip-exam")
    chips.append(c)
  }
  if (chips.childElementCount) box.append(chips)
  if (mod && mapped) {
    const card = compactPromo("empty_state", mod.slug)
    if (card) box.append(card)
  }
  return box
}

function chipBtn(label: string, onClick: () => void): HTMLButtonElement {
  const b = el("button", "nc-chip", label)
  b.type = "button"
  b.addEventListener("click", onClick)
  return b
}

function ctaModuleForLimit(): string {
  return scopeKey() !== "all" ? scopeKey() : currentModule || "all"
}

function limitState(): HTMLElement {
  const box = el("div", "nc-state nc-limit")
  box.append(el("h3", "nc-state-title", COPY.limitTitle))
  let when = ""
  try {
    if (status?.resetAt) {
      when = new Date(status.resetAt).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" })
    }
  } catch {}
  box.append(el("p", "nc-state-text", COPY.limitText(status?.limit ?? "", when)))
  // Highest intent: big card. Promote the scope's class if it's mapped, else Prepped in general.
  const mod = ctaModuleForLimit()
  const card = promoCard("limit_reached", preppedFor(mod) ? mod : null, {
    big: true,
    title: preppedFor(mod) ? undefined : COPY.prepped.titleLimit,
    trackAs: mod,
  })
  if (card) box.append(card)
  return box
}

function pausedState(): HTMLElement {
  const box = el("div", "nc-state nc-paused")
  box.append(el("h3", "nc-state-title", COPY.pausedTitle))
  box.append(el("p", "nc-state-text", COPY.pausedText))
  return box
}

function feedbackCard(inline: boolean): HTMLElement {
  const card = el("div", "nc-card nc-feedback")
  let rating = 0
  const head = el("div", "nc-fb-head")
  head.append(el("strong", undefined, inline ? COPY.feedbackTitleInline : COPY.feedbackTitle))
  const x = iconBtn("nc-icon-btn nc-card-x", COPY.prepped.dismiss, ICONS.close)
  x.addEventListener("click", () => {
    nudgeVisible = false
    card.remove()
  })
  head.append(x)
  card.append(head)
  card.append(el("p", "nc-fb-sub", COPY.feedbackSub))
  const faces = el("div", "nc-faces")
  faces.setAttribute("role", "radiogroup")
  faces.setAttribute("aria-label", "Rating")
  for (let i = 1; i <= 5; i++) {
    const b = el("button", "nc-face")
    b.type = "button"
    b.setAttribute("role", "radio")
    b.setAttribute("aria-checked", "false")
    b.setAttribute("aria-label", `${i} of 5, ${COPY.ratings[i - 1]}`)
    b.innerHTML = face(i)
    b.append(el("span", undefined, COPY.ratings[i - 1]))
    b.addEventListener("click", () => {
      rating = i
      faces.querySelectorAll("button").forEach((f, j) => {
        f.classList.toggle("is-on", j === i - 1)
        f.setAttribute("aria-checked", j === i - 1 ? "true" : "false")
      })
      sendBtn.disabled = false
      comment.hidden = false
    })
    faces.append(b)
  }
  card.append(faces)
  const comment = el("textarea", "nc-fb-comment")
  comment.rows = 3
  comment.maxLength = MAX_CHARS
  comment.placeholder = COPY.feedbackPlaceholder
  comment.setAttribute("aria-label", COPY.feedbackPlaceholder)
  comment.hidden = true
  card.append(comment)
  const sendBtn = el("button", "nc-btn", COPY.feedbackSend)
  sendBtn.type = "button"
  sendBtn.disabled = true
  sendBtn.addEventListener("click", async () => {
    if (!rating) return
    sendBtn.disabled = true
    const body: ChatFeedbackRequest = { rating, scope: scopeKey() }
    if (comment.value.trim()) body.comment = comment.value.trim().slice(0, MAX_CHARS)
    try {
      const res = await fetch("/api/chat/feedback", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      })
      if (!res.ok) throw new Error(String(res.status))
      if (status) {
        status.feedbackGivenToday = true
        cacheStatus()
      }
      card.textContent = ""
      card.classList.add("is-thanks")
      card.append(el("strong", undefined, COPY.feedbackThanks), el("p", "nc-fb-sub", COPY.feedbackThanksSub))
      refs.fbLink.hidden = true
      setTimeout(() => {
        nudgeVisible = false
        card.remove()
      }, 3500)
    } catch {
      sendBtn.disabled = false
      toast(COPY.toastFeedbackFail)
    }
  })
  card.append(sendBtn)
  return card
}

function showFeedbackCard() {
  refs.messages.querySelector(".nc-feedback")?.remove()
  const c = feedbackCard(false)
  refs.messages.append(c)
  scrollToBottom(true)
  ;(c.querySelector(".nc-face") as HTMLElement | null)?.focus()
}

function lockedState(): HTMLElement {
  const box = el("div", "nc-locked")
  const icon = el("div", "nc-locked-icon")
  const primary = (label: string, onClick: () => void) => {
    const b = el("button", "nc-primary", label)
    b.type = "button"
    b.addEventListener("click", onClick)
    return b
  }
  if (lockState === "signin" || lockState === "request") {
    // The header already shows the mark, name and tagline — keep this state calm and short.
    box.append(el("h3", "nc-locked-title", lockState === "signin" ? COPY.lockedTitle : COPY.lockedTitleRequest))
    box.append(el("p", "nc-locked-text", lockState === "signin" ? COPY.lockedText : COPY.lockedTextRequest))
    const chips = el("div", "nc-chips nc-chips-preview")
    for (const q of COPY.lockedExamples) {
      const c = el("span", "nc-chip nc-chip-ghost", q)
      c.setAttribute("aria-hidden", "true")
      chips.append(c)
    }
    box.append(chips)
    if (lockState === "signin") {
      box.append(
        primary(COPY.signIn, () => {
          try {
            ;(window as any).posthog?.capture("chat_signin_clicked")
          } catch {}
          window.location.assign(CHAT_LOGIN_URL)
        }),
      )
      box.append(el("p", "nc-locked-fine", COPY.lockedFine))
    } else {
      const btn = primary(COPY.requestAccess, async () => {
        try {
          ;(window as any).posthog?.capture("chat_request_access_clicked")
        } catch {}
        btn.disabled = true
        btn.textContent = COPY.requesting
        try {
          await fetch(CHAT_REQUEST_ACCESS_URL, {
            method: "POST",
            credentials: "same-origin",
            headers: { "Content-Type": "application/x-www-form-urlencoded" },
            body: "",
            redirect: "manual",
          })
          lockState = "pending"
          renderAll()
          focusPrimary()
        } catch {
          btn.disabled = false
          btn.textContent = COPY.requestAccess
          toast(COPY.toastRequestFail)
        }
      })
      box.append(btn)
      box.append(el("p", "nc-locked-fine", COPY.lockedFine))
    }
  } else if (lockState === "pending") {
    icon.innerHTML = ICONS.clock
    box.append(icon)
    box.append(el("h3", "nc-locked-title", COPY.pendingTitle))
    box.append(el("p", "nc-locked-text", COPY.pendingText))
  } else {
    icon.innerHTML = ICONS.spark
    box.append(icon)
    box.append(el("h3", "nc-locked-title", COPY.unavailableTitle))
    box.append(el("p", "nc-locked-text", COPY.unavailableText))
    const retry = primary(COPY.retry, async () => {
      retry.disabled = true
      await bootStatus()
      renderAll()
      focusPrimary()
    })
    box.append(retry)
  }
  return box
}

function focusPrimary() {
  // Focus the dialog itself (screen readers announce it; Tab reaches the primary button next).
  // Auto-focusing the button drew a focus ring around it on every open.
  if (!refs.panel.hasAttribute("tabindex")) refs.panel.setAttribute("tabindex", "-1")
  refs.panel.focus({ preventScroll: true })
}

function renderMessages() {
  if (lockState) {
    refs.messages.textContent = ""
    refs.messages.append(lockedState())
    return
  }
  const conv = loadConv(scopeKey())
  const m = refs.messages
  m.textContent = ""
  if (status?.paused) {
    m.append(pausedState())
    return
  }
  const limited = isLimited()
  if (conv.turns.length === 0) {
    if (limited) m.append(limitState())
    else m.append(emptyState())
    return
  }
  conv.turns.forEach((t, i) => {
    if (t.role === "user") m.append(buildUserTurn(t.text))
    else {
      m.append(buildAnswerTurn(t).wrap)
      if (conv.card && !conv.card.dismissed && conv.card.idx === i && !limited) {
        const c = afterAnswerCard(conv)
        if (c) m.append(c)
      }
    }
  })
  if (limited) m.append(limitState())
  if (nudgeVisible) m.append(feedbackCard(true))
}

function renderAll() {
  refs.panel.classList.toggle("is-locked", !!lockState)
  renderHeader()
  renderMessages()
  renderQuota()
  updateComposer()
  scrollToBottom(true)
}

let stick = true
function scrollToBottom(force = false) {
  const s = refs.scroll
  if (force || stick) s.scrollTop = s.scrollHeight
}

function toast(msg: string) {
  refs.toast.textContent = msg
  refs.toast.classList.add("is-on")
  clearTimeout(toastTimer)
  toastTimer = window.setTimeout(() => refs.toast.classList.remove("is-on"), 4500)
}

/* ---------- sending / streaming ---------- */
function submitInput() {
  const t = refs.input as HTMLTextAreaElement
  const q = t.value.trim()
  if (!q) return
  sendQuestion(q)
}

function sendQuestion(question: string) {
  if (streaming || lockState || isLimited() || status?.paused) return
  question = question.trim().slice(0, MAX_CHARS)
  if (!question) return
  const scope = scopeKey()
  const conv = loadConv(scope)
  const input = refs.input as HTMLTextAreaElement
  input.value = ""
  autoGrow()

  // clear transient blocks (the empty state includes its promo card)
  refs.messages.querySelector(".nc-empty")?.remove()
  refs.messages.querySelector(".nc-feedback")?.remove()
  nudgeVisible = false

  const history: ChatHistoryTurn[] = conv.turns
    .filter((t) => t.text)
    .slice(-8)
    .map((t) => ({ role: t.role, text: t.text.slice(0, 2000) }))

  const userEl = buildUserTurn(question)
  const { wrap, body } = buildAnswerTurn(null)
  const thinking = el("span", "nc-thinking", COPY.thinking)
  thinking.append(el("i"), el("i"), el("i"))
  body.append(thinking)
  refs.messages.append(userEl, wrap)
  stick = true
  scrollToBottom(true)

  streaming = true
  updateComposer()
  void run(scope, conv, question, history, userEl, wrap, body)
}

function stopStream() {
  abortCtrl?.abort()
}

async function run(
  scope: string,
  conv: Conv,
  question: string,
  history: ChatHistoryTurn[],
  userEl: HTMLElement,
  wrap: HTMLElement,
  body: HTMLElement,
) {
  const ctrl = new AbortController()
  abortCtrl = ctrl
  let sources: ChatSource[] = []
  let text = ""
  let done: { remaining: number; truncated: boolean } | null = null
  let failed: { code: ChatErrorCode; message: string; remaining?: number; resetAt?: string } | null = null
  let raf = 0
  const paint = () => {
    raf = 0
    if (!text) return
    renderAnswer(body, text, sources, { allowCard: inAnswerCardAllowed(), streaming: true })
    placeCaret(body)
    scrollToBottom()
  }
  const schedule = () => {
    if (!raf) raf = requestAnimationFrame(paint)
  }

  const req: ChatRequest = { question, scope, history }
  if (currentSlug) req.currentSlug = currentSlug
  try {
    const res = await fetch("/api/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(req),
      credentials: "same-origin",
      signal: ctrl.signal,
    })
    if (!res.ok || !res.body) {
      let err: ChatErrorResponse | null = null
      try {
        err = (await res.json()) as ChatErrorResponse
      } catch {}
      failed = {
        code: err?.error ?? (res.status === 401 ? "unauthenticated" : res.status === 403 ? "forbidden" : "upstream"),
        message: err?.message ?? "",
        remaining: err?.remaining,
        resetAt: err?.resetAt,
      }
    } else {
      const reader = res.body.getReader()
      const decoder = new TextDecoder()
      let buf = ""
      while (true) {
        const { value, done: rdone } = await reader.read()
        if (value) buf += decoder.decode(value, { stream: !rdone })
        const parsed = parseSSEChunk(rdone ? buf + "\n\n" : buf)
        buf = parsed.rest
        for (const ev of parsed.events) {
          if (ev.type === "sources") sources = ev.items
          else if (ev.type === "delta") {
            text += ev.text
            schedule()
          } else if (ev.type === "done") done = { remaining: ev.remaining, truncated: ev.truncated }
          else if (ev.type === "error")
            failed = { code: ev.code, message: ev.message, remaining: ev.remaining, resetAt: ev.resetAt }
        }
        if (rdone) break
      }
      if (!done && !failed) failed = { code: "upstream", message: "" }
    }
  } catch (e) {
    if ((e as Error)?.name !== "AbortError") failed = { code: "upstream", message: "" }
    else if (!done) failed = null
  }

  if (raf) cancelAnimationFrame(raf)
  const aborted = ctrl.signal.aborted
  abortCtrl = null
  streaming = false
  body.querySelector(".nc-caret")?.remove()

  if (failed && !aborted) {
    handleFailure(scope, conv, question, failed, userEl, wrap, body, text, sources)
  } else if (aborted && !text) {
    // stopped before anything arrived: drop the attempt, give the question back
    userEl.remove()
    wrap.remove()
    ;(refs.input as HTMLTextAreaElement).value = question
    autoGrow()
    if (!conv.turns.length) renderMessages()
  } else {
    const turn: Turn = { role: "model", text, sources, truncated: done?.truncated, stopped: aborted && !done }
    conv.turns.push({ role: "user", text: question }, turn)
    conv.answers++
    if (done && status) {
      status.remainingToday = done.remaining
      cacheStatus()
    }
    finalizeAnswer(wrap, body, turn)
    afterAnswer(scope, conv, wrap)
    saveConv(scope)
    renderQuota()
  }

  updateComposer()
  if (!isLimited() && !status?.paused && isOpen) (refs.input as HTMLElement).focus({ preventScroll: true })
  if (pendingSync) {
    pendingSync = false
    const preserve = pendingPreserveAll
    pendingPreserveAll = false
    syncScopeFromLocation(preserve)
    renderAll()
  } else if (isLimited() && scope === scopeKey() && !refs.messages.querySelector(".nc-limit")) {
    // never two big promos at once: the limit card replaces the after-answer card
    refs.messages.querySelector(".nc-card-prepped")?.remove()
    refs.messages.append(limitState())
    scrollToBottom(true)
  }
}

function afterAnswer(scope: string, conv: Conv, wrap: HTMLElement) {
  const limited = isLimited()
  if (limited) return
  const idx = conv.turns.length - 1
  // Fallback Prepped card after the 2nd answer — only if the model hasn't placed one itself
  // (it decides where a card makes sense via [[PREPPED]] in its answer).
  const modelPlaced = conv.turns.some((t) => t.role === "model" && hasPreppedToken(t.text))
  if (conv.answers >= 2 && !modelPlaced && !conv.card && scope !== "all" && preppedFor(scope)) {
    conv.card = { idx, dismissed: false }
    const c = afterAnswerCard(conv)
    if (c) wrap.after(c)
  }
  // Feature feedback nudge: after the 3rd answer, once per user ever
  if (conv.answers >= 3 && !status?.feedbackGivenToday && !lsGet("nc:fbNudged")) {
    lsSet("nc:fbNudged", "1")
    nudgeVisible = true
    const anchor = refs.messages.querySelector(".nc-card-prepped") ?? wrap
    anchor.after(feedbackCard(true))
  }
  scrollToBottom()
}

function handleFailure(
  scope: string,
  conv: Conv,
  question: string,
  f: { code: ChatErrorCode; message: string; remaining?: number; resetAt?: string },
  userEl: HTMLElement,
  wrap: HTMLElement,
  body: HTMLElement,
  partial: string,
  sources: ChatSource[],
) {
  const giveBack = () => {
    userEl.remove()
    wrap.remove()
    ;(refs.input as HTMLTextAreaElement).value = question
    autoGrow()
    if (!conv.turns.length && scope === scopeKey()) renderMessages()
  }
  if (status && f.resetAt) status.resetAt = f.resetAt
  switch (f.code) {
    case "daily_limit": {
      if (status) {
        status.remainingToday = 0
        cacheStatus()
      }
      userEl.remove()
      wrap.remove()
      renderAll()
      return
    }
    case "rate_limit":
      giveBack()
      return toast(COPY.toastRate)
    case "busy":
      giveBack()
      return toast(COPY.toastBusy)
    case "global_limit":
      giveBack()
      return toast(COPY.toastGlobal)
    case "paused":
      if (status) status.paused = true
      markOff(true) // the open panel shows the paused state; once closed, every entry point is gone
      userEl.remove()
      wrap.remove()
      renderAll()
      return
    case "unauthenticated":
    case "forbidden":
      giveBack()
      return toast(COPY.toastSession)
    case "bad_request":
      giveBack()
      return toast(f.message || COPY.toastBadRequest)
    default: {
      // upstream: keep partial answer if there is one, add retry
      if (partial) {
        const turn: Turn = { role: "model", text: partial, sources, truncated: true }
        conv.turns.push({ role: "user", text: question }, turn)
        saveConv(scope)
        finalizeAnswer(wrap, body, turn)
      } else {
        body.textContent = ""
        body.classList.add("is-error")
        body.append(el("p", undefined, COPY.errorAnswer))
        const retry = el("button", "nc-btn nc-retry", COPY.retry)
        retry.type = "button"
        retry.addEventListener("click", () => {
          userEl.remove()
          wrap.remove()
          sendQuestion(question)
        })
        body.append(retry)
      }
    }
  }
}

function newChat() {
  if (streaming) return
  const scope = scopeKey()
  convs.set(scope, { turns: [], answers: 0, card: null })
  saveConv(scope)
  nudgeVisible = false
  renderAll()
  ;(refs.input as HTMLElement).focus()
}

/* ---------- layout: dock / overlay / sheet ---------- */

/** Run a layout change without letting the note jump vertically. */
function withScrollAnchor(change: () => void) {
  const center = document.querySelector<HTMLElement>("#quartz-body > .center")
  let anchor: HTMLElement | null = null
  let before = 0
  if (center) {
    const candidates = center.querySelectorAll<HTMLElement>(".page-header, article > *, article")
    for (const c of candidates) {
      const r = c.getBoundingClientRect()
      if (r.bottom > 0 && r.height > 0) {
        anchor = c
        before = r.top
        break
      }
    }
  }
  const scroller = document.scrollingElement as HTMLElement | null
  const prevAnchor = scroller?.style.overflowAnchor ?? ""
  if (scroller) scroller.style.overflowAnchor = "none" // we do the anchoring ourselves
  change()
  if (anchor && document.contains(anchor)) {
    const delta = anchor.getBoundingClientRect().top - before
    if (Math.abs(delta) > 1) window.scrollBy(0, delta)
  }
  if (scroller) requestAnimationFrame(() => (scroller.style.overflowAnchor = prevAnchor))
}

/** Suppress all chat transitions for this frame + the next (first paint, breakpoint switches). */
function noAnimForAFrame() {
  const html = document.documentElement
  html.classList.add(NO_ANIM_CLASS)
  requestAnimationFrame(() => requestAnimationFrame(() => html.classList.remove(NO_ANIM_CLASS)))
}

interface DockAnim {
  finish: () => void
}
let dockAnim: DockAnim | null = null

/**
 * Toggle the docked two-column layout. Animated version (never animates layout properties):
 *   dock:   sidebars fade out (opacity) → layout switches → note content FLIP-glides from its old
 *           position (transform) while the chat slides in (transform), both GLIDE_MS.
 *   undock: layout switches → content glides back while the chat slides out → sidebars fade in.
 * `onGlideStart` runs when the glide starts (opening: that's when the panel starts sliding in).
 * A toggle while an animation runs finishes the running one instantly first (Cmd+J spam safe).
 */
function setDocked(on: boolean, animate: boolean, onGlideStart?: () => void) {
  const html = document.documentElement
  dockAnim?.finish()
  if (html.classList.contains(DOCK_CLASS) === on) {
    onGlideStart?.()
    return
  }
  const center = document.querySelector<HTMLElement>("#quartz-body > .center")
  if (!animate || reducedMotion() || html.classList.contains(NO_ANIM_CLASS) || !center) {
    withScrollAnchor(() => html.classList.toggle(DOCK_CLASS, on))
    onGlideStart?.()
    return
  }

  const glided = Array.from(document.querySelectorAll<HTMLElement>("#quartz-body > .center, #quartz-body > footer"))
  const sidebars = Array.from(document.querySelectorAll<HTMLElement>("#quartz-body > .sidebar"))
  const timers: number[] = []
  let pendingStart = onGlideStart
  let done = false
  const clearStyles = () => {
    for (const e of glided) {
      e.style.transition = ""
      e.style.transform = ""
      e.style.willChange = ""
    }
    for (const sb of sidebars) {
      sb.style.transition = ""
      sb.style.opacity = ""
    }
  }
  const finish = () => {
    if (done) return
    done = true
    timers.forEach((t) => clearTimeout(t))
    if (html.classList.contains(DOCK_CLASS) !== on) html.classList.toggle(DOCK_CLASS, on)
    clearStyles()
    const start = pendingStart
    pendingStart = undefined
    start?.()
    if (dockAnim === anim) dockAnim = null
  }
  const anim: DockAnim = { finish }
  dockAnim = anim

  const glide = () => {
    const before = glided.map((e) => e.getBoundingClientRect().left)
    withScrollAnchor(() => html.classList.toggle(DOCK_CLASS, on))
    // FLIP: jump to the final layout, then translate back to where it was and release.
    glided.forEach((e, i) => {
      const dx = before[i] - e.getBoundingClientRect().left
      e.style.transition = "none"
      e.style.willChange = "transform"
      e.style.transform = Math.abs(dx) > 0.5 ? `translateX(${dx}px)` : ""
    })
    if (on) for (const sb of sidebars) sb.style.opacity = "" // hidden by the class now
    else
      for (const sb of sidebars) {
        sb.style.transition = "none"
        sb.style.opacity = "0" // visible again after undock: fade in once the glide is done
      }
    void center.offsetWidth // commit the inverted state
    const start = pendingStart
    pendingStart = undefined
    start?.()
    requestAnimationFrame(() => {
      if (done) return
      for (const e of glided) {
        e.style.transition = `transform ${GLIDE_MS}ms cubic-bezier(0.2, 0.8, 0.2, 1)`
        e.style.transform = ""
      }
      timers.push(
        window.setTimeout(() => {
          if (done) return
          for (const e of glided) {
            e.style.transition = ""
            e.style.willChange = ""
          }
          if (on) return finish()
          for (const sb of sidebars) {
            sb.style.transition = `opacity ${FADE_MS}ms ease`
            sb.style.opacity = "1"
          }
          timers.push(window.setTimeout(finish, FADE_MS + 20))
        }, GLIDE_MS + 20),
      )
    })
  }

  if (on) {
    // 1) sidebars fade out, 2) glide
    for (const sb of sidebars) {
      sb.style.transition = `opacity ${FADE_MS}ms ease`
      sb.style.opacity = "0"
    }
    timers.push(window.setTimeout(() => !done && glide(), FADE_MS))
  } else glide()
}

/**
 * Docked (≥ 1440px): the chat is a non-modal second column; Quartz' sidebars are hidden via a
 * class on <html> (SPA navigation only morphs <body>, so the class survives page changes).
 * Overlay (801–1099px): modal side panel. Sheet (≤ 800px): modal bottom sheet.
 */
function syncSheetViewport() {
  if (!root) return
  const p = refs.panel
  const vv = window.visualViewport
  if (!isOpen || layoutMode() !== "sheet" || !vv) {
    p.style.height = ""
    p.style.bottom = ""
    return
  }
  const kb = Math.max(0, Math.round(window.innerHeight - (vv.height + vv.offsetTop)))
  if (kb > 40) {
    p.style.height = `${Math.max(240, Math.round(vv.height - 8))}px`
    p.style.bottom = `${kb}px`
    if (stick) scrollToBottom(true)
  } else {
    p.style.height = ""
    p.style.bottom = ""
  }
}

function applyLayout(animateDock = false, onGlideStart?: () => void) {
  if (!root) return
  const mode = layoutMode()
  const html = document.documentElement
  root.dataset.mode = mode
  html.classList.toggle("nc-lock", isOpen && mode === "sheet")
  const p = refs.panel
  if (mode === "dock") {
    p.setAttribute("role", "complementary")
    p.removeAttribute("aria-modal")
  } else {
    p.setAttribute("role", "dialog")
    p.setAttribute("aria-modal", "true")
  }
  syncSheetViewport()
  setDocked(isOpen && mode === "dock", animateDock, onGlideStart)
}

/* ---------- open / close ---------- */
function openPanel(opts: { focus?: boolean; animate?: boolean } = {}) {
  if (!root || isOpen) return
  isOpen = true
  ssSet("af:open", "1")
  lastFocus = document.activeElement as HTMLElement | null
  refs.panel.removeAttribute("inert")
  refs.launcher.setAttribute("aria-expanded", "true")
  const focus = () => (lockState ? focusPrimary() : (refs.input as HTMLElement).focus({ preventScroll: true }))
  applyLayout(opts.animate !== false, () => {
    // the panel starts sliding in together with the content glide
    if (!isOpen || !root) return
    root.classList.add("is-open")
    scrollToBottom(true)
    if (opts.focus === false) return
    if (reducedMotion()) focus()
    else setTimeout(focus, 60)
  })
}

function closePanel(restore = true) {
  if (!root || !isOpen) return
  isOpen = false
  ssSet("af:open", "0")
  root.classList.remove("is-open")
  refs.panel.setAttribute("inert", "")
  refs.launcher.setAttribute("aria-expanded", "false")
  applyLayout(true)
  if (restore)
    (lastFocus && document.contains(lastFocus) ? lastFocus : (refs.launcher as HTMLElement)).focus({
      preventScroll: true,
    })
}

/** Banner / other entry points: `document.dispatchEvent(new CustomEvent("askflo:open", { detail: { prefill } }))` */
function isOff() {
  return document.documentElement.classList.contains(OFF_CLASS)
}

function onOpenRequest(e: Event) {
  if (isOff()) return
  const prefill = ((e as CustomEvent).detail?.prefill ?? "") as string
  openPanel()
  if (!prefill) return
  if (!booted) pendingPrefill = prefill
  else applyPrefill(prefill)
}

function applyPrefill(text: string) {
  if (lockState || status?.paused || isLimited() || streaming) return
  const input = refs.input as HTMLTextAreaElement
  input.value = text.slice(0, MAX_CHARS)
  autoGrow()
  updateComposer()
  input.focus({ preventScroll: true })
  input.setSelectionRange(input.value.length, input.value.length)
}

function onKey(e: KeyboardEvent) {
  if (!root) return
  if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "j") {
    if (!isOpen && isOff()) return
    e.preventDefault()
    isOpen ? closePanel() : openPanel()
    return
  }
  if (e.key === "Escape" && isOpen) {
    if (document.querySelector(".search .search-container.active, .global-graph-outer.active")) return
    // Docked, the page stays interactive: only close when the user is actually in the chat.
    if (layoutMode() === "dock" && !refs.panel.contains(document.activeElement)) return
    e.preventDefault()
    closePanel()
  }
}

/* ---------- navigation / mounting ---------- */
function syncScopeFromLocation(preserveAll = false) {
  currentSlug = decodeURIComponent(location.pathname).replace(/^\/+|\/+$/g, "")
  const first = currentSlug.split("/")[0]
  const prev = currentModule
  const mod = status?.modules.find((m) => m.slug === first && m.slug !== "general")
  // single-segment pages that are the module folder index still count as the module
  currentModule = mod ? mod.slug : null
  if (currentModule !== prev) {
    if (preserveAll && scopeChoice === "all") return
    scopeChoice = currentModule ? "module" : "all"
  }
}

/**
 * The chat lives OUTSIDE <body>, as a direct child of <html>:
 *  - Quartz' SPA navigation morphs only <body> (spa.inline.ts → micromorph(document.body, …)),
 *    so the chat is never detached: no scroll reset, no flash, state stays intact.
 *  - It's not inside `.center` (where Quartz renders afterBody), so the FLIP transform on the
 *    note column can't turn the fixed panel into an ancestor-relative box mid-animation.
 */
function mount() {
  if (!root) return
  const host = document.documentElement
  if (root.parentElement !== host) host.appendChild(root)
}

function onPrenav() {
  dockAnim?.finish() // the morph replaces the animated elements anyway
}

function onNav() {
  if (!root) return
  mount()
  applyLayout(false)
  const preserveAll = chatNavPending
  chatNavPending = false
  if (streaming) {
    pendingSync = true
    pendingPreserveAll = preserveAll
    currentSlug = decodeURIComponent(location.pathname).replace(/^\/+|\/+$/g, "")
    return
  }
  const before = scopeKey()
  syncScopeFromLocation(preserveAll)
  if (before !== scopeKey()) renderAll()
  else renderHeader()
}

/**
 * Public check — paused or disabled means no entry point at all (also for logged-out visitors).
 * Only an explicit `available: false` hides the feature; a failed or unreadable check (network,
 * older server) keeps it visible — the API still enforces the pause and the panel shows it.
 */
async function checkAvailable(): Promise<boolean> {
  try {
    const res = await fetch("/api/chat/available", { credentials: "same-origin" })
    if (!res.ok) return true
    return ((await res.json()) as { available?: boolean }).available !== false
  } catch {
    return true
  }
}

function markOff(off: boolean) {
  document.documentElement.classList.toggle(OFF_CLASS, off)
  lsSet("af:off", off ? "1" : "0") // read by the pre-paint script → no flash on the next page load
}

/** Feature off at load: drop everything, including a pre-paint docked column. */
function disableFeature() {
  markOff(true)
  document.documentElement.classList.remove("askflo-docked", NO_ANIM_CLASS, "nc-lock")
  root?.remove()
  root = null
}

async function bootStatus() {
  const r = await loadStatus()
  status = null
  lockState = null
  if (r.kind === "ok") {
    status = r.data
    if (!status.enabled) status.paused = true
  } else if (r.kind === "signin") lockState = "signin"
  else if (r.kind === "forbidden") lockState = r.accessRequested ? "pending" : "request"
  else lockState = "unavailable"
  syncScopeFromLocation()
}

async function init() {
  const w = window as any
  if (w.__notesChatInit) {
    return
  }
  w.__notesChatInit = true
  const availP = checkAvailable()
  const statusP = availP.then((ok) => (ok ? bootStatus() : undefined))
  root = buildRoot()
  mount()
  // Paused / disabled → no launcher, banner or panel. Otherwise the launcher is always shown
  // and the status only decides what the panel contains.
  if (!(await availP)) return disableFeature()
  markOff(false)
  refs.launcher.classList.add("is-ready")
  document.addEventListener("keydown", onKey)
  document.addEventListener("askflo:open", onOpenRequest)
  refs.messages.addEventListener("click", (e) => {
    const a = (e.target as Element | null)?.closest("a[href]") as HTMLAnchorElement | null
    if (!a || a.target === "_blank" || a.origin !== location.origin) return
    if (scopeKey() === "all") {
      chatNavPending = true
      setTimeout(() => (chatNavPending = false), 3000)
    }
  })
  refs.scroll.addEventListener("scroll", () => {
    const sc = refs.scroll
    stick = sc.scrollHeight - sc.scrollTop - sc.clientHeight < 60
  })
  document.addEventListener("prenav", onPrenav)
  document.addEventListener("nav", onNav)
  // Breakpoint crossings (resize): switch modes cleanly, without transitions.
  const onMode = () => {
    noAnimForAFrame()
    applyLayout(false)
  }
  window.matchMedia(DOCK_MQ).addEventListener?.("change", onMode)
  window.matchMedia(MOBILE_MQ).addEventListener?.("change", onMode)
  window.visualViewport?.addEventListener("resize", syncSheetViewport)
  window.visualViewport?.addEventListener("scroll", syncSheetViewport)
  // Re-open the docked column after a reload within the session (overlay/sheet would cover the
  // page). The pre-paint script already applied the final layout + askflo-no-anim.
  if (ssGet("af:open") === "1" && layoutMode() === "dock") openPanel({ focus: false, animate: false })
  else applyLayout(false) // also undoes the pre-paint hint, if any
  noAnimForAFrame()
  await statusP
  booted = true
  renderAll()
  if (pendingPrefill) {
    applyPrefill(pendingPrefill)
    pendingPrefill = null
  }
}

if (typeof document !== "undefined" && typeof window !== "undefined") {
  const start = () => void init()
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", start)
  else start()
}
