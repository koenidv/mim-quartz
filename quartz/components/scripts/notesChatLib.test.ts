import { test } from "node:test"
import assert from "node:assert"
import {
  parseSSEChunk,
  extractMath,
  cleanCitationTags,
  citedNumbers,
  dateKeyInZone,
  daysUntilExam,
  nearestExam,
  withUtmContent,
  shortClassName,
  pickTeaserClass,
  preparePreppedSlot,
  hasPreppedToken,
  extractPreppedModule,
  stripPreppedToken,
  PREPPED_SLOT,
} from "./notesChatLib"

test("parses split chunks, CRLF, multi-line data", () => {
  const full = 'data: {"type":"sources","items":[]}\n\ndata: {"type":"delta","text":"Hi [1]"}\n\n: ping\n\ndata: {"type":"done","remaining":3,"truncated":false}\n\n'
  let buf = "", got: any[] = []
  for (let i = 0; i < full.length; i += 7) {
    const r = parseSSEChunk(buf + full.slice(i, i + 7)); buf = r.rest; got.push(...r.events)
  }
  assert.deepEqual(got.map((e) => e.type), ["sources", "delta", "done"])
  assert.equal(got[1].text, "Hi [1]")
  const crlf = parseSSEChunk('data: {"type":"delta","text":"a"}\r\n\r\ndata: {"ty')
  assert.equal(crlf.events.length, 1); assert.equal(crlf.rest, 'data: {"ty')
  assert.equal(parseSSEChunk("data: not json\n\n").events.length, 0)
})
test("math extraction", () => {
  const r = extractMath("Cost $x^2$ and $$a+b$$ but $5 and $6 are prices, code `$y$`")
  assert.deepEqual(r.items.slice(0, 2), ["$$a+b$$", "$x^2$"])
  assert.ok(r.text.includes("$5 and $6"))
})
test("citations", () => {
  assert.deepEqual(citedNumbers("a [1] b [2, 3] [1]"), [1, 2, 3])
  assert.equal(cleanCitationTags("See [3, grade_statistics] and [grade_statistics] and [grade_statistics, 2]."), "See [3] and  and [2].")
  assert.deepEqual(citedNumbers("See [3, grade_statistics] and [grade_statistics]."), [3])
})

test("Berlin date key handles the midnight boundary", () => {
  // 23:30 UTC on Dec 4 is already Dec 5 in Berlin (UTC+1)
  assert.equal(dateKeyInZone(new Date("2026-12-04T23:30:00Z")), "2026-12-05")
  assert.equal(dateKeyInZone(new Date("2026-12-04T10:00:00Z")), "2026-12-04")
  // summer time (UTC+2)
  assert.equal(dateKeyInZone(new Date("2026-06-30T22:30:00Z")), "2026-07-01")
})

test("days until exam", () => {
  const now = new Date("2026-12-04T12:00:00Z")
  assert.equal(daysUntilExam("2026-12-17", now), 13)
  assert.equal(daysUntilExam("2026-12-05", now), 1)
  assert.equal(daysUntilExam("2026-12-04", now), 0)
  assert.equal(daysUntilExam("2026-12-03", now), null)
  assert.equal(daysUntilExam(null, now), null)
  assert.equal(daysUntilExam("17.12.2026", now), null)
  // late evening in Berlin: "tomorrow" flips at Berlin midnight, not UTC midnight
  assert.equal(daysUntilExam("2026-12-05", new Date("2026-12-04T23:10:00Z")), 0)
  // across a DST change
  assert.equal(daysUntilExam("2027-04-01", new Date("2027-03-20T12:00:00Z")), 12)
})

test("nearest upcoming exam", () => {
  const now = new Date("2026-12-04T12:00:00Z")
  const mods = {
    a: { examDate: "2027-02-18" },
    b: { examDate: "2026-12-17" },
    c: { examDate: "2026-11-01" },
    d: { examDate: null },
  }
  const n = nearestExam(mods, now)
  assert.equal(n?.slug, "b")
  assert.equal(n?.days, 13)
  assert.equal(nearestExam({ c: { examDate: "2026-11-01" } }, now), null)
  assert.equal(nearestExam({}, now), null)
})

