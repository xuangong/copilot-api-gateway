import type { UpstreamPausedSelection } from '../shared/select-binding'
import { upstreamBodyDisposal } from "../shared/producer-ownership"
import { AffinityRoutingUnavailableError } from "../../../shared/affinity/analysis.ts"
import { affinityExecutionState, fetchAffinityUpstream, materializeAffinity, affinityFence, acceptAffinityExecution, type AttemptAffinity, type AffinityPreparationOptions } from "../../shared/affinity-request"
import { selectedTierFrames } from "../shared/execution-tier"
import type { GatewayRequestContext } from "../shared/gateway-ctx.ts"
import type { DumpAccumulator } from "../../../shared/dump/accumulator.ts"
import { fetchWithPerformance, observeUpstreamFrames, observeUpstreamJson } from "../shared/performance-upstream"
// vnext/packages/gateway/src/data-plane/chat-flow/responses/attempt.ts
/**
 * /v1/responses attempt orchestrator.
 *
 * Mirrors `messages/attempt.ts` (Spec 3 Part 3 Task 1) but specialised for the
 * Responses source:
 *   - source preference is `responses → messages → chat_completions` (per
 *     `pair-selector.ts`);
 *   - identity target (`responses → responses`) parses the upstream SSE body
 *     via `parseResponsesStream`, decorates with `withUpstreamTelemetry({protocol:
 *     'responses'})`, and emits an `LlmEventResult<ProtocolFrame<ResponsesStreamEvent>>`;
 *   - cross-protocol targets (`responses → messages` / `responses →
 *     chat_completions`) are NOT yet supported natively — Spec 3 Part 4
 *     deleted the legacy `dispatch()` bridge but native cross-protocol
 *     attempts are deferred to Spec 6. We surface a 501-shaped
 *     internal-error result so the failure mode is loud and the abandoned
 *     response is fully accounted for in telemetry.
 *
 * Hosted `image_generation` Responses tool entries never reach the Copilot
 * wire: `withImageGenerationStripped` removes them at the provider boundary.
 * The gateway serves them itself instead — `withResponsesServerToolShim`
 * rewrites the hosted tool into an ordinary function tool, runs the image call
 * against `/images/generations` on a separate dispatch, and synthesizes the
 * native `image_generation_call` lifecycle back to the client.
 *
 * The interceptor chain is `responsesInterceptors` (provider-agnostic) plus
 * whatever the selected binding's provider declares in
 * `responsesInterceptors`, appended innermost. Provider-declared interceptors
 * must be innermost because they encode upstream-specific assumptions that the
 * shims above them deliberately violate — Copilot's item-id membrane rejects
 * item types its upstream never emits, including the ones the server-tool shim
 * mints.
 *
 * Pre-binding errors (model-not-found, no-eligible-binding, no-translator)
 * deliberately omit `performance` per Spec 3 §6.2 — `respond.ts` skips the
 * perf row in that branch. Post-binding errors (upstream 4xx/5xx, terminal
 * decode failures) carry a `performance` ctx so `recordPerformance` writes
 * `isError=true`.
 *
 * Reference: messages/attempt.ts.
 */
