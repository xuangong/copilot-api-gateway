import { requireNativeEventResult } from "../../shared/producer-ownership"
import type { MessagesInterceptor } from './types'
import { eventFrame, type ProtocolFrame } from '@vibe-core/result'
import type { MessagesStreamEvent } from '@vibe-llm/protocols/messages'

// Anthropic rejects a tool `input_schema` whose root is a JSON Schema
// combinator (`anyOf` / `oneOf` / `allOf`), which MCP tools built from zod
// unions commonly declare. A Chat, Responses or Gemini client calling Claude
// with such a tool got HTTP 400. The schema is nested under one required
// `arguments` property instead, the client's history is wrapped to match, and
// each generated call is unwrapped before the source translator sees it, so
// the client keeps its original argument shape.
// https://platform.claude.com/docs/en/agents-and-tools/tool-use/implement-tool-use#specifying-client-tools
// Adapted from reference copilot-gateway 0043df50e (#573).

type JsonObject = Record<string, unknown>
const isObject = (value: unknown): value is JsonObject => value !== null && typeof value === 'object' && !Array.isArray(value)

const ENVELOPE_KEY = 'arguments'
const ENVELOPE_POINTER = `#/properties/${ENVELOPE_KEY}`
const ROOT_COMBINATORS = ['oneOf', 'anyOf', 'allOf'] as const
const DYNAMIC_RECURSION_KEYS = new Set(['$recursiveRef', '$recursiveAnchor', '$dynamicRef', '$dynamicAnchor'])
// Subschema positions from draft 2020-12 and draft-07.
const SCHEMA_MAP_KEYWORDS = new Set(['$defs', 'definitions', 'dependencies', 'dependentSchemas', 'patternProperties', 'properties'])
const SCHEMA_ARRAY_KEYWORDS = new Set([...ROOT_COMBINATORS, 'items', 'prefixItems'])
const SCHEMA_VALUE_KEYWORDS = new Set([
  'additionalItems', 'additionalProperties', 'contains', 'contentSchema', 'else', 'if', 'items', 'not',
  'propertyNames', 'then', 'unevaluatedItems', 'unevaluatedProperties',
])

export const hasRootToolSchemaCombinator = (schema: JsonObject): boolean => ROOT_COMBINATORS.some(key => Array.isArray(schema[key]))

class UnrelocatableSchema extends Error {}

/** Local `$ref`s move with the schema under the envelope property. */
function relocateSchema(schema: JsonObject, rebaseReferences: boolean): JsonObject {
  // Fragment references inside a resource with its own $id resolve against it.
  const rebase = rebaseReferences && typeof schema.$id !== 'string'
  const child = (value: unknown): unknown => isObject(value) ? relocateSchema(value, rebase) : value
  const out: JsonObject = {}
  for (const [keyword, value] of Object.entries(schema)) {
    // Dynamic recursion cannot be relocated without changing its resolution.
    if (DYNAMIC_RECURSION_KEYS.has(keyword)) throw new UnrelocatableSchema()
    if (keyword === '$ref' && rebase && typeof value === 'string') {
      out[keyword] = value === '#' ? ENVELOPE_POINTER : value.startsWith('#/') ? `${ENVELOPE_POINTER}${value.slice(1)}` : value
    } else if (SCHEMA_MAP_KEYWORDS.has(keyword) && isObject(value)) {
      out[keyword] = Object.fromEntries(Object.entries(value).map(([name, nested]) => [name, child(nested)]))
    } else if (SCHEMA_ARRAY_KEYWORDS.has(keyword) && Array.isArray(value)) out[keyword] = value.map(child)
    else if (SCHEMA_VALUE_KEYWORDS.has(keyword)) out[keyword] = child(value)
    else out[keyword] = value
  }
  return out
}

