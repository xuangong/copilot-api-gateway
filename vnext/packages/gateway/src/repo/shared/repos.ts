import { getSharedSessionConfig, setSharedSessionConfig } from "../shared-session-secret"
import { queryUsageKeyMetadata, queryUsageAssigneeMetadata } from "../usage-metadata"
import { getOrCreateAffinitySecret } from "../affinity-secret.ts"
import { SharedCatalogRepo } from "./catalogs.ts"
import { queryUsageOverview, type UsageOverviewQuery } from "../usage-overview"
import { queryUsageQuota } from "../usage-quota.ts"
import { SharedAgentRemoteContinuationRepo } from "./agent-remote-continuations.ts"
import { SharedSetupLeaseRepo } from "./setup-leases.ts"
import { SharedSyncDeviceRepo, SharedSyncSourceRepo } from "./sync.ts"
import { SharedTelemetryRepo } from "./telemetry.ts"
import { SharedProtectionRepo } from "./protection.ts"
import { SharedQuotaBalanceRepo } from "./quota-balance.ts"
import { SharedApiKeyGroupRepo } from "./api-key-groups.ts"
import type { SyncedUpstreamInput, SyncedUpstreamOutcome } from "../sync.ts"
import { SharedPerformanceMetricsRepo } from "../performance-metrics"
import type {
  ApiKey,
  ApiKeyRepo,
  ApiKeyPatch,
  AgentHostKeyScope,
  ApiKeyModelMapping,
  CacheRepo,
  ClientPresence,
  ClientPresenceRepo,
  DeviceCode,
  DeviceCodeRepo,
  GitHubAccount,
  GitHubRepo,
  UpstreamRecord,
  UpstreamRepo,
  StoredUpstreamRecord,
  UpstreamMetadata,
  InviteCode,
  InviteCodeRepo,
  KeyAssignment,
  KeyAssignmentRepo,
  LatencyRecord,
  LatencyRepo,
  ObservabilityShare,
  ObservabilityShareRepo,
  PerformanceBucketRecord,
  PerformanceMetricScope,
  PerformanceRecordInput,
  PerformanceRepo,
  PerformanceSummaryRecord,
  Repo,
  ResponsesItemRecord,
  ResponsesItemsRepo,
  SessionRepo,
  UsageRecord,
  UsageRepo,
  UsageQuotaQuery,
  User,
  UserRepo,
  UserSession,
  WebSearchEngineUsageRecord,
  WebSearchEngineUsageRepo,
  WebSearchUsageRecord,
  WebSearchUsageRepo,
} from "../types"
import { parseStoredApiKeyUpstreamIds } from "../../shared/api-key-upstreams.ts"
import { parseStoredApiKeyModelMappings } from "../../shared/api-key-model-mappings.ts"
import type { ApiKeyId, DeviceCodeToken, GitHubAccountId, InviteCodeId, ResponsesItemId, SessionToken, UpstreamId, UserId } from "../branded-ids.ts"
import { latencyBucketForMs } from "../../repo/performance-histogram.ts"
import type { SqlExecutor, SqlStatement } from "./executor"
import { BILLING_DIMENSIONS, unitPriceForDimension } from "@vibe-llm/protocols/common"
import type { BillingDimension, ModelPricing } from "@vibe-llm/protocols/common"
import { UpstreamGoneError, UpstreamReplacedError, UpstreamContentionError } from "@vibe-core/upstream-repo"
import type { UpstreamWriteTarget } from "@vibe-core/upstream-repo"
import { SyncedUpstreamReadOnlyError } from "../synced-read-only-error.ts"
import type { BackoffRow, ProxyBackoffRepo, ProxyFallbackEntry, ProxyRecord, ProxyRepo } from "@vibe-core/proxy-repo"

const API_KEY_COLS = "id, name, key, created_at, last_used_at, owner_id, quota_requests_per_month, quota_tokens_per_month, quota_cost_per_month, web_search_enabled, web_search_langsearch_key, web_search_tavily_key, web_search_ms_grounding_key, web_search_priority, web_search_langsearch_ref, web_search_tavily_ref, web_search_ms_grounding_ref, web_search_jina_key, web_search_jina_ref, web_search_passthrough_upstream, web_search_passthrough_model, dump_retention_seconds, model_mappings_enabled, model_mappings, responses_retention_seconds, upstream_ids"
const GITHUB_COLS = "user_id, token, account_type, login, name, avatar_url, owner_id, enabled, sort_order, flag_overrides, updated_at, github_host, source"
const UPSTREAM_INSERT_COLS = "catalog_generation, credential_generation, row_incarnation, id, owner_id, provider, name, enabled, sort_order, config_json, flag_overrides, disabled_public_model_ids, state_json, proxy_fallback_list_json, created_at, updated_at"
/** Everything a read returns. `sync_source_id` is written only by `applySynced`, never by the positional INSERTs. */
const UPSTREAM_COLS = `${UPSTREAM_INSERT_COLS}, sync_source_id`
const USAGE_DIM_COLS = "key_id, incoming_model, model, upstream, model_key, client, hour, dimension, tokens, unit_price"
const USAGE_REQ_COLS = "key_id, incoming_model, model, upstream, model_key, client, hour, requests"
const LATENCY_COLS = "key_id, model, hour, colo, stream, requests, total_ms, upstream_ms, ttfb_ms, token_miss"
const USER_COLS = "id, name, email, avatar_url, created_at, disabled, last_login_at, user_key, password_hash"
const INVITE_COLS = "id, code, name, email, created_at, used_at, used_by"
const SESSION_COLS = "token, user_id, created_at, expires_at, authenticated_at"
const PRESENCE_COLS = "client_id, client_name, key_id, key_name, owner_id, gateway_url, last_seen_at"
const WS_USAGE_COLS = "key_id, hour, searches, successes, failures"
const WS_ENGINE_COLS = "key_id, engine_id, hour, attempts, successes, failures, empty_results, total_results, success_duration_ms, failure_duration_ms"
const KEY_ASSIGN_COLS = "key_id, user_id, assigned_by, assigned_at"
const SHARE_COLS = "owner_id, viewer_id, granted_by, granted_at"
const DEVICE_COLS = "device_code, user_code, expires_at, user_id, session_token, created_at"
const PERF_SUMMARY_COLS = "hour, metric_scope, key_id, model, upstream, source_api, target_api, stream, runtime_location, operation, requests, errors, total_ms_sum"
const PERF_BUCKET_COLS = "hour, metric_scope, key_id, model, upstream, source_api, target_api, stream, runtime_location, operation, lower_ms, upper_ms, count"
const RESPONSES_ITEMS_COLS = "id, api_key_id, kind, item_json, private_json, created_at, expires_at"

function toApiKey(row: any): ApiKey {
  const upstreamIds = parseStoredApiKeyUpstreamIds(row.upstream_ids)
  const modelMappings = parseStoredApiKeyModelMappings(row.model_mappings)
  if (!modelMappings.ok) {
    const safeFields: Record<string, string | number> = { evt: "invalid_api_key_model_mappings", reason: modelMappings.reason }
    if (modelMappings.index !== undefined) safeFields.index = modelMappings.index
    if (modelMappings.field !== undefined) safeFields.field = modelMappings.field
    console.warn(safeFields)
  }
  let priority: string[] | undefined
  if (typeof row.web_search_priority === "string" && row.web_search_priority.length > 0) {
    try {
      const parsed = JSON.parse(row.web_search_priority)
      if (Array.isArray(parsed)) priority = parsed.filter((v: unknown): v is string => typeof v === "string")
    } catch {}
  }
  return {
    sharedSessionEnabled: row.shared_session_enabled === 1,
    sharedSessionConfigured: row.shared_session_configured === 1,
    id: row.id as ApiKeyId,
    name: row.name,
    key: row.key,
    createdAt: row.created_at,
    modelMappingsEnabled: modelMappings.ok ? row.model_mappings_enabled === 1 : false,
    modelMappings: modelMappings.ok ? modelMappings.value : [],
    modelMappingsInvalid: !modelMappings.ok,
    upstreamIds: upstreamIds.ok ? upstreamIds.value : [],
    upstreamIdsInvalid: !upstreamIds.ok,
    lastUsedAt: row.last_used_at ?? undefined,
    ownerId: row.owner_id ? (row.owner_id as UserId) : undefined,
    quotaRequestsPerMonth: row.quota_requests_per_month ?? undefined,
    quotaTokensPerMonth: row.quota_tokens_per_month ?? undefined,
    quotaCostPerMonth: row.quota_cost_per_month ?? undefined,
    webSearchEnabled: row.web_search_enabled === 1,
    webSearchLangsearchKey: row.web_search_langsearch_key ?? undefined,
    webSearchTavilyKey: row.web_search_tavily_key ?? undefined,
    webSearchMsGroundingKey: row.web_search_ms_grounding_key ?? undefined,
    webSearchPriority: priority,
    webSearchLangsearchRef: row.web_search_langsearch_ref ?? undefined,
    webSearchTavilyRef: row.web_search_tavily_ref ?? undefined,
    webSearchMsGroundingRef: row.web_search_ms_grounding_ref ?? undefined,
    webSearchJinaKey: row.web_search_jina_key ?? undefined,
    webSearchJinaRef: row.web_search_jina_ref ?? undefined,
    webSearchPassthroughUpstream: row.web_search_passthrough_upstream ?? undefined,
    webSearchPassthroughModel: row.web_search_passthrough_model ?? undefined,
    dumpRetentionSeconds: row.dump_retention_seconds ?? null,
    responsesRetentionSeconds: row.responses_retention_seconds ?? 0,
  }
}

function toGitHubAccount(row: any): GitHubAccount {
  let flagOverrides: Record<string, boolean> | undefined
  if (typeof row.flag_overrides === "string" && row.flag_overrides.length > 0) {
    try {
      const parsed = JSON.parse(row.flag_overrides)
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        flagOverrides = {}
        for (const [k, v] of Object.entries(parsed)) {
          if (typeof v === "boolean") flagOverrides[k] = v
        }
      }
    } catch {}
  }
  return {
    token: row.token,
    accountType: row.account_type,
    ownerId: row.owner_id ? (row.owner_id as UserId) : undefined,
    user: { id: row.user_id as GitHubAccountId, login: row.login, name: row.name, avatar_url: row.avatar_url },
    enabled: row.enabled === undefined ? undefined : row.enabled === 1,
    sortOrder: row.sort_order ?? undefined,
    flagOverrides,
    updatedAt: row.updated_at ?? undefined,
    githubHost: row.github_host ?? undefined,
    source: (row.source === "device-flow" || row.source === "paste") ? row.source : undefined,
  }
}

function parseBooleanRecord(raw: unknown): Record<string, boolean> {
  if (typeof raw !== "string" || raw.length === 0) return {}
  try {
    const parsed = JSON.parse(raw)
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {}
    const out: Record<string, boolean> = {}
    for (const [k, v] of Object.entries(parsed)) {
      if (typeof v === "boolean") out[k] = v
    }
    return out
  } catch {
    return {}
  }
}

