/**
 * Exam grade statistics (transcribed from the grade-distribution screenshots in the notes) so
 * the model can compare how hard exams tend to be — retrieval alone only ever sees a few
 * excerpts, so cross-module comparisons need the whole table in the prompt.
 */
import fs from "fs"
import path from "path"

export const GRADE_KEYS = ["1.0", "1.3", "1.7", "2.0", "2.3", "2.7", "3.0", "3.3", "3.7", "4.0", "4.3", "4.7", "5.0"] as const

export interface GradeExam {
  name: string
  semester: string
  modules: string[]
  counts: Record<string, number>
}

export interface GradeStats {
  exam: GradeExam
  /** Took the exam (graded 1.0–5.0, incl. invalid/cheating as 5.0). */
  attended: number
  /** Share of attendees with ≤ 4.0. */
  passRate: number
  /** Mean grade of attendees. */
  average: number
  /** Share of attendees with 1.0–1.7. */
  topShare: number
  /** Registered (attended + no-shows) who didn't show up. */
  noShowRate: number
}

export function computeStats(exam: GradeExam): GradeStats {
  const c = (k: string) => Number(exam.counts[k]) || 0
  const invalid = c("U")
  let attended = invalid
  let passed = 0
  let sum = invalid * 5
  let top = 0
  for (const k of GRADE_KEYS) {
    const n = c(k)
    const g = Number(k)
    attended += n
    sum += n * g
    if (g <= 4.0) passed += n
    if (g <= 1.7) top += n
  }
  const noShows = c("X")
  const safe = (a: number, b: number) => (b > 0 ? a / b : 0)
  return {
    exam,
    attended,
    passRate: safe(passed, attended),
    average: safe(sum, attended),
    topShare: safe(top, attended),
    noShowRate: safe(noShows, attended + noShows),
  }
}

const DATA_PATH = path.join(path.dirname(new URL(import.meta.url).pathname), "grade-distributions.json")
let cached: GradeStats[] | null = null

export function loadGradeStats(file = DATA_PATH): GradeStats[] {
  if (cached && file === DATA_PATH) return cached
  let exams: GradeExam[] = []
  try {
    exams = (JSON.parse(fs.readFileSync(file, "utf-8")).exams ?? []) as GradeExam[]
  } catch (err) {
    console.error("[Chat] grade-distributions.json unreadable:", (err as Error).message)
  }
  const stats = exams.filter((e) => e && Array.isArray(e.modules) && e.counts).map(computeStats).filter((s) => s.attended > 0)
  if (file === DATA_PATH) cached = stats
  return stats
}

const pct = (x: number) => `${Math.round(x * 100)}%`

/**
 * Prompt block: one line per exam, sorted from highest to lowest pass rate (easiest first), the
 * current module's exam marked. Empty string when there's no data.
 */
export function gradeContext(stats: GradeStats[], currentModule: string | null): string {
  if (!stats.length) return ""
  const sorted = [...stats].sort((a, b) => b.passRate - a.passRate || a.average - b.average)
  const lines = sorted.map((s, i) => {
    const mark = currentModule && s.exam.modules.includes(currentModule) ? " ← current module" : ""
    return `${i + 1}. ${s.exam.name} (${s.exam.semester}): pass rate ${pct(s.passRate)}, average ${s.average.toFixed(1)}, ${pct(s.topShare)} got 1.0–1.7, ${s.attended} took it, ${pct(s.noShowRate)} of registered didn't show${mark}`
  })
  return [
    "<grade_statistics>",
    "Official grade distributions of the most recent exam per module (German scale: 1.0 best, 4.0 lowest pass, 4.3–5.0 fail; rates are of students who took the exam). Ordered from highest to lowest pass rate:",
    ...lines,
    "</grade_statistics>",
  ].join("\n")
}