test("utm_content rewriting", () => {
  assert.equal(
    withUtmContent("https://exams.koeni.dev/tum/mim/sim?utm_source=notes&utm_content=x", "banner"),
    "https://exams.koeni.dev/tum/mim/sim?utm_source=notes&utm_content=banner",
  )
  assert.equal(withUtmContent("https://e.dev/a", "empty_state"), "https://e.dev/a?utm_content=empty_state")
  assert.equal(withUtmContent("javascript:alert(1)", "banner"), "")
  assert.equal(withUtmContent("/relative", "banner"), "")
})

test("short class names", () => {
  assert.equal(shortClassName("Strategic & International Management"), "SIM")
  assert.equal(shortClassName("Investment & Financial Management"), "IFM")
  assert.equal(shortClassName("Financial Accounting"), "Financial Accounting")
  assert.equal(shortClassName("Principles of Economics"), "Principles of Economics")
})

test("pickTeaserClass: upcoming exam wins, past/far dates still teased without countdown", () => {
  const now = new Date("2026-12-04T12:00:00+01:00")
  const m = (examDate: string | null, examCount: number) => ({ examDate, examCount })
  // upcoming within window → countdown
  const a = pickTeaserClass({ sim: m("2026-12-17", 24), fa: m("2027-02-22", 10) }, 60, now)
  assert.equal(a?.slug, "sim")
  assert.equal(a?.days, 13)
  // only outdated (past) dates → still teased, most mock exams, no countdown
  const b = pickTeaserClass({ sim: m("2025-12-17", 24), fa: m("2025-02-22", 30) }, 60, now)
  assert.equal(b?.slug, "fa")
  assert.equal(b?.days, null)
  // far-future only → no countdown, still teased
  const c = pickTeaserClass({ ifm: m("2027-09-01", 19) }, 60, now)
  assert.equal(c?.slug, "ifm")
  assert.equal(c?.days, null)
  // nothing with mock exams → null
  assert.equal(pickTeaserClass({ x: m(null, 0) }, 60, now), null)
})


test("Prepped token: first occurrence becomes a slot, others removed, partial token hidden while streaming", () => {
  const t = "Exam is 60 min.\n[[PREPPED]]\nMore text [[PREPPED]] end"
  const out = preparePreppedSlot(t, { allowCard: true })
  assert.equal(out.split(PREPPED_SLOT).length, 2)
  assert.ok(!out.includes("[[PREPPED]]"))
  assert.ok(!preparePreppedSlot(t, { allowCard: false }).includes(PREPPED_SLOT))
  assert.equal(preparePreppedSlot("Some answer [[PREP", { allowCard: true, streaming: true }), "Some answer ")
  assert.equal(preparePreppedSlot("Some answer [", { allowCard: true, streaming: true }), "Some answer ")
  assert.equal(preparePreppedSlot("an array [1]", { allowCard: true, streaming: true }), "an array [1]")
  assert.ok(hasPreppedToken("x [[ prepped ]] y"))
  assert.ok(hasPreppedToken("x [[PREPPED:Financial-Accounting]] y"))
  assert.equal(extractPreppedModule("x [[PREPPED:Financial-Accounting]] y"), "Financial-Accounting")
  assert.equal(extractPreppedModule("x [[PREPPED]] y"), null)
  assert.equal(
    preparePreppedSlot("Some answer [[PREPPED:Financial-Acc", { allowCard: true, streaming: true }),
    "Some answer ",
  )
  assert.equal(
    preparePreppedSlot("Some answer\n[[PREPPED:Financial-Accounting]]", { allowCard: true }),
    `Some answer\n\n\n${PREPPED_SLOT}\n\n`,
  )
  assert.ok(!hasPreppedToken("no card here [[1]]"))
  assert.equal(stripPreppedToken("A\n\n[[PREPPED:Financial-Accounting]]\n\nB"), "A\n\nB")
})
