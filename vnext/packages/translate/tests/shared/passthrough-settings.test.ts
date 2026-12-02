import { describe, expect, it } from 'bun:test'
import { translateChatToResponses } from '@vibe-llm/translate/chat-completions-via-responses'
import { translateResponsesToChat } from '@vibe-llm/translate/responses-via-chat-completions'
import { translateMessagesToResponses } from '@vibe-llm/translate/messages-via-responses'
import { translateMessagesToChat } from '@vibe-llm/translate/messages-via-chat-completions'

const tool = { type: 'function', function: { name: 'f', parameters: { type: 'object' } } }
describe('request settings survive translation', () => {
  it('Chat → Responses keeps the output cap, structured output, cache key, tier, parallelism, verbosity and image detail', () => {
    const { target } = translateChatToResponses({
      model: 'm', max_completion_tokens: 321, parallel_tool_calls: false, prompt_cache_key: 'codex-session', service_tier: 'priority', safety_identifier: 'u1', verbosity: 'low',
      response_format: { type: 'json_schema', json_schema: { name: 'out', schema: { type: 'object' }, strict: true } },
      tools: [tool],
      messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'https://x/i.png', detail: 'high' } }] }],
    } as never) as unknown as { target: Record<string, unknown> }
    expect(target).toMatchObject({ max_output_tokens: 321, parallel_tool_calls: false, prompt_cache_key: 'codex-session', service_tier: 'priority', safety_identifier: 'u1',
      text: { format: { type: 'json_schema', name: 'out', schema: { type: 'object' }, strict: true }, verbosity: 'low' } })
    expect(JSON.stringify(target.input)).toContain('"detail":"high"')
  })

  it('Responses → Chat keeps cache key, tier, parallelism and verbosity', () => {
    const { target } = translateResponsesToChat({ model: 'm', input: 'hi', tools: [{ type: 'function', name: 'f' }], parallel_tool_calls: false, prompt_cache_key: 'k', service_tier: 'flex', text: { verbosity: 'high' } } as never) as unknown as { target: Record<string, unknown> }
    expect(target).toMatchObject({ parallel_tool_calls: false, prompt_cache_key: 'k', service_tier: 'flex', verbosity: 'high' })
  })

  it("Messages keeps Claude Code's /fast and disable_parallel_tool_use on GPT targets", () => {
    const payload = { model: 'm', max_tokens: 10, speed: 'fast', tools: [{ name: 'f', input_schema: { type: 'object' } }], tool_choice: { type: 'auto', disable_parallel_tool_use: true }, messages: [{ role: 'user', content: 'hi' }] }
    const { target } = translateMessagesToResponses(payload as never) as unknown as { target: Record<string, unknown> }
    expect(target).toMatchObject({ service_tier: 'priority', parallel_tool_calls: false })
    expect(translateMessagesToChat(payload as never)).toMatchObject({ service_tier: 'priority', parallel_tool_calls: false })
    expect(translateMessagesToChat({ ...payload, speed: 'standard', service_tier: 'priority' } as never)).not.toHaveProperty('service_tier')
  })
})
