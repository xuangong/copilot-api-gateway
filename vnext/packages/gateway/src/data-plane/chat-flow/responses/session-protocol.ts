import { RESPONSES_WS_MAX_INBOUND_BYTES, utf8Bytes } from "./session-limits.ts"

/** A slug-typed extension frame (as in the reference gateway): every inspected
 * WebSocket reader, Codex included, ignores an unknown type without error. */
export const RESPONSES_WS_KEEP_ALIVE_EVENT = "floway:keep_alive"

export class ResponsesSessionError extends Error {
  constructor(readonly status: number, readonly code: string, message: string, readonly closeCode?: number, readonly eventId?: string) { super(message) }
}
/** `eventId` is the client's correlation id, echoed on every frame it causes. */
export interface ResponsesSessionCreate { readonly type: "response.create"; readonly raw: Record<string, unknown>; readonly warmup: boolean; readonly eventId?: string }
export interface ResponsesSessionInterrupt { readonly type: "response.interrupt"; readonly responseId: string; readonly eventId?: string }
export type ResponsesSessionMessage = ResponsesSessionCreate | ResponsesSessionInterrupt

export function parseResponsesSessionMessage(text: string): ResponsesSessionMessage {
  if (utf8Bytes(text) > RESPONSES_WS_MAX_INBOUND_BYTES) throw new ResponsesSessionError(413, "frame_too_large", "Response message exceeds the byte limit.", 1009)
  let value: unknown
  try { value = JSON.parse(text) } catch { throw new ResponsesSessionError(400, "invalid_json", "Invalid JSON message.") }
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new ResponsesSessionError(400, "invalid_request", "Expected a response.create or response.interrupt object.")
  const raw = value as Record<string, unknown>
  if (raw.event_id !== undefined && typeof raw.event_id !== "string") throw new ResponsesSessionError(400, "invalid_request", "event_id must be a string.")
  const eventId = typeof raw.event_id === "string" ? raw.event_id : undefined
  if (raw.type === "response.interrupt") {
    if (typeof raw.response_id !== "string" || !raw.response_id || raw.mode !== "discard_partial_items") {
      throw new ResponsesSessionError(400, "invalid_request_error", "response.interrupt requires response_id and mode='discard_partial_items'.", undefined, eventId)
    }
    return { type: "response.interrupt", responseId: raw.response_id, ...(eventId !== undefined ? { eventId } : {}) }
  }
  if (raw.type !== "response.create") throw new ResponsesSessionError(400, "unsupported_event", "Only response.create and response.interrupt are supported.")
  for (const field of ["response", "stream_id", "fork", "fork_from", "fork_response_id", "multiplex"]) {
    if (field in raw) throw new ResponsesSessionError(400, "unsupported_feature", `Unsupported WebSocket field: ${field}.`, undefined, eventId)
  }
  if ((raw.stream !== undefined && raw.stream !== true) || (raw.background !== undefined && raw.background !== false)
    || (raw.generate !== undefined && typeof raw.generate !== "boolean")) {
    throw new ResponsesSessionError(400, "unsupported_feature", "Unsupported stream, background or generate mode.", undefined, eventId)
  }
  const warmup = raw.generate === false
  if (warmup && raw.store !== undefined && raw.store !== false) throw new ResponsesSessionError(400, "unsupported_feature", "Warmup supports only connection-local store:false state.", undefined, eventId)
  const { type: _type, generate: _generate, background: _background, stream: _stream, event_id: _eventId, ...payload } = raw
  return { type: "response.create", raw: { ...payload, ...(warmup ? { store: false } : {}), stream: true }, warmup, ...(eventId !== undefined ? { eventId } : {}) }
}

export function responsesSessionErrorEvent(error: ResponsesSessionError): Record<string, unknown> {
  return { type: "error", status: error.status, error: { type: error.status === 401 ? "authentication_error" : error.status >= 500 ? "api_error" : "invalid_request_error", code: error.code, message: error.message },
    ...(error.eventId !== undefined ? { event_id: error.eventId } : {}) }
}

/** A WebSocket error envelope. Codex reads a retry hint from `headers`, so an
 * upstream `Retry-After` is kept there verbatim; no other header is exposed. */
export function responsesWebSocketErrorEnvelope(status: number, error: Record<string, unknown>, retryAfter?: string | null): Record<string, unknown> {
  return { type: "error", status, error, ...(retryAfter ? { headers: { "retry-after": retryAfter } } : {}) }
}
