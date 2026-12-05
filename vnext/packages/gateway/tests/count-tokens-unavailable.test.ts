/**
 * count_tokens 404 wording. A model that only an upstream without a
 * count_tokens route serves is still listed by GET /v1/models, so pointing the
 * client there is misleading; say instead that the model is served but cannot
 * be counted. Status and error type stay what clients key on.
 */
import { test, expect, afterEach, beforeEach } from 'bun:test'
import { __resetPlatformForTests } from '@vibe-core/platform'
import { setupTestPlatform } from './_setup-platform.ts'
import type { UpstreamRecord } from '../src/repo/types.ts'
import { serveCountTokens } from '../src/data-plane/chat-flow/count-tokens/serve.ts'

const messagesOnlyUpstream: UpstreamRecord = {
  id: 'custom:messages-only',
  provider: 'custom',
  name: 'messages-only',
  enabled: true,
  sortOrder: 0,
  config: {
    name: 'messages-only', baseUrl: 'https://messages-only.test/v1', apiKey: 'test', authStyle: 'anthropic',
    endpoints: ['messages'], models: ['claude-uncountable'],
  },
  flagOverrides: {},
  disabledPublicModelIds: [],
  state: null,
  proxyFallbackList: [{ id: 'direct_fetch' }],
  createdAt: '2026-01-01T00:00:00Z',
  updatedAt: '2026-01-01T00:00:00Z',
}

const originalFetch = globalThis.fetch
let repo: ReturnType<typeof setupTestPlatform>['repo']
let egress: string[]
beforeEach(() => {
  ({ repo } = setupTestPlatform())
  egress = []
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    const req = input instanceof Request ? input : new Request(input as string, init)
    egress.push(new URL(req.url).pathname)
    return Promise.resolve(Response.json({ object: 'list', data: [] }))
  }) as typeof fetch
})
afterEach(() => {
  globalThis.fetch = originalFetch
  __resetPlatformForTests()
})

async function countTokens(model: string): Promise<{ status: number; body: { type: string; error: { type: string; message: string } } }> {
  const res = await serveCountTokens({
    raw: { model, messages: [{ role: 'user', content: 'hi' }] },
    auth: {},
    forwardedHeaders: {},
  })
  return { status: res.status, body: await res.json() as { type: string; error: { type: string; message: string } } }
}

test('a model served for Messages but by no upstream that counts tokens gets a 404 that says so', async () => {
  await repo.upstreams.save(messagesOnlyUpstream)
  const { status, body } = await countTokens('claude-uncountable')
  expect(status).toBe(404)
  expect(body.type).toBe('error')
  expect(body.error.type).toBe('invalid_request_error')
  expect(body.error.message).toBe('Model claude-uncountable is available for messages, but none of its upstreams can count tokens.')
  expect(egress.some(path => path.endsWith('/count_tokens'))).toBe(false)
})

test('an unknown model keeps the GET /v1/models hint', async () => {
  await repo.upstreams.save(messagesOnlyUpstream)
  const { status, body } = await countTokens('claude-nowhere')
  expect(status).toBe(404)
  expect(body.error.type).toBe('invalid_request_error')
  expect(body.error.message).toBe('No messages_count_tokens upstream available for model: claude-nowhere. Run GET /v1/models for available ids.')
})
