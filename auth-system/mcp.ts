/**
 * Private, read-only MCP server (Streamable HTTP, stateless) over the notes index.
 * Admin-only via personal access tokens. Never calls any paid API.
 */
import crypto from "node:crypto"
import express from "express"
import type pg from "pg"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js"
import { z } from "zod"
import type { NotesStore } from "./chat/types"

export interface McpDeps {
  pool: Pick<pg.Pool, "query">
  getStore: () => NotesStore
  baseUrl: string
  enabled: boolean
  /** Default 60. Injectable for tests. */
  rateLimitPerMinute?: number
}

const MAX_NOTE_CHARS = 60_000
const TOUCH_INTERVAL_MS = 60_000
const WINDOW_MS = 60_000

const sha256 = (s: string) => crypto.createHash("sha256").update(s).digest("hex")

function safeEqualHex(a: string, b: string): boolean {
  const ba = Buffer.from(a)
  const bb = Buffer.from(b)
  return ba.length === bb.length && crypto.timingSafeEqual(ba, bb)
}

// ---------------------------------------------------------------------------
// Token management
// ---------------------------------------------------------------------------

export async function createMcpToken(
  pool: Pick<pg.Pool, "query">,
  email: string,
  label: string
): Promise<{ id: number; token: string }> {
  const token = "fnm_" + crypto.randomBytes(32).toString("base64url")
  const res = await pool.query(
    "INSERT INTO mcp_tokens (email, token_hash, label) VALUES ($1, $2, $3) RETURNING id",
    [email, sha256(token), label]
  )
  return { id: Number(res.rows[0].id), token }
}

export async function revokeMcpToken(pool: Pick<pg.Pool, "query">, id: number): Promise<void> {
  await pool.query("UPDATE mcp_tokens SET revoked_at = NOW() WHERE id = $1 AND revoked_at IS NULL", [id])
}

export async function listMcpTokens(pool: Pick<pg.Pool, "query">): Promise<
  Array<{
    id: number
    email: string
    label: string
    created_at: Date
    last_used_at: Date | null
    revoked_at: Date | null
  }>
> {
  const res = await pool.query(
    "SELECT id, email, label, created_at, last_used_at, revoked_at FROM mcp_tokens ORDER BY created_at DESC"
  )
  return res.rows
}

// ---------------------------------------------------------------------------
// Tools
// ---------------------------------------------------------------------------

function textResult(text: string) {
  return { content: [{ type: "text" as const, text }] }
}
function errorResult(text: string) {
  return { content: [{ type: "text" as const, text }], isError: true }
}

function buildServer(store: NotesStore, baseUrl: string): McpServer {
  const base = baseUrl.replace(/\/+$/, "")
  const server = new McpServer({ name: "flos-notes", version: "1.0.0" })
  const annotations = { readOnlyHint: true, destructiveHint: false, openWorldHint: false }

  server.registerTool(
    "list_modules",
    { title: "List modules", description: "List all note modules (topic areas) with slug, title and note count.", annotations },
    async () => {
      const modules = store.getModules().map((m) => ({ slug: m.slug, title: m.title, noteCount: m.noteCount }))
      const text = modules.map((m) => `- ${m.slug}: ${m.title} (${m.noteCount} notes)`).join("\n")
      return textResult(text || "No modules.")
    }
  )

  server.registerTool(
    "search_notes",
    {
      title: "Search notes",
      description:
        "Keyword search over the notes. Returns the best matching excerpts with title, heading, URL and score.",
      inputSchema: {
        query: z.string().min(1).max(300),
        module: z.string().optional().describe("Restrict to a module slug (see list_modules)"),
        limit: z.number().int().min(1).max(10).optional().describe("Max results, default 5"),
      },
      annotations,
    },
    async ({ query, module, limit }) => {
      if (module && !store.hasModule(module)) {
        const slugs = store.getModules().map((m) => m.slug)
        return errorResult(`Unknown module "${module}". Valid modules: ${slugs.join(", ")}`)
      }
      const hits = store.keywordSearch(query, { module, limit: limit ?? 5 }).slice(0, limit ?? 5)
      if (hits.length === 0) return textResult("No results.")
      const text = hits
        .map((h, i) => {
          const c = h.chunk
          const url = `${base}/${c.slug}${c.anchor ? "#" + c.anchor : ""}`
          return [
            `## ${i + 1}. ${c.title}${c.heading ? " › " + c.heading : ""}`,
            `URL: ${url}`,
            `Score: ${h.score.toFixed(3)}`,
            "",
            c.text,
          ].join("\n")
        })
        .join("\n\n---\n\n")
      return textResult(text)
    }
  )

  server.registerTool(
    "get_note",
    {
      title: "Get note",
      description: "Get the full text of a note by slug (e.g. \"Cost-Accounting/Activity-Based-Costing\").",
      inputSchema: { slug: z.string().min(1).max(300) },
      annotations,
    },
    async ({ slug }) => {
      const clean = slug.replace(/^\/+/, "")
      const note = store.getNote(clean)
      if (!note) {
        const suggestions = suggestSlugs(store, clean)
        return errorResult(
          `Note "${slug}" not found.` +
            (suggestions.length ? ` Did you mean: ${suggestions.join(", ")}?` : " Try search_notes to find it.")
        )
      }
      let body = note.text
      if (body.length > MAX_NOTE_CHARS) body = body.slice(0, MAX_NOTE_CHARS) + "\n\n[truncated]"
      return textResult(`# ${note.title}\nURL: ${base}/${note.slug}\n\n${body}`)
    }
  )

  return server
}

