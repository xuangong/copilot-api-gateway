import type { ResponsesInterceptor } from './types'
import { withRequestNormalization } from "../../shared/request-normalization"

// A model can call a tool by a bare name declared only inside a tool namespace
// (an MCP server's tools, for instance). The client answers it as unsupported,
// but Copilot Responses then rejects every later request replaying that bare
// `function_call` with HTTP 400 for the missing namespace, so the conversation
// is stuck. An explicit `namespace: null` keeps the unresolved call and its
// result without guessing a namespace. Declarations are tracked in input order
// from top-level tools and earlier `additional_tools` / `tool_search_output`
// items; function and custom declarations both count, as upstream resolves them.
// https://github.com/github/copilot-cli/issues/5400
// Adapted from reference copilot-gateway e8a97a03d (#761).

type Item = Record<string, unknown>
const isItem = (value: unknown): value is Item => value !== null && typeof value === "object" && !Array.isArray(value)
const declaredName = (tool: unknown): string | undefined =>
  isItem(tool) && (tool.type === "function" || tool.type === "custom") && typeof tool.name === "string" ? tool.name : undefined

export const withUnresolvedFunctionCallNamespaceNulled: ResponsesInterceptor = withRequestNormalization((inv) => {
  if (!inv.enabledFlags.has("openai-responses-null-unresolved-function-call-namespace")) return
  const payload = inv.payload as Record<string, unknown>
  if (!Array.isArray(payload.input)) return
  const defaultNames = new Set((Array.isArray(payload.tools) ? payload.tools : []).flatMap(tool => declaredName(tool) ?? []))
  const namespacedNames = new Set<string>()
  let changed = false
  const input = payload.input.map((item: unknown) => {
    if (!isItem(item)) return item
    if ((item.type === "additional_tools" || item.type === "tool_search_output") && Array.isArray(item.tools)) {
      for (const tool of item.tools) {
        const name = declaredName(tool)
        if (name !== undefined) defaultNames.add(name)
        else if (isItem(tool) && tool.type === "namespace" && Array.isArray(tool.tools)) {
          for (const member of tool.tools) if (isItem(member) && typeof member.name === "string") namespacedNames.add(member.name)
        }
      }
    }
    if (item.type === "function_call" && item.namespace === undefined && typeof item.name === "string"
      && namespacedNames.has(item.name) && !defaultNames.has(item.name)) {
      changed = true
      return { ...item, namespace: null }
    }
    return item
  })
  if (changed) inv.payload = { ...payload, input } as typeof inv.payload
})
