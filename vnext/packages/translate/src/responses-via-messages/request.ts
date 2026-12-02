/**
 * Request translator: client OpenAI Responses payload → hub Anthropic Messages
 * payload.
 *
 * Used when the client speaks /v1/responses but the chosen model serves
 * /v1/messages natively. Faithful, minimal translation: absent knobs are not
 * synthesized. Mirrors the pre-pivot reference at
 * `src/translators/responses-via-messages/request.ts`.
 */
import type { MessagesPayload } from '@vibe-llm/protocols/messages'
import type { ResponsesPayload } from '@vibe-llm/protocols/responses'
import {
  applyLastMessageCacheBreakpoint,
  applyLastToolCacheBreakpoint,
  systemWithCacheBreakpoint,
  type MessageLike as SharedMessageLike,
} from '../shared/cache-breakpoints.ts'

import { projectResponsesTextFormat, responsesOutputConfig } from '../shared/responses-text-format.ts'
import { prepareResponsesTools, type ResponsesToolMapping } from '../shared/responses-namespace-tools'
import { projectMessagesToolOutput, type ResponsesToolOutput } from '../shared/responses-tool-output.ts'
import { messagesReasoningFromEffort } from '../shared/messages-reasoning-effort.ts'
import { agentMessageContent } from '../shared/responses-via/agent-message.ts'
import { isStandaloneToolOutput, standaloneToolOutputContent } from '../shared/responses-via/standalone-tool-output.ts'
import { customToolParameters } from '../shared/responses-via/custom-tool-wrap.ts'

const DEFAULT_MAX_TOKENS = 8192

interface ContentBlockLike { thinking?: string; signature?: string; data?: string; type: string; text?: string; cache_control?: unknown }
interface MessageLike {
  role: 'user' | 'assistant'
  content: string | ContentBlockLike[]
}
interface ToolLike { name: string; description?: string; input_schema?: unknown; type?: string }

interface ResponsesMessageItem {
  type: 'message'
  role: 'user' | 'assistant' | 'system' | 'developer'
  content: string | Array<{ type: string; text?: string; refusal?: string }>
}

interface ResponsesFunctionCallItem {
  type: 'function_call' | 'custom_tool_call'
  call_id: string
  name: string
  arguments?: string
  input?: string
}

type ResponsesFunctionCallOutputItem = ResponsesToolOutput

function extractSystemText(message: ResponsesMessageItem): string {
  if (typeof message.content === 'string') return message.content
  if (!Array.isArray(message.content)) return ''
  return message.content.map((b) => b.text ?? '').join('')
}

/**
 * `data:image/png;base64,AAA` → an Anthropic base64 source; anything else
 * rides as a url source. Returns null when there is no url to carry.
 */
function inputImageToBlock(url: string | undefined): ContentBlockLike | null {
  if (!url) return null
  if (url.startsWith('data:')) {
    const comma = url.indexOf(',')
    if (comma < 0) return null
    const media_type = url.slice(5, comma).split(';')[0] || 'image/png'
    return { type: 'image', source: { type: 'base64', media_type, data: url.slice(comma + 1) } } as ContentBlockLike
  }
  return { type: 'image', source: { type: 'url', url } } as ContentBlockLike
}

function translateUserContent(
  blocks: Array<{ type: string; text?: string; image_url?: string }>,
): ContentBlockLike[] {
  const out: ContentBlockLike[] = []
  for (const block of blocks) {
    if (block.type === 'input_text') {
      out.push({ type: 'text', text: block.text ?? '' })
      continue
    }
    if (block.type === 'input_image') {
      // `text` is the legacy field older gateway builds wrote the url into.
      const image = inputImageToBlock(block.image_url ?? block.text)
      if (image) out.push(image)
      continue
    }
    // input_file dropped: no Anthropic equivalent.
  }
  return out
}

function translateAssistantContent(
  blocks: Array<{ type: string; text?: string; refusal?: string }>,
): ContentBlockLike[] {
  const out: ContentBlockLike[] = []
  for (const block of blocks) {
    if (block.type === 'output_text') {
      out.push({ type: 'text', text: block.text ?? '' })
    } else if (block.type === 'refusal') {
      out.push({ type: 'text', text: block.refusal ?? '' })
    }
  }
  return out
}

