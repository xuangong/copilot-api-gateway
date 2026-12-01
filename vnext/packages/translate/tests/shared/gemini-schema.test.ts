import { describe, expect, it } from 'bun:test'
import { translateGeminiToChat } from '@vibe-llm/translate/gemini-via-chat-completions'
import { translateGeminiToResponses } from '@vibe-llm/translate/gemini-via-responses'
import { geminiFunctionParameters, geminiResponseSchema, geminiSchemaToJsonSchema } from '../../src/shared/gemini-via/schema.ts'
import { TranslatorValidationError } from '../../src/errors.ts'

// The shape Antigravity sends for every tool.
const runCommand = {
  name: 'run_command',
  description: 'Run a shell command.',
  parametersJsonSchema: {
    $schema: 'https://json-schema.org/draft/2020-12/schema', type: 'object', additionalProperties: false,
    properties: { CommandLine: { type: 'string' }, WaitMsBeforeAsync: { type: 'integer' } },
    required: ['CommandLine', 'WaitMsBeforeAsync'],
  },
}
const hello = [{ role: 'user', parts: [{ text: 'hi' }] }]

describe('Gemini schema normalization', () => {
  it('converts Google Schema: uppercase types, nullable, ordering and int64 strings', () => {
    expect(geminiSchemaToJsonSchema({
      type: 'OBJECT', propertyOrdering: ['b', 'a'], required: ['a'],
      properties: { a: { type: 'STRING', nullable: true }, b: { type: 'ARRAY', items: { type: 'INTEGER' }, minItems: '1', maxItems: '3' } },
    })).toEqual({
      type: 'object', required: ['a'],
      properties: { b: { type: 'array', items: { type: 'integer' }, minItems: 1, maxItems: 3 }, a: { anyOf: [{ type: 'string' }, { type: 'null' }] } },
    })
    expect(Object.keys(geminiSchemaToJsonSchema({ type: 'OBJECT', propertyOrdering: ['b', 'a'], properties: { a: { type: 'STRING' }, b: { type: 'STRING' } } }).properties as object)).toEqual(['b', 'a'])
    expect(() => geminiSchemaToJsonSchema({ type: 'STRING', maxLength: '-1' })).toThrow(TranslatorValidationError)
  })

  it('takes parametersJsonSchema / responseJsonSchema as JSON Schema and rejects both forms at once', () => {
    expect(geminiFunctionParameters(runCommand)).toEqual(runCommand.parametersJsonSchema)
    expect(geminiFunctionParameters({ parametersJsonSchema: true })).toEqual({})
    expect(geminiFunctionParameters({})).toBeUndefined()
    expect(() => geminiFunctionParameters({ parameters: { type: 'OBJECT' }, parametersJsonSchema: {} })).toThrow(TranslatorValidationError)
    expect(geminiResponseSchema({ responseJsonSchema: { type: 'object' } })).toEqual({ type: 'object' })
    expect(geminiResponseSchema({ responseSchema: { type: 'BOOLEAN' } })).toEqual({ type: 'boolean' })
    expect(() => geminiResponseSchema({ responseSchema: { type: 'BOOLEAN' }, responseJsonSchema: {} })).toThrow(TranslatorValidationError)
  })

  it('carries an Antigravity tool schema to Chat and Responses targets', () => {
    const chat = translateGeminiToChat({ contents: hello, tools: [{ functionDeclarations: [runCommand] }] } as never, { model: 'm' }) as unknown as { tools: Array<{ function: { parameters: unknown } }> }
    expect(chat.tools[0]?.function.parameters).toEqual(runCommand.parametersJsonSchema)
    const responses = translateGeminiToResponses({ contents: hello, tools: [{ functionDeclarations: [runCommand] }] } as never, { model: 'm' }) as unknown as { tools: Array<{ parameters: unknown }> }
    expect(responses.tools[0]?.parameters).toEqual(runCommand.parametersJsonSchema)
    const structured = translateGeminiToChat({ contents: hello, generationConfig: { responseMimeType: 'application/json', responseJsonSchema: { type: 'object', properties: { ok: { type: 'boolean' } } } } } as never, { model: 'm' }) as unknown as { response_format: unknown }
    expect(structured.response_format).toEqual({ type: 'json_schema', json_schema: { name: 'gemini_response', schema: { type: 'object', properties: { ok: { type: 'boolean' } } } } })
  })
})
