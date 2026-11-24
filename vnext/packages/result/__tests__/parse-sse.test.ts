import { describe, expect, test } from 'bun:test'
import { parseSSEStream } from '../src/parse-sse'

const streamFromString = (s: string): ReadableStream<Uint8Array> =>
  new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(s))
      controller.close()
    },
  })

const collect = async <T>(iter: AsyncIterable<T>): Promise<T[]> => {
  const out: T[] = []
  for await (const x of iter) out.push(x)
  return out
}

// Adapted from reference copilot-gateway 47cc02d25 (#735): some upstreams end a
// stream that already produced events with a bare JSON error body. It used to
// be dropped as an unknown field, which looked like a clean end of stream.
describe('parseSSEStream unframed payload', () => {
  const chunk = '{"candidates":[{"index":0}]}'
  const error = '{"error":{"code":503,"message":"overloaded","status":"UNAVAILABLE"}}'

  test('compact bare JSON after a framed event becomes a raw frame', async () => {
    const frames = await collect(parseSSEStream(streamFromString(`data: ${chunk}\n\n${error}\n\n`)))
    expect(frames).toEqual([
      { type: 'sse', event: undefined, data: chunk },
      { type: 'sse-raw', data: error },
    ])
  })

  test('pretty-printed multi-line body stays one raw frame (LF and CRLF, EOF-terminated)', async () => {
    const pretty = '{\n  "error": {\n    "code": 503,\n    "status": "UNAVAILABLE"\n  }\n}'
    for (const nl of ['\n', '\r\n']) {
      const body = `data: ${chunk}${nl}${nl}${pretty.replaceAll('\n', nl)}${nl}`
      const frames = await collect(parseSSEStream(streamFromString(body)))
      expect(frames).toEqual([
        { type: 'sse', event: undefined, data: chunk },
        { type: 'sse-raw', data: pretty },
      ])
    }
  })
})

describe('parseSSEStream', () => {
  test('emits one frame per data: line', async () => {
    const stream = streamFromString('data: {"a":1}\n\ndata: {"a":2}\n\n')
    const frames = await collect(parseSSEStream(stream))
    expect(frames).toEqual([
      { type: 'sse', event: undefined, data: '{"a":1}' },
      { type: 'sse', event: undefined, data: '{"a":2}' },
    ])
  })

  test('captures event: header and pairs it with the next data line', async () => {
    const stream = streamFromString('event: message_start\ndata: {"x":1}\n\ndata: {"y":2}\n\n')
    const frames = await collect(parseSSEStream(stream))
    expect(frames).toEqual([
      { type: 'sse', event: 'message_start', data: '{"x":1}' },
      { type: 'sse', event: undefined, data: '{"y":2}' },
    ])
  })

  test('handles CRLF line endings', async () => {
    const stream = streamFromString('data: hello\r\n\r\n')
    const frames = await collect(parseSSEStream(stream))
    expect(frames).toEqual([{ type: 'sse', event: undefined, data: 'hello' }])
  })

  test('flushes a final frame with no trailing blank line', async () => {
    const stream = streamFromString('data: tail\n')
    const frames = await collect(parseSSEStream(stream))
    expect(frames).toEqual([{ type: 'sse', event: undefined, data: 'tail' }])
  })

  test('aborts via signal and stops yielding', async () => {
    const ctrl = new AbortController()
    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        controller.enqueue(new TextEncoder().encode('data: 1\n\n'))
        await new Promise((r) => setTimeout(r, 5))
        ctrl.abort()
        controller.enqueue(new TextEncoder().encode('data: 2\n\n'))
        controller.close()
      },
    })
    const frames = await collect(parseSSEStream(stream, { signal: ctrl.signal }))
    expect(frames.length).toBeLessThanOrEqual(1)
  })
})

test("SSE accepts optional spacing, multiline fields, comments and empty event reset", async () => {
  const source = "event:stale\n\nevent:message\ndata:hello\ndata: world\n: keepalive\ndata:  indented\n\ndata\n\ndata:tail"
  expect(await collect(parseSSEStream(streamFromString(source)))).toEqual([
    { type: "sse", event: "message", data: "hello\nworld\n indented" },
    { type: "sse", data: "" },
    { type: "sse", data: "tail" },
  ])
})

test("SSE handles split UTF-8 and every CR/LF boundary", async () => {
  const bytes = new TextEncoder().encode("\ufeffevent:message\rdata:你好\r\n\r\ndata:second\r\r")
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const byte of bytes) controller.enqueue(Uint8Array.of(byte))
      controller.close()
    },
  })
  expect(await collect(parseSSEStream(stream))).toEqual([
    { type: "sse", event: "message", data: "你好" },
    { type: "sse", data: "second" },
  ])
})

test("SSE abort releases a pending read without dispatching unfinished data", async () => {
  const abort = new AbortController()
  let cancelled = false
  const stream = new ReadableStream<Uint8Array>({
    start(controller) { controller.enqueue(new TextEncoder().encode("data:partial\n")) },
    cancel() { cancelled = true },
  })
  const result = collect(parseSSEStream(stream, { signal: abort.signal }))
  await Bun.sleep(1)
  abort.abort()
  expect(await result).toEqual([])
  expect(cancelled).toBe(true)
})

for (const preAborted of [false, true]) {
  for (const cleanup of ['never', 'reject'] as const) {
    test(`SSE ${preAborted ? 'pre-aborted' : 'midstream abort'} releases its reader when cancellation will ${cleanup}`, async () => {
      const abort = new AbortController()
      let cancellations = 0
      const stream = new ReadableStream<Uint8Array>({
        start(controller) { controller.enqueue(new TextEncoder().encode('data:first\n\ndata:unfinished')) },
        cancel() {
          cancellations++
          return cleanup === 'never' ? new Promise<void>(() => {}) : Promise.reject(new Error('cancel cleanup failed'))
        },
      })
      if (preAborted) abort.abort()
      const frames = parseSSEStream(stream, { signal: abort.signal })
      if (!preAborted) expect((await frames.next()).value?.data).toBe('first')
      const next = frames.next()
      if (!preAborted) abort.abort()
      const result = await Promise.race([next, Bun.sleep(30).then(() => null)])
      expect(result).toEqual({ done: true, value: undefined })
      expect(cancellations).toBe(1)
      expect(stream.locked).toBe(false)
    })
  }
}

// A consumer that stops at `data: [DONE]` returns before the transport reports
// EOF. Cancelling the still-open body is cleanup: when that cancellation
// rejects (an aborted fetch body does), the completed stream must not fail.
test("SSE early return survives a rejecting reader cancellation", async () => {
  let cancellations = 0
  const stream = new ReadableStream<Uint8Array>({
    start(controller) { controller.enqueue(new TextEncoder().encode('data:first\n\ndata: [DONE]\n\n')) },
    cancel() {
      cancellations++
      return Promise.reject(new DOMException('The operation was aborted.', 'AbortError'))
    },
  })
  const seen: string[] = []
  for await (const frame of parseSSEStream(stream)) {
    seen.push(frame.data)
    if (frame.data === '[DONE]') break
  }
  expect(seen).toEqual(['first', '[DONE]'])
  expect(cancellations).toBe(1)
  expect(stream.locked).toBe(false)
})
