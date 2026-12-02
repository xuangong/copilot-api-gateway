/**
 * Request translator: Responses client → Chat Completions upstream.
 *
 * Direction: request = client → hub. Used when the client speaks
 * /v1/responses but the chosen model is served via /v1/chat/completions.
 *
 * Faithful, minimal translation: knobs absent in the source are NOT
 * synthesized. Notable behaviors:
 *  - Responses `instructions` is hoisted to a leading `system` message.
 *  - `system`/`developer` input messages map to `system`; `user` and
 *    `assistant` map to their Chat counterparts. `input_text` parts become
 *    `text`; `input_image` parts become `image_url` with `{ url }`.
 *  - `function_call` items merge into the previous assistant message's
 *    `tool_calls` (or open a new assistant w/ `content: null`).
 *    `function_call_output` items become `role: 'tool'` messages.
 *  - Tool restrictions are validated before projection; unsupported custom
 *    callable identity fails explicitly. Structured result images follow
 *    their contiguous text-only tool results in a user message.
 *  - `max_output_tokens` maps to `max_tokens`.
 */
import { copySharedOpenAISettings } from '../shared/passthrough-settings.ts'
import { TranslatorValidationError } from '../errors.ts'
import type { ChatPayload } from '@vibe-llm/protocols/chat'
import type { ResponsesPayload } from '@vibe-llm/protocols/responses'

import { projectResponsesTextFormat } from '../shared/responses-text-format.ts'
import { prepareResponsesTools, type ResponsesToolMapping } from '../shared/responses-namespace-tools'
import { projectChatToolOutput, type ChatToolImagePart, type ResponsesToolOutput } from '../shared/responses-tool-output.ts'
import { agentMessageContent } from '../shared/responses-via/agent-message.ts'
import { isStandaloneToolOutput, standaloneToolOutputContent } from '../shared/responses-via/standalone-tool-output.ts'
import { customToolParameters, wrapCustomInput } from '../shared/responses-via/custom-tool-wrap.ts'

export interface ResponsesToChatRequestResult {
  toolMapping: ResponsesToolMapping
  target: ChatPayload
}

interface ResponsesInputMessage {
  type: 'message'
  role: 'user' | 'assistant' | 'system' | 'developer'
  content: string | Array<{ type: string; text?: string }>
}
interface ResponsesFunctionCall { type: 'function_call' | 'custom_tool_call'; call_id: string; name: string; arguments?: string; input?: string }
type ResponsesFunctionCallOutput = ResponsesToolOutput
type ResponsesInputItem = ResponsesInputMessage | ResponsesFunctionCall | ResponsesFunctionCallOutput | { type: 'agent_message' }

interface ChatToolCall { id: string; type: 'function'; function: { name: string; arguments: string } }
interface ChatMsgUser { role: 'user'; content: string | Array<{ type: string; text?: string; image_url?: { url: string; detail?: 'auto' | 'low' | 'high' } }> }
interface ChatMsgAssistant { role: 'assistant'; content: string | null; tool_calls?: ChatToolCall[] }
interface ChatMsgTool { role: 'tool'; tool_call_id: string; content: string }
interface ChatMsgSystem { role: 'system'; content: string }
type ChatMessage = ChatMsgUser | ChatMsgAssistant | ChatMsgTool | ChatMsgSystem

function partsToChat(parts: Array<{ type: string; text?: string; image_url?: string }>): ChatMsgUser['content'] {
  const out: Array<{ type: string; text?: string; image_url?: { url: string } }> = []
  for (const p of parts) {
    if (p.type === 'input_text' && typeof p.text === 'string') out.push({ type: 'text', text: p.text })
    else if (p.type === 'input_image') {
      // `image_url` is the Responses shape; `text` is what older gateway builds
      // wrote, so replayed transcripts keep their images.
      const url = typeof p.image_url === 'string' ? p.image_url : p.text
      if (url) out.push({ type: 'image_url', image_url: { url } })
    }
  }
  return out
}

