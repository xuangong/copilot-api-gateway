/**
 * Request translator: client Anthropic Messages payload → hub OpenAI Responses
 * payload.
 *
 * Direction: request = client → hub. Used when the client speaks /v1/messages
 * but the chosen model is served via /v1/responses (e.g. gpt-5.x). Mirrors the
 * pre-pivot reference at `src/translators/messages-via-responses/request.ts`.
 *
 * Faithful, minimal translation: knobs absent in the source are NOT
 * synthesized. Server-side `web_search` is mapped to the Responses hosted
 * tool; custom tools become Responses functions with `strict: false`.
 */
import { messagesParallelToolCalls, messagesServiceTier } from '../shared/passthrough-settings.ts'
import type { MessagesPayload } from '@vibe-llm/protocols/messages'
import { effortFromMessages } from '../shared/messages-reasoning-effort.ts'
import type { ResponsesPayload } from '@vibe-llm/protocols/responses'
import { TranslatorValidationError } from '../errors.ts'
import { assertForcedToolDeclared } from '../shared/messages-tool-choice.ts'
import { documentPieces, type DocumentPiece } from '../shared/anthropic-document.ts'

interface AnthropicTextBlock { type: 'text'; text: string }
interface AnthropicImageBlock {
  type: 'image'
  source: { type: 'base64' | 'url'; media_type?: string; data?: string; url?: string }
}
interface AnthropicToolUseBlock { type: 'tool_use'; id: string; name: string; input?: unknown }
interface AnthropicToolResultBlock {
  type: 'tool_result'
  tool_use_id: string
  content?: string | Array<{ type: string; text?: string }>
}
interface AnthropicThinkingBlock { type: 'thinking'; thinking?: string; signature?: string }
interface AnthropicRedactedBlock { type: 'redacted_thinking'; data: string }
type ContentBlock =
  | AnthropicTextBlock
  | AnthropicImageBlock
  | AnthropicToolUseBlock
  | AnthropicToolResultBlock
  | AnthropicThinkingBlock
  | AnthropicRedactedBlock

interface MessageLike {
  role: 'user' | 'assistant' | 'system'
  content: string | ContentBlock[]
}

interface MessagesTool { name: string; description?: string; input_schema?: unknown; type?: string }
interface AnthropicToolChoice { type?: 'auto' | 'any' | 'tool' | 'none'; name?: string }

type ResponseInputItem =
  | { type: "reasoning"; summary: Array<{ type: "summary_text"; text: string }>; encrypted_content: string }
  | { type: 'message'; role: 'user' | 'assistant' | 'system'; content: string | Array<Record<string, unknown>> }
  | { type: 'function_call'; call_id: string; name: string; arguments: string }
  | { type: 'function_call_output'; call_id: string; output: string | PendingContent[] }

type ResponseTool =
  | { type: 'web_search' }
  | { type: 'function'; name: string; description?: string; parameters?: unknown; strict: boolean }

type ResponseToolChoice = 'auto' | 'required' | 'none' | { type: 'web_search' } | { type: 'function'; name: string }

const MESSAGES_OPENAI_JSON_SCHEMA_NAME = 'messages_response'

interface PendingContent { type: string; [k: string]: unknown }

function flushPending(
  pending: PendingContent[],
  out: ResponseInputItem[],
  role: 'user' | 'assistant',
): void {
  if (pending.length === 0) return
  out.push({ type: 'message', role, content: [...pending] })
  pending.length = 0
}

function responsesPiece(piece: DocumentPiece): PendingContent {
  if (piece.kind === 'text') return { type: 'input_text', text: piece.text }
  if (piece.kind === 'image') return { type: 'input_image', image_url: piece.url, detail: 'auto' }
  return piece.dataUrl !== undefined
    ? { type: 'input_file', filename: piece.filename, file_data: piece.dataUrl }
    : { type: 'input_file', file_url: piece.url }
}

function userContent(block: ContentBlock): PendingContent[] {
  if (block.type === 'text') return [{ type: 'input_text', text: block.text }]
  if (block.type === 'image') {
    const src = block.source
    const url = src.type === 'base64' && src.media_type && src.data
      ? `data:${src.media_type};base64,${src.data}`
      : src.url
    // Responses carries the url in `image_url`, not `text`. Dropping a source
    // we can't render beats emitting a block the upstream will 400 on.
    if (!url) return []
    return [{ type: 'input_image', image_url: url, detail: 'auto' }]
  }
  // A PDF or text document becomes `input_file` / text parts instead of vanishing.
  if ((block as { type: string }).type === 'document') return documentPieces(block as unknown as Record<string, unknown>).map(responsesPiece)
  return []
}

