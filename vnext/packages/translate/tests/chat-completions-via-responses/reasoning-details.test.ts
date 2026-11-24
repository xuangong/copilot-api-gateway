import { describe, test, expect } from 'bun:test'
import { translateChatToResponses, translateResponsesToChatBody, translateResponsesToChatSSE } from '../../src/chat-completions-via-responses/index.ts'

// gpt-6-luna on a Responses upstream routinely returns two or three signed
// reasoning items in one response, even for a plain text answer (2026-11-24,
// museum key). Chat has one `reasoning_opaque` slot, so several items travel as
// OpenRouter `reasoning_details` instead: a summary and an encrypted entry per
// item, sharing the item's id, format `openai-responses-v1`.
// https://openrouter.ai/docs/guides/best-practices/reasoning-tokens#reasoning-details-api-shape
// The reference copilot-gateway carries Chat reasoning state the same way.

const items = [
  { type: 'reasoning', id: 'rs_a', summary: [], encrypted_content: 'enc-a' },
  { type: 'reasoning', id: 'rs_b', summary: [{ type: 'summary_text', text: 'thought b' }], encrypted_content: 'enc-b' },
  { type: 'reasoning', id: 'rs_c', summary: [{ type: 'summary_text', text: ' and c' }], encrypted_content: 'enc-c' },
]
const message = { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'answer' }] }
const details = [
  { type: 'reasoning.encrypted', data: 'enc-a', id: 'rs_a', format: 'openai-responses-v1', index: 0 },
  { type: 'reasoning.summary', summary: 'thought b', id: 'rs_b', format: 'openai-responses-v1', index: 1 },
  { type: 'reasoning.encrypted', data: 'enc-b', id: 'rs_b', format: 'openai-responses-v1', index: 2 },
  { type: 'reasoning.summary', summary: ' and c', id: 'rs_c', format: 'openai-responses-v1', index: 3 },
  { type: 'reasoning.encrypted', data: 'enc-c', id: 'rs_c', format: 'openai-responses-v1', index: 4 },
]

async function* feed(values: unknown[]): AsyncIterable<unknown> { for (const value of values) yield value }

describe('several signed Responses reasoning items in Chat', () => {
  test('JSON body carries every item in reasoning_details', () => {
    const out = translateResponsesToChatBody({ id: 'r', output: [...items, message] })
    expect(out.choices[0].message).toEqual({ role: 'assistant', content: 'answer', reasoning_text: 'thought b and c', reasoning_details: details } as never)
  })

  test('a single signed item keeps reasoning_opaque', () => {
    const out = translateResponsesToChatBody({ id: 'r', output: [items[1], message] })
    expect(out.choices[0].message).toEqual({ role: 'assistant', content: 'answer', reasoning_text: 'thought b', reasoning_opaque: 'enc-b' })
  })

  test('stream emits text per item and one carrier before the finish chunk', async () => {
    const events = [
      { type: 'response.created', response: { id: 'r', model: 'm' } },
      ...items.map((item, output_index) => ({ type: 'response.output_item.done', output_index, item })),
      { type: 'response.output_text.delta', delta: 'answer' },
      { type: 'response.completed', response: { id: 'r', output: [...items, message] } },
    ]
    const deltas = (await Array.fromAsync(translateResponsesToChatSSE(feed(events)))).flatMap(chunk => chunk.choices.map(choice => ({ ...choice.delta, finish: choice.finish_reason })))
    expect(deltas.filter(delta => 'reasoning_text' in delta).map(delta => delta.reasoning_text)).toEqual(['', 'thought b', ' and c'])
    expect(deltas.some(delta => 'reasoning_opaque' in delta)).toBe(false)
    const carriers = deltas.filter(delta => 'reasoning_details' in delta)
    expect(carriers).toHaveLength(1)
    expect(carriers[0].reasoning_details).toEqual(details)
    expect(deltas.indexOf(carriers[0])).toBeLessThan(deltas.findIndex(delta => delta.finish === 'stop'))
  })

  test('stream with a single signed item emits reasoning_opaque once', async () => {
    const events = [
      { type: 'response.output_item.done', output_index: 0, item: items[1] },
      { type: 'response.completed', response: { id: 'r', output: [items[1], message] } },
    ]
    const deltas = (await Array.fromAsync(translateResponsesToChatSSE(feed(events)))).flatMap(chunk => chunk.choices.map(choice => choice.delta))
    expect(deltas.filter(delta => 'reasoning_opaque' in delta).map(delta => delta.reasoning_opaque)).toEqual(['enc-b'])
    expect(deltas.some(delta => 'reasoning_details' in delta)).toBe(false)
  })

  test('history reasoning_details become the same reasoning items, in order', () => {
    const out = translateChatToResponses({
      model: 'm',
      messages: [
        { role: 'user', content: 'q' },
        { role: 'assistant', content: 'answer', reasoning_text: 'thought b and c', reasoning_details: details },
        { role: 'user', content: 'next' },
      ],
    } as never)
    const reasoning = (out.target.input as Array<Record<string, unknown>>).filter(item => item.type === 'reasoning')
    expect(reasoning.map(({ id: _id, ...item }) => item)).toEqual([
      { type: 'reasoning', encrypted_content: 'enc-a', summary: [] },
      { type: 'reasoning', encrypted_content: 'enc-b', summary: [{ type: 'summary_text', text: 'thought b' }] },
      { type: 'reasoning', encrypted_content: 'enc-c', summary: [{ type: 'summary_text', text: ' and c' }] },
    ])
    for (const item of reasoning) expect(item.id).toMatch(/^rs_/)
    expect((out.target.input as Array<Record<string, unknown>>).map(item => item.type)).toEqual(['message', 'reasoning', 'reasoning', 'reasoning', 'message', 'message'])
  })

  test('summary-only reasoning_details leave the existing reasoning_text path in charge', () => {
    const out = translateChatToResponses({
      model: 'm',
      messages: [{ role: 'assistant', content: 'a', reasoning_text: 't', reasoning_opaque: 'enc', reasoning_details: [{ type: 'reasoning.summary', summary: 't' }] }],
    } as never)
    const reasoning = (out.target.input as Array<Record<string, unknown>>).filter(item => item.type === 'reasoning')
    expect(reasoning).toHaveLength(1)
    expect(reasoning[0]).toMatchObject({ encrypted_content: 'enc', summary: [{ type: 'summary_text', text: 't' }] })
  })
})
