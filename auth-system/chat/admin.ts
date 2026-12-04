/**
 * /admin/chat — usage, budget, feedback, Prepped CTA stats, pause switch, MCP tokens.
 */
import express from "express"
import type pg from "pg"
import { limitsConfig, setPaused, isPaused, anonId } from "./limits"
import { CHAT_MODEL, EMBED_MODEL } from "./gemini"
import { createMcpToken, listMcpTokens, revokeMcpToken } from "../mcp"
import { safe, isSameOrigin } from "./http"

interface Deps {
  pool: pg.Pool
  renderPage: (title: string, content: string) => string
  baseUrl: string
  mcpEnabled: boolean
}

function esc(v: unknown): string {
  return String(v ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;")
}

const fmtDate = (d: unknown) => (d ? new Date(d as string).toLocaleString("de-DE", { timeZone: "Europe/Berlin" }) : "—")

export function registerChatAdmin(app: express.Express, deps: Deps) {
  const { pool, renderPage } = deps
  const allowedOrigin = new URL(deps.baseUrl).origin

  const requireAdmin: express.RequestHandler = (req, res, next) => {
    if (!req.isAuthenticated()) {
      ;(req.session as any).returnTo = req.originalUrl
      return req.session.save(() => res.redirect("/auth/google"))
    }
    if ((req.user as any).role !== "admin") return res.sendStatus(403)
    next()
  }
  const sameOrigin: express.RequestHandler = (req, res, next) => {
    if (!isSameOrigin(req, allowedOrigin)) return res.status(403).send("Cross-origin request blocked.")
    next()
  }

  async function renderDashboard(newToken?: { token: string; label: string }) {
    const today = `(now() AT TIME ZONE 'Europe/Berlin')::date`
    const [daily, week, top, fb, avg, cta, paused, tokens] = await Promise.all([
      pool.query(`SELECT requests, input_tokens, output_tokens FROM chat_daily WHERE day = ${today}`),
      pool.query(
        `SELECT COALESCE(sum(requests),0)::int AS requests, COALESCE(sum(input_tokens),0)::bigint AS input_tokens,
                COALESCE(sum(output_tokens),0)::bigint AS output_tokens
         FROM chat_daily WHERE day > ${today} - 7`,
      ),
      pool.query(
        `SELECT u.email, u.name, c.count FROM chat_usage c LEFT JOIN users u ON u.email = c.email
         WHERE c.day = ${today} ORDER BY c.count DESC LIMIT 5`,
      ),
      pool.query(`SELECT rating, comment, scope, created_at FROM chat_feedback ORDER BY created_at DESC LIMIT 50`),
      pool.query(`SELECT round(avg(rating)::numeric, 2) AS avg, count(*)::int AS n FROM chat_feedback`),
      pool.query(
        `SELECT touchpoint, sum(shown)::int AS shown, sum(clicked)::int AS clicked
         FROM chat_cta WHERE day > ${today} - 30 GROUP BY touchpoint ORDER BY touchpoint`,
      ),
      isPaused(pool),
      listMcpTokens(pool),
    ])
    const d = daily.rows[0] ?? { requests: 0, input_tokens: 0, output_tokens: 0 }
    const w = week.rows[0]
    const priceIn = parseFloat(process.env.CHAT_PRICE_INPUT_PER_M || "0.10")
    const priceOut = parseFloat(process.env.CHAT_PRICE_OUTPUT_PER_M || "0.40")
    const cost = (i: number, o: number) => ((i / 1e6) * priceIn + (o / 1e6) * priceOut).toFixed(3)
    const pct = (v: number, max: number) => Math.min(100, Math.round((v / max) * 100))

    return renderPage(
      "Chat",
      `
      <h1>Ask Flo</h1>
      ${newToken ? `<div class="alert-banner alert-success">New MCP token <strong>${esc(newToken.label)}</strong> — copy it now, it won't be shown again:<br><code style="user-select:all;word-break:break-all;">${esc(newToken.token)}</code><br><small>claude mcp add --transport http flos-notes ${esc(allowedOrigin)}/mcp --header "Authorization: Bearer &lt;token&gt;"</small></div>` : ""}

      <div class="card" style="display:flex;align-items:center;justify-content:space-between;gap:1rem;">
        <div><strong>Status:</strong> ${paused ? '<span class="status-badge status-blocked">Paused</span>' : '<span class="status-badge status-approved">Live</span>'}
          ${limitsConfig.enabled ? "" : " <small>(CHAT_ENABLED=false)</small>"}
          <br><small>Model ${esc(CHAT_MODEL)} · embeddings ${esc(EMBED_MODEL)} · ${limitsConfig.userDaily}/user/day · ${limitsConfig.userPerMinute}/min</small></div>
        <form action="/admin/chat/pause" method="POST" style="margin:0;">
          <input type="hidden" name="paused" value="${paused ? "false" : "true"}">
          <button type="submit" class="${paused ? "button-approve" : "button-decline"}" style="margin:0;">${paused ? "Resume chat" : "Pause chat"}</button>
        </form>
      </div>

      <div class="stats-grid" style="margin-top:1.5rem;">
        <div class="stat-card"><div class="stat-value">${d.requests}</div><div class="stat-label">Questions today (${pct(d.requests, limitsConfig.globalDailyRequests)}% of cap)</div></div>
        <div class="stat-card"><div class="stat-value">${Number(d.input_tokens).toLocaleString("en")}</div><div class="stat-label">Input tokens today (${pct(Number(d.input_tokens), limitsConfig.globalDailyInputTokens)}%)</div></div>
        <div class="stat-card"><div class="stat-value">$${cost(Number(d.input_tokens), Number(d.output_tokens))}</div><div class="stat-label">Est. cost today</div></div>
        <div class="stat-card"><div class="stat-value">$${cost(Number(w.input_tokens), Number(w.output_tokens))}</div><div class="stat-label">Est. cost 7 days (${w.requests} q)</div></div>
        <div class="stat-card"><div class="stat-value">${avg.rows[0].avg ?? "—"}</div><div class="stat-label">Avg rating (${avg.rows[0].n})</div></div>
      </div>
      <p><small>Cost is an estimate from CHAT_PRICE_INPUT_PER_M / CHAT_PRICE_OUTPUT_PER_M (USD per 1M tokens). The real numbers are in Google Cloud billing.</small></p>

      <h2>Top users today</h2>
      <div class="card">${
        top.rows.length
          ? `<table><thead><tr><th>Name</th><th>Email</th><th>Questions</th></tr></thead><tbody>${top.rows
              .map((r: any) => `<tr><td>${esc(r.name || "—")}</td><td>${esc(r.email)} <small>(${anonId(r.email)})</small></td><td>${r.count}</td></tr>`)
              .join("")}</tbody></table>`
          : '<div class="empty-state">No questions today.</div>'
      }</div>

      <h2>Prepped CTAs (30 days)</h2>
      <div class="card">${
        cta.rows.length
          ? `<table><thead><tr><th>Touchpoint</th><th>Shown</th><th>Clicked</th><th>CTR</th></tr></thead><tbody>${cta.rows
              .map(
                (r: any) =>
                  `<tr><td>${esc(r.touchpoint)}</td><td>${r.shown}</td><td>${r.clicked}</td><td>${r.shown ? ((r.clicked / r.shown) * 100).toFixed(1) + "%" : "—"}</td></tr>`,
              )
              .join("")}</tbody></table>`
          : '<div class="empty-state">No CTA events yet.</div>'
      }</div>

      <h2>Feature feedback</h2>
      <div class="card">${
        fb.rows.length
          ? `<table><thead><tr><th>Rating</th><th>Comment</th><th>Scope</th><th>Date</th></tr></thead><tbody>${fb.rows
              .map((r: any) => `<tr><td>${"★".repeat(r.rating)}${"☆".repeat(5 - r.rating)}</td><td>${esc(r.comment || "—")}</td><td>${esc(r.scope || "—")}</td><td>${fmtDate(r.created_at)}</td></tr>`)
              .join("")}</tbody></table>`
          : '<div class="empty-state">No feedback yet.</div>'
      }</div>

      <h2>MCP tokens ${deps.mcpEnabled ? '<span class="status-badge status-approved">enabled</span>' : '<span class="status-badge status-user">MCP_ENABLED=false</span>'}</h2>
      <div class="card">
        <form action="/admin/chat/mcp-tokens" method="POST" style="display:flex;gap:0.5rem;align-items:center;margin-bottom:1rem;">
          <input name="label" placeholder="Label (e.g. MacBook Claude Code)" maxlength="80" required style="flex:1;padding:0.5rem;border-radius:6px;border:1px solid var(--lightgray);background:var(--light);color:var(--dark);">
          <button type="submit" style="margin:0;">Create token</button>
        </form>
        ${
          tokens.length
            ? `<table><thead><tr><th>Label</th><th>Owner</th><th>Created</th><th>Last used</th><th></th></tr></thead><tbody>${tokens
                .map(
                  (t) => `<tr><td>${esc(t.label || "—")}</td><td>${esc(t.email)}</td><td>${fmtDate(t.created_at)}</td><td>${fmtDate(t.last_used_at)}</td><td>${
                    t.revoked_at
                      ? '<span class="status-badge status-blocked">revoked</span>'
                      : `<form action="/admin/chat/mcp-tokens/revoke" method="POST" style="margin:0;"><input type="hidden" name="id" value="${t.id}"><button type="submit" class="button-decline" style="margin:0;">Revoke</button></form>`
                  }</td></tr>`,
                )
                .join("")}</tbody></table>`
            : '<div class="empty-state">No tokens.</div>'
        }
      </div>
      `,
    )
  }

  app.get("/admin/chat", requireAdmin, safe(async (_req, res) => {
    res.setHeader("Cache-Control", "private, no-store")
    res.send(await renderDashboard())
  }))

  app.post("/admin/chat/pause", requireAdmin, sameOrigin, safe(async (req, res) => {
    await setPaused(pool, req.body?.paused === "true")
    res.redirect("/admin/chat")
  }))

  app.post("/admin/chat/mcp-tokens", requireAdmin, sameOrigin, safe(async (req, res) => {
    const label = String(req.body?.label ?? "").replace(/\u0000/g, "").trim().slice(0, 80) || "token"
    const { token } = await createMcpToken(pool, (req.user as any).email, label)
    res.setHeader("Cache-Control", "private, no-store")
    // Render directly (no redirect) so the token never lands in a URL or history.
    res.send(await renderDashboard({ token, label }))
  }))

  app.post("/admin/chat/mcp-tokens/revoke", requireAdmin, sameOrigin, safe(async (req, res) => {
    const id = parseInt(String(req.body?.id ?? ""), 10)
    if (Number.isInteger(id)) await revokeMcpToken(pool, id)
    res.redirect("/admin/chat")
  }))
}
