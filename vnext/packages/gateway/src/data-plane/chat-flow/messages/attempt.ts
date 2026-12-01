import { generateWithCandidateFailover } from '../shared/candidate-failover.ts'
import type { UpstreamPausedSelection } from '../shared/select-binding'
import { upstreamBodyDisposal } from "../shared/producer-ownership"
import { AffinityRoutingUnavailableError } from "../../../shared/affinity/analysis.ts"
import { affinityExecutionState, fetchAffinityUpstream, materializeAffinity, affinityFence, acceptAffinityExecution, type AttemptAffinity, type AffinityPreparationOptions } from "../../shared/affinity-request"
import { selectedTierFrames } from "../shared/execution-tier"
import type { DumpAccumulator } from "../../../shared/dump/accumulator.ts"
import { responsesFormatGuard, responsesFormatMismatchMessage } from '@vibe-llm/provider-llm'
import { TranslatorValidationError } from '@vibe-llm/translate/errors'
import { fetchWithPerformance, observeUpstreamFrames, observeUpstreamJson } from "../shared/performance-upstream"
// vnext/packages/gateway/src/data-plane/chat-flow/messages/attempt.ts
/**
 * Anthropic Messages attempt orchestrator.
 *
 * Mirrors `chat-completions/attempt.ts` (Spec 2 Part 3 Task 1) but specialised
 * for the Messages source:
 *   - source preference is `messages → responses → chat_completions`
 *     (per `pair-selector.ts`)
 *   - identity target (`messages → messages`) parses the upstream SSE body via
 *     `parseMessagesStream`, decorates with `withUpstreamTelemetry({protocol:
 *     'messages'})`, and emits an `LlmEventResult<ProtocolFrame<MessagesStreamEvent>>`
 *   - cross-protocol targets (`messages → responses` / `messages →
 *     chat_completions`) are NOT yet supported natively — Spec 3 Part 4
 *     deleted the legacy `dispatch()` bridge but native cross-protocol
 *     attempts are deferred to Spec 6. We surface a 501-shaped
 *     internal-error result so the failure mode is loud and the abandoned
 *     response is fully accounted for in telemetry.
 *
 * Pre-binding errors (model-not-found, no-eligible-binding, no-translator)
 * deliberately omit `performance` per Spec 3 §6.2 — `respond.ts` skips the
 * perf row in that branch. Post-binding errors (upstream 4xx/5xx, terminal
 * decode failures) carry a `performance` ctx so `recordPerformance` writes
 * `isError=true`.
 */
import { runInterceptors } from '@vibe-core/service'
import type { Invocation, RequestContext } from '@vibe-llm/protocols/common'
import { messagesInterceptors, type MessagesInterceptor } from './interceptors'
import {
  llmEventResult,
  llmInternalErrorResult,
  readUpstreamError,
  type EndpointKey,
  type UpstreamKind,
  type LlmExecuteResult,
  type ModelEndpoints,
} from '@vibe-llm/protocols/common'
import { type ProtocolFrame } from '@vibe-core/result'
import {
  parseMessagesStream,
  type MessagesStreamEvent,
} from '@vibe-llm/protocols/messages'
import { HTTPError, type InboundHeaderMatcher, type ProviderRequest, type ProviderResponse } from '@vibe-llm/provider-llm'
import {
  initialProviderModelKey,
  telemetryModelIdentity,
  modelIdentityResolver,
  upstreamPerformanceContext,
  type AttemptBindingShape,
} from '../shared/attempt-helpers.ts'
import type { TelemetryRequestContext } from '../shared/telemetry-ctx.ts'
import type { SelectBindingAuth } from '../shared/select-binding.ts'
import { withUpstreamTelemetry } from '../shared/upstream-telemetry'
import { modelCatalogUnavailableMessage } from '../../errors/model-catalog.ts'
import { selectBindingForProtocol } from "../shared/select-binding.ts"
import { selectPair } from '../../dispatch/pair-selector.ts'
import { getTranslator, type PairTranslator } from '../../dispatch/translator-registry.ts'
import { traverseTranslation } from '../shared/traverse-translation.ts'
import { pickHubAttempt, type HubAttemptProtocol } from '../shared/hub-attempt-dispatch.ts'
import { invocationSourceApi } from '../shared/invocation-source-api.ts'
import { protectionIdentity, withUpstreamProtection } from '../../../protection/observe.ts'
import { allowedInboundHeaders } from '../../shared/inbound-headers.ts'

