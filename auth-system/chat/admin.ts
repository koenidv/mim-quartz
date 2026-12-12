/**
 * /admin/chat — usage, budget, feedback, Prepped CTA stats, pause switch, MCP tokens.
 */
import express from "express"
import type pg from "pg"
import { limitsConfig, preppedLimits, setPaused, isPaused, setPreppedPaused, anonId } from "./limits"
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
    const RANGES = [
      { key: "today", label: "Today", heading: "today", dailyWhere: `day = ${today}`, fbWhere: `(created_at AT TIME ZONE 'Europe/Berlin')::date = ${today}` },
      { key: "week", label: "7 days", heading: "last 7 days", dailyWhere: `day > ${today} - 7`, fbWhere: `(created_at AT TIME ZONE 'Europe/Berlin')::date > ${today} - 7` },
      { key: "month", label: "30 days", heading: "last 30 days", dailyWhere: `day > ${today} - 30`, fbWhere: `(created_at AT TIME ZONE 'Europe/Berlin')::date > ${today} - 30` },
      { key: "all", label: "All time", heading: "all time", dailyWhere: `true`, fbWhere: `true` },
    ] as const

    const rangeResults = await Promise.all(
      RANGES.map(async (r) => {
        const [usage, bySource, top, cta, avg] = await Promise.all([
          pool.query(
            `SELECT COALESCE(sum(requests),0)::int AS requests, COALESCE(sum(input_tokens),0)::bigint AS input_tokens,
                    COALESCE(sum(output_tokens),0)::bigint AS output_tokens
             FROM chat_daily WHERE ${r.dailyWhere}`,
          ),
          pool.query(
            `SELECT source, COALESCE(sum(requests),0)::int AS requests, COALESCE(sum(input_tokens),0)::bigint AS input_tokens,
                    COALESCE(sum(output_tokens),0)::bigint AS output_tokens
             FROM chat_daily WHERE ${r.dailyWhere} GROUP BY source ORDER BY source`,
          ),
          pool.query(
            `SELECT u.email, u.name, COALESCE(sum(c.count),0)::int AS count
             FROM chat_usage c LEFT JOIN users u ON u.email = c.email
             WHERE c.email NOT LIKE 'prepped:%' AND ${r.dailyWhere.replace(/\bday\b/g, "c.day")}
             GROUP BY u.email, u.name ORDER BY count DESC LIMIT 5`,
          ),
          pool.query(
            `SELECT touchpoint, COALESCE(sum(shown),0)::int AS shown, COALESCE(sum(clicked),0)::int AS clicked
             FROM chat_cta WHERE ${r.dailyWhere} GROUP BY touchpoint ORDER BY touchpoint`,
          ),
          pool.query(`SELECT round(avg(rating)::numeric, 2) AS avg, count(*)::int AS n FROM chat_feedback WHERE ${r.fbWhere}`),
        ])
        return {
          ...r,
          u: usage.rows[0] ?? { requests: 0, input_tokens: 0, output_tokens: 0 },
          bySource: bySource.rows,
          top: top.rows,
          cta: cta.rows,
          avg: avg.rows[0] ?? { avg: null, n: 0 },
        }
      }),
    )

    const [fb, paused, preppedPaused, tokens] = await Promise.all([
      pool.query(`SELECT rating, comment, scope, created_at FROM chat_feedback ORDER BY created_at DESC LIMIT 50`),
      isPaused(pool),
      pool.query("SELECT value FROM settings WHERE key = 'prepped_chat_paused'").then((r) => r.rows[0]?.value === "true"),
      listMcpTokens(pool),
    ])

    const priceIn = parseFloat(process.env.CHAT_PRICE_INPUT_PER_M || "0.10")
    const priceOut = parseFloat(process.env.CHAT_PRICE_OUTPUT_PER_M || "0.40")
    const cost = (i: number, o: number) => ((i / 1e6) * priceIn + (o / 1e6) * priceOut).toFixed(3)
    const pct = (v: number, max: number) => Math.min(100, Math.round((v / max) * 100))

    const tabsHtml = `
      <style>
        .chat-tabs { display: inline-flex; gap: 0.25rem; padding: 0.25rem; border: 1px solid var(--lightgray); border-radius: 8px; margin-top: 1.5rem; background: var(--light); }
        .chat-tab { border: none; background: transparent; color: var(--gray); padding: 0.45rem 0.9rem; border-radius: 6px; font-weight: 600; cursor: pointer; margin: 0; font-size: 0.9rem; }
        .chat-tab:hover { color: var(--dark); }
        .chat-tab.is-active { background: var(--secondary); color: var(--light); }
        .chat-range-panel[hidden] { display: none; }
      </style>
      <div class="chat-tabs" role="tablist" aria-label="Statistics range">
        ${rangeResults
          .map(
            (r, i) =>
              `<button type="button" class="chat-tab${i === 0 ? " is-active" : ""}" role="tab" aria-selected="${i === 0}" data-range-tab="${r.key}">${r.label}</button>`,
          )
          .join("")}
      </div>
      ${rangeResults
        .map((r, i) => {
          const isToday = r.key === "today"
          const reqSub = isToday ? ` (${pct(r.u.requests, limitsConfig.globalDailyRequests)}% of cap)` : ""
          const inSub = isToday ? ` (${pct(Number(r.u.input_tokens), limitsConfig.globalDailyInputTokens)}%)` : ""
          return `
          <div class="chat-range-panel" data-range-panel="${r.key}"${i === 0 ? "" : " hidden"}>
            <div class="stats-grid" style="margin-top:1rem;">
              <div class="stat-card"><div class="stat-value">${r.u.requests}</div><div class="stat-label">Questions ${r.heading}${reqSub}</div></div>
              <div class="stat-card"><div class="stat-value">${Number(r.u.input_tokens).toLocaleString("en")}</div><div class="stat-label">Input tokens ${r.heading}${inSub}</div></div>
              <div class="stat-card"><div class="stat-value">${Number(r.u.output_tokens).toLocaleString("en")}</div><div class="stat-label">Output tokens ${r.heading}</div></div>
              <div class="stat-card"><div class="stat-value">$${cost(Number(r.u.input_tokens), Number(r.u.output_tokens))}</div><div class="stat-label">Est. cost ${r.heading}</div></div>
              <div class="stat-card"><div class="stat-value">${r.avg.avg ?? "—"}</div><div class="stat-label">Avg rating (${r.avg.n})</div></div>
            </div>
            <div class="card">${
              r.bySource.length
                ? `<table><thead><tr><th>Source</th><th>Questions</th><th>Input tokens</th><th>Output tokens</th><th>Est. cost</th></tr></thead><tbody>${r.bySource
                    .map(
                      (b: any) =>
                        `<tr><td>${esc(b.source)}</td><td>${b.requests}</td><td>${Number(b.input_tokens).toLocaleString("en")}</td><td>${Number(b.output_tokens).toLocaleString("en")}</td><td>$${cost(Number(b.input_tokens), Number(b.output_tokens))}</td></tr>`,
                    )
                    .join("")}</tbody></table>`
                : `<div class="empty-state">No usage (${r.heading}).</div>`
            }</div>
            <p><small>Cost is an estimate from CHAT_PRICE_INPUT_PER_M / CHAT_PRICE_OUTPUT_PER_M (USD per 1M tokens). The real numbers are in Google Cloud billing.</small></p>

            <h2>Top users (${r.heading})</h2>
            <div class="card">${
              r.top.length
                ? `<table><thead><tr><th>Name</th><th>Email</th><th>Questions</th></tr></thead><tbody>${r.top
                    .map((u: any) => `<tr><td>${esc(u.name || "—")}</td><td>${esc(u.email)} <small>(${anonId(u.email)})</small></td><td>${u.count}</td></tr>`)
                    .join("")}</tbody></table>`
                : `<div class="empty-state">No questions (${r.heading}).</div>`
            }</div>

            <h2>Prepped CTAs (${r.heading})</h2>
            <div class="card">${
              r.cta.length
                ? `<table><thead><tr><th>Touchpoint</th><th>Shown</th><th>Clicked</th><th>CTR</th></tr></thead><tbody>${r.cta
                    .map(
                      (c: any) =>
                        `<tr><td>${esc(c.touchpoint)}</td><td>${c.shown}</td><td>${c.clicked}</td><td>${c.shown ? ((c.clicked / c.shown) * 100).toFixed(1) + "%" : "—"}</td></tr>`,
                    )
                    .join("")}</tbody></table>`
                : `<div class="empty-state">No CTA events (${r.heading}).</div>`
            }</div>
          </div>`
        })
        .join("")}
      <script>
        (function () {
          var tabs = document.querySelectorAll('[data-range-tab]');
          var panels = document.querySelectorAll('[data-range-panel]');
          tabs.forEach(function (tab) {
            tab.addEventListener('click', function () {
              var key = tab.getAttribute('data-range-tab');
              tabs.forEach(function (t) {
                var on = t === tab;
                t.classList.toggle('is-active', on);
                t.setAttribute('aria-selected', on ? 'true' : 'false');
              });
              panels.forEach(function (p) {
                p.hidden = p.getAttribute('data-range-panel') !== key;
              });
            });
          });
        })();
      </script>
    `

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

      <div class="card" style="display:flex;align-items:center;justify-content:space-between;gap:1rem;">
        <div><strong>Ask Flo in Prepped:</strong> ${preppedPaused ? '<span class="status-badge status-blocked">Paused</span>' : preppedLimits.enabled ? '<span class="status-badge status-approved">Live</span>' : '<span class="status-badge status-user">Off</span>'}
          ${preppedLimits.enabled ? "" : " <small>(PREPPED_CHAT_ENABLED is not true)</small>"}
          <br><small>${preppedLimits.tierDaily.free}/${preppedLimits.tierDaily.class}/${preppedLimits.tierDaily.all} per day (free/class/all) · global ${preppedLimits.globalDailyRequests} questions/day</small></div>
        <form action="/admin/chat/prepped-pause" method="POST" style="margin:0;">
          <input type="hidden" name="paused" value="${preppedPaused ? "false" : "true"}">
          <button type="submit" class="${preppedPaused ? "button-approve" : "button-decline"}" style="margin:0;">${preppedPaused ? "Resume Prepped chat" : "Pause Prepped chat"}</button>
        </form>
      </div>

      ${tabsHtml}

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

  app.post("/admin/chat/prepped-pause", requireAdmin, sameOrigin, safe(async (req, res) => {
    await setPreppedPaused(pool, req.body?.paused === "true")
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
