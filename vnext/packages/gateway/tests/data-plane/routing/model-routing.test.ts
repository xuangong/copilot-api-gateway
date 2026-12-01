import { describe, expect, test } from 'bun:test'
import { parseModelRouting } from '../../../src/data-plane/routing/model-routing.ts'

test('pure model routing parser extracts only up-prefixed pins', () => {
  expect(parseModelRouting('up_123/a')).toEqual({ upstreamPin: 'up_123', bareModel: 'a' })
  expect(parseModelRouting('vendor/a')).toEqual({ bareModel: 'vendor/a' })
  expect(parseModelRouting('a')).toEqual({ bareModel: 'a' })
})

describe('Claude dashed version compatibility', () => {
  test('rewrites a dashed major-minor version to the catalog dot form', () => {
    expect(parseModelRouting('claude-haiku-5-5')).toEqual({ bareModel: 'claude-haiku-5.5' })
    expect(parseModelRouting('claude-opus-4-6-1m')).toEqual({ bareModel: 'claude-opus-4.6-1m' })
    expect(parseModelRouting('up_x/claude-sonnet-5-5')).toEqual({ upstreamPin: 'up_x', bareModel: 'claude-sonnet-5.5' })
  })

  test('leaves dot forms, major-only, dated and non-Claude ids unchanged', () => {
    for (const id of ['claude-haiku-5.5', 'claude-opus-5', 'claude-sonnet-4-20250514', 'claude-3-5-sonnet-20241022', 'gpt-5-5']) {
      expect(parseModelRouting(id)).toEqual({ bareModel: id })
    }
  })
})