function parseToolArgs(args: string | undefined): Record<string, unknown> {
  if (!args) return {}
  try {
    const v = JSON.parse(args) as unknown
    if (v && typeof v === 'object' && !Array.isArray(v)) return v as Record<string, unknown>
    return { raw_arguments: args }
  } catch {
    return { raw_arguments: args }
  }
}

function appendAssistantBlock(messages: MessageLike[], block: ContentBlockLike, separateFrom?: MessageLike): void {
  const last = messages[messages.length - 1]
  if (last?.role === 'assistant' && last !== separateFrom && Array.isArray(last.content)) {
    last.content.push(block)
    return
  }
  messages.push({ role: 'assistant', content: [block] })
}

function appendUserBlock(messages: MessageLike[], block: ContentBlockLike, separateFrom?: MessageLike): void {
  const last = messages[messages.length - 1]
  if (last?.role === 'user' && last !== separateFrom && Array.isArray(last.content)) {
    last.content.push(block)
    return
  }
  messages.push({ role: 'user', content: [block] })
}

interface TranslatedInput {
  messages: MessageLike[]
  systemParts: string[]
}

function translateInput(input: ResponsesPayload['input'], inputBoundaries: ReadonlySet<number>): TranslatedInput {
  if (typeof input === 'string') {
    return { messages: [{ role: 'user', content: input }], systemParts: [] }
  }
  const messages: MessageLike[] = []
  const systemParts: string[] = []
  let lastUserBoundary: MessageLike | undefined
  let lastAssistantBoundary: MessageLike | undefined
  for (const [index, raw] of (input as Array<{ type: string }>).entries()) {
    if (inputBoundaries.has(index)) {
      lastAssistantBoundary = messages[messages.length - 1]
      lastUserBoundary = lastAssistantBoundary
    }
    const item = raw as unknown as ResponsesMessageItem | ResponsesFunctionCallItem | ResponsesFunctionCallOutputItem | { type: 'agent_message' } | { type: 'reasoning'; summary?: Array<{ text?: string }>; encrypted_content?: string }
    switch (item.type) {
      case "reasoning": {
        if (item.encrypted_content !== undefined) appendAssistantBlock(messages, item.summary?.length
          ? { type: "thinking", thinking: item.summary.map(part => part.text ?? "").join(""), signature: item.encrypted_content }
          : { type: "redacted_thinking", data: item.encrypted_content }, lastAssistantBoundary)
        break
      }
      case 'agent_message': {
        const blocks = translateUserContent(agentMessageContent(raw, `input[${index}]`, 'messages'))
        const delivery: MessageLike = { role: 'user', content: blocks }
        messages.push(delivery)
        lastUserBoundary = delivery
        break
      }
      case 'message': {
        const msg = item
        if (msg.role === 'system' || msg.role === 'developer') {
          const text = extractSystemText(msg)
          if (text) systemParts.push(text)
          continue
        }
        const blocks: ContentBlockLike[] = typeof msg.content === 'string'
          ? [{ type: 'text', text: msg.content }]
          : msg.role === 'user'
            ? translateUserContent(msg.content)
            : translateAssistantContent(msg.content)
        if (blocks.length > 0) {
          messages.push({ role: msg.role as 'user' | 'assistant', content: blocks })
        }
        break
      }
      case 'function_call':
      case 'custom_tool_call': {
        const fc = item
        appendAssistantBlock(messages, {
          type: 'tool_use',
          id: fc.call_id,
          name: fc.name,
          input: fc.type === 'custom_tool_call' ? { input: fc.input } : parseToolArgs(fc.arguments),
        } as unknown as ContentBlockLike, lastAssistantBoundary)
        break
      }
      case 'function_call_output':
      case 'custom_tool_call_output': {
        const fco = item
        if (isStandaloneToolOutput(fco)) {
          // Answers no call (Codex injected context): lower to a user message.
          const delivery: MessageLike = { role: 'user', content: translateUserContent(standaloneToolOutputContent(fco, `input[${index}]`, 'messages')) }
          messages.push(delivery)
          lastUserBoundary = delivery
          break
        }
        appendUserBlock(messages, {
          type: 'tool_result',
          tool_use_id: fco.call_id,
          content: projectMessagesToolOutput(fco),
          ...(fco.type === 'function_call_output' && fco.status === 'incomplete' ? { is_error: true } : {}),
        } as unknown as ContentBlockLike, lastUserBoundary)
        break
      }
    }
  }
  return { messages, systemParts }
}

