import { minimatch } from "minimatch"
import { FullSlug, SimpleSlug, joinSegments, simplifySlug, stripSlashes } from "./path"

/**
 * Checks whether a Quartz slug matches any configured `accessControl.protectedRoutes` glob.
 * Mirrors the route-matching behavior in `auth-system/auth-server.ts`.
 */
export function isSlugProtected(
  slug: FullSlug | SimpleSlug | string,
  protectedRoutes?: string[],
): boolean {
  if (!protectedRoutes || protectedRoutes.length === 0) {
    return false
  }

  const raw = stripSlashes(String(slug))
  const simplified = stripSlashes(simplifySlug(raw as FullSlug))
  const candidates = new Set<string>([
    raw,
    `${raw}.html`,
    joinSegments(raw, "index.html"),
    simplified,
    `${simplified}.html`,
    joinSegments(simplified, "index.html"),
  ])

  return protectedRoutes.some((pattern) => {
    for (const candidate of candidates) {
      if (minimatch(candidate, pattern, { dot: true, nocase: true })) {
        return true
      }
    }
    return false
  })
}