function parseObject(raw: unknown): Record<string, unknown> {
  if (typeof raw !== "string" || raw.length === 0) return {}
  try {
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {}
  } catch {
    return {}
  }
}

function parseStringArray(raw: unknown): string[] {
  if (typeof raw !== "string" || !raw.trim()) return []
  try {
    const v = JSON.parse(raw)
    if (!Array.isArray(v)) return []
    const out: string[] = []
    const seen = new Set<string>()
    for (const item of v) {
      if (typeof item !== "string") continue
      const trimmed = item.trim()
      if (!trimmed || seen.has(trimmed)) continue
      seen.add(trimmed)
      out.push(trimmed)
    }
    return out
  } catch {
    return []
  }
}

function parseState(raw: unknown): unknown {
  if (raw === null || raw === undefined) return null
  if (typeof raw !== "string" || raw.length === 0) return null
  try {
    return JSON.parse(raw)
  } catch {
    return null
  }
}

function toUpstreamRecord(row: UpstreamSqlRow): StoredUpstreamRecord {
  return {
    catalogGeneration: row.catalog_generation,
    credentialGeneration: row.credential_generation,
    rowIncarnation: row.row_incarnation,
    id: row.id,
    ownerId: row.owner_id || undefined,
    provider: row.provider,
    name: row.name,
    enabled: row.enabled === 1,
    sortOrder: row.sort_order ?? 0,
    config: parseObject(row.config_json),
    flagOverrides: parseBooleanRecord(row.flag_overrides),
    disabledPublicModelIds: parseStringArray(row.disabled_public_model_ids),
    state: parseState(row.state_json),
    proxyFallbackList: parseProxyFallbackList(row.proxy_fallback_list_json),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    ...(row.sync_source_id ? { syncSourceId: row.sync_source_id } : {}),
  }
}

function parseProxyFallbackList(json: unknown): ProxyFallbackEntry[] {
  if (typeof json !== "string" || json.length === 0) return []
  try {
    const parsed = JSON.parse(json)
    if (!Array.isArray(parsed)) return []
    const out: ProxyFallbackEntry[] = []
    for (const raw of parsed) {
      if (typeof raw !== "object" || raw === null || typeof raw.id !== "string") continue
      const entry: ProxyFallbackEntry = { id: raw.id }
      if (Array.isArray(raw.colos)) {
        const colos = raw.colos.filter((v: unknown): v is string => typeof v === "string")
        if (colos.length > 0) entry.colos = colos
      }
      out.push(entry)
    }
    return out
  } catch {
    return []
  }
}

function toLatencyRecord(r: any): LatencyRecord {
  return {
    keyId: r.key_id as ApiKeyId,
    model: r.model,
    hour: r.hour,
    colo: r.colo,
    stream: r.stream === 1,
    requests: r.requests,
    totalMs: r.total_ms,
    upstreamMs: r.upstream_ms,
    ttfbMs: r.ttfb_ms,
    tokenMiss: r.token_miss,
  }
}

function toUser(row: any): User {
  return {
    id: row.id as UserId,
    name: row.name,
    email: row.email ?? undefined,
    avatarUrl: row.avatar_url ?? undefined,
    createdAt: row.created_at,
    disabled: row.disabled === 1,
    lastLoginAt: row.last_login_at ?? undefined,
    userKey: row.user_key ?? undefined,
    passwordHash: row.password_hash ?? undefined,
  }
}

function toInviteCode(row: any): InviteCode {
  return {
    id: row.id as InviteCodeId,
    code: row.code,
    name: row.name,
    email: row.email ?? undefined,
    createdAt: row.created_at,
    usedAt: row.used_at ?? undefined,
    usedBy: row.used_by ? (row.used_by as UserId) : undefined,
  }
}

function toPresence(row: any): ClientPresence {
  return {
    clientId: row.client_id,
    clientName: row.client_name,
    keyId: row.key_id ? (row.key_id as ApiKeyId) : null,
    keyName: row.key_name ?? null,
    ownerId: row.owner_id ? (row.owner_id as UserId) : null,
    gatewayUrl: row.gateway_url ?? null,
    lastSeenAt: row.last_seen_at,
  }
}

function toDeviceCode(row: any): DeviceCode {
  return {
    deviceCode: row.device_code as DeviceCodeToken,
    userCode: row.user_code,
    expiresAt: row.expires_at,
    userId: row.user_id ? (row.user_id as UserId) : undefined,
    sessionToken: row.session_token ? (row.session_token as SessionToken) : undefined,
    createdAt: row.created_at,
  }
}

// Build the WHERE clause + binds for the keyIds / keyId / none branch shared
// by usage.query, latency.query, web_search_usage.query, web_search_engine_usage.query.
function buildKeyIdRangeQuery(table: string, cols: string, opts: { keyId?: ApiKeyId; keyIds?: ApiKeyId[]; start: string; end: string }): { sql: string; binds: unknown[] } {
  if (opts.keyIds && opts.keyIds.length > 0) {
    const placeholders = opts.keyIds.map(() => "?").join(",")
    return {
      sql: `SELECT ${cols} FROM ${table} WHERE key_id IN (${placeholders}) AND hour >= ? AND hour < ? ORDER BY hour`,
      binds: [...opts.keyIds, opts.start, opts.end],
    }
  }
  if (opts.keyId) {
    return {
      sql: `SELECT ${cols} FROM ${table} WHERE key_id = ? AND hour >= ? AND hour < ? ORDER BY hour`,
      binds: [opts.keyId, opts.start, opts.end],
    }
  }
  return {
    sql: `SELECT ${cols} FROM ${table} WHERE hour >= ? AND hour < ? ORDER BY hour`,
    binds: [opts.start, opts.end],
  }
}

class SharedApiKeyRepo implements ApiKeyRepo {
  getSharedSessionConfig(id: ApiKeyId, ownerId: UserId) { return getSharedSessionConfig(this.x, id, ownerId) }
  setSharedSessionConfig(id: ApiKeyId, ownerId: UserId, config: { enabled: boolean; secret?: string }) { return setSharedSessionConfig(this.x, id, ownerId, config) }
  getOrCreateAffinitySecret(id: ApiKeyId, ownerId: UserId | undefined) {
    return getOrCreateAffinitySecret(this.x, id, ownerId)
  }

  async listAccessibleIds(userId: UserId): Promise<ApiKeyId[]> {
    const rows = await this.x.all<{ id: ApiKeyId }>(
      `SELECT id FROM api_keys WHERE owner_id = ? OR id IN
        (SELECT key_id FROM key_assignments WHERE user_id = ?) ORDER BY id COLLATE BINARY`,
      [userId, userId],
    )
    return rows.map(row => row.id)
  }

  constructor(private x: SqlExecutor) {}

  async ensureAgentHostKey(scope: AgentHostKeyScope, hostName: string): Promise<ApiKey | null> {
    const { ownerId, relay, hostId } = scope
    const rawKey = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("hex")
    // The unique scope chooses the concurrent winner without ever replacing its key.
    await this.x.run(
      `INSERT INTO api_keys (id, name, key, created_at, owner_id, agent_remote_relay, agent_remote_host_id, web_search_enabled)
       SELECT ?, ?, ?, ?, ?, ?, ?, 1
       WHERE EXISTS (SELECT 1 FROM users WHERE id = ? AND disabled = 0)
         AND NOT EXISTS (SELECT 1 FROM agent_remote_host_key_revocations WHERE owner_id = ? AND relay = ? AND host_id = ?)
       ON CONFLICT DO NOTHING`,
      [crypto.randomUUID(), `Agent Host: ${hostName} (${hostId})`, rawKey, new Date().toISOString(), ownerId, relay, hostId,
        ownerId, ownerId, relay, hostId],
    )
    const row = await this.x.first(
      `SELECT ${API_KEY_COLS}, shared_session_enabled, (shared_session_secret IS NOT NULL) AS shared_session_configured FROM api_keys
       WHERE owner_id = ? AND agent_remote_relay = ? AND agent_remote_host_id = ?
         AND EXISTS (SELECT 1 FROM users WHERE id = ? AND disabled = 0)`,
      [ownerId, relay, hostId, ownerId],
    )
    return row ? toApiKey(row) : null
  }

  async revokeAgentHostKey({ ownerId, relay, hostId }: AgentHostKeyScope): Promise<void> {
    await this.x.run(
      `INSERT OR IGNORE INTO agent_remote_host_key_revocations (owner_id, relay, host_id, revoked_at) VALUES (?, ?, ?, ?)`,
      [ownerId, relay, hostId, new Date().toISOString()],
    )
  }

  async list(): Promise<ApiKey[]> {
    return (await this.x.all(`SELECT ${API_KEY_COLS}, shared_session_enabled, (shared_session_secret IS NOT NULL) AS shared_session_configured FROM api_keys ORDER BY created_at`, [])).map(toApiKey)
  }

  async listByOwner(ownerId: UserId): Promise<ApiKey[]> {
    return (await this.x.all(`SELECT ${API_KEY_COLS}, shared_session_enabled, (shared_session_secret IS NOT NULL) AS shared_session_configured FROM api_keys WHERE owner_id = ? ORDER BY created_at`, [ownerId])).map(toApiKey)
  }

  async findByRawKey(rawKey: string): Promise<ApiKey | null> {
    const row = await this.x.first(`SELECT ${API_KEY_COLS}, shared_session_enabled, (shared_session_secret IS NOT NULL) AS shared_session_configured FROM api_keys WHERE key = ?`, [rawKey])
    return row ? toApiKey(row) : null
  }

  async getById(id: ApiKeyId): Promise<ApiKey | null> {
    const row = await this.x.first(`SELECT ${API_KEY_COLS}, shared_session_enabled, (shared_session_secret IS NOT NULL) AS shared_session_configured FROM api_keys WHERE id = ?`, [id])
    return row ? toApiKey(row) : null
  }

  async save(key: ApiKey): Promise<void> {
    await this.x.run(
      `INSERT INTO api_keys (${API_KEY_COLS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (id) DO UPDATE SET name = excluded.name, key = excluded.key, last_used_at = excluded.last_used_at, owner_id = excluded.owner_id, quota_requests_per_month = excluded.quota_requests_per_month, quota_tokens_per_month = excluded.quota_tokens_per_month, quota_cost_per_month = excluded.quota_cost_per_month, web_search_enabled = excluded.web_search_enabled, web_search_langsearch_key = excluded.web_search_langsearch_key, web_search_tavily_key = excluded.web_search_tavily_key, web_search_ms_grounding_key = excluded.web_search_ms_grounding_key, web_search_priority = excluded.web_search_priority, web_search_langsearch_ref = excluded.web_search_langsearch_ref, web_search_tavily_ref = excluded.web_search_tavily_ref, web_search_ms_grounding_ref = excluded.web_search_ms_grounding_ref, web_search_jina_key = excluded.web_search_jina_key, web_search_jina_ref = excluded.web_search_jina_ref, web_search_passthrough_upstream = excluded.web_search_passthrough_upstream, web_search_passthrough_model = excluded.web_search_passthrough_model, dump_retention_seconds = excluded.dump_retention_seconds, model_mappings_enabled = excluded.model_mappings_enabled, model_mappings = excluded.model_mappings, responses_retention_seconds = excluded.responses_retention_seconds, upstream_ids = excluded.upstream_ids`,
      [
        key.id, key.name, key.key, key.createdAt, key.lastUsedAt ?? null, key.ownerId ?? null,
        key.quotaRequestsPerMonth ?? null, key.quotaTokensPerMonth ?? null, key.quotaCostPerMonth ?? null,
        key.webSearchEnabled ? 1 : 0,
        key.webSearchLangsearchKey ?? null, key.webSearchTavilyKey ?? null, key.webSearchMsGroundingKey ?? null,
        key.webSearchPriority ? JSON.stringify(key.webSearchPriority) : null,
        key.webSearchLangsearchRef ?? null, key.webSearchTavilyRef ?? null, key.webSearchMsGroundingRef ?? null,
        key.webSearchJinaKey ?? null, key.webSearchJinaRef ?? null,
        key.webSearchPassthroughUpstream ?? null, key.webSearchPassthroughModel ?? null,
        key.dumpRetentionSeconds ?? null,
        key.modelMappingsEnabled ? 1 : 0,
        JSON.stringify(key.modelMappings),
        key.responsesRetentionSeconds ?? 0,
        key.upstreamIds == null ? null : JSON.stringify(key.upstreamIds),
      ],
    )
  }