interface ResponsesToolLike { type?: string; name?: string; description?: string; parameters?: unknown; format?: unknown }

function translateTools(tools: ResponsesPayload['tools']): ToolLike[] | undefined {
  if (!tools || tools.length === 0) return undefined
  const out: ToolLike[] = []
  for (const raw of tools as ResponsesToolLike[]) {
    if ((raw.type !== 'function' && raw.type !== 'custom') || !raw.name) continue
    out.push({
      name: raw.name,
      ...(raw.description ? { description: raw.description } : {}),
      ...(raw.type === 'custom' ? { input_schema: customToolParameters(raw.format) } : raw.parameters ? { input_schema: structuredClone(raw.parameters) } : {}),
    })
  }
  return out.length > 0 ? out : undefined
}

interface MessagesToolChoice {
  type: 'auto' | 'any' | 'tool' | 'none'
  name?: string
}

function translateToolChoice(choice: ResponsesPayload['tool_choice']): MessagesToolChoice | undefined {
  if (choice == null) return undefined
  if (typeof choice === 'string') {
    switch (choice) {
      case 'auto':
        return { type: 'auto' }
      case 'none':
        return { type: 'none' }
      case 'required':
        return { type: 'any' }
      default:
        return undefined
    }
  }
  const obj = choice as { type?: string; name?: string }
  if ((obj.type === 'function' || obj.type === 'custom') && obj.name) {
    return { type: 'tool', name: obj.name }
  }
  return undefined
}

export interface ResponsesToMessagesRequestResult {
  toolMapping: ResponsesToolMapping
  target: MessagesPayload
}

export function translateResponsesToMessages(source: ResponsesPayload): ResponsesToMessagesRequestResult {
  const { payload, mapping: toolMapping, inputBoundaries } = prepareResponsesTools(source)
  const outputConfig = responsesOutputConfig(payload)
  const format = projectResponsesTextFormat(payload, 'messages')
  const selected = { tools: payload.tools, choice: payload.tool_choice }
  const { messages, systemParts } = translateInput(payload.input, inputBoundaries)

  const systemPieces = [payload.instructions, ...systemParts].filter(
    (p): p is string => Boolean(p),
  )
  const reasoning = payload.reasoning as { effort?: string } | undefined
  const effort = reasoning?.effort
  const messagesReasoning = messagesReasoningFromEffort(effort)
  const max_tokens = payload.max_output_tokens ?? DEFAULT_MAX_TOKENS

  const tools = translateTools(selected.tools)
  const tool_choice = translateToolChoice(selected.choice)

  applyLastToolCacheBreakpoint(tools)
  applyLastMessageCacheBreakpoint(messages as unknown as SharedMessageLike[])

  if (messagesReasoning.effort !== undefined) outputConfig.effort = messagesReasoning.effort
  if (format) outputConfig.format = format
  const hasOutputConfig = Object.keys(outputConfig).length > 0

  const systemText = systemPieces.length > 0 ? systemPieces.join('\n\n') : undefined
  const systemBlocks = systemWithCacheBreakpoint(systemText)

  const target: Record<string, unknown> = {
    model: payload.model,
    messages,
    max_tokens,
    stream: payload.stream ?? true,
    ...(systemBlocks ? { system: systemBlocks } : {}),
    ...(tools ? { tools } : {}),
    ...(hasOutputConfig ? { output_config: outputConfig } : {}),
    ...(messagesReasoning.thinking ? { thinking: messagesReasoning.thinking } : {}),
  }
  if (payload.temperature != null) target.temperature = payload.temperature
  if (payload.top_p != null) target.top_p = payload.top_p
  if (tool_choice) target.tool_choice = tool_choice

  return { target: target as unknown as MessagesPayload, toolMapping }
}
