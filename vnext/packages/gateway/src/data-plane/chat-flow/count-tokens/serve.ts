import { withDumpExceptionCleanup } from '@vibe-core/chat-flow-kit'
// packages/gateway/src/data-plane/chat-flow/count-tokens/serve.ts
import type { DataPlaneAuthCtx } from '../../models/routes.ts'
import { parseMessagesCountTokensPayload } from '../../parsers.ts'
import { effectiveFlags, resolveBinding, servesEndpoint } from '../../routing/binding-resolver.ts'
import { withoutClaudeCodeBeta } from '../messages/interceptors/with-billing-attribution-stripped.ts'
import { resolveKeyModel } from '../../routing/key-model-mapping.ts'
import { forwardUpstreamError } from '../../errors/forward.ts'
import { HTTPError } from '@vibe-llm/provider-copilot'
import { jsonErrorWrap } from '../shared/error-wrap.ts'
import type { DumpAccumulator } from '../../../shared/dump/accumulator.ts'

export interface CountTokensServeArgs {
  raw: unknown
  auth: DataPlaneAuthCtx
  forwardedHeaders: Record<string, string>
  signal?: AbortSignal
  dump?: DumpAccumulator | null
}

export async function serveCountTokens(args: CountTokensServeArgs): Promise<Response> {
  return withDumpExceptionCleanup(args.dump, async () => {
    const tee = (r: Response): Response => (args.dump ? args.dump.finalize(r) : r)
    let payload
    try { payload = parseMessagesCountTokensPayload(args.raw) }
    catch (err) {
      const e = err as Error & { status?: number; body?: unknown }
      return tee(jsonErrorWrap(
        e.status ?? 400,
        e.body ?? { type: 'error', error: { type: 'invalid_request_error', message: e.message } },
      ))
    }
    if (args.dump && typeof payload.model === 'string') args.dump.requestedModel(payload.model)
    const resolved = resolveKeyModel(payload.model, args.auth.routingPolicy)
    const forwardPayload = { ...payload, model: resolved.routedModel }

    const binding = await resolveBinding(resolved.routedModel, 'messages_count_tokens', {
      dump: args.dump,
      ownerId: args.auth.userId,
      upstreamIds: args.auth.routingPolicy?.upstreamIds,
      copilot: args.auth.copilot,
      pin: resolved.upstreamPin,
      anthropicErrors: true,
    })
    if (!binding) {
      // GET /v1/models lists a model that only a non-counting upstream serves, so do not send the client there.
      const servedForMessages = await servesEndpoint(resolved.routedModel, 'messages', {
        ownerId: args.auth.userId,
        upstreamIds: args.auth.routingPolicy?.upstreamIds,
        copilot: args.auth.copilot,
        pin: resolved.upstreamPin,
      })
      return tee(jsonErrorWrap(404, {
        type: 'error',
        error: {
          type: 'invalid_request_error',
          message: servedForMessages
            ? `Model ${payload.model} is available for messages, but none of its upstreams can count tokens.`
            : `No messages_count_tokens upstream available for model: ${payload.model}. Run GET /v1/models for available ids.`,
        },
      }))
    }

    try {
      const headers = new Headers({ 'content-type': 'application/json' })
      for (const [k, v] of Object.entries(args.forwardedHeaders)) headers.set(k, v)
      const beta = headers.get('anthropic-beta')
      if (beta !== null && effectiveFlags(binding).has('strip-billing-attribution')) {
        const kept = withoutClaudeCodeBeta(beta)
        if (kept === undefined) headers.delete('anthropic-beta')
        else headers.set('anthropic-beta', kept)
      }
      const pr = await binding.provider.fetch({
        endpoint: 'messages_count_tokens',
        payload: forwardPayload,
        headers,
        sourceApi: 'anthropic',
        operationName: 'count tokens',
        flags: { isStreaming: false },
        signal: args.signal,
      })
      const response = new Response(pr.body, { status: pr.status, headers: pr.headers })
      const json = await response.json()
      return tee(Response.json(json, { status: response.status }))
    } catch (err) {
      if (err instanceof HTTPError) {
        return tee(await forwardUpstreamError(err.response, 'messages'))
      }
      const message = err instanceof Error ? err.message : 'upstream error'
      return tee(jsonErrorWrap(502, { type: 'error', error: { type: 'api_error', message } }))
    }
  })
}