  async patch(id: ApiKeyId, patch: ApiKeyPatch): Promise<boolean> {
    const columns: Record<keyof ApiKeyPatch, string> = {
      name: "name", key: "key", ownerId: "owner_id", lastUsedAt: "last_used_at",
      quotaRequestsPerMonth: "quota_requests_per_month", quotaTokensPerMonth: "quota_tokens_per_month",
      quotaCostPerMonth: "quota_cost_per_month", responsesRetentionSeconds: "responses_retention_seconds",
      modelMappingsEnabled: "model_mappings_enabled", modelMappings: "model_mappings", upstreamIds: "upstream_ids",
      webSearchEnabled: "web_search_enabled", webSearchLangsearchKey: "web_search_langsearch_key",
      webSearchTavilyKey: "web_search_tavily_key", webSearchMsGroundingKey: "web_search_ms_grounding_key",
      webSearchJinaKey: "web_search_jina_key", webSearchPriority: "web_search_priority",
      webSearchLangsearchRef: "web_search_langsearch_ref", webSearchTavilyRef: "web_search_tavily_ref",
      webSearchMsGroundingRef: "web_search_ms_grounding_ref", webSearchJinaRef: "web_search_jina_ref",
      webSearchPassthroughUpstream: "web_search_passthrough_upstream", webSearchPassthroughModel: "web_search_passthrough_model",
      dumpRetentionSeconds: "dump_retention_seconds",
    }
    const sets: string[] = []
    const binds: unknown[] = []
    for (const field of Object.keys(patch) as Array<keyof ApiKeyPatch>) {
      const column = columns[field]
      if (!column) continue
      const value = patch[field]
      sets.push(`${column} = ?`)
      if (field === "modelMappingsEnabled" || field === "webSearchEnabled") binds.push(value ? 1 : 0)
      else if (field === "modelMappings" || field === "upstreamIds" || field === "webSearchPriority") {
        binds.push(value == null ? null : JSON.stringify(value))
      } else binds.push(value ?? null)
    }
    if (sets.length === 0) return false
    binds.push(id)
    const result = await this.x.run(`UPDATE api_keys SET ${sets.join(", ")} WHERE id = ?`, binds)
    return result.changes > 0
  }

  async patchModelMappings(
    id: ApiKeyId,
    patch: { modelMappingsEnabled?: boolean; modelMappings?: ApiKeyModelMapping[] },
  ): Promise<boolean> {
    const sets: string[] = []
    const binds: unknown[] = []
    if (patch.modelMappingsEnabled !== undefined) {
      sets.push('model_mappings_enabled = ?')
      binds.push(patch.modelMappingsEnabled ? 1 : 0)
    }
    if (patch.modelMappings !== undefined) {
      sets.push('model_mappings = ?')
      binds.push(JSON.stringify(patch.modelMappings))
    }
    if (sets.length === 0) return false
    binds.push(id)
    const result = await this.x.run(`UPDATE api_keys SET ${sets.join(', ')} WHERE id = ?`, binds)
    return result.changes > 0
  }

  async delete(id: ApiKeyId): Promise<boolean> {
    const r = await this.x.run("DELETE FROM api_keys WHERE id = ?", [id])
    return r.changes > 0
  }

  async deleteAll(): Promise<void> {
    await this.x.run("DELETE FROM api_keys", [])
  }

  async touchLastUsed(id: ApiKeyId): Promise<void> {
    await this.x.run(
      `UPDATE api_keys SET last_used_at = ? WHERE id = ?`,
      [new Date().toISOString(), id],
    )
  }
}

class SharedGitHubRepo implements GitHubRepo {
  constructor(private x: SqlExecutor) {}

  async listAccounts(): Promise<GitHubAccount[]> {
    return (await this.x.all(`SELECT ${GITHUB_COLS} FROM github_accounts`, [])).map(toGitHubAccount)
  }

  async listAccountsByOwner(ownerId: UserId): Promise<GitHubAccount[]> {
    return (await this.x.all(`SELECT ${GITHUB_COLS} FROM github_accounts WHERE owner_id = ?`, [ownerId])).map(toGitHubAccount)
  }

  async getAccount(userId: GitHubAccountId, ownerId?: UserId): Promise<GitHubAccount | null> {
    const row = await this.x.first(`SELECT ${GITHUB_COLS} FROM github_accounts WHERE user_id = ? AND owner_id = ?`, [userId, ownerId ?? ""])
    return row ? toGitHubAccount(row) : null
  }

  async saveAccount(userId: GitHubAccountId, account: GitHubAccount): Promise<void> {
    const flagOverridesJson = account.flagOverrides ? JSON.stringify(account.flagOverrides) : "{}"
    const updatedAt = account.updatedAt ?? new Date().toISOString()
    await this.x.run(
      `INSERT INTO github_accounts (${GITHUB_COLS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (user_id, owner_id) DO UPDATE SET token = excluded.token, account_type = excluded.account_type, login = excluded.login, name = excluded.name, avatar_url = excluded.avatar_url, enabled = excluded.enabled, sort_order = excluded.sort_order, flag_overrides = excluded.flag_overrides, updated_at = excluded.updated_at, github_host = excluded.github_host, source = excluded.source`,
      [
        userId, account.token, account.accountType, account.user.login, account.user.name, account.user.avatar_url, account.ownerId ?? "",
        account.enabled === false ? 0 : 1,
        account.sortOrder ?? 0,
        flagOverridesJson,
        updatedAt,
        account.githubHost ?? "github.com",
        account.source ?? null,
      ],
    )
  }

  async deleteAccount(userId: GitHubAccountId, ownerId?: UserId): Promise<void> {
    if (ownerId !== undefined) {
      await this.x.run("DELETE FROM github_accounts WHERE user_id = ? AND owner_id = ?", [userId, ownerId])
    } else {
      await this.x.run("DELETE FROM github_accounts WHERE user_id = ?", [userId])
    }
  }

  async deleteAllAccounts(): Promise<void> {
    await this.x.run("DELETE FROM github_accounts", [])
    await this.clearActiveId()
  }

  async getActiveId(): Promise<GitHubAccountId | null> {
    const row = await this.x.first<{ value: string }>("SELECT value FROM config WHERE key = ?", ["active_github_account"])
    return row ? (Number(row.value) as GitHubAccountId) : null
  }

  async setActiveId(userId: GitHubAccountId): Promise<void> {
    await this.x.run("INSERT INTO config (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value", ["active_github_account", String(userId)])
  }

  async clearActiveId(): Promise<void> {
    await this.x.run("DELETE FROM config WHERE key = ?", ["active_github_account"])
  }

  async getActiveIdForUser(ownerId: UserId): Promise<GitHubAccountId | null> {
    const row = await this.x.first<{ value: string }>("SELECT value FROM config WHERE key = ?", [`active_github_account:${ownerId}`])
    return row ? (Number(row.value) as GitHubAccountId) : null
  }

  async setActiveIdForUser(ownerId: UserId, userId: GitHubAccountId): Promise<void> {
    await this.x.run("INSERT INTO config (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value", [`active_github_account:${ownerId}`, String(userId)])
  }

  async clearActiveIdForUser(ownerId: UserId): Promise<void> {
    await this.x.run("DELETE FROM config WHERE key = ?", [`active_github_account:${ownerId}`])
  }
}

const UPSTREAM_WRITE_ATTEMPTS = 8

interface UpstreamSqlRow {
  id: string
  row_incarnation: string
  catalog_generation: number
  credential_generation: number
  owner_id: string | null
  provider: UpstreamRecord<unknown>["provider"]
  name: string
  enabled: number
  sort_order: number
  config_json: string
  flag_overrides: string
  disabled_public_model_ids: string
  state_json: string | null
  proxy_fallback_list_json: string
  created_at: string
  updated_at: string
  sync_source_id: string | null
}

function assertSynchronous(value: unknown): void {
  if (value && typeof value === "object" && "then" in value && typeof value.then === "function") {
    throw new TypeError("Upstream updater must be synchronous")
  }
}

function serializeState(value: unknown): string | null {
  if (value === null || value === undefined) return null
  const json = JSON.stringify(value)
  if (json === undefined) throw new TypeError("Upstream state must be JSON serializable")
  return json
}

class SharedUpstreamRepo implements UpstreamRepo {
  constructor(private x: SqlExecutor) {}

  async list(opts: { ownerId?: UserId; includeDisabled?: boolean } = {}): Promise<StoredUpstreamRecord[]> {
    const where: string[] = []
    const binds: unknown[] = []
    if (opts.ownerId !== undefined) {
      where.push("owner_id = ?")
      binds.push(opts.ownerId)
    }
    if (!opts.includeDisabled) where.push("enabled = 1")
    const sql = `SELECT ${UPSTREAM_COLS} FROM upstreams${where.length ? ` WHERE ${where.join(" AND ")}` : ""} ORDER BY sort_order ASC, created_at ASC, id ASC`
    return (await this.x.all(sql, binds)).map(toUpstreamRecord)
  }

  async getById<TState = unknown>(id: UpstreamId): Promise<StoredUpstreamRecord<TState> | null> {
    const row = await this.x.first(`SELECT ${UPSTREAM_COLS} FROM upstreams WHERE id = ?`, [id])
    return row ? (toUpstreamRecord(row) as StoredUpstreamRecord<TState>) : null
  }

  private insertBinds(upstream: UpstreamRecord<unknown>): unknown[] {
    return [upstream.id, upstream.ownerId ?? "", upstream.provider, upstream.name,
      upstream.enabled ? 1 : 0, upstream.sortOrder, JSON.stringify(upstream.config ?? {}),
      JSON.stringify(upstream.flagOverrides ?? {}), JSON.stringify(upstream.disabledPublicModelIds ?? []),
      serializeState(upstream.state), JSON.stringify(upstream.proxyFallbackList ?? []),
      upstream.createdAt, upstream.updatedAt]
  }

