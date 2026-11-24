/**
 * Several Responses reasoning items in one Chat assistant message.
 *
 * Chat has a single `reasoning_opaque` slot, but a Responses upstream can
 * return several signed reasoning items in one response (gpt-6-luna does so
 * routinely). One item keeps travelling as `reasoning_opaque`; several travel as
 * OpenRouter `reasoning_details`: per item an optional `reasoning.summary` and a
 * `reasoning.encrypted` entry sharing the item's id, `format:
 * "openai-responses-v1"`, sequential `index`. The gateway's affinity layer
 * already stamps each encrypted entry's `data` like `reasoning_opaque`.
 * https://openrouter.ai/docs/guides/best-practices/reasoning-tokens#reasoning-details-api-shape
 */

export interface ReasoningItemState {
  id?: string
  text: string
  encrypted?: string
}

export type ChatReasoningDetail =
  | { type: 'reasoning.summary'; summary: string; id: string; format: 'openai-responses-v1'; index: number }
  | { type: 'reasoning.encrypted'; data: string; id: string; format: 'openai-responses-v1'; index: number }

const FORMAT = 'openai-responses-v1'

export function reasoningItemState(item: { id?: unknown; summary?: Array<{ text?: string }>; encrypted_content?: unknown }): ReasoningItemState {
  return {
    ...(typeof item.id === 'string' ? { id: item.id } : {}),
    text: (item.summary ?? []).map(part => part.text ?? '').join(''),
    ...(typeof item.encrypted_content === 'string' ? { encrypted: item.encrypted_content } : {}),
  }
}

/** The Chat carrier for a response's reasoning items: none, one raw opaque, or details. */
export function chatReasoningCarrier(items: readonly ReasoningItemState[]): { reasoning_opaque: string } | { reasoning_details: ChatReasoningDetail[] } | undefined {
  if (!items.some(item => item.encrypted !== undefined)) return undefined
  if (items.length === 1) return { reasoning_opaque: items[0]!.encrypted! }
  const details: ChatReasoningDetail[] = []
  items.forEach((item, position) => {
    const id = item.id ?? `reasoning-${position}`
    if (item.text !== '') details.push({ type: 'reasoning.summary', summary: item.text, id, format: FORMAT, index: details.length })
    if (item.encrypted !== undefined) details.push({ type: 'reasoning.encrypted', data: item.encrypted, id, format: FORMAT, index: details.length })
  })
  return { reasoning_details: details }
}

interface DetailGroup { id?: string; summary: string[]; data?: string }

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * Rebuild reasoning items from a Chat message's `reasoning_details`, or
 * undefined when it carries no encrypted entry (the reasoning_text /
 * reasoning_opaque path then stays in charge). Entries group by id; an entry
 * without one joins the open id-less group, and an encrypted entry closes it.
 */
export function reasoningGroupsFromDetails(details: unknown): Array<{ summary: string[]; encrypted?: string }> | undefined {
  if (!Array.isArray(details) || !details.some(detail => object(detail) && detail.type === 'reasoning.encrypted' && typeof detail.data === 'string')) return undefined
  const groups: DetailGroup[] = []
  for (const detail of details) {
    if (!object(detail)) continue
    const text = detail.type === 'reasoning.summary' && typeof detail.summary === 'string' ? detail.summary
      : detail.type === 'reasoning.text' && typeof detail.text === 'string' ? detail.text : undefined
    const data = detail.type === 'reasoning.encrypted' && typeof detail.data === 'string' ? detail.data : undefined
    if (text === undefined && data === undefined) continue
    const id = typeof detail.id === 'string' ? detail.id : undefined
    let group = id !== undefined
      ? groups.find(candidate => candidate.id === id && (data === undefined || candidate.data === undefined))
      : groups.at(-1)?.id === undefined && groups.at(-1)?.data === undefined ? groups.at(-1) : undefined
    if (!group) { group = { ...(id !== undefined ? { id } : {}), summary: [] }; groups.push(group) }
    if (text !== undefined) group.summary.push(text)
    if (data !== undefined) group.data = data
  }
  return groups.map(group => ({ summary: group.summary, ...(group.data !== undefined ? { encrypted: group.data } : {}) }))
}
