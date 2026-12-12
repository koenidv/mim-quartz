import { describe, it } from "node:test"
import assert from "node:assert/strict"
import {
  _resetFeedbackLimiter,
  buildMetrics,
  classifyOutcome,
  costUsd,
  feedbackAllowed,
  principalHash,
  validateFeedback,
} from "./stats"

describe("chat stats helpers", () => {
  it("principalHash is deterministic 16 hex chars and hides input", () => {
    const h = principalHash("prepped:user:12345")
    assert.match(h, /^[0-9a-f]{16}$/)
    assert.equal(h, principalHash("prepped:user:12345"))
    assert.notEqual(h, principalHash("prepped:user:99999"))
  })

  it("costUsd computes token pricing", () => {
    const c = costUsd(1_000_000, 500_000, { inPerM: 0.1, outPerM: 0.4 })
    assert.ok(Math.abs(c - 0.3) < 1e-9)
  })

  it("classifyOutcome covers all outcomes", () => {
    assert.equal(classifyOutcome({ truncated: true, failed: false, timedOut: false, clientGone: false, nSources: 3 }), "truncated")
    assert.equal(classifyOutcome({ truncated: false, failed: true, timedOut: true, clientGone: false, nSources: 3 }), "timeout")
    assert.equal(classifyOutcome({ truncated: false, failed: true, timedOut: false, clientGone: true, nSources: 3 }), "aborted")
    assert.equal(classifyOutcome({ truncated: false, failed: true, timedOut: false, clientGone: false, nSources: 3 }), "upstream_error")
    assert.equal(classifyOutcome({ truncated: false, failed: false, timedOut: false, clientGone: true, nSources: 3 }), "aborted")
    assert.equal(classifyOutcome({ truncated: false, failed: false, timedOut: false, clientGone: false, nSources: 0 }), "no_sources")
    assert.equal(classifyOutcome({ truncated: false, failed: false, timedOut: false, clientGone: false, nSources: 2 }), "ok")
  })

  it("buildMetrics extracts SSE metrics", () => {
    const m = buildMetrics({
      source: "prepped",
      mode: "explain",
      tier: "class",
      principal: "p",
      turn: 1,
      outcome: "ok",
      latencyMs: 1200,
      ttftMs: 340,
      inputTokens: 500,
      outputTokens: 200,
      nSources: 4,
      nImages: 1,
    })
    assert.deepEqual(m, {
      latencyMs: 1200,
      ttftMs: 340,
      inputTokens: 500,
      outputTokens: 200,
      nSources: 4,
      nImages: 1,
      turn: 1,
    })
  })

  it("validateFeedback validates rating, reasons, comment", () => {
    assert.equal(validateFeedback(null).ok, false)
    assert.equal(validateFeedback({ answerId: "abc", rating: "up" }).ok, false)
    assert.equal(validateFeedback({ answerId: "0", rating: "up" }).ok, false)
    assert.equal(validateFeedback({ answerId: "42", rating: "meh" }).ok, false)
    assert.equal(validateFeedback({ answerId: "42", rating: "down", reasons: ["bogus"] }).ok, false)

    const up = validateFeedback({ answerId: "42", rating: "up", reasons: ["wrong"], comment: "ignored" })
    assert.deepEqual(up, { ok: true, value: { answerId: "42", rating: "up", reasons: [], comment: null } })

    const down = validateFeedback({
      answerId: "42",
      rating: "down",
      reasons: ["wrong", "wrong", "unclear"],
      comment: "  missed step 2  ",
    })
    assert.deepEqual(down, {
      ok: true,
      value: { answerId: "42", rating: "down", reasons: ["wrong", "unclear"], comment: "missed step 2" },
    })
  })

  it("feedbackAllowed rate limits per principal per hour", () => {
    _resetFeedbackLimiter()
    const now = 1_700_000_000_000
    for (let i = 0; i < 60; i++) {
      assert.equal(feedbackAllowed("p1", now), true)
    }
    assert.equal(feedbackAllowed("p1", now), false)
    assert.equal(feedbackAllowed("p2", now), true)
    assert.equal(feedbackAllowed("p1", now + 3_600_000), true)
  })
})