// ─── Public types ─────────────────────────────────────────────────────────

export type MessagesAttemptResult = LlmExecuteResult<ProtocolFrame<MessagesStreamEvent>>

// Empty extension keeps the local type name for readability and gives us a
// forward-compatible slot if messages ever needs auth fields the shared
// SelectBindingAuth doesn't carry. The 4 fields (ownerId/pin/copilot/apiKeyId)
// live on SelectBindingAuth.
export type MessagesAttemptAuth = SelectBindingAuth

/**
 * NonStreamPayload is the messages-specific JSON envelope produced when the
 * client did NOT request `stream: true`. The pass-through path returns the
 * upstream body verbatim through `translator.translateBody` (identity for
 * messages → messages).
 */
export interface MessagesAttemptArgs {
  readonly affinity?: AttemptAffinity
  readonly affinityMaterialized?: boolean
  readonly dump?: DumpAccumulator | null
  readonly payload: Record<string, unknown> & { model: string; stream?: boolean }
  readonly auth: MessagesAttemptAuth
  readonly ctx: RequestContext
  readonly telemetryCtx: TelemetryRequestContext
  /**
   * Optional binding selector (testable). Defaults to inline enumeration via
   * `enumerateBindingCandidates({pickTarget: selectPair('messages', e)})`.
   */
  readonly selectBinding?: SelectMessagesBinding
  /** Overridable interceptor chain; defaults to an empty chain (terminal-only). */
  readonly interceptors?: ReadonlyArray<MessagesInterceptor>
  readonly inheritedHeaders?: Record<string, string>
  /**
   * Raw client headers from the inbound HTTP request. Never forwarded wholesale
   * — the attempt filters them through the *resolved* provider's
   * `inboundHeaderAllowlist`, so a provider that declares nothing sees nothing.
   * Only claude-code opts in, because its billing detector keys on the caller's
   * own Claude Code fingerprint surviving to the wire.
   */
  readonly inboundHeaders?: Headers
  readonly snapshotMode?: 'none'
  /**
   * Test seam for cross-protocol dispatch. When the resolved binding routes to
   * a non-`messages` hub, the attempt looks up the hub attempt via this
   * override (if provided) or {@link pickHubAttempt} otherwise. Production
   * code never sets this; tests inject a fake hub attempt to keep the
   * cross-protocol contract independent of the real responses/chat_completions
   * attempt implementations.
   */
  readonly hubAttemptOverride?: (p: HubAttemptProtocol) => { generate: (a: never) => Promise<never> }
}

// Stream-interceptor type re-exported from the registry module (Batch 4: stream
// interceptors port). External callers import `MessagesInterceptor` from
// here for backwards compatibility.
export type { MessagesInterceptor } from './interceptors'

// ─── Binding selection ───────────────────────────────────────────────────

export type SelectMessagesBindingResult =
  | { kind: 'ok'; binding: AttemptBindingShape & { readonly kind?: UpstreamKind; readonly provider: { readonly fetch: (req: ProviderRequest) => Promise<ProviderResponse>; readonly getPricingForModelKey: (k: string) => unknown | null; readonly inboundHeaderAllowlist?: readonly InboundHeaderMatcher[] } }; targetEndpoint: EndpointKey; translator: PairTranslator; bareModel: string }
  | { kind: 'catalog-unavailable'; bareModel: string; failedCatalogs?: readonly string[] }
  | { kind: 'model-not-found'; bareModel: string }
  | { kind: 'no-eligible-binding'; bareModel: string }
  | UpstreamPausedSelection
  | { kind: 'no-translator'; bareModel: string; targetEndpoint: EndpointKey }

export type SelectMessagesBinding = (
  args: { model: string; affinity?: AttemptAffinity; affinityOptions?: AffinityPreparationOptions; auth: MessagesAttemptAuth; dump?: DumpAccumulator | null },
) => Promise<SelectMessagesBindingResult>

const pickTargetForMessages = (endpoints: ModelEndpoints): EndpointKey | null =>
  selectPair('messages', endpoints)

const defaultSelectBinding: SelectMessagesBinding = async ({ model, auth, dump, affinity, affinityOptions }) => {
  return selectBindingForProtocol({
    model, auth, dump, affinity, affinityOptions,
    protocol: "messages", pickTarget: pickTargetForMessages,
  })
}

// ─── Streaming/JSON branching helpers ────────────────────────────────────

