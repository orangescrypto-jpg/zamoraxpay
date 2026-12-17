// lib/fetch-with-retry.ts
// Shared network resilience helper. Wraps fetch() with:
//   1. A timeout (fetch alone will hang forever on a dead connection —
//      common on 2G/3G Nigerian networks where a request neither
//      succeeds nor fails, it just stalls).
//   2. Automatic retry with exponential backoff + jitter, but ONLY for
//      failures that are actually safe/likely to be transient
//      (network drop, timeout, 502/503/504). We never retry 4xx client
//      errors (bad request, auth failure, validation) since retrying
//      those just repeats the same failure.
//   3. Retry is skipped by default for non-idempotent methods (POST,
//      PATCH, DELETE) unless the caller explicitly opts in, since
//      blindly retrying "create shipment" or "charge card" on a flaky
//      connection can double-submit. GET/HEAD retry by default.
//
// Usage:
//   const res = await fetchWithRetry(url, { method: "GET" })
//   const res = await fetchWithRetry(url, { method: "POST", body }, { retryUnsafe: true })

export interface FetchWithRetryOptions {
  /** Max attempts including the first try. Default 3. */
  retries?: number
  /** Per-attempt timeout in ms. Default 10000 (10s). */
  timeoutMs?: number
  /** Base delay in ms for exponential backoff. Default 500. */
  baseDelayMs?: number
  /** Allow retrying non-idempotent methods (POST/PATCH/DELETE). Default false. */
  retryUnsafe?: boolean
}

const IDEMPOTENT_METHODS = new Set(["GET", "HEAD", "OPTIONS"])
const RETRYABLE_STATUS = new Set([408, 429, 500, 502, 503, 504])

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/** Adds jitter so many parallel requests don't retry in lockstep (thundering herd). */
function backoffDelay(attempt: number, baseDelayMs: number) {
  const exp = baseDelayMs * 2 ** attempt
  const jitter = Math.random() * baseDelayMs
  return exp + jitter
}

/**
 * Reads Retry-After from a 429/503 response, if present, and returns
 * the wait time in ms. Providers that actually tell us how long to
 * wait (Retry-After: 30, or an HTTP-date) should always win over our
 * own blind exponential guess — guessing is what caused repeated 429s
 * against Pairgate even after backing off, because our fixed delays
 * had no relationship to their actual rate-limit window. Returns null
 * if the header is absent or unparseable, so the caller falls back to
 * backoffDelay as before.
 */
function retryAfterMs(res: Response): number | null {
  const header = res.headers.get("Retry-After")
  if (!header) return null
  const asSeconds = Number(header)
  if (Number.isFinite(asSeconds)) return Math.max(0, asSeconds * 1000)
  const asDate = Date.parse(header)
  if (!Number.isNaN(asDate)) return Math.max(0, asDate - Date.now())
  return null
}

/**
 * Floor applied to a 429 retry wait when the provider sends no
 * Retry-After header (common for a raw rate-limiter HTML page that
 * never reaches the provider's own API layer, e.g. Pairgate's "Too
 * Many Requests" response). Without this, backoffDelay's first-attempt
 * wait is only ~500-750ms, which is shorter than many providers' real
 * per-second window and just produces another immediate 429 — burning
 * the retry budget without ever actually waiting long enough.
 */
const RATE_LIMIT_MIN_BACKOFF_MS = 2500

export async function fetchWithRetry(
  input: string | URL,
  init: RequestInit = {},
  opts: FetchWithRetryOptions = {},
): Promise<Response> {
  const {
    retries = 3,
    timeoutMs = 10_000,
    baseDelayMs = 500,
    retryUnsafe = false,
  } = opts

  const method = (init.method ?? "GET").toUpperCase()
  const canRetry = retryUnsafe || IDEMPOTENT_METHODS.has(method)

  let lastError: unknown

  for (let attempt = 0; attempt < retries; attempt++) {
    const controller = new AbortController()
    // If the caller already passed a signal, respect it alongside ours.
    const externalSignal = init.signal
    const onExternalAbort = () => controller.abort()
    externalSignal?.addEventListener("abort", onExternalAbort)

    const timeout = setTimeout(() => controller.abort(), timeoutMs)

    try {
      const res = await fetch(input, { ...init, signal: controller.signal })
      clearTimeout(timeout)
      externalSignal?.removeEventListener("abort", onExternalAbort)

      // Success or a non-retryable status — return as-is and let the
      // caller handle res.ok / error body, same as a plain fetch() would.
      if (res.ok || !canRetry || !RETRYABLE_STATUS.has(res.status)) {
        return res
      }

      // Retryable status (e.g. 503 while a server restarts) — only
      // retry if we have attempts left, otherwise return the response
      // so the caller sees the real failure instead of a thrown error.
      if (attempt === retries - 1) return res

      const fallbackDelay =
        res.status === 429
          ? Math.max(RATE_LIMIT_MIN_BACKOFF_MS, backoffDelay(attempt, baseDelayMs))
          : backoffDelay(attempt, baseDelayMs)
      await sleep(retryAfterMs(res) ?? fallbackDelay)
      continue
    } catch (err) {
      clearTimeout(timeout)
      externalSignal?.removeEventListener("abort", onExternalAbort)
      lastError = err

      const isAbort = err instanceof Error && err.name === "AbortError"
      const isLastAttempt = attempt === retries - 1

      if (!canRetry || isLastAttempt) {
        if (isAbort) {
          throw new Error(
            `Request timed out after ${timeoutMs}ms (${method} ${String(input)})`,
          )
        }
        // Plain "fetch failed" from Node/undici hides the actual cause
        // (DNS failure, connection refused, TLS error, etc.) in
        // err.cause. Surface it so adapter error messages — and the
        // provider_attempts audit trail — show something actionable
        // instead of a dead-end string.
        if (err instanceof Error) {
          const cause = (err as any).cause
          const causeMsg = cause instanceof Error ? cause.message : cause ? String(cause) : null
          throw new Error(causeMsg ? `${err.message}: ${causeMsg}` : err.message)
        }
        throw err
      }

      await sleep(backoffDelay(attempt, baseDelayMs))
    }
  }

  // Unreachable in practice, but keeps TypeScript happy.
  throw lastError instanceof Error ? lastError : new Error("fetchWithRetry failed")
}
