import { test } from "node:test"
import assert from "node:assert/strict"
import crypto from "node:crypto"
import http from "node:http"
import express from "express"
import { registerMcp, createMcpToken, listMcpTokens, revokeMcpToken } from "./mcp"
import type { NotesStore, ChatChunk } from "./chat/types"

const sha = (s: string) => crypto.createHash("sha256").update(s).digest("hex")

function fakePool(): any {
  const tokens: any[] = []
  const users = new Map<string, string>()
  let seq = 0
  return {
    tokens,
    users,
    async query(sql: string, params: any[] = []): Promise<any> {
      if (/^\s*INSERT INTO mcp_tokens/i.test(sql)) {
        const row = { id: ++seq, email: params[0], token_hash: params[1], label: params[2], created_at: new Date(), last_used_at: null, revoked_at: null }
        tokens.push(row)
        return { rows: [{ id: row.id }] }
      }
      if (/^\s*SELECT t\.id, t\.token_hash/i.test(sql)) {
        const t = tokens.find((x) => x.token_hash === params[0])
        return { rows: t ? [{ id: t.id, token_hash: t.token_hash, revoked_at: t.revoked_at, role: users.get(t.email) ?? null }] : [] }
      }
      if (/^\s*UPDATE mcp_tokens SET last_used_at/i.test(sql)) {
        const t = tokens.find((x) => x.id === params[0])
        if (t) t.last_used_at = new Date()
        return { rows: [] }
      }
      if (/^\s*UPDATE mcp_tokens SET revoked_at/i.test(sql)) {
        const t = tokens.find((x) => x.id === params[0])
        if (t && !t.revoked_at) t.revoked_at = new Date()
        return { rows: [] }
      }
      if (/^\s*SELECT id, email, label/i.test(sql)) {
        return { rows: tokens.map(({ token_hash, ...r }) => r) }
      }
      throw new Error("unexpected sql " + sql)
    },
  }
}

const chunk = (slug: string, title: string, text: string, anchor = ""): ChatChunk => ({
  id: slug + "#0", hash: "h", slug, title, module: slug.split("/")[0], heading: "Intro", anchor, text,
})
const notes = [
  { slug: "Costs/ABC", title: "Activity-Based Costing", module: "Costs", text: "abc text" },
  { slug: "Costs/Budgeting", title: "Budgeting", module: "Costs", text: "x".repeat(70000) },
  { slug: "Finance/NPV", title: "Net Present Value", module: "Finance", text: "npv text" },
]
const store: NotesStore = {
  getModules: () => [
    { slug: "Costs", title: "Costs", noteCount: 2, suggestions: [] },
    { slug: "Finance", title: "Finance", noteCount: 1, suggestions: [] },
  ],
  getNote: (s) => notes.find((n) => n.slug === s),
  hasModule: (s) => s === "Costs" || s === "Finance",
  hasNote: (s) => notes.some((n) => n.slug === s),
  keywordSearch: (q, o) => {
    const words = q.toLowerCase().split(/\W+/).filter(Boolean)
    return notes
      .filter((n) => !o?.module || n.module === o.module)
      .filter((n) => words.some((w) => (n.slug + n.title + n.text).toLowerCase().includes(w)))
      .map((n) => ({ chunk: chunk(n.slug, n.title, n.text.slice(0, 50), "intro"), score: 1.5 }))
      .slice(0, o?.limit ?? 5)
  },
}

async function serve(enabled: boolean, pool: any, rate?: number) {
  const app = express()
  registerMcp(app, { pool, getStore: () => store, baseUrl: "https://example.test/", enabled, rateLimitPerMinute: rate })
  const server = http.createServer(app)
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r))
  const url = `http://127.0.0.1:${(server.address() as any).port}/mcp`
  return { url, close: () => new Promise<void>((r) => { server.close(() => r()); server.closeAllConnections() }) }
}

const H = (tok?: string) => ({
  "Content-Type": "application/json",
  Accept: "application/json, text/event-stream",
  ...(tok ? { Authorization: `Bearer ${tok}` } : {}),
})
const rpc = (url: string, tok: string | undefined, method: string, params: any = {}, id = 1) =>
  fetch(url, { method: "POST", headers: H(tok), body: JSON.stringify({ jsonrpc: "2.0", id, method, params }) })
const call = async (url: string, tok: string, name: string, args: any) => {
  const r = await rpc(url, tok, "tools/call", { name, arguments: args })
  assert.equal(r.status, 200)
  return (await r.json()).result
}

