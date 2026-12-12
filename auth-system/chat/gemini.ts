/**
 * Minimal Gemini REST client (no SDK).
 *
 * SECURITY: this is the ONLY module that reads GEMINI_API_KEY. The key is sent in the
 * `x-goog-api-key` header (never in the URL) and is never logged or returned.
 */

// Override only for local tests with a mock server.
const API_BASE = process.env.GEMINI_API_BASE || "https://generativelanguage.googleapis.com/v1beta"

export const CHAT_MODEL = process.env.GEMINI_CHAT_MODEL || "gemini-flash-lite-latest"
export const EMBED_MODEL = process.env.GEMINI_EMBED_MODEL || "gemini-embedding-001"
export const EMBED_DIMENSIONS = 768

export class GeminiError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message)
    this.name = "GeminiError"
  }
}

function apiKey(): string {
  const key = process.env.GEMINI_API_KEY
  if (!key) throw new GeminiError(0, "GEMINI_API_KEY is not configured")
  return key
}

export function isGeminiConfigured(): boolean {
  return Boolean(process.env.GEMINI_API_KEY)
}

async function post(path: string, body: unknown, signal?: AbortSignal): Promise<Response> {
  const res = await fetch(`${API_BASE}/${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-goog-api-key": apiKey() },
    body: JSON.stringify(body),
    signal,
  })
  if (!res.ok) {
    // Only status + upstream message, never request headers.
    let message = res.statusText
    try {
      const data = (await res.json()) as any
      message = data?.error?.message || message
    } catch {}
    throw new GeminiError(res.status, message.slice(0, 300))
  }
  return res
}

function normalize(v: number[]): number[] {
  let n = 0
  for (const x of v) n += x * x
  n = Math.sqrt(n) || 1
  return v.map((x) => x / n)
}

/** Embeds up to 100 texts per call (Gemini batch limit). Returns unit vectors. */
export async function embedBatch(
  texts: string[],
  taskType: "RETRIEVAL_DOCUMENT" | "RETRIEVAL_QUERY",
  signal?: AbortSignal,
): Promise<number[][]> {
  if (texts.length === 0) return []
  if (texts.length > 100) throw new Error("embedBatch: max 100 texts")
  const res = await post(
    `models/${EMBED_MODEL}:batchEmbedContents`,
    {
      requests: texts.map((text) => ({
        model: `models/${EMBED_MODEL}`,
        content: { parts: [{ text }] },
        taskType,
        outputDimensionality: EMBED_DIMENSIONS,
      })),
    },
    signal,
  )
  const data = (await res.json()) as { embeddings?: { values: number[] }[] }
  if (!data.embeddings || data.embeddings.length !== texts.length) {
    throw new GeminiError(502, "Unexpected embedding response")
  }
  return data.embeddings.map((e) => normalize(e.values))
}

export interface GenerateUsage {
  inputTokens: number
  outputTokens: number
}

/** Inline image for a user turn (base64, no data: prefix). */
export interface ImagePart {
  mimeType: string
  data: string
}

export interface GenerateRequest {
  system: string
  contents: { role: "user" | "model"; text: string; images?: ImagePart[] }[]
  maxOutputTokens: number
  temperature?: number
  signal?: AbortSignal
}

/**
 * Streams text deltas. The final usage is delivered through `onUsage`
 * (called once, also when the stream is aborted mid-way if usage was seen).
 */
export async function* streamGenerate(
  req: GenerateRequest,
  onUsage: (u: GenerateUsage) => void,
): AsyncGenerator<string> {
  const res = await post(
    `models/${CHAT_MODEL}:streamGenerateContent?alt=sse`,
    {
      systemInstruction: { parts: [{ text: req.system }] },
      contents: req.contents.map((c) => ({
        role: c.role,
        parts: [
          ...(c.images ?? []).map((im) => ({ inlineData: { mimeType: im.mimeType, data: im.data } })),
          { text: c.text },
        ],
      })),
      generationConfig: {
        maxOutputTokens: req.maxOutputTokens,
        temperature: req.temperature ?? 0.3,
      },
    },
    req.signal,
  )
  if (!res.body) throw new GeminiError(502, "Empty stream")

  const reader = res.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ""
  let usage: GenerateUsage | null = null
  try {
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      let idx: number
      while ((idx = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, idx).trim()
        buffer = buffer.slice(idx + 1)
        if (!line.startsWith("data:")) continue
        const payload = line.slice(5).trim()
        if (!payload) continue
        let data: any
        try {
          data = JSON.parse(payload)
        } catch {
          continue
        }
        const um = data.usageMetadata
        if (um) {
          usage = {
            inputTokens: um.promptTokenCount ?? 0,
            outputTokens: (um.candidatesTokenCount ?? 0) + (um.thoughtsTokenCount ?? 0),
          }
        }
        const parts = data.candidates?.[0]?.content?.parts
        if (Array.isArray(parts)) {
          for (const p of parts) {
            if (typeof p.text === "string" && p.text && !p.thought) yield p.text
          }
        }
      }
    }
  } finally {
    try {
      reader.releaseLock()
    } catch {}
    if (usage) onUsage(usage)
  }
}