interface MessagesNonStreamEnvelope {
  id?: string
  type?: string
  role?: string
  content?: unknown
  model?: string
  stop_reason?: string | null
  stop_details?: { category?: string | null; explanation?: string | null } | null
  stop_sequence?: string | null
  usage?: { input_tokens?: number; output_tokens?: number; cache_creation_input_tokens?: number; cache_read_input_tokens?: number }
}

/**
 * Buffer the upstream body and decode as a Messages JSON envelope. Surfaces a
 * `JSON.parse` error to the caller so attempt.ts's outer try/catch can map it
 * to an internal-error result populated with `performance` ctx (Test 3 of the
 * acceptance battery).
 *
 * Exported for cross-protocol reuse by `gemini/attempt.ts` when its hub target
 * is `messages`: gemini-side enumerates the same hub bindings, so when the
 * upstream returns JSON instead of SSE we run identical buffering + synth.
 */
export async function readUpstreamMessagesJson(
  body: ReadableStream<Uint8Array>,
): Promise<MessagesNonStreamEnvelope> {
  const buf = await new Response(body).text()
  return JSON.parse(buf) as MessagesNonStreamEnvelope
}

/**
 * Synthesise the SSE event sequence a Messages-native client would have seen
 * if upstream had streamed instead of returning JSON. Lets respond.ts run a
 * single `consumeWithState` pass + `withUpstreamTelemetry` over both branches,
 * so usage extraction + modelKey correction work identically.
 *
 * Sequence: `message_start` (model + initial usage) → one `content_block_*`
 * trio per top-level content block → `message_delta` (final usage +
 * stop_reason) → `message_stop`. Order matches the live SSE feed observed in
 * `messages.e2e.test.ts:makeUpstreamSSE`.
 *
 * Exported for cross-protocol reuse by `gemini/attempt.ts` (see above).
 */
export async function* synthesizeMessagesFramesFromJson(
  body: MessagesNonStreamEnvelope,
): AsyncGenerator<ProtocolFrame<MessagesStreamEvent>> {
  const id = body.id ?? `msg_${Date.now()}`
  const model = body.model ?? ''
  const usage = body.usage ?? {}
  yield {
    type: 'event',
    event: {
      type: 'message_start',
      message: {
        id,
        type: 'message',
        role: 'assistant',
        model,
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: {
          input_tokens: usage.input_tokens ?? 0,
          output_tokens: 0,
          cache_creation_input_tokens: usage.cache_creation_input_tokens,
          cache_read_input_tokens: usage.cache_read_input_tokens,
        },
      },
    } as MessagesStreamEvent,
  }
  const blocks = Array.isArray(body.content) ? body.content : []
  for (let i = 0; i < blocks.length; i++) {
    const block = (blocks[i] ?? {}) as { type?: string; text?: string; input?: unknown }
    const type = block.type ?? 'text'
    const isToolUse = type === 'tool_use' || type === 'server_tool_use'

    // `content_block_start` carries the block's *identity* — a tool_use's `id`
    // and `name`, a thinking block's `signature` — but not its streamed
    // payload. Text and tool input arrive on the deltas below, because that is
    // how a real upstream feed is shaped and the reassembler concatenates on
    // top of what start opened with; seeding them here would double-count
    // (cf. messages/events/reassemble.ts).
    //
    // This used to send `{ type, text: '' }` for *every* block, which was
    // correct for the text blocks it was written against and quietly destroyed
    // everything else. A tool_use reached the client with no `id`, no `name`
    // and no `input`, wearing a `text: ''` that has no business being on a
    // tool_use at all. Claude Code reported that as "No such tool available:
    // undefined" and answered it with an equally orphaned `tool_result`; both
    // blocks stayed in the transcript and were replayed on every later turn.
    // The `as never` cast below is gone for the same reason — it was what let
    // the malformed block past the type checker in the first place.
    //
    // Note this is not a rare path: the caller takes it whenever the *upstream*
    // answers with JSON, which happens even when the client asked to stream.
    const { text: _text, input: _input, ...identity } = block
    yield {
      type: 'event',
      event: {
        type: 'content_block_start',
        index: i,
        content_block: type === 'text'
          ? { type: 'text', text: '' }
          : isToolUse
            ? { ...identity, type, input: {} }
            : { ...identity, type },
      } as MessagesStreamEvent,
    }
    if (type === 'text' && typeof block.text === 'string') {
      yield {
        type: 'event',
        event: {
          type: 'content_block_delta',
          index: i,
          delta: { type: 'text_delta', text: block.text },
        } as MessagesStreamEvent,
      }
    } else if (isToolUse && block.input !== undefined) {
      // Always a non-empty string, even for `{}`: the reassembler tests
      // `if (block.inputJson)`, so an empty string would silently fall back to
      // `input: {}` rather than parsing what we sent.
      yield {
        type: 'event',
        event: {
          type: 'content_block_delta',
          index: i,
          delta: { type: 'input_json_delta', partial_json: JSON.stringify(block.input) },
        } as MessagesStreamEvent,
      }
    }
    yield {
      type: 'event',
      event: { type: 'content_block_stop', index: i } as MessagesStreamEvent,
    }
  }
  yield {
    type: 'event',
    event: {
      type: 'message_delta',
      delta: {
        stop_reason: (body.stop_reason ?? 'end_turn') as never,
        stop_sequence: body.stop_sequence ?? null,
        ...(body.stop_details !== undefined ? { stop_details: body.stop_details } : {}),
      },
      ...(usage.output_tokens !== undefined ? { usage: { output_tokens: usage.output_tokens } } : {}),
    } as MessagesStreamEvent,
  }
  yield {
    type: 'event',
    event: { type: 'message_stop' } as MessagesStreamEvent,
  }
}

