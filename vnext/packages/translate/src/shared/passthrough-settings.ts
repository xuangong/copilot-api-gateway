// Request settings every OpenAI-family protocol and Anthropic Messages can
// express. Translators used to drop them, so a Chat client on a Responses-only
// model lost its output cap and structured output, Codex on a Chat upstream
// lost its prompt cache key, and Claude Code's /fast never reached a GPT model.
// Adapted from reference copilot-gateway (2476279fc, #673).

type JsonObject = Record<string, unknown>

/** Fields with the same name and meaning on Chat Completions and Responses. */
const SHARED_FIELDS = ['parallel_tool_calls', 'prompt_cache_key', 'service_tier', 'safety_identifier', 'user'] as const

export function copySharedOpenAISettings(source: JsonObject, target: JsonObject): void {
  for (const field of SHARED_FIELDS) if (source[field] !== undefined && source[field] !== null) target[field] = structuredClone(source[field])
}

/** Messages `speed: 'fast'` is the priority tier; `standard` asks for none. */
export function messagesServiceTier(source: JsonObject): string | undefined {
  if (source.speed === 'fast') return 'priority'
  if (source.speed === 'standard') return undefined
  return typeof source.service_tier === 'string' ? source.service_tier : undefined
}

/** `tool_choice.disable_parallel_tool_use` as OpenAI's `parallel_tool_calls`. */
export function messagesParallelToolCalls(source: JsonObject): boolean | undefined {
  const choice = source.tool_choice
  if (!choice || typeof choice !== 'object') return undefined
  const disable = (choice as { disable_parallel_tool_use?: unknown }).disable_parallel_tool_use
  return typeof disable === 'boolean' ? !disable : undefined
}

/** Chat `response_format` as Responses `text.format`. */
export function chatResponseFormatToText(format: unknown): JsonObject | undefined {
  if (!format || typeof format !== 'object') return undefined
  const value = format as { type?: unknown; json_schema?: { name?: unknown; schema?: unknown; strict?: unknown; description?: unknown } }
  if (value.type === 'json_object') return { type: 'json_object' }
  if (value.type !== 'json_schema' || !value.json_schema) return undefined
  const spec = value.json_schema
  return {
    type: 'json_schema',
    name: typeof spec.name === 'string' ? spec.name : 'response',
    ...(spec.schema !== undefined ? { schema: structuredClone(spec.schema) } : {}),
    ...(typeof spec.strict === 'boolean' ? { strict: spec.strict } : {}),
    ...(typeof spec.description === 'string' ? { description: spec.description } : {}),
  }
}
