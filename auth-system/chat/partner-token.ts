/**
 * Verification of the short-lived HS256 token Prepped's `ask-flo-token` edge function issues.
 * Node crypto only. Signed with PREPPED_CHAT_SECRET.
 */
import crypto from "crypto"
import type { PreppedTier } from "./types"

export interface PartnerClaims {
  sub: string
  tier: PreppedTier
  cls: string
  qid?: string
  exp: number
}

export type VerifyResult = { ok: true; claims: PartnerClaims } | { ok: false; reason: string }

const LEEWAY_S = 30
const TIERS = new Set(["free", "class", "all"])
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const SUB = /^(user|device):[0-9A-Za-z-]{1,64}$/

export function getPartnerSecret(): string | null {
  const s = process.env.PREPPED_CHAT_SECRET
  return s && s.length >= 32 ? s : null
}

function b64urlDecode(s: string): Buffer | null {
  if (!/^[A-Za-z0-9_-]*$/.test(s)) return null
  return Buffer.from(s, "base64url")
}

export function verifyPartnerToken(
  token: string,
  secret: string,
  nowMs = Date.now(),
): VerifyResult {
  const fail = (reason: string): VerifyResult => ({ ok: false, reason })
  if (!secret) return fail("no secret")
  if (typeof token !== "string" || token.length > 2048) return fail("malformed")
  const parts = token.split(".")
  if (parts.length !== 3) return fail("malformed")
  const [h, p, sig] = parts
  const headerBuf = b64urlDecode(h)
  const payloadBuf = b64urlDecode(p)
  const sigBuf = b64urlDecode(sig)
  if (!headerBuf || !payloadBuf || !sigBuf) return fail("malformed")
  let header: any
  let payload: any
  try {
    header = JSON.parse(headerBuf.toString("utf8"))
    payload = JSON.parse(payloadBuf.toString("utf8"))
  } catch {
    return fail("malformed")
  }
  if (!header || header.alg !== "HS256") return fail("alg")
  const expected = crypto.createHmac("sha256", secret).update(`${h}.${p}`).digest()
  if (sigBuf.length !== expected.length || !crypto.timingSafeEqual(sigBuf, expected))
    return fail("signature")
  if (!payload || typeof payload !== "object") return fail("malformed")
  if (payload.iss !== "prepped") return fail("iss")
  const aud = payload.aud
  if (
    !(
      aud === "prepped-chat" ||
      (Array.isArray(aud) && aud.length === 1 && aud[0] === "prepped-chat")
    )
  )
    return fail("aud")
  if (typeof payload.exp !== "number" || !Number.isFinite(payload.exp)) return fail("exp")
  if (payload.exp + LEEWAY_S < nowMs / 1000) return fail("expired")
  if (typeof payload.sub !== "string" || !SUB.test(payload.sub)) return fail("sub")
  if (typeof payload.tier !== "string" || !TIERS.has(payload.tier)) return fail("tier")
  if (typeof payload.cls !== "string" || !payload.cls || payload.cls.length > 100)
    return fail("cls")
  if (payload.qid !== undefined && (typeof payload.qid !== "string" || !UUID.test(payload.qid)))
    return fail("qid")
  return {
    ok: true,
    claims: {
      sub: payload.sub,
      tier: payload.tier,
      cls: payload.cls,
      qid: payload.qid,
      exp: payload.exp,
    },
  }
}
