import type express from "express"

/**
 * CSRF check: the browser-set Origin must match the host this request was sent to
 * (works on localhost, management.koeni.dev and any alias), or the configured BASE_URL.
 * Browsers always send Origin on cross-site POSTs and attackers can't forge it.
 */
export function isSameOrigin(req: express.Request, fallbackOrigin?: string): boolean {
  const origin = req.get("origin")
  if (!origin) return false
  if (fallbackOrigin && origin === fallbackOrigin) return true
  try {
    const requestHost = req.get("x-forwarded-host")?.split(",")[0].trim() || req.get("host")
    return Boolean(requestHost) && new URL(origin).host === requestHost
  } catch {
    return false
  }
}

/** Express 4 doesn't catch async rejections: route them to the error handler instead of crashing. */
export function safe(
  fn: (req: express.Request, res: express.Response, next: express.NextFunction) => Promise<unknown>,
): express.RequestHandler {
  return (req, res, next) => {
    fn(req, res, next).catch((err) => {
      console.error(`[Chat] ${req.method} ${req.path} failed:`, (err as Error)?.message)
      if (res.headersSent) return res.end()
      res.status(500).json({ error: "upstream", message: "Something went wrong." })
    })
  }
}