function translateInput(items: ResponsesInputItem[], inputBoundaries: ReadonlySet<number>): ChatMessage[] {
  const out: ChatMessage[] = []
  const pendingImages: ChatToolImagePart[] = []
  let lastBoundary: ChatMessage | undefined
  const flushImages = () => {
    if (pendingImages.length === 0) return
    out.push({ role: 'user', content: [...pendingImages] })
    pendingImages.length = 0
  }
  for (const [index, item] of items.entries()) {
    if (inputBoundaries.has(index)) {
      flushImages()
      lastBoundary = out[out.length - 1]
    }
    if (item.type !== 'function_call_output' && item.type !== 'custom_tool_call_output') flushImages()
    if (item.type === 'agent_message') {
      const content = agentMessageContent(item, `input[${index}]`, 'chat').map((part) =>
        part.type === 'input_text'
          ? { type: 'text', text: part.text }
          : { type: 'image_url', image_url: {
            url: part.image_url,
            ...(part.detail !== undefined ? { detail: part.detail } : {}),
          } },
      )
      out.push({ role: 'user', content })
      continue
    }
    if (item.type === 'message') {
      if (item.role === 'system' || item.role === 'developer') {
        const text = typeof item.content === 'string' ? item.content : item.content.map((p) => p.text ?? '').join('')
        if (text) out.push({ role: 'system', content: text })
        continue
      }
      if (item.role === 'user') {
        if (typeof item.content === 'string') out.push({ role: 'user', content: item.content })
        else out.push({ role: 'user', content: partsToChat(item.content) })
        continue
      }
      if (item.role === 'assistant') {
        const text = typeof item.content === 'string'
          ? item.content
          : item.content.map((p) => p.text ?? '').join('')
        out.push({ role: 'assistant', content: text })
        continue
      }
    }
    if (item.type === 'function_call' || item.type === 'custom_tool_call') {
      // Merge into the previous assistant message if it has no tool_calls yet,
      // otherwise create a new assistant message with content:null.
      const prev = out[out.length - 1]
      const tc: ChatToolCall = {
        id: item.call_id, type: 'function',
        function: { name: item.name, arguments: item.type === 'custom_tool_call' ? wrapCustomInput(item.input ?? '') : item.arguments ?? '{}' },
      }
      if (prev && prev !== lastBoundary && prev.role === 'assistant') {
        const a = prev as ChatMsgAssistant
        if (!a.tool_calls) a.tool_calls = []
        a.tool_calls.push(tc)
      } else {
        out.push({ role: 'assistant', content: null, tool_calls: [tc] })
      }
      continue
    }
    if (isStandaloneToolOutput(item)) {
      // Answers no call (Codex injected context): lower to a user message.
      flushImages()
      const content = standaloneToolOutputContent(item, `input[${index}]`, 'chat').map((part) =>
        part.type === 'input_text'
          ? { type: 'text', text: part.text }
          : { type: 'image_url', image_url: { url: part.image_url, ...(part.detail !== undefined ? { detail: part.detail } : {}) } },
      )
      out.push({ role: 'user', content } as ChatMessage)
      continue
    }
    if (item.type === 'function_call_output' || item.type === 'custom_tool_call_output') {
      const projected = projectChatToolOutput(item)
      out.push({ role: 'tool', tool_call_id: item.call_id, content: projected.content })
      pendingImages.push(...projected.images)
    }
  }
  flushImages()
  return groupToolResults(out)
}

/** Chat needs each call's tool message right after its tool_calls turn; messages injected mid-call move after the group. */
function groupToolResults(messages: ChatMessage[]): ChatMessage[] {
  const out = [...messages]
  for (let i = 0; i < out.length; i++) {
    const head = out[i]
    if (head?.role !== 'assistant' || !head.tool_calls) continue
    const pending = new Set(head.tool_calls.map((c) => c.id))
    let end = i + 1
    for (let j = i + 1; j < out.length && out[j]?.role !== 'assistant' && pending.size > 0; j++) {
      const m = out[j]
      if (m?.role !== 'tool' || !pending.has(m.tool_call_id)) continue
      pending.delete(m.tool_call_id)
      if (j !== end) out.splice(end, 0, ...out.splice(j, 1))
      end++
    }
  }
  return out
}

