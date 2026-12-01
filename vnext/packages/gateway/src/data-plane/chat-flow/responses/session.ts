import { withBalanceSession } from "../shared/balance-session"
import { withBackground, type BackgroundExecutor } from "@vibe-core/platform"
import { extractHeaderCredential, resolveCredential, type FullAuthCtx } from "../../../shared/credential-auth.ts"
import { getDataPlaneConfiguration, withFreshConfigurationSnapshot } from "../../../repo/index.ts"
import { ConfigurationUnavailableError } from "../../../repo/configuration-cache.ts"
import { withRequestSignal } from "../../../shared/request-signal.ts"
import { openTransportDump } from "../../../shared/dump/accumulator.ts"
import { startResponsesTurn } from "./serve.ts"
import { isResponsesTurnFailure, type ResponsesTurn } from "./turn.ts"
import { ResponsesLocalContinuation } from "./local-continuation.ts"
import {
  parseResponsesSessionMessage, ResponsesSessionError, responsesSessionErrorEvent, responsesWebSocketErrorEnvelope,
  RESPONSES_WS_KEEP_ALIVE_EVENT, type ResponsesSessionMessage, type ResponsesSessionCreate,
} from "./session-protocol.ts"
import {
  RESPONSES_WS_CLEANUP_TIMEOUT_MS, RESPONSES_WS_DRAIN_TIMEOUT_MS, RESPONSES_WS_KEEP_ALIVE_MS, RESPONSES_WS_MAX_CONTROL_BYTES,
  RESPONSES_WS_MAX_FINISHED_IDS, RESPONSES_WS_MAX_LOCAL_STATE_BYTES, RESPONSES_WS_MAX_OUTBOUND_FRAME_BYTES, RESPONSES_WS_MAX_TURN_EVENT_BYTES,
  RESPONSES_WS_SEND_HIGH_WATER_BYTES, RESPONSES_WS_UNOBSERVABLE_LIFETIME_BYTES, utf8Bytes,
} from "./session-limits.ts"

export { ResponsesSessionError } from "./session-protocol.ts"
export type ResponsesSessionState = "idle" | "running" | "closing" | "closed"
export interface ResponsesSessionAuthorization {
  readonly credential: string
  readonly identity: Pick<FullAuthCtx, "userId" | "apiKeyId" | "authKind">
}
export interface ResponsesSessionTransport {
  readonly pressure: { kind: "observable"; bufferedBytes(): number } | { kind: "unobservable" }
  /** Acceptance by the native runtime, never a peer acknowledgement. */
  sendText(text: string): "accepted" | "backpressured" | "failed"
  close(code: number, reason: string): void
}
export interface ResponsesSessionClock {
  now(): number
  schedule(callback: () => void, milliseconds: number): () => void
}
const clockDefault: ResponsesSessionClock = {
  now: () => Date.now(),
  schedule(callback, milliseconds) { const timer = setTimeout(callback, milliseconds); return () => clearTimeout(timer) },
}
export interface ResponsesSession {
  readonly state: ResponsesSessionState
  receiveText(text: string): void
  receiveBinary(): void
  drain(): void
  close(reason?: unknown): Promise<{ cleanupComplete: boolean }>
}

const invalidAuth = () => new ResponsesSessionError(401, "invalid_api_key", "Invalid API key or session.", 1008)
// A later turn's rejection answers that turn; the socket stays open, as in the reference gateway.
const turnAuthFailure = (eventId?: string) => new ResponsesSessionError(401, "invalid_api_key", "Invalid API key.", undefined, eventId)

/** One sequence space per turn: a keep-alive or interrupt acknowledgement takes
 * a real slot and every later event shifts past it. Upstream numbering is left
 * untouched until the first slot is taken. */
interface DownstreamSequence {
  renumber<T extends Record<string, unknown>>(event: T): T
  take(): number
}
function downstreamSequence(): DownstreamSequence {
  let shift = 0
  let next = 0
  return {
    renumber(event) {
      if (typeof event.sequence_number !== "number") return event
      const sequenceNumber = event.sequence_number + shift
      next = sequenceNumber + 1
      return { ...event, sequence_number: sequenceNumber }
    },
    take() { shift += 1; return next++ },
  }
}
const KEEP_ALIVE = Symbol("keep-alive")
export async function authorizeResponsesSession(request: Request): Promise<ResponsesSessionAuthorization> {
  const url = new URL(request.url)
  if (["key", "api_key", "apiKey", "access_token", "token", "authorization"].some(name => url.searchParams.has(name))) {
    throw new ResponsesSessionError(400, "unsupported_credentials", "WebSocket credentials must use request headers.")
  }
  const credential = extractHeaderCredential(request.headers)
  if (!credential) throw invalidAuth()
  return withFreshConfigurationSnapshot(async () => {
    const auth = await resolveCredential(credential, { requireEnabledOwner: true })
    if (!auth?.userId && !auth?.apiKeyId) throw invalidAuth()
    return { credential, identity: { userId: auth.userId, apiKeyId: auth.apiKeyId, authKind: auth.authKind } }
  })
}