  async save(upstream: UpstreamRecord<unknown>): Promise<void> {
    await this.x.run(
      `INSERT INTO upstreams (${UPSTREAM_INSERT_COLS}) VALUES (0, 0, lower(hex(randomblob(16))), ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (id) DO UPDATE SET catalog_generation = upstreams.catalog_generation + 1, credential_generation = upstreams.credential_generation + 1, owner_id = excluded.owner_id, provider = excluded.provider, name = excluded.name, enabled = excluded.enabled, sort_order = excluded.sort_order, config_json = excluded.config_json, flag_overrides = excluded.flag_overrides, disabled_public_model_ids = excluded.disabled_public_model_ids, state_json = excluded.state_json, proxy_fallback_list_json = excluded.proxy_fallback_list_json, updated_at = excluded.updated_at
       WHERE upstreams.sync_source_id IS NULL`,
      this.insertBinds(upstream),
    )
  }

  async createIfAbsent(upstream: UpstreamRecord<unknown>): Promise<StoredUpstreamRecord | null> {
    const row = await this.x.first<UpstreamSqlRow>(
      `INSERT INTO upstreams (${UPSTREAM_INSERT_COLS}) VALUES (0, 0, lower(hex(randomblob(16))), ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (id) DO NOTHING RETURNING ${UPSTREAM_COLS}`,
      this.insertBinds(upstream),
    )
    return row ? toUpstreamRecord(row) : null
  }

  async patchMetadata(target: UpstreamWriteTarget & { id: string }, updater: (current: UpstreamMetadata) => UpstreamMetadata): Promise<StoredUpstreamRecord> {
    for (let attempt = 0; attempt < UPSTREAM_WRITE_ATTEMPTS; attempt++) {
      const row = await this.readWriteTarget(target.id, target)
      const current = toUpstreamRecord(row)
      const next = updater({ ownerId: current.ownerId, name: current.name, enabled: current.enabled,
        sortOrder: current.sortOrder, config: current.config, flagOverrides: current.flagOverrides,
        disabledPublicModelIds: current.disabledPublicModelIds, proxyFallbackList: current.proxyFallbackList })
      assertSynchronous(next)
      const saved = await this.x.first<UpstreamSqlRow>(
        `UPDATE upstreams SET owner_id = ?, name = ?, enabled = ?, sort_order = ?, config_json = ?, flag_overrides = ?, disabled_public_model_ids = ?, proxy_fallback_list_json = ?, updated_at = ?
         WHERE id = ? AND row_incarnation = ? AND owner_id IS ? AND provider = ?
         AND name IS ? AND enabled IS ? AND sort_order IS ? AND config_json IS ? AND flag_overrides IS ? AND disabled_public_model_ids IS ? AND proxy_fallback_list_json IS ?
         RETURNING ${UPSTREAM_COLS}`,
        [next.ownerId ?? "", next.name, next.enabled ? 1 : 0, next.sortOrder, JSON.stringify(next.config),
          JSON.stringify(next.flagOverrides), JSON.stringify(next.disabledPublicModelIds), JSON.stringify(next.proxyFallbackList),
          new Date().toISOString(), target.id, target.rowIncarnation, row.owner_id, row.provider,
          row.name, row.enabled, row.sort_order, row.config_json, row.flag_overrides, row.disabled_public_model_ids, row.proxy_fallback_list_json],
      )
      // AFTER triggers have finished before this read; RETURNING itself sees
      // the pre-trigger catalog generation. Preserve the new authorized owner.
      if (saved) return toUpstreamRecord(await this.readWriteTarget(target.id, {
        rowIncarnation: target.rowIncarnation, ownerId: next.ownerId, provider: row.provider,
      }))
    }
    await this.readWriteTarget(target.id, target)
    throw new UpstreamContentionError(target.id)
  }

  async replaceCredentials(target: StoredUpstreamRecord, replacement: { config: Record<string, unknown>; state: unknown }): Promise<StoredUpstreamRecord> {
    const row = await this.readWriteTarget(target.id, target)
    // Credentials of a synced row come only from its source (applySynced).
    if (row.sync_source_id) throw new SyncedUpstreamReadOnlyError()
    const current = toUpstreamRecord(row)
    if (current.catalogGeneration !== target.catalogGeneration
      || JSON.stringify(current.config) !== JSON.stringify(target.config)
      || serializeState(current.state) !== serializeState(target.state)) {
      throw new UpstreamContentionError(target.id)
    }
    const matched = await this.x.first<{ id: string }>(`UPDATE upstreams
      SET config_json = ?, state_json = ?, catalog_generation = catalog_generation + 1, credential_generation = credential_generation + 1, updated_at = ?
      WHERE id = ? AND row_incarnation = ? AND owner_id IS ? AND provider = ?
        AND catalog_generation = ? AND config_json IS ? AND state_json IS ? AND sync_source_id IS NULL RETURNING id`,
    [JSON.stringify(replacement.config), serializeState(replacement.state), new Date().toISOString(),
      target.id, target.rowIncarnation, row.owner_id, row.provider, target.catalogGeneration, row.config_json, row.state_json])
    if (!matched) {
      await this.readWriteTarget(target.id, target)
      throw new UpstreamContentionError(target.id)
    }
    return toUpstreamRecord(await this.readWriteTarget(target.id, {
      rowIncarnation: target.rowIncarnation, ownerId: target.ownerId, provider: target.provider,
    }))
  }

  private async readWriteTarget(id: string, target?: UpstreamWriteTarget): Promise<UpstreamSqlRow> {
    const row = await this.x.first<UpstreamSqlRow>(`SELECT ${UPSTREAM_COLS} FROM upstreams WHERE id = ?`, [id])
    if (!row) throw new UpstreamGoneError(id)
    if (target && (row.row_incarnation !== target.rowIncarnation || (row.owner_id || undefined) !== (target.ownerId || undefined) || row.provider !== target.provider)) {
      throw new UpstreamReplacedError(id)
    }
    return row
  }

  private async readStateTarget(id: string, target?: UpstreamWriteTarget): Promise<UpstreamSqlRow> {
    const row = await this.readWriteTarget(id, target)
    if (target?.credentialGeneration !== undefined && row.credential_generation !== target.credentialGeneration) {
      throw new UpstreamReplacedError(id)
    }
    return row
  }

  async listSynced(sourceId: string): Promise<StoredUpstreamRecord[]> {
    const rows = await this.x.all<UpstreamSqlRow>(
      `SELECT ${UPSTREAM_COLS} FROM upstreams WHERE sync_source_id = ? ORDER BY sort_order ASC, created_at ASC, id ASC`, [sourceId])
    return rows.map(toUpstreamRecord)
  }

  async applySynced(sourceId: string, input: SyncedUpstreamInput, now: string): Promise<SyncedUpstreamOutcome> {
    const config = JSON.stringify(input.config)
    const flags = JSON.stringify(input.flagOverrides)
    const disabled = JSON.stringify(input.disabledPublicModelIds)
    const state = serializeState(input.state)
    for (let attempt = 0; attempt < UPSTREAM_WRITE_ATTEMPTS; attempt++) {
      // New rows sort after the owner's existing upstreams, start enabled and with no proxies.
      const created = await this.x.first<{ id: string }>(
        `INSERT INTO upstreams (catalog_generation, credential_generation, row_incarnation, id, owner_id, provider, name, enabled, sort_order, config_json, flag_overrides, disabled_public_model_ids, state_json, proxy_fallback_list_json, created_at, updated_at, sync_source_id)
         VALUES (0, 0, lower(hex(randomblob(16))), ?, ?, ?, ?, 1, (SELECT COALESCE(MAX(sort_order), -1) + 1 FROM upstreams WHERE owner_id = ?), ?, ?, ?, ?, '[]', ?, ?, ?)
         ON CONFLICT (id) DO NOTHING RETURNING id`,
        [input.id, input.ownerId, input.provider, input.name, input.ownerId, config, flags, disabled, state, now, now, sourceId],
      )
      if (created) return "created"
      const row = await this.x.first<UpstreamSqlRow>(`SELECT ${UPSTREAM_COLS} FROM upstreams WHERE id = ?`, [input.id])
      if (!row) continue // deleted between the two statements: insert again
      if (row.sync_source_id !== sourceId) return "conflict"
      const configChanged = row.provider !== input.provider || row.config_json !== config
      const metadataChanged = row.name !== input.name || row.owner_id !== input.ownerId
        || row.flag_overrides !== flags || row.disabled_public_model_ids !== disabled
      if (!configChanged && !metadataChanged && row.state_json === state) return "unchanged"
      // A config change replaces the credential identity (as replaceCredentials does); state and metadata do not.
      const bump = configChanged ? 1 : 0
      const matched = await this.x.first<{ id: string }>(
        `UPDATE upstreams SET owner_id = ?, provider = ?, name = ?, config_json = ?, flag_overrides = ?, disabled_public_model_ids = ?, state_json = ?, updated_at = ?,
           catalog_generation = catalog_generation + ?, credential_generation = credential_generation + ?
         WHERE id = ? AND sync_source_id = ? AND row_incarnation = ? AND provider = ? AND config_json IS ? AND state_json IS ? RETURNING id`,
        [input.ownerId, input.provider, input.name, config, flags, disabled, state, now, bump, bump,
          input.id, sourceId, row.row_incarnation, row.provider, row.config_json, row.state_json],
      )
      if (matched) return "updated"
    }
    throw new UpstreamContentionError(input.id)
  }

  async deleteSynced(sourceId: string, keepIds: readonly string[] = []): Promise<void> {
    await this.x.run(
      "DELETE FROM upstreams WHERE sync_source_id = ? AND id NOT IN (SELECT value FROM json_each(?))",
      [sourceId, JSON.stringify(keepIds)],
    )
  }

  async delete(id: UpstreamId): Promise<boolean> {
    // Synced rows are removed only by deleteSynced.
    const r = await this.x.run("DELETE FROM upstreams WHERE id = ? AND sync_source_id IS NULL", [id])
    return r.changes > 0
  }

  /** Deletes every local upstream; rows owned by a sync source survive (sync rebuilds them, never an import). */
  async deleteAll(): Promise<void> {
    await this.x.run("DELETE FROM upstreams WHERE sync_source_id IS NULL", [])
  }