import { runInterceptors } from '@vibe-core/service'
import type { Invocation, RequestContext } from '@vibe-llm/protocols/common'
import { responsesInterceptors, type ResponsesInterceptor } from './interceptors'
import {
  llmEventResult,
  llmInternalErrorResult,
  readUpstreamError,
  type EndpointKey,
  type LlmExecuteResult,
  type ModelEndpoints,
} from '@vibe-llm/protocols/common'
import { eventFrame, type ProtocolFrame } from '@vibe-core/result'
import {
  parseResponsesStream,
  responsesResultToEvents,
  type ResponsesStreamEvent,
  type ResponsesResult,
} from '@vibe-llm/protocols/responses'
import { HTTPError, type ProviderRequest, type ProviderResponse } from '@vibe-llm/provider-llm'
import {
  adaptResponsesFrames,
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

// ─── Public types ─────────────────────────────────────────────────────────

export type ResponsesAttemptResult =
  | LlmExecuteResult<ProtocolFrame<ResponsesStreamEvent>>
  | { readonly kind: 'bridged-response'; readonly response: Response }

export type ResponsesAttemptAuth = SelectBindingAuth

export interface ResponsesAttemptArgs {
  readonly affinity?: AttemptAffinity
  readonly affinityMaterialized?: boolean
  readonly dump?: DumpAccumulator | null
  readonly payload: Record<string, unknown> & { model: string; stream?: boolean; input?: unknown; tools?: unknown }
  readonly auth: ResponsesAttemptAuth
  readonly ctx: RequestContext
  readonly telemetryCtx: TelemetryRequestContext
  /** Optional binding selector (testable). */
  readonly selectBinding?: SelectResponsesBinding
  /** Overridable interceptor chain; defaults to an empty chain (terminal-only). */
  readonly interceptors?: ReadonlyArray<ResponsesInterceptor>
  /** Optional User-Agent passthrough so the image-gen shortcut can echo it into upstream image calls. */
  readonly userAgent?: string
  /** Optional request id passthrough so the image-gen shortcut can stamp it on upstream image calls. */
  readonly requestId?: string
  readonly inheritedHeaders?: Record<string, string>
  readonly snapshotMode?: 'none'
  /**
   * Semantic verb for the request; forwarded onto `Invocation.action` so
   * the compact-shim can detect compact-shaped requests without inspecting
   * payload internals. `undefined` ≡ `'generate'`. See
   * `Invocation.action` docstring.
   */
  readonly action?: 'generate' | 'compact'
  /**
   * Test seam for cross-protocol dispatch. When the resolved binding routes to
   * a non-`responses` hub, the attempt looks up the hub attempt via this
   * override (if provided) or {@link pickHubAttempt} otherwise. Production
   * code never sets this; tests inject a fake hub attempt to keep the
   * cross-protocol contract independent of the real messages/chat_completions
   * attempt implementations.
   */
  readonly hubAttemptOverride?: (p: HubAttemptProtocol) => { generate: (a: never) => Promise<never> }
}

// Stream-interceptor type re-exported from the registry module (Batch 4).
export type { ResponsesInterceptor } from './interceptors'

// ─── Binding selection ───────────────────────────────────────────────────

export type SelectResponsesBindingResult =
  | { kind: 'ok'; binding: AttemptBindingShape & { readonly provider: { readonly fetch: (req: ProviderRequest) => Promise<ProviderResponse>; readonly getPricingForModelKey: (k: string) => unknown | null; readonly responsesInterceptors?: readonly ResponsesInterceptor[] } }; targetEndpoint: EndpointKey; translator: PairTranslator; bareModel: string }
  | { kind: 'catalog-unavailable'; bareModel: string; failedCatalogs?: readonly string[] }
  | { kind: 'model-not-found'; bareModel: string }
  | { kind: 'no-eligible-binding'; bareModel: string }
  | UpstreamPausedSelection
  | { kind: 'no-translator'; bareModel: string; targetEndpoint: EndpointKey }

export type SelectResponsesBinding = (
  args: { model: string; affinity?: AttemptAffinity; affinityOptions?: AffinityPreparationOptions; auth: ResponsesAttemptAuth; dump?: DumpAccumulator | null },
) => Promise<SelectResponsesBindingResult>

const pickTargetForResponses = (endpoints: ModelEndpoints): EndpointKey | null =>
  selectPair('responses', endpoints)

const defaultSelectBinding: SelectResponsesBinding = async ({ model, auth, dump, affinity, affinityOptions }) => {
  return selectBindingForProtocol({
    model, auth, dump, affinity, affinityOptions,
    protocol: "responses", pickTarget: pickTargetForResponses,
  })
}

// ─── Streaming/JSON branching helpers ────────────────────────────────────

/**
 * Buffer the upstream body and decode as a Responses JSON envelope. Surfaces
 * a `JSON.parse` error to the caller so attempt.ts's outer try/catch can map
 * it to an internal-error result populated with `performance` ctx (parity
 * with the messages JSON branch).
 *
 * Exported for cross-protocol reuse by `gemini/attempt.ts` when its hub target
 * is `responses`.
 */
export async function readUpstreamResponsesJson(
  body: ReadableStream<Uint8Array>,
): Promise<ResponsesResult> {
  const buf = await new Response(body).text()
  return JSON.parse(buf) as ResponsesResult
}

/**
 * Synthesise the SSE event sequence a Responses-native client would have seen
 * if upstream had streamed instead of returning JSON. Uses the protocol-side
 * `responsesResultToEvents` helper so we keep a single source of truth for
 * the Responses event taxonomy. Wrapped in an async generator so respond.ts's
 * `consumeWithState` + `withUpstreamTelemetry` plumbing works identically with
 * the SSE path.
 *
 * Uses `genericOutputItems: true` because the upstream JSON body is the
 * authoritative shape we want to round-trip — the per-item child-event
 * expansion (`responsesMessageEvents` / etc.) requires every output item to
 * carry an `id`, which real-world non-stream replies routinely omit. Generic
 * mode emits only `output_item.added` / `output_item.done` with the item
 * verbatim, which is exactly what `collectResponsesProtocolEventsToResult`
 * needs to reassemble the original JSON envelope. The terminal lifecycle
 * frame (`response.completed` / `incomplete` / `failed`) still carries the
 * full `ResponsesResult`, so reassembly remains correct.
 *
 * Exported for cross-protocol reuse by `gemini/attempt.ts` (see above).
 */
export async function* synthesizeResponsesFramesFromJson(
  body: ResponsesResult,
): AsyncGenerator<ProtocolFrame<ResponsesStreamEvent>> {
  for (const frame of responsesResultToEvents(body, { genericOutputItems: true })) yield frame
  // responsesResultToEvents already emits the terminal envelope
  // (`response.completed` / `response.failed` / `response.incomplete` per
  // body.status) so we don't append our own — it would duplicate the terminal
  // event and confuse `withUpstreamTelemetry`'s classifier.
  void eventFrame // keep import live for tooling parity with messages/attempt.ts
}

function logFailureDiagnostics(
  event: ResponsesStreamEvent,
  context: { request_id: string; upstream: string; model: string; diagnostic_stage: string; upstream_request_id: string | null },
  payload: Record<string, unknown>,
  limits: AttemptBindingShape['model']['limits'],
): void {
  if (event.type === 'response.failed') {
    const raw = asRecord(event)
    const response = asRecord(raw.response)
    const location = response.error != null ? 'response.error' : raw.error != null ? 'event.error' : 'none'
    const error = asRecord(response.error ?? raw.error)
    const code = error.code
    // Error messages and response IDs may contain request data or opaque
    // credentials. Log only bounded symbolic codes, never the envelope.
    console.warn({
      event: 'upstream_response_failed',
      ...context,
      error_code: symbolicValue(code),
      error_location: location,
      event_fields: symbolicKeys(raw),
      response_fields: symbolicKeys(response),
      error_fields: symbolicKeys(error),
      response_error_shape: valueShape(response.error),
      event_error_shape: valueShape(raw.error),
      response_status: symbolicValue(response.status),
      incomplete_reason: symbolicValue(asRecord(response.incomplete_details).reason),
      error_message_present: typeof error.message === 'string' && error.message.length > 0,
      error_message_chars: stringLength(error.message),
      error_message_kind: failureMessageKind(error.message),
      ...requestShape(payload),
      max_context_window_tokens: limits?.maxContextWindowTokens ?? null,
      max_prompt_tokens: limits?.maxPromptTokens ?? null,
    })
  }
}

const symbolicValue = (value: unknown): string | null =>
  typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(value) ? value : null

const symbolicKeys = (value: Record<string, unknown>): string[] =>
  Object.keys(value).filter(key => symbolicValue(key) !== null).slice(0, 32)

const valueShape = (value: unknown): string => value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value

const asRecord = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}

