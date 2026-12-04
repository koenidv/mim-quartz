/**
 * Integration tests for the abuse controls. Needs a throwaway Postgres:
 *   TEST_DATABASE_URL=postgres://… npx tsx --test auth-system/chat/limits.test.ts
 * (schema from auth-system/db-init.ts). Skipped when TEST_DATABASE_URL is unset.
 */
import test from "node:test"
import assert from "node:assert/strict"
import pg from "pg"

const url = process.env.TEST_DATABASE_URL

process.env.CHAT_DAILY_LIMIT = "3"
process.env.CHAT_PER_MINUTE_LIMIT = "2"
process.env.CHAT_GLOBAL_DAILY_LIMIT = "5"
process.env.CHAT_GLOBAL_CONCURRENCY = "2"
process.env.CHAT_GLOBAL_DAILY_INPUT_TOKENS = "1000"
process.env.NTFY_URL = "http://127.0.0.1:9/disabled" // never notify for real

test("limits", { skip: !url && "TEST_DATABASE_URL not set" }, async (t) => {
  const L = await import("./limits")
  const pool = new pg.Pool({ connectionString: url })
  const reset = async () => {
    await pool.query("DELETE FROM chat_usage; DELETE FROM chat_daily; DELETE FROM settings")
    L._resetInMemoryState()
  }
  t.after(() => pool.end())

  await t.test("one request in flight per user, even under a parallel burst", async () => {
    await reset()
    const results = await Promise.all(Array.from({ length: 10 }, () => L.acquire(pool, "a@x", false)))
    const ok = results.filter((r) => r.ok)
    assert.equal(ok.length, 1)
    assert.ok(results.filter((r) => !r.ok).every((r) => !r.ok && r.code === "busy"))
    ok.forEach((r) => r.ok && r.release())
  })

  await t.test("per-minute window", async () => {
    await reset()
    for (let i = 0; i < 2; i++) {
      const g = await L.acquire(pool, "b@x", false)
      assert.ok(g.ok)
      g.ok && g.release()
    }
    const r = await L.acquire(pool, "b@x", false)
    assert.ok(!r.ok && r.code === "rate_limit" && (r.retryAfterSec ?? 0) > 0)
  })

  await t.test("daily per-user cap is exact; admins exempt from daily but not concurrency", async () => {
    await reset()
    for (let i = 0; i < 3; i++) {
      L._resetInMemoryState() // bypass per-minute window for this test
      const g = await L.acquire(pool, "c@x", false)
      assert.ok(g.ok, `question ${i + 1} should pass`)
      if (g.ok) {
        assert.equal(g.remaining, 2 - i)
        g.release()
      }
    }
    L._resetInMemoryState()
    const r = await L.acquire(pool, "c@x", false)
    assert.ok(!r.ok && r.code === "daily_limit" && r.remaining === 0)
    // global counter was compensated: 3 accepted requests, not 4
    const g = await pool.query("SELECT requests FROM chat_daily")
    assert.equal(g.rows[0].requests, 3)

    L._resetInMemoryState()
    const a1 = await L.acquire(pool, "admin@x", true)
    assert.ok(a1.ok)
    const a2 = await L.acquire(pool, "admin@x", true)
    assert.ok(!a2.ok && a2.code === "busy")
    a1.ok && a1.release()
  })

  await t.test("global concurrency cap", async () => {
    await reset()
    const g1 = await L.acquire(pool, "d1@x", false)
    const g2 = await L.acquire(pool, "d2@x", false)
    const g3 = await L.acquire(pool, "d3@x", false)
    assert.ok(g1.ok && g2.ok)
    assert.ok(!g3.ok && g3.code === "busy")
    g1.ok && g1.release()
    g2.ok && g2.release()
  })

  await t.test("global daily request cap", async () => {
    await reset()
    for (let i = 0; i < 5; i++) {
      const g = await L.acquire(pool, `e${i}@x`, false)
      assert.ok(g.ok)
      g.ok && g.release()
    }
    const r = await L.acquire(pool, "e9@x", false)
    assert.ok(!r.ok && r.code === "global_limit")
    const u = await pool.query("SELECT count FROM chat_usage WHERE email = 'e9@x'")
    assert.equal(u.rowCount, 0, "rejected user must not be charged")
  })

  await t.test("token budget breaker", async () => {
    await reset()
    await L.recordUsage(pool, 1200, 10)
    const r = await L.acquire(pool, "f@x", false)
    assert.ok(!r.ok && r.code === "global_limit")
  })

  await t.test("pause switch", async () => {
    await reset()
    await L.setPaused(pool, true)
    const r = await L.acquire(pool, "g@x", false)
    assert.ok(!r.ok && r.code === "paused")
    await L.setPaused(pool, false)
    const g = await L.acquire(pool, "g@x", false)
    assert.ok(g.ok)
    g.ok && g.release()
  })

  await t.test("refund gives a question back", async () => {
    await reset()
    const g = await L.acquire(pool, "h@x", false)
    assert.ok(g.ok)
    g.ok && g.release()
    await L.refund(pool, "h@x")
    assert.equal(await L.getRemaining(pool, "h@x", false), 3)
  })
})
