import { TranslatorValidationError } from "../../errors.ts"

const SYNTAX_LABELS: Record<string, string> = { lark: "Lark grammar", regex: "Regex" }

/** Targets cannot enforce a grammar, so it rides along as a hint on the wrapped input. Expects a validated format. */
export function customToolParameters(format?: unknown) {
  const grammar = format as { type?: string; syntax?: string; definition?: string } | undefined
  const definition = grammar?.type === "grammar" ? grammar.definition : undefined
  const syntax = grammar?.syntax ?? ""
  const label = SYNTAX_LABELS[syntax] ?? (syntax ? `Grammar (${syntax})` : "Grammar")
  return {
    type: "object",
    properties: { input: definition ? { type: "string", description: `${label}: ${definition}` } : { type: "string" } },
    required: ["input"],
    additionalProperties: false,
  } as const
}

export function wrapCustomInput(input: string): string {
  return JSON.stringify({ input })
}

export function unwrapCustomInput(value: unknown): string {
  let parsed: unknown = value
  if (typeof value === "string") {
    try { parsed = JSON.parse(value) as unknown } catch {
      throw new TranslatorValidationError("Custom tool arguments must be a JSON object with string input", "output")
    }
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new TranslatorValidationError("Custom tool arguments must be a JSON object with string input", "output")
  }
  const object = parsed as Record<string, unknown>
  if (typeof object.input !== "string" || Object.keys(object).some(key => key !== "input")) {
    throw new TranslatorValidationError("Custom tool arguments must contain only string input", "output")
  }
  return object.input
}
