import { describe, expect, test } from 'bun:test'
import { generateWithCandidateFailover, isFailoverEligible, retryTime } from '../../../../src/data-plane/chat-flow/shared/candidate-failover.ts'

const upstreamError = (status: number, retryAfter?: string) => ({ type: 'upstream-error' as const, status, headers: new Headers(retryAfter ? { 'retry-after': retryAfter } : {}), body: new Uint8Array() })
const ok = { type: 'events' as const }
type Sel = { kind: 'ok'; binding: { upstream: string }; bareModel: string; next?: () => Promise<Sel | undefined> }
function chain(...upstreams: string[]): Sel {
  const make = (index: number): Sel => ({ kind: 'ok', binding: { upstream: upstreams[index]! }, bareModel: 'm', next: async () => index + 1 < upstreams.length ? make(index + 1) : undefined })
  return make(0)
}
async function run(selection: Sel, outcomes: Record<string, object>) {
  const served: string[] = []
  const result = await generateWithCandidateFailover(
    { selectBinding: async () => selection } as { selectBinding?: (args: never) => Promise<Sel> },
    async () => selection,
    async args => {
      const sel = await (args.selectBinding as () => Promise<Sel>)()
      served.push(sel.binding.upstream)
      return outcomes[sel.binding.upstream] ?? ok
    },
  )
  return { result, served }
}

describe('in-request candidate failover', () => {
  test('a rate-limited or failing account moves to the next candidate', async () => {
    for (const status of [429, 500, 503, 401, 403, 404]) {
      const { result, served } = await run(chain('a', 'b'), { a: upstreamError(status) })
      expect(served).toEqual(['a', 'b'])
      expect(result).toBe(ok)
    }
  })

  test('a rejection of the request itself does not fail over', async () => {
    for (const status of [400, 413, 422]) {
      const { result, served } = await run(chain('a', 'b'), { a: upstreamError(status) })
      expect(served).toEqual(['a'])
      expect(result).toMatchObject({ status })
    }
  })

  test('exhaustion answers with the earliest Retry-After, else the last failure', async () => {
    const late = upstreamError(429, '120')
    const early = upstreamError(429, '5')
    expect((await run(chain('a', 'b', 'c'), { a: late, b: early, c: upstreamError(503) })).result).toBe(early)
    const last = upstreamError(502)
    expect((await run(chain('a', 'b'), { a: upstreamError(500), b: last })).result).toBe(last)
  })

  test('a bound request (no next) runs once', async () => {
    const { served } = await run({ kind: 'ok', binding: { upstream: 'a' }, bareModel: 'm' }, { a: upstreamError(429) })
    expect(served).toEqual(['a'])
  })

  test('only dial failures fail over among internal errors', () => {
    const dial = Object.assign(new Error('connect refused'), { name: 'ProxyDialError' })
    expect(isFailoverEligible({ type: 'internal-error', status: 502, error: new Error('wrapped', { cause: dial }) })).toBe(true)
    expect(isFailoverEligible({ type: 'internal-error', status: 502, error: new AggregateError([dial, dial]) })).toBe(true)
    expect(isFailoverEligible({ type: 'internal-error', status: 502, error: new TypeError('fetch failed') })).toBe(false)
    expect(isFailoverEligible({ type: 'internal-error', status: 503, error: dial, reason: 'upstream-paused' })).toBe(false)
  })

  test('Retry-After accepts seconds and HTTP dates', () => {
    expect(retryTime(upstreamError(429, '10'), 1_000)).toBe(11_000)
    expect(retryTime(upstreamError(429, 'Wed, 21 Oct 2026 07:28:00 GMT'), 0)).toBe(Date.parse('Wed, 21 Oct 2026 07:28:00 GMT'))
    expect(retryTime(upstreamError(429, 'soon'))).toBeNull()
  })
})
