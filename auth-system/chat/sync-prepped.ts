/**
 * Regenerates auth-system/chat/prepped-modules.json from the Prepped API — the fallback
 * snapshot used when the server has no PREPPED_READ_API_KEY or the API is unreachable.
 *
 *   PREPPED_READ_API_KEY=sk_… npx tsx auth-system/chat/sync-prepped.ts
 *
 * A read-only key is enough. The module ↔ class mapping is kept from the existing file
 * (`classSlug`); to add a module, add `"<Module-Slug>": { "classSlug": "<prepped class>" }` and re-run.
 */
import fs from "fs"
import path from "path"
import { fileURLToPath } from "url"
import { fetchPreppedCatalog } from "./prepped-catalog"

const FILE = path.join(path.dirname(fileURLToPath(import.meta.url)), "prepped-modules.json")

async function main() {
  const key = process.env.PREPPED_READ_API_KEY || process.env.PREPPED_API_KEY
  if (!key) throw new Error("Set PREPPED_READ_API_KEY (a read-only key is enough)")
  const current = JSON.parse(fs.readFileSync(FILE, "utf-8"))
  const catalog = await fetchPreppedCatalog(key)
  const homeUrl: string = current.homeUrl || "https://exams.koeni.dev/tum/mim"

  const modules: Record<string, unknown> = {}
  for (const [moduleSlug, entry] of Object.entries<any>(current.modules ?? {})) {
    const classSlug = typeof entry === "string" ? entry.split("/").pop() : entry.classSlug
    const info = classSlug ? catalog.get(classSlug) : undefined
    if (!info) {
      console.warn(`! ${moduleSlug}: Prepped class "${classSlug}" not found — skipped`)
      continue
    }
    modules[moduleSlug] = { ...info, url: `${homeUrl.replace(/\/+$/, "")}/${info.classSlug}` }
    console.log(`✓ ${moduleSlug} → ${info.classSlug}: ${info.examCount} exams (${info.freeCount} free), exam ${info.examDate ?? "—"}`)
  }
  fs.writeFileSync(FILE, JSON.stringify({ homeUrl, syncedAt: new Date().toISOString(), modules }, null, 2) + "\n")
  console.log(`wrote ${FILE}`)
}

main().catch((e) => {
  console.error("sync failed:", e.message)
  process.exit(1)
})