const stringLength = (value: unknown): number => typeof value === 'string' ? value.length : 0

// Heuristic labels are kept separate from the upstream's exact error code.
// Free-form upstream messages can echo input, so they never enter logs.
function failureMessageKind(message: unknown): string {
  if (typeof message !== 'string') return 'unknown'
  if (/context.{0,40}(length|window|limit)|too many tokens|token.{0,20}limit/i.test(message)) return 'context_limit'
  if (/encrypt|decrypt/i.test(message)) return 'encrypted_content'
  if (/tool.{0,30}(call|output)|call_id|item.{0,20}(missing|invalid|not found)/i.test(message)) return 'history_structure'
  if (/rate.?limit|too many requests/i.test(message)) return 'rate_limit'
  if (/policy|safety|content.?filter/i.test(message)) return 'policy'
  return 'unknown'
}

function requestShape(payload: Record<string, unknown>) {
  const input = Array.isArray(payload.input) ? payload.input : []
  let textChars = stringLength(payload.input)
  let toolOutputChars = 0
  let encryptedChars = 0
  let compactions = 0
  let reasoning = 0
  let calls = 0
  let outputs = 0
  for (const value of input) {
    const item = asRecord(value)
    if (item.type === 'compaction') compactions++
    if (item.type === 'reasoning') reasoning++
    if (item.type === 'function_call') calls++
    if (item.type === 'function_call_output') { outputs++; toolOutputChars += stringLength(item.output) }
    encryptedChars += stringLength(item.encrypted_content)
    textChars += stringLength(item.content)
    if (Array.isArray(item.content)) {
      for (const part of item.content) textChars += stringLength(asRecord(part).text)
    }
  }
  // Character counts are not token estimates. Avoid serializing a second
  // copy of a long request just to measure it inside a memory-limited Worker.
  return {
    input_items: input.length,
    input_text_chars: textChars,
    tool_output_chars: toolOutputChars,
    encrypted_content_chars: encryptedChars,
    compaction_items: compactions,
    reasoning_items: reasoning,
    tool_call_items: calls,
    tool_output_items: outputs,
    instructions_chars: stringLength(payload.instructions),
    tool_count: Array.isArray(payload.tools) ? payload.tools.length : 0,
    max_output_tokens: typeof payload.max_output_tokens === 'number' ? payload.max_output_tokens : null,
    previous_response_id_present: typeof payload.previous_response_id === 'string',
  }
}