function suggestSlugs(store: NotesStore, slug: string): string[] {
  const out: string[] = []
  const add = (s: string) => {
    if (!out.includes(s) && out.length < 5) out.push(s)
  }
  const lower = slug.toLowerCase()
  const words = lower.split(/[^a-z0-9]+/).filter(Boolean)
  try {
    const hits = store.keywordSearch(words.join(" ") || lower, { limit: 10 })
    for (const h of hits) {
      const s = h.chunk.slug.toLowerCase()
      if (s.includes(lower) || lower.includes(s) || words.some((w) => s.includes(w))) add(h.chunk.slug)
    }
    if (out.length < 5) for (const h of hits) add(h.chunk.slug)
  } catch {
    /* ignore */
  }
  return out
}

// ---------------------------------------------------------------------------
// HTTP wiring
// ---------------------------------------------------------------------------

export function registerMcp(app: express.Express, deps: McpDeps): void {
  if (!deps.enabled) return // unknown route -> Express default 404

  const limit = deps.rateLimitPerMinute ?? 60
  const hits = new Map<number, number[]>()
  const lastTouch = new Map<number, number>()

  const reject = (res: express.Response, reason: string) => {
    console.warn(`[MCP] 401 ${reason}`)
    res.status(401).json({ error: "unauthorized" })
  }

  const gate: express.RequestHandler = async (req, res, next) => {
    try {
      const m = /^Bearer\s+(\S+)$/i.exec(req.headers.authorization ?? "")
      if (!m) return reject(res, "missing")
      const hash = sha256(m[1])
      const r = await deps.pool.query(
        `SELECT t.id, t.token_hash, t.revoked_at, u.role
           FROM mcp_tokens t LEFT JOIN users u ON u.email = t.email
          WHERE t.token_hash = $1`,
        [hash]
      )
      const row = r.rows[0]
      if (!row || !safeEqualHex(String(row.token_hash), hash)) return reject(res, "invalid")
      if (row.revoked_at) return reject(res, "revoked")
      if (row.role !== "admin") return reject(res, "role")

      const id = Number(row.id)
      const now = Date.now()

      // sliding-window rate limit
      const recent = (hits.get(id) ?? []).filter((t) => now - t < WINDOW_MS)
      if (recent.length >= limit) {
        hits.set(id, recent)
        const retry = Math.max(1, Math.ceil((WINDOW_MS - (now - recent[0])) / 1000))
        res.set("Retry-After", String(retry))
        return void res.status(429).json({ error: "rate_limited" })
      }
      recent.push(now)
      hits.set(id, recent)

      // last_used_at at most once a minute per token
      if (now - (lastTouch.get(id) ?? 0) >= TOUCH_INTERVAL_MS) {
        lastTouch.set(id, now)
        deps.pool
          .query("UPDATE mcp_tokens SET last_used_at = NOW() WHERE id = $1", [id])
          .catch(() => {})
      }
      next()
    } catch {
      console.error("[MCP] auth error")
      res.status(500).json({ error: "internal_error" })
    }
  }

  const handler: express.RequestHandler = async (req, res) => {
    if (req.method !== "POST") {
      res.set("Allow", "POST")
      return void res.status(405).json({
        jsonrpc: "2.0",
        error: { code: -32000, message: "Method not allowed." },
        id: null,
      })
    }
    try {
      const server = buildServer(deps.getStore(), deps.baseUrl)
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
        enableJsonResponse: true,
      })
      res.on("close", () => {
        void transport.close()
        void server.close()
      })
      await server.connect(transport)
      await transport.handleRequest(req, res, req.body)
    } catch {
      console.error("[MCP] handler error")
      if (!res.headersSent) {
        res.status(500).json({ jsonrpc: "2.0", error: { code: -32603, message: "Internal server error" }, id: null })
      }
    }
  }

  const parseError: express.ErrorRequestHandler = (_err, _req, res, _next) => {
    res.status(400).json({ jsonrpc: "2.0", error: { code: -32700, message: "Parse error" }, id: null })
  }

  app.all("/mcp", gate, express.json({ limit: "64kb" }), handler, parseError)
}