// ─── Main attempt ─────────────────────────────────────────────────────────

async function generateMessagesOnce(args: MessagesAttemptArgs): Promise<MessagesAttemptResult> {
  const selectFn = args.selectBinding ?? defaultSelectBinding
  let sel: Awaited<ReturnType<typeof selectFn>>
  try {
    sel = await selectFn({ model: args.payload.model, auth: args.auth, dump: args.dump, affinity: args.affinity, affinityOptions: { signal: args.ctx.downstreamAbortSignal, inheritedHeaders: args.inheritedHeaders, inboundHeaders: args.inboundHeaders } })
  } catch (error) {
    if (error instanceof AffinityRoutingUnavailableError) return llmInternalErrorResult(error.status, error)
    throw error
  }

  // Root parity: 404 envelope uses the legacy "No messages upstream available
  // for model: <id>. Run GET /v1/models for available ids." message so SDK
  // error parsing and user-facing messages line up across both deployments.
  if (sel.kind === 'catalog-unavailable') return llmInternalErrorResult(503, new Error(modelCatalogUnavailableMessage(sel.bareModel, sel.failedCatalogs?.length ?? 0)))
  if (sel.kind === 'model-not-found') return llmInternalErrorResult(404, new Error(`No messages upstream available for model: ${sel.bareModel}. Run GET /v1/models for available ids.`))
  if (sel.kind === 'no-eligible-binding') return llmInternalErrorResult(404, new Error(`No messages upstream available for model: ${sel.bareModel}. Run GET /v1/models for available ids.`))
  if (sel.kind === 'upstream-paused') return llmInternalErrorResult(503, new Error(sel.message), undefined, 'upstream-paused', { code: sel.code ?? 'upstream_paused', retryAfterSeconds: sel.retryAfterSeconds })
  if (sel.kind === 'no-translator') return llmInternalErrorResult(500, new Error(`no translator for messages → ${sel.targetEndpoint}`))

  const affinityExecution = affinityExecutionState(args.affinity)
  const requestCtx = args.ctx
  const { downstreamAbortSignal, abortUpstream } = requestCtx
  const telemetryCtx = args.telemetryCtx

  if (sel.targetEndpoint !== 'messages') {
    // Cross-protocol attempt: delegate to the hub attempt via
    // `traverseTranslation`. The translator shapes the request payload into
    // the hub protocol, the hub attempt issues the upstream call, then the
    // translator's event mapper rewraps the returned event stream so the
    // messages caller still sees its native frames. See Spec 6 §3.4.
    const hubProtocol = sel.targetEndpoint as HubAttemptProtocol
    const hubAttempt = (args.hubAttemptOverride ?? pickHubAttempt)(hubProtocol)
    return await traverseTranslation({
      abortUpstream: args.ctx.abortUpstream,
      dump: args.dump,
      sourcePayload: materializeAffinity(args.affinityMaterialized ? undefined : args.affinity, args.payload, sel.bareModel),
      sourceProtocol: 'messages',
      hubProtocol,
      translator: sel.translator,
      innerAttempt: async (innerArgs) => {
        return (await hubAttempt.generate({
          selectBinding: async () => ({ ...sel, translator: getTranslator(hubProtocol, hubProtocol)! }),
          payload: innerArgs.payload as never,
          affinity: affinityExecution,
          affinityMaterialized: true,
          auth: innerArgs.auth as never,
          // Hosted tools in the hub still need this key's search settings.
          ctx: { ...requestCtx, downstreamAbortSignal: innerArgs.signal },
          dump: innerArgs.dump,
          telemetryCtx: innerArgs.inheritedTelemetryCtx,
          inheritedHeaders: innerArgs.inheritedHeaders,
          snapshotMode: innerArgs.snapshotMode,
        } as never)) as never
      },
      inheritedHeaders: { ...allowedInboundHeaders(args.inboundHeaders, sel.binding.provider), ...(args.inheritedHeaders ?? {}) },
      inheritedTelemetryCtx: args.telemetryCtx,
      auth: args.auth,
      signal: args.ctx.downstreamAbortSignal,
      fallbackMaxOutputTokens: (sel.binding as { upstreamMaxOutputTokens?: number }).upstreamMaxOutputTokens,
      model: sel.bareModel,
    })
  }

  // snapshotMode is a no-op for messages (per spec 6 §3.5 — only `responses`
  // owns the snapshot sidecar; other source protocols ignore the hint).
  const invocation: Invocation = {
    endpoint: 'messages',
    enabledFlags: new Set([...(sel.binding.enabledFlags ?? []), 'messages-web-search-shim']),
    // The *inbound* protocol, not this attempt's. When a gemini / responses /
    // chat-completions request is translated onto a messages upstream, this
    // attempt still runs, but the client never sees Messages frames and can
    // therefore not honour a `pause_turn` handback — the web-search shim
    // keys off this field to drive the continuation server-side instead.
    // `telemetryCtx.sourceApi` is the only value threaded intact through
    // `traverseTranslation`, so it is the source of truth here.
    sourceApi: invocationSourceApi(args.telemetryCtx.sourceApi, 'messages'),
    payload: materializeAffinity(args.affinityMaterialized ? undefined : args.affinity, args.payload, sel.bareModel),
    // Client headers first, gateway-derived headers second: `inheritedHeaders`
    // comes from the translation path and is authoritative, so it wins any
    // name collision with what the caller sent.
    headers: { ...allowedInboundHeaders(args.inboundHeaders, sel.binding.provider), ...(args.inheritedHeaders ?? {}) },
  }
  const chain: ReadonlyArray<MessagesInterceptor> = args.interceptors ?? messagesInterceptors

  let upstreamResp: ProviderResponse | undefined

  const preservesFormat = responsesFormatGuard(invocation.sourceApi, invocation.endpoint, invocation.payload)

  const terminal = async (): Promise<LlmExecuteResult<ProtocolFrame<MessagesStreamEvent>>> => {
    const upstreamPayload = await sel.translator.translateRequest(invocation.payload, {
      signal: downstreamAbortSignal ?? new AbortController().signal,
    })
    if (!preservesFormat(upstreamPayload)) {
      return llmInternalErrorResult(400, new TranslatorValidationError(responsesFormatMismatchMessage, 'text.format'), undefined, 'translator-validation')
    }
    const headers = new Headers({ 'content-type': 'application/json' })
    for (const [k, v] of Object.entries(invocation.headers)) headers.set(k, v)
    const providerReq: ProviderRequest = {
      beforeInference: affinityFence(affinityExecution),
      endpoint: 'messages',
      payload: upstreamPayload,
      headers,
      sourceApi: 'anthropic',
      sourceProtocol: invocation.sourceApi,
      flags: { isStreaming: invocation.payload.stream === true },
      signal: downstreamAbortSignal,
    }
    const bindingForTelemetry = sel.binding as unknown as AttemptBindingShape
    const publicModel = sel.bareModel
    const observedFetch = withUpstreamProtection(protectionIdentity(telemetryCtx, bindingForTelemetry.upstream, publicModel), request => sel.binding.provider.fetch(request))
    upstreamResp = await fetchWithPerformance(telemetryCtx.metrics, "messages", providerReq, () => fetchAffinityUpstream(affinityExecution, providerReq, observedFetch))
    if (upstreamResp.status >= 200 && upstreamResp.status < 300) acceptAffinityExecution(affinityExecution, upstreamResp)
    const execution = upstreamResp.execution ? Object.freeze({ ...upstreamResp.execution }) : undefined
    const providerModelKey = execution?.modelKey ?? initialProviderModelKey(bindingForTelemetry, publicModel)
    if (upstreamResp.status < 200 || upstreamResp.status >= 300) {
      const errResp = new Response(upstreamResp.body, { status: upstreamResp.status, headers: upstreamResp.headers })
      const performance = upstreamPerformanceContext(telemetryCtx, bindingForTelemetry, providerModelKey, publicModel)
      return await readUpstreamError(errResp, performance)
    }
    if (!upstreamResp.body) {
      const performance = upstreamPerformanceContext(telemetryCtx, bindingForTelemetry, providerModelKey, publicModel)
      return llmInternalErrorResult(502, new Error('upstream returned empty body'), performance)
    }
    // Streaming branch: parse the upstream SSE body as messages frames.
    // Non-streaming branch: buffer JSON, then synthesise frames so respond.ts
    // can run identical telemetry plumbing in both paths. Either way the
    // output is funnelled through `withUpstreamTelemetry({protocol: 'messages'})`
    // so terminal-frame classification picks up `message_stop` (success)
    // / `error` (failed).
    const isClientStreaming = invocation.payload.stream === true
    const upstreamContentType = upstreamResp.headers.get('content-type') ?? ''
    const upstreamLooksJson = !upstreamContentType.includes('text/event-stream') && (!isClientStreaming || upstreamContentType.includes('application/json'))

    let frames: AsyncIterable<ProtocolFrame<MessagesStreamEvent>>
    if (upstreamLooksJson) {
      // JSON.parse failures land in the outer try/catch below — they surface
      // as an internal-error result populated with `performance` ctx.
      const json = await readUpstreamMessagesJson(upstreamResp.body)
      observeUpstreamJson(upstreamResp, json)
      frames = synthesizeMessagesFramesFromJson(json)
    } else {
      frames = parseMessagesStream(upstreamResp.body, downstreamAbortSignal !== undefined ? { signal: downstreamAbortSignal } : {})
    }
    frames = selectedTierFrames("messages", frames, execution?.serviceTier)
    const { events: decorated } = withUpstreamTelemetry(observeUpstreamFrames(upstreamResp, frames, upstreamLooksJson), {
      abortSignal: downstreamAbortSignal,
      onFailure: abortUpstream,
      protocol: 'messages',
    })
    const identityInput = { incomingModel: telemetryCtx.incomingModel, publicModel }
    const modelIdentity = telemetryModelIdentity(bindingForTelemetry, providerModelKey, identityInput, execution)
    const performance = upstreamPerformanceContext(telemetryCtx, bindingForTelemetry, providerModelKey, publicModel)
    return { ...llmEventResult(
      decorated,
      modelIdentity,
      performance,
      undefined,
      undefined,
      undefined,
      modelIdentityResolver(bindingForTelemetry, identityInput, execution),
    ), discardProducer: upstreamBodyDisposal(upstreamResp.body) }
  }

  try {
    // Empty interceptor chain falls straight through to terminal. The
    // signature is kept aligned with chat-completions so future stream
    // interceptors plug in without re-shuffling attempt.ts.
    if (chain.length === 0) return await terminal()
    const chainCtx: RequestContext = { ...args.ctx, targetEndpoint: sel.targetEndpoint, upstreamKind: sel.binding.kind }
    return await runInterceptors(invocation, chainCtx, chain, terminal)
  } catch (err) {
    if (upstreamResp?.body) void upstreamResp.body.cancel().catch(() => {})
    const bindingForTelemetry = sel.binding as unknown as AttemptBindingShape
    const publicModel = sel.bareModel
    const providerModelKey = initialProviderModelKey(bindingForTelemetry, publicModel)
    const performance = upstreamPerformanceContext(args.telemetryCtx, bindingForTelemetry, providerModelKey, publicModel)
    // HTTPError is the legacy provider contract for upstream non-2xx; the
    // ProviderResponse-based branch above already covers the new contract,
    // but we keep this guard for providers that still throw.
    if (err instanceof HTTPError) return await readUpstreamError(err.response, performance)
    return llmInternalErrorResult(502, err instanceof Error ? err : new Error(String(err)), performance)
  }
}

export const messagesAttempt = {
  /** One attempt per eligible candidate until one answers; see candidate-failover.ts. */
  generate: (args: MessagesAttemptArgs): Promise<MessagesAttemptResult> =>
    generateWithCandidateFailover(args, defaultSelectBinding, generateMessagesOnce, args.ctx.downstreamAbortSignal),
}