function translateTools(tools: ResponsesPayload['tools']): ChatPayload['tools'] | undefined {
  if (!tools) return undefined
  const out: NonNullable<ChatPayload['tools']> = []
  for (const t of tools as Array<{ type: string; name?: string; description?: string; parameters?: unknown; format?: unknown }>) {
    if ((t.type !== 'function' && t.type !== 'custom') || !t.name) continue
    out.push({
      type: 'function',
      function: {
        name: t.name,
        ...(t.description ? { description: t.description } : {}),
        ...(t.type === 'custom' ? { parameters: customToolParameters(t.format) } : t.parameters !== undefined ? { parameters: structuredClone(t.parameters) } : {}),
      },
    } as NonNullable<ChatPayload['tools']>[number])
  }
  return out.length > 0 ? out : undefined
}

function translateToolChoice(choice: ResponsesPayload['tool_choice']): ChatPayload['tool_choice'] | undefined {
  if (choice === undefined) return undefined
  if (choice === 'auto' || choice === 'required' || choice === 'none') return choice
  if (choice !== null && typeof choice === 'object' && ((choice as { type?: string }).type === 'function' || (choice as { type?: string }).type === 'custom')) {
    const c = choice as { name: string }
    return { type: 'function', function: { name: c.name } } as NonNullable<ChatPayload['tool_choice']>
  }
  return undefined
}

export function translateResponsesToChat(source: ResponsesPayload): ResponsesToChatRequestResult {
  const { payload, mapping: toolMapping, inputBoundaries } = prepareResponsesTools(source)
  const responseFormat = projectResponsesTextFormat(payload, 'chat')
  const selected = { tools: payload.tools, choice: payload.tool_choice }
  const messages: ChatMessage[] = []
  if (typeof payload.instructions === 'string' && payload.instructions.length > 0) {
    messages.push({ role: 'system', content: payload.instructions })
  }
  // Responses spec allows `input` to be a bare string (sugar for a single
  // user message). Translate that explicitly — falling through to the array
  // path would iterate the string char by char and emit zero messages.
  if (typeof payload.input === 'string') {
    if (payload.input.length > 0) messages.push({ role: 'user', content: payload.input })
  } else {
    const inputArr = (payload.input ?? []) as unknown as ResponsesInputItem[]
    messages.push(...translateInput(inputArr, inputBoundaries))
  }

  const target: Record<string, unknown> = {
    model: payload.model,
    messages,
    stream: payload.stream ?? true,
  }
  if (responseFormat) target.response_format = responseFormat
  if (payload.temperature !== undefined) target.temperature = payload.temperature
  if (payload.top_p !== undefined) target.top_p = payload.top_p
  // Forwarded verbatim, including '' (reference #619): the caller's value is never judged by truthiness.
  const effort = (payload.reasoning as { effort?: unknown } | null | undefined)?.effort
  if (typeof effort === 'string') target.reasoning_effort = effort
  const ext = payload as ResponsesPayload & { metadata?: Record<string, string> }
  if (ext.metadata) target.metadata = structuredClone(ext.metadata)
  if (payload.max_output_tokens !== undefined) target.max_tokens = payload.max_output_tokens
  const tools = translateTools(selected.tools)
  copySharedOpenAISettings(payload as unknown as Record<string, unknown>, target)
  // Copilot's Gemini Chat backend rejects tool settings without tools ("tools are required when tool choice is specified").
  if (tools) {
    target.tools = tools
    const tc = translateToolChoice(selected.choice)
    if (tc !== undefined) target.tool_choice = tc
  } else {
    if (selected.choice === 'required') throw new TranslatorValidationError('tool_choice "required" needs at least one function or custom tool', 'tool_choice')
    delete target.parallel_tool_calls
  }
  const verbosity = (payload.text as { verbosity?: unknown } | undefined)?.verbosity
  if (typeof verbosity === 'string') target.verbosity = verbosity

  return { target: target as unknown as ChatPayload, toolMapping }
}
