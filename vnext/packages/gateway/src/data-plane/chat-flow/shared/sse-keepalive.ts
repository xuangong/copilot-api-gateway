/**
 * Idle keepalive for client-facing SSE streams.
 *
 * An upstream that has already returned HTTP 200 can then think for minutes
 * without emitting a single event. Every hop in between — Bun's own
 * `idleTimeout`, Cloudflare's edge, nginx, corporate proxies — reads that
 * silence as a dead connection and resets it, which surfaces to the SDK as
 * "The socket connection was closed unexpectedly".
 *
 * Unlike the legacy byte-level heartbeat (old repo's src/lib/sse-heartbeat.ts),
 * this operates on the encoder side of the pipeline: callers own the
 * `ReadableStream` controller and enqueue whole frames, so an injected
 * keepalive can never land mid-frame and no frame-boundary scanner is needed.
 */

const ENC = new TextEncoder()

export const SSE_KEEPALIVE_MS = 15_000

/**
 * Anthropic Messages SDKs treat `ping` as a first-class no-op event. The other
 * protocols have no such event, so they get an SSE comment line instead —
 * every conformant parser drops it, whereas a synthesized `response.*` /
 * chunk frame would corrupt the SDK's state machine.
 */
export const MESSAGES_KEEPALIVE_FRAME = 'event: ping\ndata: {"type":"ping"}\n\n'
export const COMMENT_KEEPALIVE_FRAME = ': keepalive\n\n'
/**
 * GenerateContent defines no keep-alive event, and Google's SDKs reject SSE
 * comments: the Go SDK (Antigravity CLI) requires every `\n\n`-delimited block
 * to start with `data:` and aborts with `invalid stream chunk: : keepalive`.
 * All official SDKs skip an empty event, which still resets proxy idle timers.
 * A lone `\n` would glue onto the next block, so the frame is a whole event.
 */
export const GEMINI_KEEPALIVE_FRAME = '\n\n'

export interface SseKeepalive {
  /** Record real stream activity; resets the idle window. */
  touch(): void
  /** Stop emitting. MUST be called before `controller.close()`. */
  stop(): void
}

export function startSseKeepalive(
  controller: Pick<ReadableStreamDefaultController<Uint8Array>, 'enqueue'> & { readonly desiredSize?: number | null },
  frame: string,
  intervalMs: number = SSE_KEEPALIVE_MS,
  hasCapacity: () => boolean = () => true,
  onBytes?: (bytes: number) => void,
): SseKeepalive {
  const bytes = ENC.encode(frame)
  let lastActivity = Date.now()
  let stopped = false

  const timer = setInterval(() => {
    if (stopped || !hasCapacity()) return
    if (controller.desiredSize !== undefined && (controller.desiredSize ?? 0) < bytes.byteLength) return
    if (Date.now() - lastActivity < intervalMs) return
    try {
      controller.enqueue(bytes)
      onBytes?.(bytes.byteLength)
      lastActivity = Date.now()
    } catch {
      // Client already went away and the controller is closed/errored. Nothing
      // left to keep alive; the source loop will unwind on its own.
      stopped = true
      clearInterval(timer)
    }
  }, intervalMs)

  // Node/Bun only: don't hold the process open for a keepalive timer.
  ;(timer as { unref?: () => void }).unref?.()

  return {
    touch() {
      lastActivity = Date.now()
    },
    stop() {
      stopped = true
      clearInterval(timer)
    },
  }
}