// ─── Main attempt ─────────────────────────────────────────────────────────

async function selectResponsesAttempt(args: ResponsesAttemptArgs) {
  const selectFn = args.selectBinding ?? defaultSelectBinding
  let sel: Awaited<ReturnType<typeof selectFn>>
  try {
    sel = await selectFn({ model: args.payload.model, auth: args.auth, dump: args.dump, affinity: args.affinity, affinityOptions: { signal: args.ctx.downstreamAbortSignal, inheritedHeaders: args.inheritedHeaders, action: args.action } })
  } catch (error) {
    if (error instanceof AffinityRoutingUnavailableError) return llmInternalErrorResult(error.status, error)
    throw error
  }

  if (sel.kind === 'catalog-unavailable') return llmInternalErrorResult(503, new Error(modelCatalogUnavailableMessage(sel.bareModel, sel.failedCatalogs?.length ?? 0)))
  if (sel.kind === 'model-not-found') return llmInternalErrorResult(404, new Error(`model not found: ${sel.bareModel}`))
  if (sel.kind === 'no-eligible-binding') return llmInternalErrorResult(404, new Error(`no eligible binding for: ${sel.bareModel}`))
  if (sel.kind === 'upstream-paused') return llmInternalErrorResult(503, new Error(sel.message), undefined, 'upstream-paused', { code: sel.code ?? 'upstream_paused', retryAfterSeconds: sel.retryAfterSeconds })
  if (sel.kind === 'no-translator') return llmInternalErrorResult(500, new Error(`no translator for responses → ${sel.targetEndpoint}`))

  return sel
}