test("disabled -> 404 for POST and GET", async () => {
  const s = await serve(false, fakePool())
  try {
    assert.equal((await rpc(s.url, "x", "initialize")).status, 404)
    assert.equal((await fetch(s.url)).status, 404)
  } finally { await s.close() }
})

test("auth failures", async () => {
  const pool = fakePool()
  pool.users.set("a@x.de", "admin")
  pool.users.set("b@x.de", "approved")
  pool.users.set("c@x.de", "blocked")
  const good = await createMcpToken(pool, "a@x.de", "l")
  const rev = await createMcpToken(pool, "a@x.de", "l2")
  await revokeMcpToken(pool, rev.id)
  const appr = await createMcpToken(pool, "b@x.de", "l")
  const blk = await createMcpToken(pool, "c@x.de", "l")
  const s = await serve(true, pool)
  try {
    for (const tok of [undefined, "wrong", rev.token, appr.token, blk.token]) {
      const r = await rpc(s.url, tok, "tools/list")
      assert.equal(r.status, 401)
      assert.deepEqual(await r.json(), { error: "unauthorized" })
      assert.equal(r.headers.get("www-authenticate"), null)
    }
    assert.equal((await rpc(s.url, good.token, "tools/list")).status, 200)
    // demotion takes effect immediately
    pool.users.set("a@x.de", "approved")
    assert.equal((await rpc(s.url, good.token, "tools/list")).status, 401)
  } finally { await s.close() }
})

test("valid admin: initialize, tools, errors, GET 405, last_used throttled", async () => {
  const pool = fakePool()
  pool.users.set("a@x.de", "admin")
  const { token } = await createMcpToken(pool, "a@x.de", "l")
  const s = await serve(true, pool)
  try {
    const init = await rpc(s.url, token, "initialize", {
      protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "t", version: "1" },
    })
    assert.equal(init.status, 200)
    assert.equal((await init.json()).result.serverInfo.name, "flos-notes")

    const list = await (await rpc(s.url, token, "tools/list")).json()
    assert.deepEqual(list.result.tools.map((t: any) => t.name).sort(), ["get_note", "list_modules", "search_notes"])

    const mods = await call(s.url, token, "list_modules", {})
    assert.match(mods.content[0].text, /Costs.*2 notes/)

    const res = await call(s.url, token, "search_notes", { query: "budgeting", module: "Costs" })
    assert.match(res.content[0].text, /https:\/\/example\.test\/Costs\/Budgeting#intro/)
    const badMod = await call(s.url, token, "search_notes", { query: "x", module: "Nope" })
    assert.equal(badMod.isError, true)
    assert.match(badMod.content[0].text, /Costs, Finance/)

    const big = await call(s.url, token, "get_note", { slug: "Costs/Budgeting" })
    assert.match(big.content[0].text, /\[truncated\]/)
    const bad = await call(s.url, token, "get_note", { slug: "Costs/Budgetin" })
    assert.equal(bad.isError, true)
    assert.match(bad.content[0].text, /Costs\/Budgeting/)

    const g = await fetch(s.url, { headers: H(token) })
    assert.equal(g.status, 405)
    assert.equal((await fetch(s.url, { method: "DELETE", headers: H(token) })).status, 405)
    assert.equal((await fetch(s.url, { method: "GET" })).status, 401)
    assert.ok(pool.tokens[0].last_used_at)
  } finally { await s.close() }
})

test("rate limit", async () => {
  const pool = fakePool()
  pool.users.set("a@x.de", "admin")
  const { token } = await createMcpToken(pool, "a@x.de", "l")
  const s = await serve(true, pool) // default 60
  try {
    for (let i = 0; i < 60; i++) assert.equal((await rpc(s.url, token, "tools/list", {}, i)).status, 200)
    const r = await rpc(s.url, token, "tools/list")
    assert.equal(r.status, 429)
    assert.ok(Number(r.headers.get("retry-after")) >= 1)
    assert.deepEqual(await r.json(), { error: "rate_limited" })
  } finally { await s.close() }
})

test("createMcpToken stores hash only; list hides hash", async () => {
  const pool = fakePool()
  const { id, token } = await createMcpToken(pool, "a@x.de", "laptop")
  assert.match(token, /^fnm_[A-Za-z0-9_-]{43}$/)
  assert.equal(pool.tokens[0].token_hash, sha(token))
  assert.ok(!JSON.stringify(pool.tokens).includes(token))
  const l = await listMcpTokens(pool)
  assert.equal(l[0].id, id)
  assert.ok(!("token_hash" in l[0]))
})