// Responses tool output admits text, images and files, so a tool result that
// carries an image or PDF (Claude Code's Read on a screenshot or PDF) stays
// structured instead of becoming a stringified base64 blob the model cannot see.
function toolResultOutput(content: AnthropicToolResultBlock['content']): string | PendingContent[] {
  if (content === undefined) return ''
  if (typeof content === 'string') return content
  const allText = content.every((b): b is { type: 'text'; text?: string } => b.type === 'text')
  if (allText) return content.map((b) => b.text ?? '').join('\n\n')
  return content.flatMap((b): PendingContent[] => {
    if (b.type === 'text') return [{ type: 'input_text', text: (b as { text?: string }).text ?? '' }]
    if (b.type === 'image' || b.type === 'document') return userContent(b as unknown as ContentBlock)
    try { return [{ type: 'input_text', text: JSON.stringify(b) }] } catch { return [] }
  })
}

function functionCall(block: AnthropicToolUseBlock): ResponseInputItem {
  // Match copilot-gateway: only `call_id` is set on the request side. Upstream
  // /responses rejects non-`fc_*` ids, and the caller's tool_use id
  // (`call_…` / `toolu_…`) is only valid as `call_id`.
  let args = '{}'
  try {
    args = JSON.stringify(block.input ?? {})
  } catch {
    args = '{}'
  }
  return {
    type: 'function_call',
    call_id: block.id,
    name: block.name,
    arguments: args,
  }
}

function translateUserMessage(message: MessageLike): ResponseInputItem[] {
  if (typeof message.content === 'string') {
    return [{ type: 'message', role: 'user', content: message.content }]
  }
  const out: ResponseInputItem[] = []
  const pending: PendingContent[] = []
  for (const block of message.content) {
    if (block.type === 'tool_result') {
      flushPending(pending, out, 'user')
      out.push({
        type: 'function_call_output',
        call_id: block.tool_use_id,
        output: toolResultOutput(block.content),
      })
      continue
    }
    pending.push(...userContent(block))
  }
  flushPending(pending, out, 'user')
  return out
}

function translateAssistantMessage(message: MessageLike): ResponseInputItem[] {
  if (typeof message.content === 'string') {
    return [{ type: 'message', role: 'assistant', content: message.content }]
  }
  const out: ResponseInputItem[] = []
  const pending: PendingContent[] = []
  for (const block of message.content) {
    if (block.type === 'tool_use') {
      flushPending(pending, out, 'assistant')
      out.push(functionCall(block))
      continue
    }
    if (block.type === 'text') {
      pending.push({ type: 'output_text', text: block.text })
    }
    if (block.type === "thinking" && block.signature !== undefined) {
      flushPending(pending, out, "assistant")
      out.push({ type: "reasoning", summary: [{ type: "summary_text", text: block.thinking ?? "" }], encrypted_content: block.signature })
    }
    if (block.type === "redacted_thinking") {
      flushPending(pending, out, "assistant")
      out.push({ type: "reasoning", summary: [], encrypted_content: block.data })
    }
  }
  flushPending(pending, out, 'assistant')
  return out
}

function translateSystemMessage(message: MessageLike): ResponseInputItem[] {
  const content =
    typeof message.content === 'string'
      ? message.content
      : (message.content as Array<{ text?: string }>).map((b) => b.text ?? '').join('\n\n')
  return [{ type: 'message', role: 'system', content }]
}

function translateInput(messages: MessageLike[]): ResponseInputItem[] {
  const out: ResponseInputItem[] = []
  messages.forEach((m, i) => {
    switch (m.role) {
      case 'user':
        out.push(...translateUserMessage(m))
        break
      case 'assistant':
        out.push(...translateAssistantMessage(m))
        break
      case 'system':
        out.push(...translateSystemMessage(m))
        break
      default:
        throw new TranslatorValidationError(
          `messages.${i}.role: role '${(m as { role: string }).role}' is not supported on this model`,
          `messages.${i}.role`,
        )
    }
  })
  return out
}

function translateSystem(system: MessagesPayload['system']): string | undefined {
  if (typeof system === 'string') return system.length > 0 ? system : undefined
  if (!system) return undefined
  const blocks = system as Array<{ text?: string }>
  const text = blocks.map((b) => b.text ?? '').join('\n\n')
  return text.length > 0 ? text : undefined
}

/** Responses `include` value that unlocks hosted web-search source lists. */
const WEB_SEARCH_RESULTS_INCLUDE = 'web_search_call.results'

function isHostedWebSearchTool(tool: MessagesTool): boolean {
  return typeof tool.type === 'string' && tool.type.startsWith('web_search')
}

