import { TranslatorValidationError } from '../../errors.ts'

// Gemini declares schemas two ways. `parametersJsonSchema` / `responseJsonSchema`
// already carry JSON Schema (Antigravity and Gemini CLI declare every tool this
// way). The legacy `parameters` / `responseSchema` use Google's Schema: uppercase
// type enums, `nullable`, `propertyOrdering` and int64 limits as decimal strings.
// Other protocols accept only JSON Schema, so both forms are normalized here.
// Adapted from reference copilot-gateway 41017b4fc (#581).
// https://github.com/googleapis/googleapis/blob/e09e85d32ca349e1b205514a412817a7692595c6/google/ai/generativelanguage/v1beta/content.proto#L665-L763

type JsonObject = Record<string, unknown>

const TYPES: Readonly<Record<string, string>> = {
  STRING: 'string', NUMBER: 'number', INTEGER: 'integer', BOOLEAN: 'boolean', ARRAY: 'array', OBJECT: 'object', NULL: 'null',
  TYPE_UNSPECIFIED: '',
}
const INTEGER_CONSTRAINTS = ['minItems', 'maxItems', 'minLength', 'maxLength', 'minProperties', 'maxProperties'] as const

const isObject = (value: unknown): value is JsonObject => value !== null && typeof value === 'object' && !Array.isArray(value)

export const geminiSchemaToJsonSchema = (schema: unknown): JsonObject => {
  if (!isObject(schema)) throw new TranslatorValidationError('Gemini Schema must be an object.', 'tools')
  const { type, nullable, properties, items, anyOf, propertyOrdering, ...fields } = schema
  const result: JsonObject = structuredClone(fields)
  if (typeof type === 'string') {
    const mapped = Object.hasOwn(TYPES, type) ? TYPES[type] : type
    if (mapped) result.type = mapped
  } else if (type !== undefined) result.type = structuredClone(type)
  if (isObject(properties)) {
    const ordering = Array.isArray(propertyOrdering) ? propertyOrdering.filter((name): name is string => typeof name === 'string') : []
    const names = [...new Set([...ordering, ...Object.keys(properties)])].filter(name => Object.hasOwn(properties, name))
    result.properties = Object.fromEntries(names.map(name => [name, geminiSchemaToJsonSchema(properties[name])]))
  }
  if (items !== undefined) result.items = geminiSchemaToJsonSchema(items)
  if (Array.isArray(anyOf)) result.anyOf = anyOf.map(geminiSchemaToJsonSchema)
  for (const key of INTEGER_CONSTRAINTS) {
    const value = schema[key]
    if (value === undefined || typeof value === 'number') continue
    if (typeof value !== 'string' || !/^\d+$/.test(value)) throw new TranslatorValidationError(`Gemini Schema ${key} must be a non-negative integer.`, 'tools')
    const parsed = Number(value)
    result[key] = Number.isSafeInteger(parsed) ? parsed : Number.MAX_SAFE_INTEGER
  }
  return nullable === true ? { anyOf: [result, { type: 'null' }] } : result
}

const jsonSchemaObject = (schema: unknown, field: string): JsonObject => {
  if (schema === true) return {}
  if (schema === false) return { not: {} }
  if (!isObject(schema)) throw new TranslatorValidationError('The target protocol requires an object JSON Schema.', field)
  return structuredClone(schema)
}

export interface GeminiSchemaDeclaration {
  readonly parameters?: unknown
  readonly parametersJsonSchema?: unknown
}

/** A function declaration's parameters as JSON Schema, or undefined when it declares none. */
export const geminiFunctionParameters = (declaration: GeminiSchemaDeclaration): JsonObject | undefined => {
  if (declaration.parameters != null && declaration.parametersJsonSchema !== undefined) {
    throw new TranslatorValidationError('Gemini parameters and parametersJsonSchema are mutually exclusive.', 'tools')
  }
  if (declaration.parametersJsonSchema !== undefined) return jsonSchemaObject(declaration.parametersJsonSchema, 'tools')
  return declaration.parameters == null ? undefined : geminiSchemaToJsonSchema(declaration.parameters)
}

export interface GeminiResponseSchemaConfig {
  readonly responseSchema?: unknown
  readonly responseJsonSchema?: unknown
}

/** The structured-output schema as JSON Schema, or undefined when none is requested. */
export const geminiResponseSchema = (config: GeminiResponseSchemaConfig): JsonObject | undefined => {
  if (config.responseSchema != null && config.responseJsonSchema !== undefined) {
    throw new TranslatorValidationError('Gemini responseSchema and responseJsonSchema are mutually exclusive.', 'generationConfig')
  }
  if (config.responseJsonSchema !== undefined) return jsonSchemaObject(config.responseJsonSchema, 'generationConfig')
  return config.responseSchema == null ? undefined : geminiSchemaToJsonSchema(config.responseSchema)
}