  async saveState<TState>(id: UpstreamId, updater: (current: TState) => TState, expected?: UpstreamWriteTarget): Promise<void> {
    let row = await this.readStateTarget(id, expected)
    // State of a synced row comes only from its source (applySynced). No device-side caller writes it: the providers that
    // refresh credentials (codex, claude-code) are not syncable, and the Loki receipt endpoint cannot authenticate a synced row.
    if (row.sync_source_id) throw new SyncedUpstreamReadOnlyError()
    const target = expected ?? { rowIncarnation: row.row_incarnation, ownerId: row.owner_id || undefined, provider: row.provider }
    for (let attempt = 0; attempt < UPSTREAM_WRITE_ATTEMPTS; attempt++) {
      const next = updater(parseState(row.state_json) as TState)
      assertSynchronous(next)
      const nextJson = serializeState(next)
      const binds: unknown[] = [id, target.rowIncarnation, row.owner_id, row.provider, row.state_json]
      const credentialFence = target.credentialGeneration === undefined ? "" : " AND credential_generation = ?"
      if (target.credentialGeneration !== undefined) binds.push(target.credentialGeneration)
      // Even a no-op must validate its target after the updater: deletion or
      // a winning credential write may have invalidated the initial read.
      const matched = nextJson === row.state_json
        ? await this.x.first<{ id: string }>(`SELECT id FROM upstreams WHERE id = ? AND row_incarnation = ? AND owner_id IS ? AND provider = ? AND state_json IS ?${credentialFence}`, binds)
        : await this.x.first<{ id: string }>(
          `UPDATE upstreams SET state_json = ?, updated_at = ? WHERE id = ? AND row_incarnation = ? AND owner_id IS ? AND provider = ? AND state_json IS ?${credentialFence} RETURNING id`,
          [nextJson, new Date().toISOString(), ...binds],
        )
      // RETURNING proves this row matched even when configuration triggers
      // make the driver's affected-row count exceed one.
      if (matched) return
      row = await this.readStateTarget(id, target)
      if (row.sync_source_id) throw new SyncedUpstreamReadOnlyError()
    }
    throw new UpstreamContentionError(id)
  }
}

interface UsageDimensionRow {
  key_id: string
  incoming_model: string
  model: string
  upstream: string | null
  model_key: string
  client: string
  hour: string
  dimension: string
  tokens: number
  unit_price: number | null
}

interface UsageRequestRow {
  key_id: string
  incoming_model: string
  model: string
  upstream: string | null
  model_key: string
  client: string
  hour: string
  requests: number
}

function dimensionRows(record: UsageRecord): { dimension: BillingDimension; tokens: number; unitPrice: number | null }[] {
  return BILLING_DIMENSIONS.flatMap((dimension) => {
    const tokens = record.tokens[dimension] ?? 0
    return tokens > 0 ? [{ dimension, tokens, unitPrice: unitPriceForDimension(record.cost, dimension) }] : []
  })
}

function usageBucketKey(row: { key_id: string; incoming_model: string; model: string; upstream: string | null; model_key: string; client: string; hour: string }): string {
  return JSON.stringify([row.key_id, row.incoming_model, row.model, row.upstream ?? "", row.model_key, row.client, row.hour])
}

// Reassemble per-bucket UsageRecords from the two narrow tables. The dimension
// rows carry the disjoint counts and the per-dimension unit_price snapshot,
// which we fold back into a ModelPricing snapshot; usage_requests carries the
// request count. A bucket may appear in either table independently.
function assembleUsageRecords(dimensions: readonly UsageDimensionRow[], requests: readonly UsageRequestRow[]): UsageRecord[] {
  const byBucket = new Map<string, UsageRecord>()

  const ensureRecord = (row: { key_id: string; incoming_model: string; model: string; upstream: string | null; model_key: string; client: string; hour: string }): UsageRecord => {
    const key = usageBucketKey(row)
    let record = byBucket.get(key)
    if (!record) {
      record = {
        keyId: row.key_id as ApiKeyId,
        incomingModel: row.incoming_model,
        model: row.model,
        upstream: row.upstream ?? null,
        modelKey: row.model_key,
        client: row.client || "",
        hour: row.hour,
        requests: 0,
        tokens: {},
        cost: null,
      }
      byBucket.set(key, record)
    }
    return record
  }

  const pricingByBucket = new Map<string, ModelPricing>()
  for (const row of dimensions) {
    const record = ensureRecord(row)
    record.tokens[row.dimension as BillingDimension] = row.tokens
    if (row.unit_price !== null) {
      const key = usageBucketKey(row)
      const pricing = pricingByBucket.get(key) ?? {}
      pricing[row.dimension as BillingDimension] = row.unit_price
      pricingByBucket.set(key, pricing)
    }
  }
  for (const [key, pricing] of pricingByBucket) {
    const record = byBucket.get(key)
    if (record) record.cost = pricing
  }

  for (const row of requests) ensureRecord(row).requests = row.requests

  return [...byBucket.values()].sort((a, b) => a.hour.localeCompare(b.hour))
}

// Usage scopes must stay within D1's bind limit and an empty scope must fail closed.
function buildUsageRangeQuery(table: string, cols: string, opts: { keyId?: ApiKeyId; keyIds?: ApiKeyId[]; start: string; end: string }): { sql: string; binds: unknown[] } {
  const predicates: string[] = []
  const binds: unknown[] = []
  if (opts.keyIds !== undefined) {
    predicates.push("key_id IN (SELECT value FROM json_each(?))")
    binds.push(JSON.stringify(opts.keyIds))
  }
  if (opts.keyId !== undefined) {
    predicates.push("key_id = ?")
    binds.push(opts.keyId)
  }
  predicates.push("hour >= ?", "hour < ?")
  binds.push(opts.start, opts.end)
  return { sql: `SELECT ${cols} FROM ${table} WHERE ${predicates.join(" AND ")} ORDER BY hour`, binds }
}

class SharedUsageRepo implements UsageRepo {
  queryKeyMetadata(keyIds?: readonly ApiKeyId[]) { return queryUsageKeyMetadata(this.x, keyIds) }
  queryAssigneeMetadata(keyIds: readonly ApiKeyId[]) { return queryUsageAssigneeMetadata(this.x, keyIds) }

  queryOverview(opts: UsageOverviewQuery) { return queryUsageOverview(this.x, opts) }
  queryQuota(opts: UsageQuotaQuery) { return queryUsageQuota(this.x, opts) }

  constructor(private x: SqlExecutor) {}

  /**
   * One request's token dimensions and request count land in a single batch:
   * one D1 round trip instead of one per dimension, and atomic, so a failure
   * cannot leave tokens counted without the request (or the reverse).
   * Adapted from reference copilot-gateway 28432dab4 (#773).
   */
  async record(r: UsageRecord): Promise<void> {
    const upstream = r.upstream ?? null
    const client = r.client || ""
    const statements: SqlStatement[] = dimensionRows(r).map(row => ({
      sql: `INSERT INTO usage (${USAGE_DIM_COLS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (key_id, incoming_model, model, COALESCE(upstream, ''), model_key, client, hour, dimension) DO UPDATE SET
           tokens = tokens + excluded.tokens,
           unit_price = COALESCE(unit_price, excluded.unit_price)`,
      binds: [r.keyId, r.incomingModel, r.model, upstream, r.modelKey, client, r.hour, row.dimension, row.tokens, row.unitPrice],
    }))
    statements.push({
      sql: `INSERT INTO usage_requests (${USAGE_REQ_COLS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (key_id, incoming_model, model, COALESCE(upstream, ''), model_key, client, hour) DO UPDATE SET
         requests = requests + excluded.requests`,
      binds: [r.keyId, r.incomingModel, r.model, upstream, r.modelKey, client, r.hour, r.requests],
    })
    if (this.x.batch) { await this.x.batch(statements); return }
    for (const statement of statements) await this.x.run(statement.sql, statement.binds)
  }

