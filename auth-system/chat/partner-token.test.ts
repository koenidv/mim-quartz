import test from "node:test"
import assert from "node:assert/strict"
import crypto from "crypto"
import { verifyPartnerToken } from "./partner-token"

const SECRET = "a".repeat(64)
const b64 = (o: unknown) =>
  Buffer.from(typeof o === "string" ? o : JSON.stringify(o)).toString("base64url")
const NOW = 1_800_000_000_000
const QID = "123e4567-e89b-42d3-a456-426614174000"

function sign(payload: Record<string, unknown>, opts: { header?: unknown; secret?: string } = {}) {
  const h = b64(opts.header ?? { alg: "HS256", typ: "JWT" })
  const p = b64(payload)
  const sig = crypto
    .createHmac("sha256", opts.secret ?? SECRET)
    .update(`${h}.${p}`)
    .digest("base64url")
  return `${h}.${p}.${sig}`
}
const base = (over: Record<string, unknown> = {}) => ({
  iss: "prepped",
  aud: "prepped-chat",
  sub: "user:123e4567-e89b-42d3-a456-426614174000",
  tier: "class",
  cls: "sim",
  iat: NOW / 1000,
  exp: NOW / 1000 + 600,
  ...over,
})
const verify = (t: string) => verifyPartnerToken(t, SECRET, NOW)

test("valid token (with and without qid)", () => {
  const r = verify(sign(base({ qid: QID })))
  assert.ok(r.ok)
  assert.equal(r.ok && r.claims.qid, QID)
  assert.equal(r.ok && r.claims.cls, "sim")
  assert.ok(verify(sign(base())).ok)
})

test("free tier is accepted for user and device subs", () => {
  assert.ok(verify(sign(base({ tier: "free" }))).ok)
  assert.ok(verify(sign(base({ tier: "free", sub: "device:" + "ab".repeat(16) }))).ok)
})

test("expired (beyond 30 s leeway) is rejected; within leeway accepted", () => {
  const r = verify(sign(base({ exp: NOW / 1000 - 31 })))
  assert.ok(!r.ok && r.reason === "expired")
  assert.ok(verify(sign(base({ exp: NOW / 1000 - 10 }))).ok)
})

test("wrong aud / iss", () => {
  const a = verify(sign(base({ aud: "other" })))
  assert.ok(!a.ok && a.reason === "aud")
  const i = verify(sign(base({ iss: "x" })))
  assert.ok(!i.ok && i.reason === "iss")
})

test("wrong alg (none, HS512) is rejected", () => {
  const n = verify(sign(base(), { header: { alg: "none" } }))
  assert.ok(!n.ok && n.reason === "alg")
  const h = verify(sign(base(), { header: { alg: "HS512" } }))
  assert.ok(!h.ok && h.reason === "alg")
  assert.ok(!verify(`${b64({ alg: "none" })}.${b64(base())}.`).ok)
})

test("bad signature", () => {
  const r = verify(sign(base(), { secret: "b".repeat(64) }))
  assert.ok(!r.ok && r.reason === "signature")
  const t = sign(base())
  assert.ok(!verify(t.slice(0, -2) + "xx").ok)
  assert.ok(!verify(t.replace(/\.[^.]+\./, "." + b64(base({ tier: "all" })) + ".")).ok)
})

test("bad tier / cls / qid / sub / malformed", () => {
  for (const [over, reason] of [
    [{ tier: "gold" }, "tier"],
    [{ tier: undefined }, "tier"],
    [{ cls: "" }, "cls"],
    [{ qid: "not-a-uuid" }, "qid"],
    [{ sub: "admin:1" }, "sub"],
  ] as const) {
    const r = verify(sign(base(over as any)))
    assert.ok(!r.ok && r.reason === reason, `${JSON.stringify(over)} → ${JSON.stringify(r)}`)
  }
  assert.ok(!verify("garbage").ok)
  assert.ok(!verify("a.b.c").ok)
})