function translateTools(tools: MessagesTool[] | undefined): ResponseTool[] | undefined {
  if (!tools || tools.length === 0) return undefined
  return tools.map<ResponseTool>((t) => {
    // Anthropic's server-side web_search tool comes as
    // {type:"web_search_20250305", name:"web_search"}. Copilot's
    // /v1/responses upstream executes web_search natively as a hosted tool.
    if (isHostedWebSearchTool(t)) {
      return { type: 'web_search' }
    }
    return {
      type: 'function',
      name: t.name,
      ...(t.description ? { description: t.description } : {}),
      parameters: structuredClone(t.input_schema),
      strict: false,
    }
  })
}

function translateToolChoice(
  choice: AnthropicToolChoice | undefined,
  tools: MessagesTool[] | undefined,
): ResponseToolChoice | undefined {
  if (!choice || !tools || tools.length === 0) return undefined
  switch (choice.type) {
    case 'auto':
      return 'auto'
    case 'any':
      return 'required'
    case 'tool': {
      const selected = tools.find((tool) => tool.name === choice.name)
      if (!selected) return 'auto'
      // Forced selection must use the same kind as the translated tool.
      // A client function named web_search remains a function.
      return isHostedWebSearchTool(selected)
        ? { type: 'web_search' }
        : { type: 'function', name: selected.name }
    }
    case 'none':
      return 'none'
    default:
      return undefined
  }
}

function translateEffort(payload: MessagesPayload): string | undefined {
  return effortFromMessages(payload, (budget) => {
    if (budget <= 2048) return 'low'
    if (budget <= 8192) return 'medium'
    return 'high'
  })
}

function translateOutputFormat(payload: MessagesPayload): { format: { type: 'json_schema'; name: string; strict: true; schema: Record<string, unknown> } } | undefined {
  const fmt = (payload as MessagesPayload & { output_config?: { format?: { type?: string; schema?: unknown } } }).output_config?.format
  if (!fmt || fmt.type !== 'json_schema') return undefined
  if (!fmt.schema || typeof fmt.schema !== 'object' || Array.isArray(fmt.schema)) return undefined
  return {
    format: {
      type: 'json_schema',
      name: MESSAGES_OPENAI_JSON_SCHEMA_NAME,
      strict: true,
      schema: structuredClone(fmt.schema) as Record<string, unknown>,
    },
  }
}

export interface MessagesToResponsesRequestResult {
  target: ResponsesPayload
}

export function translateMessagesToResponses(payload: MessagesPayload): MessagesToResponsesRequestResult {
  const messages = payload.messages as unknown as MessageLike[]
  const tools = (payload.tools as unknown as MessagesTool[] | undefined)
  const ext = payload as MessagesPayload & {
    tool_choice?: AnthropicToolChoice
    metadata?: Record<string, string>
  }

  const instructions = translateSystem(payload.system)
  const effort = translateEffort(payload)
  const text = translateOutputFormat(payload)

  const target: Record<string, unknown> = {
    model: payload.model,
    input: translateInput(messages),
    // Messages permits one-token probes; Responses requires at least 16.
    max_output_tokens: Math.max(16, payload.max_tokens),
    stream: payload.stream ?? true,
  }
  if (instructions !== undefined) target.instructions = instructions
  if (payload.temperature !== undefined) target.temperature = payload.temperature
  if (payload.top_p !== undefined) target.top_p = payload.top_p
  if (ext.metadata) target.metadata = structuredClone(ext.metadata)
  assertForcedToolDeclared(ext.tool_choice, payload.tools)
  if (tools !== undefined) {
    const translated = translateTools(tools)
    if (translated) {
      target.tools = translated
      // Responses withholds `web_search_call.results` unless the request asks
      // for them. Messages has no `include` argument, so asking for the
      // server-side search tool is taken as asking for its sources too —
      // otherwise the answer arrives with nothing to cite.
      if (translated.some((t) => (t as { type?: string }).type === 'web_search')) {
        target.include = [WEB_SEARCH_RESULTS_INCLUDE]
      }
    }
    const tool_choice = translateToolChoice(ext.tool_choice, tools)
    if (tool_choice !== undefined) target.tool_choice = tool_choice
  }
  if (effort !== undefined) target.reasoning = { effort }
  if (text) target.text = text
  const settings = payload as unknown as Record<string, unknown>
  const serviceTier = messagesServiceTier(settings)
  if (serviceTier !== undefined) target.service_tier = serviceTier
  const parallel = messagesParallelToolCalls(settings)
  if (parallel !== undefined && target.tools !== undefined) target.parallel_tool_calls = parallel

  return { target: target as unknown as ResponsesPayload }
}