interface Job {
  readonly controller: AbortController
  readonly done: Promise<void>
  readonly resolve: () => void
  readonly sequence: DownstreamSequence
  turn?: ResponsesTurn
  cleanupComplete: boolean
}

export function createResponsesSession(options: {
  readonly authorization: ResponsesSessionAuthorization
  readonly request: { readonly url: string; readonly headers: Headers }
  readonly transport: ResponsesSessionTransport
  readonly background: BackgroundExecutor
  readonly clock?: ResponsesSessionClock
}): ResponsesSession {
  const { transport, background } = options
  const clock = options.clock ?? clockDefault
  const identity = { ...options.authorization.identity }
  const credential = options.authorization.credential
  const headers = new Headers(options.request.headers)
  const path = new URL(options.request.url).pathname
  const local = new ResponsesLocalContinuation(clock.now)
  let state: ResponsesSessionState = "idle"
  let active: Job | undefined
  let settling: Job | undefined
  // Responses that reached a terminal on this connection: a late interrupt for
  // one is moot and ignored without touching any successor.
  const finishedIds = new Set<string>()
  const finished = (id: unknown): void => {
    if (typeof id !== "string") return
    finishedIds.add(id)
    if (finishedIds.size > RESPONSES_WS_MAX_FINISHED_IDS) finishedIds.delete(finishedIds.values().next().value!)
  }
  let closing: Promise<{ cleanupComplete: boolean }> | undefined
  let lifetimeBytes = 0
  let controlBytes = 0
  let backpressured = false
  let wakeDrain: (() => void) | undefined

  function timeout<T>(promise: Promise<T>, milliseconds: number): Promise<T | undefined> {
    return new Promise(resolve => {
      const cancel = clock.schedule(() => resolve(undefined), milliseconds)
      void promise.then(value => { cancel(); resolve(value) }, () => { cancel(); resolve(undefined) })
    })
  }

  function close(reason?: unknown): Promise<{ cleanupComplete: boolean }> {
    if (closing) return closing
    const closed = Promise.withResolvers<{ cleanupComplete: boolean }>()
    closing = closed.promise
    state = "closing"
    local.clear()
    const jobs = [...new Set([active, settling].filter((job): job is Job => job !== undefined))]
    for (const job of jobs) { job.controller.abort(reason); job.turn?.abortController.abort(reason) }
    wakeDrain?.()
    try { transport.close(reason instanceof ResponsesSessionError ? reason.closeCode ?? 1011 : 1000, "Response session closed.") } catch { /* A failed native close is already disconnected. */ }
    void timeout(Promise.all(jobs.map(job => job.done)).then(() => jobs.every(job => job.cleanupComplete)), RESPONSES_WS_CLEANUP_TIMEOUT_MS)
      .then(cleanupComplete => { state = "closed"; closed.resolve({ cleanupComplete: cleanupComplete === true }) })
    return closing
  }

  function sizeFailure(): ResponsesSessionError { return new ResponsesSessionError(413, "output_limit", "Response output exceeds the session byte limit.", 1009) }
  function bufferedBytes(): number {
    if (transport.pressure.kind !== "observable") throw new Error("Buffer introspection is unavailable.")
    const value = transport.pressure.bufferedBytes()
    if (!Number.isFinite(value) || value < 0) throw new ResponsesSessionError(502, "send_failed", "Socket buffer state is unavailable.", 1011)
    return value
  }
  function checkSend(bytes: number): void {
    if (bytes > RESPONSES_WS_MAX_OUTBOUND_FRAME_BYTES) throw sizeFailure()
    if (transport.pressure.kind === "unobservable" && lifetimeBytes + bytes > RESPONSES_WS_UNOBSERVABLE_LIFETIME_BYTES) throw sizeFailure()
  }
  function nativeSend(text: string, bytes: number): void {
    checkSend(bytes)
    // Control replies can be accepted while a turn awaits capacity. Recheck
    // at the synchronous native boundary before adding another frame.
    if (transport.pressure.kind === "observable" && (backpressured || bufferedBytes() + bytes > RESPONSES_WS_SEND_HIGH_WATER_BYTES)) {
      throw new ResponsesSessionError(503, "backpressure_limit", "Socket send buffer limit exceeded.", 1008)
    }
    let accepted: ReturnType<ResponsesSessionTransport["sendText"]>
    try { accepted = transport.sendText(text) } catch { accepted = "failed" }
    if (accepted === "failed") throw new ResponsesSessionError(502, "send_failed", "Socket send failed.", 1011)
    lifetimeBytes += bytes
    if (accepted === "backpressured") backpressured = true
  }

  async function capacity(bytes: number, signal: AbortSignal): Promise<void> {
    checkSend(bytes)
    if (transport.pressure.kind === "unobservable") { signal.throwIfAborted(); return }
    const deadline = clock.now() + RESPONSES_WS_DRAIN_TIMEOUT_MS
    while (backpressured || bufferedBytes() + bytes > RESPONSES_WS_SEND_HIGH_WATER_BYTES) {
      signal.throwIfAborted()
      const remaining = deadline - clock.now()
      if (remaining <= 0) throw new ResponsesSessionError(503, "backpressure_timeout", "Socket backpressure deadline exceeded.", 1008)
      const ready = Promise.withResolvers<boolean>()
      const wake = () => ready.resolve(true)
      wakeDrain = wake
      signal.addEventListener("abort", wake, { once: true })
      try {
        if (await timeout(ready.promise, remaining) === undefined) throw new ResponsesSessionError(503, "backpressure_timeout", "Socket backpressure deadline exceeded.", 1008)
      } finally {
        signal.removeEventListener("abort", wake)
        if (wakeDrain === wake) wakeDrain = undefined
      }
    }
    signal.throwIfAborted()
  }

  function control(event: Record<string, unknown>): void {
    if (state === "closing" || state === "closed") return
    try {
      const text = JSON.stringify(event)
      const bytes = utf8Bytes(text)
      if (controlBytes + bytes > RESPONSES_WS_MAX_CONTROL_BYTES) throw sizeFailure()
      if (transport.pressure.kind === "observable" && (backpressured || bufferedBytes() + bytes > RESPONSES_WS_SEND_HIGH_WATER_BYTES)) {
        throw new ResponsesSessionError(503, "backpressure_timeout", "Socket cannot accept a protocol error.", 1008)
      }
      nativeSend(text, bytes)
      controlBytes += bytes
    } catch (error) { void close(error) }
  }

  async function run(job: Job, previous: Job | undefined, message: ResponsesSessionCreate, text: string): Promise<void> {
    const tag = <T extends Record<string, unknown>>(event: T): T => message.eventId !== undefined ? { ...event, event_id: message.eventId } : event
    try {
      if (previous) {
        const finished = await timeout(previous.done.then(() => previous.cleanupComplete), RESPONSES_WS_CLEANUP_TIMEOUT_MS)
        if (finished !== true) throw new ResponsesSessionError(503, "cleanup_timeout", "Previous response cleanup did not finish.", 1011)
      }
      job.controller.signal.throwIfAborted()
      // Do not start another inference while the prior accepted send is blocked.
      await capacity(0, job.controller.signal)
      await withFreshConfigurationSnapshot(async () => {
        job.controller.signal.throwIfAborted()
        const auth = await resolveCredential(credential, { requireEnabledOwner: true })
        if (!auth || (!auth.userId && !auth.apiKeyId)) throw turnAuthFailure(message.eventId)
        if (auth.userId !== identity.userId || auth.apiKeyId !== identity.apiKeyId || auth.authKind !== identity.authKind) throw turnAuthFailure(message.eventId)
        job.controller.signal.throwIfAborted()
        const apiKey = auth.apiKeyId ? await getDataPlaneConfiguration().apiKeys.getById(auth.apiKeyId) : null
        const dump = apiKey ? openTransportDump({ method: "WS", path, headers }, apiKey, { bytes: new TextEncoder().encode(text), streamError: null }, background) : null
        let sourceJson: string | undefined
        let compactTriggered = false
        const turn = startResponsesTurn({
          raw: message.raw, auth: withBalanceSession(auth, "responses", message.raw, headers), warmup: message.warmup, localContinuation: local,
          retainInputHistory: false,
          signal: job.controller.signal, dump,
          obsCtx: { apiKeyId: auth.apiKeyId, userAgent: headers.get("user-agent") ?? undefined, requestId: crypto.randomUUID() },
          userAgent: headers.get("user-agent") ?? undefined,
          onPrepared(payload, compact) {
            compactTriggered = compact
            const json = JSON.stringify(payload)
            sourceJson = utf8Bytes(json) <= RESPONSES_WS_MAX_LOCAL_STATE_BYTES ? json : undefined
            if (message.warmup && (!sourceJson || !local.candidate(`resp_${"0".repeat(32)}`, payload, [], compact))) {
              throw new ResponsesSessionError(413, "local_state_limit", "Warmup exceeds the connection-local state limit.", undefined, message.eventId)
            }
          },
        })
        job.turn = turn
        if (job.controller.signal.aborted) turn.abortController.abort()
        const ready = await turn.ready
        let turnBytes = 0
        let delivered = false
        let candidate: string | undefined
        let completedId: string | undefined
        let streamed = false
        const sendTurnFrame = async (event: Record<string, unknown>): Promise<void> => {
          const serialized = JSON.stringify(event)
          const bytes = utf8Bytes(serialized)
          if (turnBytes + bytes > RESPONSES_WS_MAX_TURN_EVENT_BYTES) throw sizeFailure()
          await capacity(bytes, job.controller.signal)
          nativeSend(serialized, bytes)
          turn.recordSentPayloadBytes(bytes)
          turnBytes += bytes
        }
        // Long reasoning streams nothing for minutes. A server text frame keeps
        // both Codex's idle timer and the Cloudflare path alive; it waits for the
        // turn's first event and is skipped rather than queued under pressure.
        const keepAlive = (): void => {
          if (!streamed || state === "closing" || state === "closed") return
          if (transport.pressure.kind === "observable" && (backpressured || bufferedBytes() + 256 > RESPONSES_WS_SEND_HIGH_WATER_BYTES)) return
          const serialized = JSON.stringify(tag({ type: RESPONSES_WS_KEEP_ALIVE_EVENT, sequence_number: job.sequence.take() }))
          const bytes = utf8Bytes(serialized)
          nativeSend(serialized, bytes)
          turn.recordSentPayloadBytes(bytes)
          turnBytes += bytes
        }
        const nextOrKeepAlive = (pending: Promise<IteratorResult<unknown>>): Promise<IteratorResult<unknown> | typeof KEEP_ALIVE> =>
          new Promise((resolve, reject) => {
            const cancel = clock.schedule(() => resolve(KEEP_ALIVE), RESPONSES_WS_KEEP_ALIVE_MS)
            pending.then(value => { cancel(); resolve(value) }, error => { cancel(); reject(error) })
          })
        const iterator = turn.events
        let exhausted = false
        let pending: Promise<IteratorResult<unknown>> = iterator.next()
        void pending.catch(() => {})
        try {
          while (true) {
            const step = await nextOrKeepAlive(pending)
            job.controller.signal.throwIfAborted()
            if (step === KEEP_ALIVE) { keepAlive(); continue }
            if (step.done) { exhausted = true; break }
            const original = step.value as Record<string, unknown>
            let event: Record<string, unknown> = original
            if (event.type === "error") {
              const error = event.error && typeof event.error === "object" ? event.error as Record<string, unknown>
                : { type: "api_error", code: "response_failed", message: typeof event.message === "string" ? event.message : "Response failed." }
              // A rejected request answers with the spec's error envelope and its
              // retry hint; the turn's own failure is a 500; an upstream `error`
              // event mid-stream is forwarded as the upstream sent it.
              if (ready.status >= 400) event = responsesWebSocketErrorEnvelope(ready.status, error, ready.headers?.get("retry-after"))
              else if (isResponsesTurnFailure(original)) {
                event = responsesWebSocketErrorEnvelope(500, { type: "internal_error", code: "internal_error", message: typeof original.message === "string" ? original.message : "Response stream failed." })
              }
            }
            event = tag(job.sequence.renumber(event))
            await sendTurnFrame(event)
            streamed = true
            job.controller.signal.throwIfAborted()
            const response = event.response && typeof event.response === "object" ? event.response as { id?: unknown; output?: unknown; incomplete_details?: { reason?: unknown } | null } : undefined
            const interrupted = event.type === "response.incomplete" && response?.incomplete_details?.reason === "interrupted"
            if (event.type === "response.completed" || interrupted) {
              if (response && typeof response.id === "string" && Array.isArray(response.output)) {
                completedId = response.id
                finished(response.id)
                candidate = sourceJson ? local.candidate(response.id, JSON.parse(sourceJson) as Record<string, unknown>, response.output, compactTriggered) : undefined
              }
              delivered = true
              // Native acceptance precedes publication; the next admitted job
              // waits this exact completion before resolving local state.
              settling = job
              if (active === job) { active = undefined; if (state === "running") state = "idle" }
            } else if (event.type === "response.incomplete" || event.type === "response.failed") finished(response?.id)
            pending = iterator.next()
            void pending.catch(() => {})
          }
        } finally {
          if (!exhausted) { turn.abortController.abort(); void iterator.return(undefined).catch(() => {}) }
        }
        const completion = await turn.completion
        job.cleanupComplete = completion.cleanupComplete
        if (delivered && completedId && completion.outcome === "completed" && completion.cleanupComplete && !job.controller.signal.aborted) {
          local.publish(completedId, candidate)
        } else local.clear()
        if (!completion.cleanupComplete) throw new ResponsesSessionError(503, "cleanup_incomplete", "Response cleanup did not finish.", 1011)
      })
    } catch (error) {
      local.clear()
      job.turn?.abortController.abort(error)
      if (!job.controller.signal.aborted) {
        if (error instanceof ResponsesSessionError && error.closeCode) {
          // A transport-level failure: the socket cannot carry more frames.
          if (!job.turn) control(tag(responsesSessionErrorEvent(error)))
          void close(error)
        } else {
          // A failed turn answers with an error envelope and the socket stays
          // open for the next turn, as in the reference gateway.
          control(tag(error instanceof ResponsesSessionError ? responsesSessionErrorEvent(error)
            : error instanceof ConfigurationUnavailableError ? responsesSessionErrorEvent(new ResponsesSessionError(503, "configuration_unavailable", "Gateway configuration temporarily unavailable."))
            : responsesWebSocketErrorEnvelope(500, { type: "internal_error", code: "internal_error", message: error instanceof Error ? error.message : "Response processing failed." })))
        }
      }
    } finally {
      if (job.turn) {
        const completion = await timeout(job.turn.completion, RESPONSES_WS_CLEANUP_TIMEOUT_MS)
        job.cleanupComplete = completion?.cleanupComplete === true
      }
      if (active === job) { active = undefined; if (state === "running") state = "idle" }
      if (settling === job) settling = undefined
      job.resolve()
    }
  }

  return {
    get state() { return state },
    receiveText(text) {
      if (state === "closing" || state === "closed") return
      let message: ResponsesSessionMessage
      try { message = parseResponsesSessionMessage(text) }
      catch (error) {
        const problem = error instanceof ResponsesSessionError ? error : new ResponsesSessionError(400, "invalid_request", "Invalid response message.")
        control(responsesSessionErrorEvent(problem))
        if (problem.closeCode) void close(problem)
        return
      }
      if (message.type === "response.interrupt") {
        const eventId = message.eventId !== undefined ? { event_id: message.eventId } : {}
        const job = active
        const result = job?.turn?.interrupt(message.responseId) ?? "not_found"
        // The acknowledgement takes the next slot in the interrupted turn's
        // sequence; the turn then ends with `response.incomplete`.
        if (result === "accepted" && job) control({ type: "response.interrupt.accepted", response_id: message.responseId, sequence_number: job.sequence.take(), ...eventId })
        // A completion can cross the interrupt in flight: an interrupt for a
        // response that already ended, or one already interrupted, is moot.
        else if (result === "not_found" && !finishedIds.has(message.responseId)) {
          control({ ...responsesSessionErrorEvent(new ResponsesSessionError(400, "response_not_found", "The response to interrupt is not active on this connection.")), ...eventId })
        }
        return
      }
      if (active) { control(responsesSessionErrorEvent(new ResponsesSessionError(409, "response_in_progress", "A response is already in progress.", undefined, message.eventId))); return }
      const completion = Promise.withResolvers<void>()
      const job: Job = { controller: new AbortController(), done: completion.promise, resolve: () => completion.resolve(), sequence: downstreamSequence(), cleanupComplete: true }
      const previous = settling
      active = job
      state = "running"
      background.waitUntil(job.done)
      void withBackground(background, () => withRequestSignal(job.controller.signal, () => run(job, previous, message, text)))
    },
    receiveBinary() {
      const problem = new ResponsesSessionError(400, "unsupported_frame", "Only JSON text messages are supported.", 1003)
      control(responsesSessionErrorEvent(problem))
      void close(problem)
    },
    drain() { backpressured = false; wakeDrain?.() },
    close,
  }
}
