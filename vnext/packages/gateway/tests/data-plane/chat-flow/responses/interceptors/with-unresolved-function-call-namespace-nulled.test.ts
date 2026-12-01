import { test, expect } from 'bun:test'
import { withUnresolvedFunctionCallNamespaceNulled } from '../../../../../src/data-plane/chat-flow/responses/interceptors/with-unresolved-function-call-namespace-nulled'
import type { Invocation, RequestContext } from '@vibe-llm/protocols/common'
import { llmEventResult } from '@vibe-llm/protocols/common'
import { doneFrame, type ProtocolFrame } from '@vibe-core/result'
import type { ResponsesStreamEvent } from '@vibe-llm/protocols/responses'

const FLAG = 'openai-responses-null-unresolved-function-call-namespace'
const ctx: RequestContext = { requestStartedAt: Date.now() }
const okRun = () => Promise.resolve(llmEventResult((async function* () { yield doneFrame() })() as AsyncIterable<ProtocolFrame<ResponsesStreamEvent>>,
  { incomingModel: 'm', model: 'm', upstream: 'u', modelKey: 'm', cost: null }))
const inv = (payload: Record<string, unknown>, flags: string[] = [FLAG]): Invocation => ({ endpoint: 'responses', enabledFlags: new Set(flags), sourceApi: 'responses', payload, headers: {} })
const namespaced = { type: 'additional_tools', tools: [{ type: 'namespace', name: 'mcp__github', tools: [{ type: 'function', name: 'create_issue' }] }] }
const call = (name: string, extra: Record<string, unknown> = {}) => ({ type: 'function_call', call_id: `call_${name}`, name, arguments: '{}', ...extra })

test('a bare call to a tool declared only in a namespace is replayed with namespace: null', async () => {
  const i = inv({ input: [namespaced, call('create_issue'), { type: 'function_call_output', call_id: 'call_create_issue', output: 'unsupported tool' }] })
  await withUnresolvedFunctionCallNamespaceNulled(i, ctx, okRun)
  expect((i.payload as { input: unknown[] }).input[1]).toEqual({ ...call('create_issue'), namespace: null })
})

test('calls that resolve, already carry a namespace, precede the declaration, or are unflagged stay unchanged', async () => {
  const cases: Invocation[] = [
    inv({ tools: [{ type: 'function', name: 'create_issue' }], input: [namespaced, call('create_issue')] }),
    inv({ input: [namespaced, { type: 'additional_tools', tools: [{ type: 'custom', name: 'create_issue' }] }, call('create_issue')] }),
    inv({ input: [namespaced, call('create_issue', { namespace: 'mcp__github' })] }),
    inv({ input: [call('create_issue'), namespaced] }),
    inv({ input: [namespaced, call('create_issue')] }, []),
  ]
  for (const i of cases) {
    const before = structuredClone(i.payload)
    await withUnresolvedFunctionCallNamespaceNulled(i, ctx, okRun)
    expect(i.payload).toEqual(before)
  }
})
