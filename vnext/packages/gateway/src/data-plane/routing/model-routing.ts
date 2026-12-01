export interface ModelRoutingHint {
  upstreamPin?: string
  bareModel: string
}

/**
 * People habitually type Claude versions with a dash (`claude-haiku-5-5`, the
 * Anthropic SDK spelling); catalogs use a dot (`claude-haiku-5.5`). The minor is
 * one or two digits so dated ids such as `claude-sonnet-4-20250514` stay intact.
 */
export function normalizeClaudeModelVersion(model: string): string {
  return model.replace(/^(claude-(?:opus|sonnet|haiku)-\d{1,2})-(\d{1,2})(?=$|-)/, '$1.$2')
}

export function parseModelRouting(model: string): ModelRoutingHint {
  const slash = model.indexOf('/')
  if (slash <= 0) return { bareModel: normalizeClaudeModelVersion(model) }
  const prefix = model.slice(0, slash)
  if (!prefix.startsWith('up_')) return { bareModel: normalizeClaudeModelVersion(model) }
  return { upstreamPin: prefix, bareModel: normalizeClaudeModelVersion(model.slice(slash + 1)) }
}