/** Undefined when the schema cannot be relocated; it is then sent unchanged. */
export function envelopeRootToolSchema(schema: JsonObject): JsonObject | undefined {
  try {
    return { type: 'object', properties: { [ENVELOPE_KEY]: relocateSchema(schema, true) }, required: [ENVELOPE_KEY], additionalProperties: false }
  } catch (error) {
    if (error instanceof UnrelocatableSchema) return undefined
    throw error
  }
}

/** The generated call's own arguments; anything not enveloped passes through. */
export function unwrapToolArguments(json: string): string {
  try {
    const parsed: unknown = JSON.parse(json)
    if (isObject(parsed) && Object.keys(parsed).length === 1 && ENVELOPE_KEY in parsed) return JSON.stringify(parsed[ENVELOPE_KEY])
  } catch { /* incomplete or invalid JSON stays as generated */ }
  return json
}

async function* unwrapFrames(frames: AsyncIterable<ProtocolFrame<MessagesStreamEvent>>, wrapped: ReadonlySet<string>): AsyncGenerator<ProtocolFrame<MessagesStreamEvent>> {
  // Content block index → buffered JSON of an enveloped call.
  const buffers = new Map<number, string>()
  for await (const frame of frames) {
    if (frame.type !== 'event') { yield frame; continue }
    const event = frame.event as { type: string; index?: number; content_block?: { type?: string; name?: string }; delta?: { type?: string; partial_json?: string } }
    if (event.type === 'content_block_start' && typeof event.index === 'number' && event.content_block?.type === 'tool_use' && wrapped.has(event.content_block.name ?? '')) {
      buffers.set(event.index, '')
      yield frame
      continue
    }
    if (event.type === 'content_block_delta' && typeof event.index === 'number' && buffers.has(event.index) && event.delta?.type === 'input_json_delta') {
      buffers.set(event.index, buffers.get(event.index)! + (event.delta.partial_json ?? ''))
      continue
    }
    if (event.type === 'content_block_stop' && typeof event.index === 'number' && buffers.has(event.index)) {
      const json = buffers.get(event.index)!
      buffers.delete(event.index)
      if (json) yield eventFrame({ type: 'content_block_delta', index: event.index, delta: { type: 'input_json_delta', partial_json: unwrapToolArguments(json) } } as MessagesStreamEvent)
    }
    yield frame
  }
}

export const withRootToolSchemaEnveloped: MessagesInterceptor = async (inv, ctx, run) => {
  // A native Messages client declares Anthropic schemas itself; only
  // translated requests carry another protocol's schemas.
  if (inv.sourceApi === 'messages') return run()
  const payload = inv.payload as JsonObject & { tools?: unknown; messages?: unknown }
  if (!Array.isArray(payload.tools)) return run()
  const wrapped = new Set<string>()
  const tools = payload.tools.map((tool: unknown) => {
    if (!isObject(tool) || typeof tool.name !== 'string' || !isObject(tool.input_schema) || !hasRootToolSchemaCombinator(tool.input_schema)) return tool
    const input_schema = envelopeRootToolSchema(tool.input_schema)
    if (!input_schema) return tool
    wrapped.add(tool.name)
    return { ...tool, input_schema }
  })
  if (wrapped.size === 0) return run()
  const messages = Array.isArray(payload.messages) ? payload.messages.map((message: unknown) => {
    if (!isObject(message) || message.role !== 'assistant' || !Array.isArray(message.content)) return message
    return { ...message, content: message.content.map((block: unknown) => isObject(block) && block.type === 'tool_use' && typeof block.name === 'string' && wrapped.has(block.name)
      ? { ...block, input: { [ENVELOPE_KEY]: block.input ?? {} } } : block) }
  }) : payload.messages
  inv.payload = { ...payload, tools, messages } as typeof inv.payload
  const raw = await run()
  if (raw.type !== 'events') return raw
  const result = await requireNativeEventResult(raw, ctx.abortUpstream)
  return { ...result, events: unwrapFrames(result.events, wrapped) }
}
