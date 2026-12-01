import { describe, expect, it } from 'bun:test'
import { translateMessagesToResponses } from '@vibe-llm/translate/messages-via-responses'
import { translateMessagesToChat } from '@vibe-llm/translate/messages-via-chat-completions'

const png = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'iVBORw0KGgo=' } }
const pdf = { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: 'JVBERi0x' } }
// Claude Code reading a screenshot and a PDF with its Read tool.
const payload = {
  model: 'm', max_tokens: 100,
  messages: [
    { role: 'user', content: 'look' },
    { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_1', name: 'Read', input: { file_path: 'a.png' } }, { type: 'tool_use', id: 'toolu_2', name: 'Read', input: { file_path: 'b.pdf' } }] },
    { role: 'user', content: [
      { type: 'tool_result', tool_use_id: 'toolu_1', content: [{ type: 'text', text: 'screenshot' }, png] },
      { type: 'tool_result', tool_use_id: 'toolu_2', content: [pdf] },
      { type: 'text', text: 'what do you see?' },
      { type: 'document', title: 'Spec', source: { type: 'text', media_type: 'text/plain', data: 'plain body' } },
    ] },
  ],
}

describe('Claude Code tool attachments across protocols', () => {
  it('Responses keeps tool-result images and PDFs structured and keeps user documents', () => {
    const out = (translateMessagesToResponses(payload as never) as unknown as { target: { input: Array<Record<string, unknown>> } }).target
    const outputs = out.input.filter(item => item.type === 'function_call_output')
    expect(outputs[0]?.output).toEqual([{ type: 'input_text', text: 'screenshot' }, { type: 'input_image', image_url: 'data:image/png;base64,iVBORw0KGgo=', detail: 'auto' }])
    expect(outputs[1]?.output).toEqual([{ type: 'input_file', filename: 'document.pdf', file_data: 'data:application/pdf;base64,JVBERi0x' }])
    const user = out.input.at(-1) as { content: unknown[] }
    expect(user.content).toEqual([
      { type: 'input_text', text: 'what do you see?' },
      { type: 'input_text', text: '<document>\n<title>Spec</title>' },
      { type: 'input_text', text: 'plain body' },
      { type: 'input_text', text: '</document>' },
    ])
    expect(JSON.stringify(out)).not.toContain('\\\\"source\\\\"')
  })

  it('Chat lifts tool-result attachments into a user message after the tool messages', () => {
    const out = translateMessagesToChat(payload as never, { model: 'm' } as never) as unknown as { messages: Array<Record<string, unknown>> }
    const roles = out.messages.map(message => message.role)
    expect(roles.slice(-4)).toEqual(['tool', 'tool', 'user', 'user'])
    expect(out.messages.at(-4)).toMatchObject({ role: 'tool', tool_call_id: 'toolu_1', content: 'screenshot' })
    expect(out.messages.at(-3)).toMatchObject({ role: 'tool', tool_call_id: 'toolu_2', content: 'Attachment output is in the following user message.' })
    expect(out.messages.at(-2)?.content).toEqual([
      { type: 'text', text: 'Attachment output from tool call toolu_1:' },
      { type: 'image_url', image_url: { url: 'data:image/png;base64,iVBORw0KGgo=' } },
      { type: 'text', text: 'Attachment output from tool call toolu_2:' },
      { type: 'file', file: { filename: 'document.pdf', file_data: 'data:application/pdf;base64,JVBERi0x' } },
    ])
    expect(JSON.stringify(out.messages.at(-1))).toContain('plain body')
    expect(JSON.stringify(out)).not.toContain('\\\\"source\\\\"')
  })
})