  async set(r: UsageRecord): Promise<void> {
    const upstream = r.upstream ?? null
    const client = r.client || ""
    // Replacement upsert: clear the bucket's existing dimension rows first so
    // dimensions absent from the new record do not linger.
    await this.x.run(
      "DELETE FROM usage WHERE key_id = ? AND incoming_model = ? AND model = ? AND COALESCE(upstream, '') = COALESCE(?, '') AND model_key = ? AND client = ? AND hour = ?",
      [r.keyId, r.incomingModel, r.model, upstream, r.modelKey, client, r.hour],
    )
    for (const row of dimensionRows(r)) {
      await this.x.run(
        `INSERT INTO usage (${USAGE_DIM_COLS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [r.keyId, r.incomingModel, r.model, upstream, r.modelKey, client, r.hour, row.dimension, row.tokens, row.unitPrice],
      )
    }
    await this.x.run(
      `INSERT INTO usage_requests (${USAGE_REQ_COLS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (key_id, incoming_model, model, COALESCE(upstream, ''), model_key, client, hour) DO UPDATE SET
         requests = excluded.requests`,
      [r.keyId, r.incomingModel, r.model, upstream, r.modelKey, client, r.hour, r.requests],
    )
  }

  async query(opts: { keyId?: ApiKeyId; keyIds?: ApiKeyId[]; start: string; end: string }): Promise<UsageRecord[]> {
    const dimQuery = buildUsageRangeQuery("usage", USAGE_DIM_COLS, opts)
    const reqQuery = buildUsageRangeQuery("usage_requests", USAGE_REQ_COLS, opts)
    const [dimensions, requests] = await Promise.all([
      this.x.all<UsageDimensionRow>(dimQuery.sql, dimQuery.binds),
      this.x.all<UsageRequestRow>(reqQuery.sql, reqQuery.binds),
    ])
    return assembleUsageRecords(dimensions, requests)
  }

  async listAll(): Promise<UsageRecord[]> {
    const [dimensions, requests] = await Promise.all([
      this.x.all<UsageDimensionRow>(`SELECT ${USAGE_DIM_COLS} FROM usage ORDER BY hour`, []),
      this.x.all<UsageRequestRow>(`SELECT ${USAGE_REQ_COLS} FROM usage_requests ORDER BY hour`, []),
    ])
    return assembleUsageRecords(dimensions, requests)
  }

  async deleteAll(): Promise<void> {
    await this.x.run("DELETE FROM usage", [])
    await this.x.run("DELETE FROM usage_requests", [])
  }
}

class SharedCacheRepo implements CacheRepo {
  constructor(private x: SqlExecutor) {}

  async get(key: string): Promise<string | null> {
    const row = await this.x.first<{ value: string }>("SELECT value FROM config WHERE key = ?", [key])
    return row?.value ?? null
  }

  async set(key: string, value: string): Promise<void> {
    await this.x.run("INSERT INTO config (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value", [key, value])
  }

  async delete(key: string): Promise<void> {
    await this.x.run("DELETE FROM config WHERE key = ?", [key])
  }
}

class SharedLatencyRepo implements LatencyRepo {
  constructor(private x: SqlExecutor) {}

  async record(entry: { keyId: ApiKeyId; model: string; hour: string; colo: string; stream: boolean; totalMs: number; upstreamMs: number; ttfbMs: number; tokenMiss: boolean }): Promise<void> {
    await this.x.run(
      `INSERT INTO latency (${LATENCY_COLS}) VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, ?)
       ON CONFLICT (key_id, model, hour, colo, stream) DO UPDATE SET requests = requests + 1, total_ms = total_ms + excluded.total_ms, upstream_ms = upstream_ms + excluded.upstream_ms, ttfb_ms = ttfb_ms + excluded.ttfb_ms, token_miss = token_miss + excluded.token_miss`,
      [entry.keyId, entry.model, entry.hour, entry.colo, entry.stream ? 1 : 0, entry.totalMs, entry.upstreamMs, entry.ttfbMs, entry.tokenMiss ? 1 : 0],
    )
  }

  async query(opts: { keyId?: ApiKeyId; keyIds?: ApiKeyId[]; start: string; end: string }): Promise<LatencyRecord[]> {
    const { sql, binds } = buildKeyIdRangeQuery("latency", LATENCY_COLS, opts)
    return (await this.x.all(sql, binds)).map(toLatencyRecord)
  }

  async deleteAll(): Promise<void> {
    await this.x.run("DELETE FROM latency", [])
  }
}

class SharedUserRepo implements UserRepo {
  constructor(private x: SqlExecutor) {}

  async create(user: User): Promise<void> {
    await this.x.run(
      `INSERT INTO users (${USER_COLS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [user.id, user.name, user.email ?? null, user.avatarUrl ?? null, user.createdAt, user.disabled ? 1 : 0, user.lastLoginAt ?? null, user.userKey ?? null, user.passwordHash ?? null],
    )
  }

  async getById(id: UserId): Promise<User | null> {
    const row = await this.x.first(`SELECT ${USER_COLS} FROM users WHERE id = ?`, [id])
    return row ? toUser(row) : null
  }

  async findByKey(userKey: string): Promise<User | null> {
    const row = await this.x.first(`SELECT ${USER_COLS} FROM users WHERE user_key = ?`, [userKey])
    return row ? toUser(row) : null
  }

  async findByEmail(email: string): Promise<User | null> {
    const row = await this.x.first(`SELECT ${USER_COLS} FROM users WHERE email = ?`, [email])
    return row ? toUser(row) : null
  }

  async list(): Promise<User[]> {
    return (await this.x.all(`SELECT ${USER_COLS} FROM users ORDER BY created_at`, [])).map(toUser)
  }

  async update(id: UserId, fields: Partial<Pick<User, "name" | "email" | "avatarUrl" | "disabled" | "lastLoginAt" | "userKey" | "passwordHash">>): Promise<void> {
    const sets: string[] = []
    const binds: unknown[] = []
    if (fields.name !== undefined) { sets.push("name = ?"); binds.push(fields.name) }
    if (fields.email !== undefined) { sets.push("email = ?"); binds.push(fields.email) }
    if (fields.avatarUrl !== undefined) { sets.push("avatar_url = ?"); binds.push(fields.avatarUrl) }
    if (fields.disabled !== undefined) { sets.push("disabled = ?"); binds.push(fields.disabled ? 1 : 0) }
    if (fields.lastLoginAt !== undefined) { sets.push("last_login_at = ?"); binds.push(fields.lastLoginAt) }
    if (fields.userKey !== undefined) { sets.push("user_key = ?"); binds.push(fields.userKey) }
    if (fields.passwordHash !== undefined) { sets.push("password_hash = ?"); binds.push(fields.passwordHash) }
    if (sets.length === 0) return
    binds.push(id)
    await this.x.run(`UPDATE users SET ${sets.join(", ")} WHERE id = ?`, binds)
  }

  async delete(id: UserId): Promise<void> {
    await this.x.run("DELETE FROM users WHERE id = ?", [id])
  }
}

class SharedInviteCodeRepo implements InviteCodeRepo {
  constructor(private x: SqlExecutor) {}

  async create(code: InviteCode): Promise<void> {
    await this.x.run(
      `INSERT INTO invite_codes (${INVITE_COLS}) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [code.id, code.code, code.name, code.email ?? null, code.createdAt, code.usedAt ?? null, code.usedBy ?? null],
    )
  }

  async findByCode(code: string): Promise<InviteCode | null> {
    const row = await this.x.first(`SELECT ${INVITE_COLS} FROM invite_codes WHERE code = ?`, [code])
    return row ? toInviteCode(row) : null
  }

  async list(): Promise<InviteCode[]> {
    return (await this.x.all(`SELECT ${INVITE_COLS} FROM invite_codes ORDER BY created_at DESC`, [])).map(toInviteCode)
  }

  async markUsed(id: InviteCodeId, userId: UserId): Promise<void> {
    await this.x.run("UPDATE invite_codes SET used_at = ?, used_by = ? WHERE id = ?", [new Date().toISOString(), userId, id])
  }

  async clearUsedBy(userId: UserId): Promise<void> {
    await this.x.run("UPDATE invite_codes SET used_by = NULL WHERE used_by = ?", [userId])
  }

  async delete(id: InviteCodeId): Promise<void> {
    await this.x.run("DELETE FROM invite_codes WHERE id = ?", [id])
  }
}

class SharedSessionRepo implements SessionRepo {
  constructor(private x: SqlExecutor) {}

  async create(session: UserSession): Promise<void> {
    await this.x.run(`INSERT INTO user_sessions (${SESSION_COLS}) VALUES (?, ?, ?, ?, ?)`, [session.token, session.userId, session.createdAt, session.expiresAt, session.authenticatedAt ?? null])
  }

  async findByToken(token: SessionToken): Promise<UserSession | null> {
    const row = await this.x.first<{ token: SessionToken; user_id: UserId; created_at: string; expires_at: string; authenticated_at: number | null }>(`SELECT ${SESSION_COLS} FROM user_sessions WHERE token = ?`, [token])
    return row ? { token: row.token, userId: row.user_id, createdAt: row.created_at, expiresAt: row.expires_at,
      ...(row.authenticated_at === null ? {} : { authenticatedAt: row.authenticated_at }) } : null
  }

  async deleteByToken(token: SessionToken): Promise<void> {
    await this.x.run("DELETE FROM user_sessions WHERE token = ?", [token])
  }

  async deleteByUserId(userId: UserId): Promise<void> {
    await this.x.run("DELETE FROM user_sessions WHERE user_id = ?", [userId])
  }

  async deleteExpired(): Promise<void> {
    await this.x.run("DELETE FROM user_sessions WHERE expires_at < ?", [new Date().toISOString()])
  }
}

class SharedClientPresenceRepo implements ClientPresenceRepo {
  constructor(private x: SqlExecutor) {}

  async upsert(p: ClientPresence): Promise<void> {
    await this.x.run(
      `INSERT INTO client_presence (${PRESENCE_COLS}) VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (client_id) DO UPDATE SET client_name = excluded.client_name, key_id = excluded.key_id, key_name = excluded.key_name, owner_id = excluded.owner_id, gateway_url = excluded.gateway_url, last_seen_at = excluded.last_seen_at`,
      [p.clientId, p.clientName, p.keyId ?? null, p.keyName ?? null, p.ownerId ?? null, p.gatewayUrl ?? null, p.lastSeenAt],
    )
  }

  async list(): Promise<ClientPresence[]> {
    return (await this.x.all(`SELECT ${PRESENCE_COLS} FROM client_presence ORDER BY last_seen_at DESC`, [])).map(toPresence)
  }

  async listByOwner(ownerId: UserId): Promise<ClientPresence[]> {
    return (await this.x.all(`SELECT ${PRESENCE_COLS} FROM client_presence WHERE owner_id = ? ORDER BY last_seen_at DESC`, [ownerId])).map(toPresence)
  }

  async listByKeyIds(keyIds: ApiKeyId[]): Promise<ClientPresence[]> {
    if (keyIds.length === 0) return []
    const placeholders = keyIds.map(() => "?").join(",")
    return (await this.x.all(`SELECT ${PRESENCE_COLS} FROM client_presence WHERE key_id IN (${placeholders}) ORDER BY last_seen_at DESC`, keyIds)).map(toPresence)
  }

  async pruneStale(olderThanMinutes: number): Promise<void> {
    const cutoff = new Date(Date.now() - olderThanMinutes * 60 * 1000).toISOString()
    await this.x.run("DELETE FROM client_presence WHERE last_seen_at < ?", [cutoff])
  }
}

class SharedWebSearchUsageRepo implements WebSearchUsageRepo {
  constructor(private x: SqlExecutor) {}

  async record(keyId: ApiKeyId, hour: string, success: boolean): Promise<void> {
    if (success) {
      await this.x.run(
        `INSERT INTO web_search_usage (${WS_USAGE_COLS}) VALUES (?, ?, 1, 1, 0)
         ON CONFLICT (key_id, hour) DO UPDATE SET searches = searches + 1, successes = successes + 1`,
        [keyId, hour],
      )
    } else {
      await this.x.run(
        `INSERT INTO web_search_usage (${WS_USAGE_COLS}) VALUES (?, ?, 1, 0, 1)
         ON CONFLICT (key_id, hour) DO UPDATE SET searches = searches + 1, failures = failures + 1`,
        [keyId, hour],
      )
    }
  }

  async query(opts: { keyId?: ApiKeyId; keyIds?: ApiKeyId[]; start: string; end: string }): Promise<WebSearchUsageRecord[]> {
    const { sql, binds } = buildKeyIdRangeQuery("web_search_usage", WS_USAGE_COLS, opts)
    const rows = await this.x.all<any>(sql, binds)
    return rows.map((r) => ({ keyId: r.key_id as ApiKeyId, hour: r.hour, searches: r.searches, successes: r.successes, failures: r.failures }))
  }

  async deleteAll(): Promise<void> {
    await this.x.run("DELETE FROM web_search_usage", [])
  }
}

class SharedWebSearchEngineUsageRepo implements WebSearchEngineUsageRepo {
  constructor(private x: SqlExecutor) {}

  async record(keyId: ApiKeyId, engineId: string, hour: string, attempt: { ok: boolean; resultCount: number; durationMs: number }): Promise<void> {
    const successInc = attempt.ok ? 1 : 0
    const failureInc = attempt.ok ? 0 : 1
    const emptyInc = attempt.ok && attempt.resultCount === 0 ? 1 : 0
    const successDur = attempt.ok ? attempt.durationMs : 0
    const failureDur = attempt.ok ? 0 : attempt.durationMs
    await this.x.run(
      `INSERT INTO web_search_engine_usage (${WS_ENGINE_COLS}) VALUES (?, ?, ?, 1, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (key_id, engine_id, hour) DO UPDATE SET attempts = attempts + 1, successes = successes + ?, failures = failures + ?, empty_results = empty_results + ?, total_results = total_results + ?, success_duration_ms = success_duration_ms + ?, failure_duration_ms = failure_duration_ms + ?`,
      [
        keyId, engineId, hour,
        successInc, failureInc, emptyInc, attempt.resultCount, successDur, failureDur,
        successInc, failureInc, emptyInc, attempt.resultCount, successDur, failureDur,
      ],
    )
  }

  async query(opts: { keyId?: ApiKeyId; keyIds?: ApiKeyId[]; start: string; end: string }): Promise<WebSearchEngineUsageRecord[]> {
    const { sql, binds } = buildKeyIdRangeQuery("web_search_engine_usage", WS_ENGINE_COLS, opts)
    const rows = await this.x.all<any>(sql, binds)
    return rows.map((r) => ({
      keyId: r.key_id as ApiKeyId, engineId: r.engine_id, hour: r.hour,
      attempts: r.attempts, successes: r.successes, failures: r.failures,
      emptyResults: r.empty_results, totalResults: r.total_results,
      successDurationMs: r.success_duration_ms, failureDurationMs: r.failure_duration_ms,
    }))
  }

  async deleteAll(): Promise<void> {
    await this.x.run("DELETE FROM web_search_engine_usage", [])
  }
}

class SharedKeyAssignmentRepo implements KeyAssignmentRepo {
  constructor(private x: SqlExecutor) {}

  async assign(keyId: ApiKeyId, userId: UserId, assignedBy: UserId): Promise<void> {
    await this.x.run(`INSERT OR REPLACE INTO key_assignments (${KEY_ASSIGN_COLS}) VALUES (?, ?, ?, ?)`, [keyId, userId, assignedBy, new Date().toISOString()])
  }

  async unassign(keyId: ApiKeyId, userId: UserId): Promise<void> {
    await this.x.run("DELETE FROM key_assignments WHERE key_id = ? AND user_id = ?", [keyId, userId])
  }

  async listByUser(userId: UserId): Promise<KeyAssignment[]> {
    const rows = await this.x.all<any>(`SELECT ${KEY_ASSIGN_COLS} FROM key_assignments WHERE user_id = ?`, [userId])
    return rows.map((r) => ({ keyId: r.key_id as ApiKeyId, userId: r.user_id as UserId, assignedBy: r.assigned_by as UserId, assignedAt: r.assigned_at }))
  }

  async listByKey(keyId: ApiKeyId): Promise<KeyAssignment[]> {
    const rows = await this.x.all<any>(`SELECT ${KEY_ASSIGN_COLS} FROM key_assignments WHERE key_id = ?`, [keyId])
    return rows.map((r) => ({ keyId: r.key_id as ApiKeyId, userId: r.user_id as UserId, assignedBy: r.assigned_by as UserId, assignedAt: r.assigned_at }))
  }

  async deleteByKey(keyId: ApiKeyId): Promise<void> {
    await this.x.run("DELETE FROM key_assignments WHERE key_id = ?", [keyId])
  }

  async deleteByUser(userId: UserId): Promise<void> {
    await this.x.run("DELETE FROM key_assignments WHERE user_id = ?", [userId])
  }
}

class SharedObservabilityShareRepo implements ObservabilityShareRepo {
  constructor(private x: SqlExecutor) {}

  async share(ownerId: UserId, viewerId: UserId, grantedBy: UserId): Promise<void> {
    await this.x.run(`INSERT OR REPLACE INTO observability_shares (${SHARE_COLS}) VALUES (?, ?, ?, ?)`, [ownerId, viewerId, grantedBy, new Date().toISOString()])
  }

  async unshare(ownerId: UserId, viewerId: UserId): Promise<void> {
    await this.x.run("DELETE FROM observability_shares WHERE owner_id = ? AND viewer_id = ?", [ownerId, viewerId])
  }

  async listByOwner(ownerId: UserId): Promise<ObservabilityShare[]> {
    const rows = await this.x.all<any>(`SELECT ${SHARE_COLS} FROM observability_shares WHERE owner_id = ?`, [ownerId])
    return rows.map((r) => ({ ownerId: r.owner_id as UserId, viewerId: r.viewer_id as UserId, grantedBy: r.granted_by as UserId, grantedAt: r.granted_at }))
  }

  async listByViewer(viewerId: UserId): Promise<ObservabilityShare[]> {
    const rows = await this.x.all<any>(`SELECT ${SHARE_COLS} FROM observability_shares WHERE viewer_id = ?`, [viewerId])
    return rows.map((r) => ({ ownerId: r.owner_id as UserId, viewerId: r.viewer_id as UserId, grantedBy: r.granted_by as UserId, grantedAt: r.granted_at }))
  }

  async isGranted(ownerId: UserId, viewerId: UserId): Promise<boolean> {
    const row = await this.x.first("SELECT 1 AS one FROM observability_shares WHERE owner_id = ? AND viewer_id = ? LIMIT 1", [ownerId, viewerId])
    return !!row
  }

  async deleteByOwner(ownerId: UserId): Promise<void> {
    await this.x.run("DELETE FROM observability_shares WHERE owner_id = ?", [ownerId])
  }

  async deleteByViewer(viewerId: UserId): Promise<void> {
    await this.x.run("DELETE FROM observability_shares WHERE viewer_id = ?", [viewerId])
  }
}

class SharedDeviceCodeRepo implements DeviceCodeRepo {
  constructor(private x: SqlExecutor) {}

  async create(code: DeviceCode): Promise<void> {
    await this.x.run(`INSERT INTO device_codes (${DEVICE_COLS}) VALUES (?, ?, ?, ?, ?, ?)`, [code.deviceCode, code.userCode, code.expiresAt, code.userId ?? null, code.sessionToken ?? null, code.createdAt])
  }

  async findByDeviceCode(deviceCode: DeviceCodeToken): Promise<DeviceCode | null> {
    const row = await this.x.first(`SELECT ${DEVICE_COLS} FROM device_codes WHERE device_code = ?`, [deviceCode])
    return row ? toDeviceCode(row) : null
  }

  async findByUserCode(userCode: string): Promise<DeviceCode | null> {
    const row = await this.x.first(`SELECT ${DEVICE_COLS} FROM device_codes WHERE user_code = ?`, [userCode])
    return row ? toDeviceCode(row) : null
  }

  async verify(deviceCode: DeviceCodeToken, userId: UserId, sessionToken: SessionToken): Promise<void> {
    await this.x.run("UPDATE device_codes SET user_id = ?, session_token = ? WHERE device_code = ?", [userId, sessionToken, deviceCode])
  }

  async deleteExpired(): Promise<void> {
    await this.x.run("DELETE FROM device_codes WHERE expires_at < ?", [new Date().toISOString()])
  }

  async delete(deviceCode: DeviceCodeToken): Promise<void> {
    await this.x.run("DELETE FROM device_codes WHERE device_code = ?", [deviceCode])
  }
}

function toPerformanceSummaryRecord(r: any): PerformanceSummaryRecord {
  return {
    hour: r.hour,
    metricScope: r.metric_scope,
    keyId: r.key_id as ApiKeyId,
    model: r.model,
    upstream: r.upstream ?? null,
    sourceApi: r.source_api,
    targetApi: r.target_api,
    stream: r.stream === 1,
    runtimeLocation: r.runtime_location,
    operation: r.operation ?? null,
    requests: r.requests,
    errors: r.errors,
    totalMsSum: r.total_ms_sum,
  }
}

function toPerformanceBucketRecord(r: any): PerformanceBucketRecord {
  return {
    hour: r.hour,
    metricScope: r.metric_scope,
    keyId: r.key_id as ApiKeyId,
    model: r.model,
    upstream: r.upstream ?? null,
    sourceApi: r.source_api,
    targetApi: r.target_api,
    stream: r.stream === 1,
    runtimeLocation: r.runtime_location,
    operation: r.operation ?? null,
    lowerMs: r.lower_ms,
    upperMs: r.upper_ms,
    count: r.count,
  }
}

class SharedPerformanceRepo implements PerformanceRepo {
  constructor(private x: SqlExecutor) {}

  async record(entry: PerformanceRecordInput): Promise<void> {
    const streamInt = entry.stream ? 1 : 0
    const errorInt = entry.isError ? 1 : 0
    const durationMs = Math.max(0, Math.round(entry.durationMs))
    const upstream = entry.upstream ?? null
    const operation = entry.operation ?? null
    await this.x.run(
      `INSERT INTO performance_summary (${PERF_SUMMARY_COLS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)
       ON CONFLICT (hour, metric_scope, key_id, model, COALESCE(upstream, ''), source_api, target_api, stream, runtime_location, COALESCE(operation, ''))
       DO UPDATE SET requests = requests + 1, errors = errors + excluded.errors, total_ms_sum = total_ms_sum + excluded.total_ms_sum`,
      [
        entry.hour, entry.metricScope, entry.keyId, entry.model, upstream,
        entry.sourceApi, entry.targetApi, streamInt, entry.runtimeLocation,
        operation,
        errorInt, durationMs,
      ],
    )

    const { lowerMs, upperMs } = latencyBucketForMs(durationMs)
    await this.x.run(
      `INSERT INTO performance_latency_buckets (${PERF_BUCKET_COLS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)
       ON CONFLICT (hour, metric_scope, key_id, model, COALESCE(upstream, ''), source_api, target_api, stream, runtime_location, COALESCE(operation, ''), lower_ms, upper_ms)
       DO UPDATE SET count = count + 1`,
      [
        entry.hour, entry.metricScope, entry.keyId, entry.model, upstream,
        entry.sourceApi, entry.targetApi, streamInt, entry.runtimeLocation,
        operation,
        lowerMs, upperMs,
      ],
    )
  }

  async query(opts: { keyId?: ApiKeyId; keyIds?: ApiKeyId[]; start: string; end: string; metricScope?: PerformanceMetricScope }): Promise<{ summary: PerformanceSummaryRecord[]; buckets: PerformanceBucketRecord[] }> {
    const summary = await this.queryTable("performance_summary", PERF_SUMMARY_COLS, opts)
    const buckets = await this.queryTable("performance_latency_buckets", PERF_BUCKET_COLS, opts)
    return {
      summary: summary.map(toPerformanceSummaryRecord),
      buckets: buckets.map(toPerformanceBucketRecord),
    }
  }

  private async queryTable(table: string, cols: string, opts: { keyId?: ApiKeyId; keyIds?: ApiKeyId[]; start: string; end: string; metricScope?: PerformanceMetricScope }): Promise<any[]> {
    const { sql, binds } = buildKeyIdRangeQuery(table, cols, opts)
    if (!opts.metricScope) return this.x.all(sql, binds)
    const scopedSql = sql.replace("ORDER BY hour", "AND metric_scope = ? ORDER BY hour")
    return this.x.all(scopedSql, [...binds, opts.metricScope])
  }

  async deleteAll(): Promise<void> {
    await this.x.run("DELETE FROM performance_summary", [])
    await this.x.run("DELETE FROM performance_latency_buckets", [])
  }
}

export function buildSharedRepo(x: SqlExecutor): Repo {
  const upstreams = new SharedUpstreamRepo(x)
  return {
    configurationRevision: async () => {
      const row = await x.first<{ revision: number }>("SELECT revision FROM configuration_revision WHERE id = 1", [])
      if (!row) throw new Error("Configuration revision migration missing")
      return row.revision
    },
    apiKeys: new SharedApiKeyRepo(x),
    apiKeyGroups: new SharedApiKeyGroupRepo(x),
    github: new SharedGitHubRepo(x),
    upstreams,
    catalogs: new SharedCatalogRepo(x, upstreams),
    usage: new SharedUsageRepo(x),
    cache: new SharedCacheRepo(x),
    latency: new SharedLatencyRepo(x),
    performance: new SharedPerformanceRepo(x),
    performanceMetrics: new SharedPerformanceMetricsRepo(x),
    users: new SharedUserRepo(x),
    inviteCodes: new SharedInviteCodeRepo(x),
    sessions: new SharedSessionRepo(x),
    setupLeases: new SharedSetupLeaseRepo(x),
    agentRemoteContinuations: new SharedAgentRemoteContinuationRepo(x),
    presence: new SharedClientPresenceRepo(x),
    webSearchUsage: new SharedWebSearchUsageRepo(x),
    webSearchEngineUsage: new SharedWebSearchEngineUsageRepo(x),
    keyAssignments: new SharedKeyAssignmentRepo(x),
    deviceCodes: new SharedDeviceCodeRepo(x),
    observabilityShares: new SharedObservabilityShareRepo(x),
    syncDevices: new SharedSyncDeviceRepo(x),
    syncSources: new SharedSyncSourceRepo(x),
    telemetry: new SharedTelemetryRepo(x),
    protection: new SharedProtectionRepo(x),
    quotaBalance: new SharedQuotaBalanceRepo(x),
    responsesItems: new SharedResponsesItemsRepo(x),
    proxies: new SharedProxyRepo(x),
    proxyBackoffs: new SharedProxyBackoffRepo(x),
  }
}

function toResponsesItemRecord(r: any): ResponsesItemRecord {
  return {
    id: r.id as ResponsesItemId,
    apiKeyId: r.api_key_id ? (r.api_key_id as ApiKeyId) : null,
    kind: r.kind,
    itemJson: r.item_json,
    privateJson: r.private_json ?? null,
    createdAt: r.created_at,
    expiresAt: r.expires_at ?? null,
  }
}

class SharedResponsesItemsRepo implements ResponsesItemsRepo {
  constructor(private x: SqlExecutor) {}

  async insertMany(records: ResponsesItemRecord[]): Promise<void> {
    if (records.length === 0) return
    for (const r of records) {
      await this.x.run(
        `INSERT INTO responses_items (${RESPONSES_ITEMS_COLS}) VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (id) DO UPDATE SET
           api_key_id = excluded.api_key_id,
           kind = excluded.kind,
           item_json = excluded.item_json,
           private_json = excluded.private_json,
           created_at = excluded.created_at,
           expires_at = excluded.expires_at`,
        [r.id, r.apiKeyId, r.kind, r.itemJson, r.privateJson, r.createdAt, r.expiresAt],
      )
    }
  }

  async lookupMany(ids: ResponsesItemId[], apiKeyId?: ApiKeyId): Promise<ResponsesItemRecord[]> {
    if (ids.length === 0) return []
    const placeholders = ids.map(() => "?").join(", ")
    const where = apiKeyId !== undefined ? ` AND api_key_id = ?` : ""
    const params: Array<string | number | null> = [...ids]
    if (apiKeyId !== undefined) params.push(apiKeyId)
    const rows = await this.x.all(
      `SELECT ${RESPONSES_ITEMS_COLS} FROM responses_items WHERE id IN (${placeholders})${where}`,
      params,
    )
    return rows.map(toResponsesItemRecord)
  }

  async deleteExpired(now: string): Promise<void> {
    await this.x.run("DELETE FROM responses_items WHERE expires_at IS NOT NULL AND expires_at < ?", [now])
  }

  async deleteAll(): Promise<void> {
    await this.x.run("DELETE FROM responses_items", [])
  }
}

const PROXY_COLS = "id, name, url, created_at, updated_at, dial_timeout_seconds"

interface ProxyRow {
  id: string
  name: string
  url: string
  created_at: string
  updated_at: string
  dial_timeout_seconds: number | null
}

const toProxyRecord = (row: ProxyRow): ProxyRecord => ({
  id: row.id,
  name: row.name,
  url: row.url,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
  dialTimeoutSeconds: row.dial_timeout_seconds,
})

class SharedProxyRepo implements ProxyRepo {
  constructor(private x: SqlExecutor) {}

  async list(): Promise<ProxyRecord[]> {
    const rows = await this.x.all<ProxyRow>(
      `SELECT ${PROXY_COLS} FROM proxies ORDER BY created_at`,
      [],
    )
    return rows.map(toProxyRecord)
  }

  async getById(id: string): Promise<ProxyRecord | null> {
    const row = await this.x.first<ProxyRow>(
      `SELECT ${PROXY_COLS} FROM proxies WHERE id = ?`,
      [id],
    )
    return row ? toProxyRecord(row) : null
  }

  async insert(input: {
    id: string
    name: string
    url: string
    dialTimeoutSeconds: number | null
  }): Promise<ProxyRecord> {
    const now = new Date().toISOString()
    await this.x.run(
      `INSERT INTO proxies (${PROXY_COLS}) VALUES (?, ?, ?, ?, ?, ?)`,
      [input.id, input.name, input.url, now, now, input.dialTimeoutSeconds],
    )
    return {
      id: input.id,
      name: input.name,
      url: input.url,
      createdAt: now,
      updatedAt: now,
      dialTimeoutSeconds: input.dialTimeoutSeconds,
    }
  }

  async patch(
    id: string,
    patch: { name?: string; url?: string; dialTimeoutSeconds?: number | null },
  ): Promise<{ record: ProxyRecord; urlChanged: boolean } | null> {
    const existing = await this.getById(id)
    if (!existing) return null

    const nextName = patch.name ?? existing.name
    const nextUrl = patch.url ?? existing.url
    // dialTimeoutSeconds is nullable, so distinguish "not in patch" from
    // "set to null" by hasOwn — `??` would collapse a deliberate clear.
    const nextDialTimeout = Object.hasOwn(patch, "dialTimeoutSeconds")
      ? patch.dialTimeoutSeconds!
      : existing.dialTimeoutSeconds
    const urlChanged = patch.url !== undefined && patch.url !== existing.url
    const updatedAt = new Date().toISOString()

    await this.x.run(
      "UPDATE proxies SET name = ?, url = ?, dial_timeout_seconds = ?, updated_at = ? WHERE id = ?",
      [nextName, nextUrl, nextDialTimeout, updatedAt, id],
    )

    return {
      record: {
        ...existing,
        name: nextName,
        url: nextUrl,
        dialTimeoutSeconds: nextDialTimeout,
        updatedAt,
      },
      urlChanged,
    }
  }

  async save(record: {
    id: string
    name: string
    url: string
    dialTimeoutSeconds: number | null
  }): Promise<void> {
    const now = new Date().toISOString()
    await this.x.run(
      `INSERT INTO proxies (${PROXY_COLS}) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (id) DO UPDATE SET
         name = excluded.name,
         url = excluded.url,
         updated_at = excluded.updated_at,
         dial_timeout_seconds = excluded.dial_timeout_seconds`,
      [record.id, record.name, record.url, now, now, record.dialTimeoutSeconds],
    )
  }

  async delete(id: string): Promise<boolean> {
    // Conditional delete: refuse to drop a row currently referenced by any
    // upstream's fallback list. Folding the predicate into the DELETE closes
    // the TOCTOU window where an admin PATCHes an upstream to add the
    // reference between findUpstreamsReferencing and this DELETE.
    const r = await this.x.run(
      `DELETE FROM proxies
       WHERE id = ?
         AND NOT EXISTS (
           SELECT 1 FROM upstreams u, json_each(u.proxy_fallback_list_json) j
           WHERE json_extract(j.value, '$.id') = proxies.id
         )`,
      [id],
    )
    return r.changes > 0
  }

  async deleteAll(): Promise<void> {
    await this.x.run("DELETE FROM proxies", [])
  }

  async findUpstreamsReferencing(proxyId: string): Promise<string[]> {
    const rows = await this.x.all<{ id: string }>(
      "SELECT DISTINCT u.id FROM upstreams u, json_each(u.proxy_fallback_list_json) j WHERE json_extract(j.value, '$.id') = ?",
      [proxyId],
    )
    return rows.map((r) => r.id)
  }
}

interface BackoffRowDb {
  proxy_id: string
  upstream_id: string
  fail_count: number
  expires_at: number
  last_error: string | null
  last_error_at: number | null
}

const toBackoffRow = (row: BackoffRowDb): BackoffRow => ({
  proxyId: row.proxy_id,
  upstreamId: row.upstream_id,
  failCount: row.fail_count,
  expiresAt: row.expires_at,
  lastError: row.last_error,
  lastErrorAt: row.last_error_at,
})

class SharedProxyBackoffRepo implements ProxyBackoffRepo {
  constructor(private x: SqlExecutor) {}

  async recordDialFailure(proxyId: string, upstreamId: string, errorMessage: string): Promise<void> {
    const now = Math.floor(Date.now() / 1000)
    // SQLite reads RHS column references at the start of the UPDATE, before
    // the increment is applied. So `1 << fail_count` resolves against the
    // pre-increment value, yielding 60 * 2^(n-1) on the n-th failure. The
    // exponent is clamped at 6 because larger values already saturate at
    // the 3600s cap; capping keeps the shift bounded regardless of how
    // long a runaway proxy has been failing.
    await this.x.run(
      `INSERT INTO proxy_upstream_backoffs
         (proxy_id, upstream_id, fail_count, expires_at, last_error, last_error_at)
       VALUES (?, ?, 1, ? + 60, ?, ?)
       ON CONFLICT (proxy_id, upstream_id) DO UPDATE SET
         fail_count = fail_count + 1,
         expires_at = ? + min(60 * (1 << min(fail_count, 6)), 3600),
         last_error = excluded.last_error,
         last_error_at = excluded.last_error_at`,
      [proxyId, upstreamId, now, errorMessage, now, now],
    )
  }

  async recordDialSuccess(proxyId: string, upstreamId: string): Promise<void> {
    await this.x.run(
      "DELETE FROM proxy_upstream_backoffs WHERE proxy_id = ? AND upstream_id = ?",
      [proxyId, upstreamId],
    )
  }

  async listForUpstream(upstreamId: string): Promise<BackoffRow[]> {
    const rows = await this.x.all<BackoffRowDb>(
      "SELECT proxy_id, upstream_id, fail_count, expires_at, last_error, last_error_at FROM proxy_upstream_backoffs WHERE upstream_id = ?",
      [upstreamId],
    )
    return rows.map(toBackoffRow)
  }

  async listForProxy(proxyId: string): Promise<BackoffRow[]> {
    const rows = await this.x.all<BackoffRowDb>(
      "SELECT proxy_id, upstream_id, fail_count, expires_at, last_error, last_error_at FROM proxy_upstream_backoffs WHERE proxy_id = ?",
      [proxyId],
    )
    return rows.map(toBackoffRow)
  }

  async listAll(): Promise<BackoffRow[]> {
    const rows = await this.x.all<BackoffRowDb>(
      "SELECT proxy_id, upstream_id, fail_count, expires_at, last_error, last_error_at FROM proxy_upstream_backoffs",
      [],
    )
    return rows.map(toBackoffRow)
  }

  async resetForProxy(proxyId: string): Promise<void> {
    await this.x.run("DELETE FROM proxy_upstream_backoffs WHERE proxy_id = ?", [proxyId])
  }

  async resetForUpstream(upstreamId: string): Promise<void> {
    await this.x.run("DELETE FROM proxy_upstream_backoffs WHERE upstream_id = ?", [upstreamId])
  }

  async reset(proxyId: string, upstreamId: string): Promise<void> {
    await this.x.run(
      "DELETE FROM proxy_upstream_backoffs WHERE proxy_id = ? AND upstream_id = ?",
      [proxyId, upstreamId],
    )
  }

  async deleteAll(): Promise<void> {
    await this.x.run("DELETE FROM proxy_upstream_backoffs", [])
  }
}