/** Shared routing/affinity eligibility without interceptors, tools or inference. */
export async function validateResponsesAttempt(args: ResponsesAttemptArgs): Promise<ResponsesAttemptResult> {
  const selection = await selectResponsesAttempt(args)
  if ("type" in selection) return selection
  // A Codex prewarm is answered as the reference gateway answers it: an empty
  // completed response with zero usage, through the full lifecycle sequence.
  const response: ResponsesResult & { created_at: number; store: false } = {
    id: `resp_${crypto.randomUUID().replaceAll("-", "")}`, object: "response", created_at: Math.floor(Date.now() / 1000),
    status: "completed", model: selection.bareModel, output: [], error: null, incomplete_details: null, store: false,
    usage: { input_tokens: 0, output_tokens: 0, total_tokens: 0 },
  }
  async function* events(): AsyncGenerator<ProtocolFrame<ResponsesStreamEvent>> {
    const { usage: _usage, ...pending } = response
    yield eventFrame({ type: "response.created", sequence_number: 0, response: { ...pending, status: "in_progress" } })
    yield eventFrame({ type: "response.in_progress", sequence_number: 1, response: { ...pending, status: "in_progress" } })
    yield eventFrame({ type: "response.completed", sequence_number: 2, response })
  }
  return llmEventResult(events(), { incomingModel: args.telemetryCtx.incomingModel, model: selection.bareModel,
    modelKey: selection.bareModel, upstream: selection.binding.upstream, cost: null })
}

