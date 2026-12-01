/** Exponential backoff on 429/5xx with per-attempt timeout and caller cancellation. */
// Matches `Fetcher` in @vibe-core/upstream exactly, so the gateway's
// fallback-aware fetcher can be injected here without a cast. `url` is a
// string (not string | URL) because that is what every implementation of it
// accepts; fetchWithRetry normalises before calling.
export type FetchLike = ((url: string, init: RequestInit) => Promise<Response>) & {
  /** Optional lifetime owned by an injected transport, including retry waits. */
  readonly signal?: AbortSignal
}

export interface FetchOptions extends RequestInit {
  maxRetries?: number
  /** Retry 429 on the same target (default true). A caller that fails over to
   * another account instead must not hammer the one that is rate-limited. */
  retryRateLimited?: boolean
  /** Retry after a timeout (default true). The request may already have run. */
  retryTimeout?: boolean
  retryDelay?: number
  timeout?: number
  // Named `fetchImpl`, not `fetcher`: Cloudflare's RequestInit already declares
  // a `fetcher` field (a service binding), and this object used to be spread
  // straight into fetch(), so on Workers the runtime saw our retry helper where
  // it expected a binding.
  fetchImpl?: FetchLike
  /**
   * Observer for every attempt that is about to be retried: the response status (429/5xx) or the thrown
   * error (a per-attempt timeout is reported as a `TimeoutError`). Never awaited; its errors are swallowed.
   * The final response or error is not reported here: the caller of fetchWithRetry receives it.
   */
  onRetry?: (attempt: RetriedAttempt) => void
}

export interface RetriedAttempt {
  status?: number
  error?: unknown
}

const timeoutError = (message: string): Error => Object.assign(new Error(message), { name: "TimeoutError" })

function notifyRetry(observer: ((attempt: RetriedAttempt) => void) | undefined, attempt: RetriedAttempt): void {
  try { observer?.(attempt) } catch { /* observation never changes the request */ }
}

function waitForRetry(delay: number, signal?: AbortSignal | null, cleanup?: Promise<void>): Promise<void> {
  if (signal?.aborted) return Promise.reject(signal.reason)
  return new Promise((resolve, reject) => {
    let delayElapsed = false
    let cleanupFinished = cleanup === undefined
    const complete = () => {
      if (!delayElapsed || !cleanupFinished) return
      signal?.removeEventListener("abort", onAbort)
      resolve()
    }
    const onAbort = () => {
      clearTimeout(timer)
      reject(signal?.reason)
    }
    const timer = setTimeout(() => {
      delayElapsed = true
      complete()
    }, delay)
    signal?.addEventListener("abort", onAbort, { once: true })
    void cleanup?.then(
      () => { cleanupFinished = true; complete() },
      () => { cleanupFinished = true; complete() },
    )
  })
}

export async function fetchWithRetry(
  input: string | URL,
  init?: FetchOptions,
): Promise<Response> {
  const { maxRetries = 3, retryDelay = 1000, timeout, fetchImpl = fetch, onRetry, retryRateLimited = true, retryTimeout = true, ...requestInit } = init ?? {}
  const lifetime = (fetchImpl as FetchLike).signal
  const callerSignal = lifetime && init?.signal ? AbortSignal.any([lifetime, init.signal]) : lifetime ?? init?.signal

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    if (callerSignal?.aborted) throw callerSignal.reason
    const timeoutController = timeout ? new AbortController() : undefined
    const signal = timeoutController
      ? callerSignal ? AbortSignal.any([callerSignal, timeoutController.signal]) : timeoutController.signal
      : callerSignal
    const timeoutId = timeoutController
      ? setTimeout(() => timeoutController.abort(), timeout)
      : undefined
    try {
      const response = await fetchImpl(String(input), {
        ...requestInit,
        signal,
      }).finally(() => {
        if (timeoutId !== undefined) clearTimeout(timeoutId)
      })
      if (callerSignal?.aborted) {
        void response.body?.cancel().catch(() => {})
        throw callerSignal.reason
      }

      if (response.status >= 400 && response.status < 500 && response.status !== 429) {
        return response
      }

      if (response.status === 429 || response.status >= 500) {
        if (attempt === maxRetries || (response.status === 429 && !retryRateLimited)) {
          console.log(`[fetch] Failed after ${attempt + 1} attempts: HTTP ${response.status}`)
          return response
        }
        notifyRetry(onRetry, { status: response.status })
        const delay = Math.min(retryDelay * Math.pow(2, attempt), 10000)
        const cleanup = response.body?.cancel().catch(() => {})
        console.log(`[fetch] Attempt ${attempt + 1} got HTTP ${response.status}, retrying in ${delay}ms...`)
        await waitForRetry(delay, callerSignal, cleanup)
        continue
      }

      return response
    } catch (error) {
      if (timeoutId !== undefined) clearTimeout(timeoutId)
      if (callerSignal?.aborted) throw callerSignal.reason
      const isTimeout = timeoutController?.signal.aborted === true
      const errMsg = isTimeout ? `timeout after ${timeout}ms` : (error instanceof Error ? error.message : String(error))

      if (attempt === maxRetries || (isTimeout && !retryTimeout)) {
        console.log(`[fetch] Failed after ${attempt + 1} attempts: ${errMsg}`)
        if (isTimeout) {
          throw timeoutError(`Request timeout after ${timeout}ms (${attempt + 1} attempts)`)
        }
        throw error
      }

      notifyRetry(onRetry, { error: isTimeout ? timeoutError(`Request timeout after ${timeout}ms`) : error })
      const delay = Math.min(retryDelay * Math.pow(2, attempt), 10000)
      console.log(`[fetch] Attempt ${attempt + 1} failed (${errMsg}), retrying in ${delay}ms...`)
      await waitForRetry(delay, callerSignal)
    }
  }

  throw new Error("Max retries exceeded")
}