export const responsesAttempt = {
  generate: async (args: ResponsesAttemptArgs): Promise<ResponsesAttemptResult> => {
    const sel = await selectResponsesAttempt(args)
    if ("type" in sel) return sel

    const invocation: Invocation = {
      endpoint: 'responses',
      enabledFlags: new Set(sel.binding.enabledFlags ?? []),
      // The *inbound* protocol, not this attempt's. A chat-completions /
      // messages / gemini request routed onto a Responses upstream re-enters
      // here through `traverseTranslation`, and the web-search shim keys off
      // this field: a native Responses client can read the upstream's own
      // `web_search_call` items, a translated one cannot.
      sourceApi: invocationSourceApi(args.telemetryCtx.sourceApi, 'responses'),
      action: args.action,
      payload: materializeAffinity(args.affinityMaterialized ? undefined : args.affinity, args.payload, sel.bareModel),
      headers: { ...(args.inheritedHeaders ?? {}) },
    }
    const affinity = affinityExecutionState(args.affinity)
    const { ctx, dump, telemetryCtx, auth, requestId, userAgent, hubAttemptOverride } = args
    // Provider-declared interceptors go last, i.e. innermost: they wrap the
    // terminal directly and so never observe frames synthesized by the shims
    // above them (the server-tool ReAct loop mints `image_generation_call` /
    // `web_search_call` items no upstream ever sends). This is where Copilot's
    // item-id membrane runs — see `LlmModelProvider.responsesInterceptors`.
    const chain: ReadonlyArray<ResponsesInterceptor> = [
      ...(args.interceptors ?? responsesInterceptors),
      ...(sel.binding.provider.responsesInterceptors ?? []),
    ]

    let upstreamResp: ProviderResponse | undefined

    const terminal = async (): Promise<LlmExecuteResult<ProtocolFrame<ResponsesStreamEvent>>> => {
      if (sel.targetEndpoint !== 'responses') {
        // Cross-protocol attempt: delegate to the hub attempt via
        // `traverseTranslation`. Kept inside the terminal handler (rather than a
        // pre-`runInterceptors` early-return) so the interceptor chain uniformly
        // wraps both identity and cross-protocol paths. This is a structural
        // prerequisite for the ReAct server-tool shim (Spec 13 Phase 13-B),
        // which needs to inspect and rewrite the invocation payload before
        // dispatch regardless of the target endpoint.
        //
        // Note: `requestId` and `userAgent` are responses-specific args that are
        // forwarded through `traverseTranslation` to the hub attempt for
        // image-gen + telemetry correlation. The image-generation shortcut already
        // ran before this point, so these are safe to pass through.
        const hubProtocol = sel.targetEndpoint as HubAttemptProtocol
        warnDroppedHostedTools(invocation.payload, { requestId, model: sel.bareModel, target: hubProtocol })
        const hubAttempt = (hubAttemptOverride ?? pickHubAttempt)(hubProtocol)
        return await traverseTranslation({
          dump,
          sourcePayload: invocation.payload,
          sourceProtocol: 'responses',
          hubProtocol,
          translator: sel.translator,
          innerAttempt: async (innerArgs) => {
            return (await hubAttempt.generate({
              selectBinding: async () => ({ ...sel, translator: getTranslator(hubProtocol, hubProtocol)! }),
              payload: innerArgs.payload as never,
              affinity,
              affinityMaterialized: true,
              auth: innerArgs.auth as never,
              ctx: { downstreamAbortSignal: innerArgs.signal, abortUpstream: ctx.abortUpstream } as never,
              dump: innerArgs.dump,
              telemetryCtx: innerArgs.inheritedTelemetryCtx,
              inheritedHeaders: innerArgs.inheritedHeaders,
              snapshotMode: innerArgs.snapshotMode,
              requestId: innerArgs.requestId,
              userAgent: innerArgs.userAgent,
            } as never)) as never
          },
          inheritedHeaders: invocation.headers,
          inheritedTelemetryCtx: telemetryCtx,
          auth,
          requestId,
          userAgent,
          signal: ctx.downstreamAbortSignal,
          abortUpstream: ctx.abortUpstream,
          fallbackMaxOutputTokens: (sel.binding as { upstreamMaxOutputTokens?: number }).upstreamMaxOutputTokens,
          model: sel.bareModel,
        })
      }

      const upstreamPayload = await sel.translator.translateRequest(invocation.payload, {
        signal: ctx.downstreamAbortSignal ?? new AbortController().signal,
      })
      const headers = new Headers({ 'content-type': 'application/json' })
      for (const [k, v] of Object.entries(invocation.headers)) headers.set(k, v)
      const providerReq: ProviderRequest = {
        beforeInference: affinityFence(affinity),
        endpoint: 'responses',
        payload: upstreamPayload,
        headers,
        sourceApi: 'openai',
        sourceProtocol: invocation.sourceApi,
        flags: { isStreaming: invocation.payload.stream === true },
        signal: ctx.downstreamAbortSignal,
        action: invocation.action,
      }
      const bindingForTelemetry = sel.binding as unknown as AttemptBindingShape
      const publicModel = sel.bareModel
      const observedFetch = withUpstreamProtection(protectionIdentity(telemetryCtx, bindingForTelemetry.upstream, publicModel), request => sel.binding.provider.fetch(request))
      upstreamResp = await fetchWithPerformance(telemetryCtx.metrics, "responses", providerReq, () => fetchAffinityUpstream(affinity, providerReq, observedFetch))
      if (upstreamResp.status >= 200 && upstreamResp.status < 300) acceptAffinityExecution(affinity, upstreamResp)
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
      // Streaming branch: parse the upstream SSE body as Responses frames.
      // Non-streaming branch: buffer JSON, then synthesise frames so respond.ts
      // can run identical telemetry plumbing in both paths. Either way the
      // output is funnelled through `withUpstreamTelemetry({protocol:
      // 'responses'})` so terminal-frame classification picks up
      // `response.completed`/`response.incomplete` (success) and
      // `response.failed` (failed).
      const isClientStreaming = invocation.payload.stream === true
      const upstreamContentType = upstreamResp.headers.get('content-type') ?? ''
      const upstreamLooksJson = !upstreamContentType.includes('text/event-stream') && (!isClientStreaming || upstreamContentType.includes('application/json'))
      const diagnose = (event: ResponsesStreamEvent): void => logFailureDiagnostics(event, {
        request_id: telemetryCtx.requestId,
        upstream: bindingForTelemetry.upstream,
        model: publicModel,
        diagnostic_stage: upstreamLooksJson ? 'upstream_json' : 'upstream_sse',
        upstream_request_id: symbolicValue(upstreamResp?.headers.get('x-request-id') ?? upstreamResp?.headers.get('x-github-request-id')),
      }, asRecord(upstreamPayload), bindingForTelemetry.model.limits)

      let frames: AsyncIterable<ProtocolFrame<ResponsesStreamEvent>>
      if (upstreamLooksJson) {
        // JSON.parse failures land in the outer try/catch below — they surface
        // as an internal-error result populated with `performance` ctx.
        const parsed = await readUpstreamResponsesJson(upstreamResp.body)
        if (parsed.status === 'failed') diagnose({ type: 'response.failed', response: parsed })
        const json = invocation.action === 'compact' && upstreamResp.compactAdapter
          ? { ...parsed, ...upstreamResp.compactAdapter(parsed) }
          : upstreamResp.responsesAdapter?.result?.(parsed) ?? parsed
        observeUpstreamJson(upstreamResp, json)
        frames = synthesizeResponsesFramesFromJson(json)
      } else {
        frames = adaptResponsesFrames(
          parseResponsesStream(upstreamResp.body, { signal: ctx.downstreamAbortSignal, onEvent: diagnose }),
          upstreamResp.responsesAdapter,
        )
      }
      frames = selectedTierFrames("responses", frames, execution?.serviceTier)
      const { events: decorated } = withUpstreamTelemetry(observeUpstreamFrames(upstreamResp, frames, upstreamLooksJson), {
        abortSignal: ctx.downstreamAbortSignal,
        onFailure: ctx.abortUpstream,
        protocol: 'responses',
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
      if (chain.length === 0) return await terminal()
      // `bindingScope` rides along for the same reason `apiKeyId` does: the
      // server-tool shim dispatches its own upstream call (the image sub-call
      // against /images/generations) and has to re-enumerate bindings for a
      // different model. Without the caller's scope that enumeration sees only
      // globally-owned upstreams and mis-reports a reachable model as absent.
      const chainCtx: GatewayRequestContext = {
        ...ctx,
        registerPlaintextCompaction: item => {
          if (item.id && item.encrypted_content) affinity?.plaintextCompactions?.add(JSON.stringify([item.id, item.encrypted_content]))
        },
        dump,
        incomingModel: telemetryCtx.incomingModel,
        targetEndpoint: sel.targetEndpoint,
        bindingScope: {
          upstreamIds: auth.upstreamIds,
          ...(auth.ownerId !== undefined ? { ownerId: auth.ownerId } : {}),
          ...(auth.copilot !== undefined ? { copilot: auth.copilot } : {}),
          ...(auth.pin !== undefined ? { pin: auth.pin } : {}),
        },
      }
      return await runInterceptors(invocation, chainCtx, chain, terminal)
    } catch (err) {
      if (upstreamResp?.body) void upstreamResp.body.cancel().catch(() => {})
      const bindingForTelemetry = sel.binding as unknown as AttemptBindingShape
      const publicModel = sel.bareModel
      const providerModelKey = initialProviderModelKey(bindingForTelemetry, publicModel)
      const performance = upstreamPerformanceContext(telemetryCtx, bindingForTelemetry, providerModelKey, publicModel)
      // HTTPError is the legacy provider contract for upstream non-2xx; the
      // ProviderResponse-based branch above already covers the new contract,
      // but we keep this guard for providers that still throw.
      if (err instanceof HTTPError) return await readUpstreamError(err.response, performance)
      return llmInternalErrorResult(502, err instanceof Error ? err : new Error(String(err)), performance)
    }
  },
}

/**
 * Hosted Responses tools (web_search, file_search, …) still present here have
 * no server-tool shim to run them, and the translator drops them for a Chat or
 * Messages target. Dropping keeps default Codex sessions working (they attach
 * web_search); the warning keeps the drop visible, as LiteLLM's Responses
 * bridge does (litellm/responses/litellm_completion_transformation/transformation.py).
 */
export function warnDroppedHostedTools(payload: unknown, context: { requestId?: string; model: string; target: string }): void {
  const tools = (payload as { tools?: unknown } | null)?.tools
  if (!Array.isArray(tools)) return
  const dropped = [...new Set(tools.flatMap(tool => {
    const type = (tool as { type?: unknown } | null)?.type
    return typeof type === 'string' && type !== 'function' && type !== 'custom' && type !== 'namespace' ? [type] : []
  }))]
  if (dropped.length === 0) return
  console.warn(JSON.stringify({ evt: 'hosted_tools_dropped', request_id: context.requestId ?? null, model: context.model, target: context.target, tools: dropped }))
}
