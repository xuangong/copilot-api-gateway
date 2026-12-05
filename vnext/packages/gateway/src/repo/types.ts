import type { ApiKeyAffinitySecret } from "./affinity-secret.ts"
import type { CatalogRepo } from "./catalogs.ts"
import type { UsageOverview, UsageOverviewQuery } from "./usage-overview"
import type { PerformanceMetricsRepo } from "./performance-metrics"
import type { BillingDimension, ModelPricing, UpstreamRecord, UpstreamKind } from "@vibe-llm/protocols/common"
import type { ProxyRepo, ProxyBackoffRepo } from "@vibe-core/proxy-repo"
import type { ApiKeyGroupId, ApiKeyId, DeviceCodeToken, GitHubAccountId, InviteCodeId, ResponsesItemId, SessionToken, SetupLeaseId, UpstreamId, UserId } from "./branded-ids.ts"
import type { ApiKeyModelMapping } from '../shared/api-key-model-mappings.ts'
import type { UpstreamWriteTarget, StoredUpstreamRecord as CoreStoredUpstreamRecord } from '@vibe-core/upstream-repo'

export type { SearchConfig, WebSearchProviderName } from "../shared/web-search-providers.ts"
export type { ApiKeyModelMapping, ApiKeyRoutingPolicy } from '../shared/api-key-model-mappings.ts'
export type { ProxyRepo, ProxyBackoffRepo, ProxyRecord, ProxyFallbackEntry, BackoffRow } from "@vibe-core/proxy-repo"

import type { SharedSessionConfig } from "./shared-session-secret"
import type { TelemetryRepo } from "./telemetry.ts"
import type { ProtectionRepo } from "./protection.ts"
import type { QuotaBalanceRepo } from "./quota-balance.ts"
import type { SyncDeviceRepo, SyncSourceRepo, SyncedUpstreamInput, SyncedUpstreamOutcome } from "./sync.ts"

export interface ApiKey {
  readonly sharedSessionEnabled?: boolean
  readonly sharedSessionConfigured?: boolean
  id: ApiKeyId
  name: string
  key: string
  createdAt: string
  /** Zero disables Responses state storage; positive values are whole days in seconds. */
  responsesRetentionSeconds?: number
  modelMappingsEnabled: boolean
  modelMappings: ApiKeyModelMapping[]
  /** True when persisted model mappings failed validation and were fail-closed. */
  modelMappingsInvalid?: boolean
  /** Null or missing inherits; arrays are ordered whitelists, including deny-all []. */
  upstreamIds?: string[] | null
  upstreamIdsInvalid?: boolean
  lastUsedAt?: string
  ownerId?: UserId
  quotaRequestsPerMonth?: number
  quotaTokensPerMonth?: number
  /** Monthly spend cap in USD. Parallel to the two above: any one exceeded denies. */
  quotaCostPerMonth?: number
  webSearchEnabled?: boolean
  webSearchLangsearchKey?: string
  webSearchTavilyKey?: string

  webSearchMsGroundingKey?: string
  /** Ordered list of engine ids to try, e.g. ["msGrounding","langsearch","tavily","bing","copilot"]. Empty/undefined falls back to legacy resolution. */
  webSearchPriority?: string[]
  /** When set, resolves to source api_key.id's webSearchLangsearchKey at request time. Mutually exclusive with webSearchLangsearchKey. */
  webSearchLangsearchRef?: string
  /** Same as above for Tavily. */
  webSearchTavilyRef?: string
  /** Same as above for Microsoft Grounding. */
  webSearchMsGroundingRef?: string
  webSearchJinaKey?: string
  /** Same as above for Jina. */
  webSearchJinaRef?: string
  /**
   * `/alpha/search` passthrough: relay this key's Codex searches to this
   * upstream and model instead of running them on the key's own engines. Only
   * a codex or custom upstream that serves the model on `alpha_search`
   * qualifies. Both unset (the default) means run locally.
   */
  webSearchPassthroughUpstream?: string
  webSearchPassthroughModel?: string
  /** Rolling window in seconds for per-key request dumps. `null` = capture disabled. */
  dumpRetentionSeconds?: number | null
}

export type ApiKeyPatch = Partial<Omit<ApiKey, "id" | "createdAt" | "modelMappingsInvalid" | "upstreamIdsInvalid" | "sharedSessionEnabled" | "sharedSessionConfigured">>

export interface GitHubUser {
  id: GitHubAccountId
  login: string
  name: string | null
  avatar_url: string
}

export interface GitHubAccount {
  token: string
  accountType: string
  user: GitHubUser
  ownerId?: UserId
  enabled?: boolean
  sortOrder?: number
  /** JSON object {flagId: bool} — per-upstream feature gate overrides. */
  flagOverrides?: Record<string, boolean>
  updatedAt?: string
  /** GitHub host: "github.com" or a "<tenant>.ghe.com" tenant. Defaults to
   *  "github.com" when absent (device-flow rows imported before Path-B). */
  githubHost?: string
  /** How this account was obtained. "device-flow" is the classic OAuth flow;
   *  "paste" is Path-B (user pasted a gho_ token extracted from VS Code). */
  source?: "device-flow" | "paste"
}

export type { UpstreamRecord } from '@vibe-llm/protocols/common'

export type TokenUsage = Partial<Record<BillingDimension, number>>

export interface UsageRecord {
  keyId: ApiKeyId
  /** Normalized logical model selected by the caller before key mapping. */
  incomingModel: string
  /** Public model id (post-variant-merge). */
  model: string
  /** Raw upstream model id used for pricing lookup. */
  modelKey: string
  /** Provider-prefixed upstream id, e.g. "copilot:<id>"; null for pre-port rows. */
  upstream: string | null
  /** SDK/client distinguisher; '' when unknown (vNext-specific PK part). */
  client: string
  hour: string
  requests: number
  /** Per-dimension token counts; dimensions with 0 tokens are dropped. */
  tokens: TokenUsage
  /** Frozen pricing snapshot reassembled from per-dimension unit_price on read,
   *  or supplied at write time from `provider.getPricingForModelKey`. */
  cost: ModelPricing | null
}

export interface User {
  id: UserId
  name: string
  email?: string
  avatarUrl?: string
  createdAt: string
  disabled: boolean
  lastLoginAt?: string
  userKey?: string
  passwordHash?: string
}

export interface InviteCode {
  id: InviteCodeId
  code: string
  name: string
  email?: string
  createdAt: string
  usedAt?: string
  usedBy?: UserId
}

export interface UserSession {
  token: SessionToken
  userId: UserId
  createdAt: string
  expiresAt: string
  /** Original credential verification time in epoch milliseconds; never token creation. */
  authenticatedAt?: number
}

export interface SetupLease {
  tokenHash: string
  id: SetupLeaseId
  minterUserId: UserId
  keyId: ApiKeyId
  keyOwnerId: UserId | null
  client: "claude" | "codex"
  platform: "posix" | "windows"
  settingsJson: string
  configurationRevision: number
  keyFingerprint: string
  artifactDigest: string
  createdAt: string
  expiresAt: string
  consumedAt: string | null
  revokedAt: string | null
}

export interface SetupLeaseRepo {
  create(lease: SetupLease): Promise<void>
  findByTokenHash(tokenHash: string): Promise<SetupLease | null>
  findById(id: SetupLeaseId): Promise<SetupLease | null>
  revoke(id: SetupLeaseId, keyId: ApiKeyId, now: string): Promise<void>
  /** One conditional SQL winner, fenced against current revision/key/owner/minter. */
  consume(lease: SetupLease, rawKey: string, now: string, adminEmails: readonly string[]): Promise<boolean>
}

export interface AgentHostKeyScope {
  ownerId: UserId
  relay: string
  hostId: string
}

export interface ApiKeyRepo {
  getSharedSessionConfig(id: ApiKeyId, ownerId: UserId): Promise<SharedSessionConfig | null>
  setSharedSessionConfig(id: ApiKeyId, ownerId: UserId, config: { enabled: boolean; secret?: string }): Promise<boolean>
  /** Authoritative private read; ownerless keys have no affinity identity. */
  getOrCreateAffinitySecret(id: ApiKeyId, ownerId: UserId | undefined): Promise<ApiKeyAffinitySecret | null>
  /** Existing owned or assigned key IDs, resolved in one query. */
  listAccessibleIds(userId: UserId): Promise<ApiKeyId[]>
  ensureAgentHostKey(scope: AgentHostKeyScope, hostName: string): Promise<ApiKey | null>
  revokeAgentHostKey(scope: AgentHostKeyScope): Promise<void>
  list(): Promise<ApiKey[]>
  listByOwner(ownerId: UserId): Promise<ApiKey[]>
  findByRawKey(rawKey: string): Promise<ApiKey | null>
  getById(id: ApiKeyId): Promise<ApiKey | null>
  save(key: ApiKey): Promise<void>
  /** Atomically updates only explicitly supplied fields. */
  patch(id: ApiKeyId, patch: ApiKeyPatch): Promise<boolean>
  /** Atomically update only the supplied mapping settings. */
  patchModelMappings(id: ApiKeyId, patch: { modelMappingsEnabled?: boolean; modelMappings?: ApiKeyModelMapping[] }): Promise<boolean>
  delete(id: ApiKeyId): Promise<boolean>
  deleteAll(): Promise<void>
  /** Bump last_used_at to now. No-op if id does not exist. */
  touchLastUsed(id: ApiKeyId): Promise<void>
}

/** A user's own named bucket for the keys they can see. Purely a dashboard view; nothing else reads it. */
export interface ApiKeyGroup {
  id: ApiKeyGroupId
  userId: UserId
  name: string
  sortOrder: number
  createdAt: string
  updatedAt: string
}

export interface ApiKeyGroupMembership {
  keyId: ApiKeyId
  groupId: ApiKeyGroupId
}

/** Every method is scoped by `userId` in its WHERE clause: nobody can read or change another user's group, even by guessing its id. */
export interface ApiKeyGroupRepo {
  /** Ordered by sort_order, then created_at. */
  listByUser(userId: UserId): Promise<ApiKeyGroup[]>
  /** Appends after the user's last group. The name check and the insert are one statement. */
  create(userId: UserId, name: string): Promise<ApiKeyGroup | "name_taken">
  rename(userId: UserId, id: ApiKeyGroupId, name: string): Promise<ApiKeyGroup | "not_found" | "name_taken">
  listMembers(userId: UserId): Promise<ApiKeyGroupMembership[]>
  /** Puts the key in one of the user's own groups (false if the group is not theirs); null removes it from its group. */
  setMembership(userId: UserId, keyId: ApiKeyId, groupId: ApiKeyGroupId | null): Promise<boolean>
  /**
   * Deletes the group only when it holds none of `visibleKeyIds` (`"all"`: any existing key). Leftover rows of keys the
   * user can no longer see go with it (trigger). The check and the delete are one statement.
   */
  delete(userId: UserId, id: ApiKeyGroupId, visibleKeyIds: ReadonlySet<ApiKeyId> | "all"): Promise<"deleted" | "not_found" | "not_empty">
  /** Sets sort_order to each id's index. The control plane passes exactly the user's group ids; ids of other users are ignored. */
  reorder(userId: UserId, ids: readonly ApiKeyGroupId[]): Promise<void>
}

export interface GitHubRepo {
  listAccounts(): Promise<GitHubAccount[]>
  listAccountsByOwner(ownerId: UserId): Promise<GitHubAccount[]>
  getAccount(userId: GitHubAccountId, ownerId?: UserId): Promise<GitHubAccount | null>
  saveAccount(userId: GitHubAccountId, account: GitHubAccount): Promise<void>
  deleteAccount(userId: GitHubAccountId, ownerId?: UserId): Promise<void>
  deleteAllAccounts(): Promise<void>
  getActiveId(): Promise<GitHubAccountId | null>
  setActiveId(userId: GitHubAccountId): Promise<void>
  clearActiveId(): Promise<void>
  getActiveIdForUser(ownerId: UserId): Promise<GitHubAccountId | null>
  setActiveIdForUser(ownerId: UserId, userId: GitHubAccountId): Promise<void>
  clearActiveIdForUser(ownerId: UserId): Promise<void>
}

/** `syncSourceId` is set only on rows a device gateway created from a sync source. */
export type StoredUpstreamRecord<TState = unknown> = CoreStoredUpstreamRecord<TState, UpstreamKind> & { catalogGeneration: number; syncSourceId?: string }
export type UpstreamMetadata = Pick<UpstreamRecord<unknown>,
  'ownerId' | 'name' | 'enabled' | 'sortOrder' | 'config' | 'flagOverrides' | 'disabledPublicModelIds' | 'proxyFallbackList'>

export interface UpstreamRepo {
  list(opts?: { ownerId?: UserId; includeDisabled?: boolean }): Promise<StoredUpstreamRecord[]>
  /** TState defaults to `unknown` — non-typed callers get an `unknown` state
   *  they must narrow themselves (usually via a provider-side assertion).
   *  Typed callers pin the shape, e.g. `getById<CodexUpstreamState>(id)`. */
  getById<TState = unknown>(id: UpstreamId): Promise<StoredUpstreamRecord<TState> | null>
  /** Explicit whole-record replacement for creation and administrative import. Silently skips (writes nothing for) a
   *  row that has `sync_source_id`: synced rows are owned by their sync source. */
  save(upstream: UpstreamRecord<unknown>): Promise<void>
  createIfAbsent(upstream: UpstreamRecord<unknown>): Promise<StoredUpstreamRecord | null>
  /** Explicit import CAS against the complete prior stored snapshot. Conflicts
   * never replay: callers must re-read and validate their credential revision. */
  replaceCredentials(target: StoredUpstreamRecord, replacement: { config: Record<string, unknown>; state: unknown }): Promise<StoredUpstreamRecord>
  /** Pure synchronous updater may replay; never writes the private state column. Does NOT fence synced rows:
   * callers must keep synced rows read-only except for device-local fields (enabled, sortOrder, proxies). */
  patchMetadata(target: UpstreamWriteTarget & { id: string }, updater: (current: UpstreamMetadata) => UpstreamMetadata): Promise<StoredUpstreamRecord>
  /** Never deletes a synced row (use deleteSynced); returns false for one. */
  delete(id: UpstreamId): Promise<boolean>
  deleteAll(): Promise<void>
  /**
   * Cross-connection CAS; pure synchronous updater may replay boundedly. Throws `SyncedUpstreamReadOnlyError` for a row owned
   * by a sync source: its state comes only from the source (no device-side caller writes it).
   */
  saveState<TState>(id: UpstreamId, updater: (current: TState) => TState, target?: UpstreamWriteTarget): Promise<void>
  /** Device sync: rows this source created, in display order. */
  listSynced(sourceId: string): Promise<StoredUpstreamRecord[]>
  /** Device sync: create or overwrite one row owned by `sourceId`. Keeps enabled, sort order and the proxy list. Both
   * generations advance when provider or config changed; a changed owner advances the catalog generation through the
   * existing database trigger only. A change to state or other metadata advances neither. Never touches a row the source does not own. */
  applySynced(sourceId: string, input: SyncedUpstreamInput, now: string): Promise<SyncedUpstreamOutcome>
  /** Device sync: delete this source's rows except `keepIds`. */
  deleteSynced(sourceId: string, keepIds?: readonly string[]): Promise<void>
}

export interface UsageKeyMetadata {
  keyId: ApiKeyId
  keyName: string
  ownerId: UserId | null
  ownerName: string | null
  createdAt: string
}

export interface UsageAssigneeMetadata {
  keyId: ApiKeyId
  userId: UserId
  name: string | null
}

export interface UsageQuotaQuery {
  readonly keyId: ApiKeyId
  readonly start: string
  /** Exclusive UTC hour boundary. */
  readonly end: string
  /** Omit for all metrics. Unrequested totals are zero and do not scan their source. */
  readonly metrics?: {
    readonly requests: boolean
    readonly tokens: boolean
    readonly cost: boolean
  }
}

export interface UsageQuotaProjection {
  readonly requests: number
  readonly tokens: Readonly<Record<BillingDimension, number>>
  /** Known cost after resolving the recorded, bucket-local price fallback. */
  readonly costUsd: number
  /** Bounds for detecting thresholds sensitive to reassociated floating-point sums. */
  readonly roundoff: {
    readonly dimensionRows: number
    readonly absoluteTokens: Readonly<Record<BillingDimension, number>>
    readonly absoluteCostUsd: number
  }
}

export interface UsageRepo {
  queryKeyMetadata(keyIds?: readonly ApiKeyId[]): Promise<UsageKeyMetadata[]>
  queryAssigneeMetadata(keyIds: readonly ApiKeyId[]): Promise<UsageAssigneeMetadata[]>
  queryOverview(opts: UsageOverviewQuery): Promise<UsageOverview>
  /** Fixed-size quota totals; unknown dimensions and unresolved prices contribute zero. */
  queryQuota(opts: UsageQuotaQuery): Promise<UsageQuotaProjection>
  /** Additive upsert: tokens += excluded.tokens, requests += excluded.requests. */
  record(r: UsageRecord): Promise<void>
  /** Replacement upsert (used by data-transfer import): clears bucket's
   *  dimension rows first, then inserts the new record's dimensions. */
  set(r: UsageRecord): Promise<void>
  query(opts: { keyId?: ApiKeyId; keyIds?: ApiKeyId[]; start: string; end: string }): Promise<UsageRecord[]>
  listAll(): Promise<UsageRecord[]>
  deleteAll(): Promise<void>
}

export interface CacheRepo {
  get(key: string): Promise<string | null>
  set(key: string, value: string): Promise<void>
  delete(key: string): Promise<void>
}

export interface LatencyRecord {
  keyId: ApiKeyId
  model: string
  hour: string
  colo: string
  stream: boolean
  requests: number
  totalMs: number
  upstreamMs: number
  ttfbMs: number
  tokenMiss: number
}

export interface LatencyRepo {
  record(entry: {
    keyId: ApiKeyId
    model: string
    hour: string
    colo: string
    stream: boolean
    totalMs: number
    upstreamMs: number
    ttfbMs: number
    tokenMiss: boolean
  }): Promise<void>
  query(opts: { keyId?: ApiKeyId; keyIds?: ApiKeyId[]; start: string; end: string }): Promise<LatencyRecord[]>
  deleteAll(): Promise<void>
}

export type PerformanceMetricScope = "request_total" | "upstream_success"
export type PerformanceSourceApi = "messages" | "responses" | "chat-completions" | "gemini" | "embeddings"
export type PerformanceTargetApi = "messages" | "responses" | "chat-completions" | "embeddings"
/** Sub-operation discriminator; null for request-level rows. See
 *  PerformanceOperation in @vibe-llm/protocols/common. */
export type PerformanceOperation = "image_generation" | "image_edit"

export interface PerformanceSummaryRecord {
  hour: string
  metricScope: PerformanceMetricScope
  keyId: ApiKeyId
  model: string
  upstream: string | null
  sourceApi: PerformanceSourceApi
  targetApi: PerformanceTargetApi
  stream: boolean
  runtimeLocation: string
  operation: PerformanceOperation | null
  requests: number
  errors: number
  totalMsSum: number
}

export interface PerformanceBucketRecord {
  hour: string
  metricScope: PerformanceMetricScope
  keyId: ApiKeyId
  model: string
  upstream: string | null
  sourceApi: PerformanceSourceApi
  targetApi: PerformanceTargetApi
  stream: boolean
  runtimeLocation: string
  operation: PerformanceOperation | null
  lowerMs: number
  upperMs: number
  count: number
}

export interface PerformanceRecordInput {
  hour: string
  metricScope: PerformanceMetricScope
  keyId: ApiKeyId
  model: string
  upstream?: string | null
  sourceApi: PerformanceSourceApi
  targetApi: PerformanceTargetApi
  stream: boolean
  runtimeLocation: string
  /** Sub-operation discriminator; omit/null for the enclosing request row. */
  operation?: PerformanceOperation | null
  durationMs: number
  isError: boolean
}

export interface PerformanceRepo {
  record(entry: PerformanceRecordInput): Promise<void>
  query(opts: {
    keyId?: ApiKeyId
    keyIds?: ApiKeyId[]
    start: string
    end: string
    metricScope?: PerformanceMetricScope
  }): Promise<{ summary: PerformanceSummaryRecord[]; buckets: PerformanceBucketRecord[] }>
  deleteAll(): Promise<void>
}

export interface UserRepo {
  create(user: User): Promise<void>
  getById(id: UserId): Promise<User | null>
  findByKey(userKey: string): Promise<User | null>
  findByEmail(email: string): Promise<User | null>
  list(): Promise<User[]>
  update(id: UserId, fields: Partial<Pick<User, "name" | "email" | "avatarUrl" | "disabled" | "lastLoginAt" | "userKey" | "passwordHash">>): Promise<void>
  delete(id: UserId): Promise<void>
}

export interface InviteCodeRepo {
  create(code: InviteCode): Promise<void>
  findByCode(code: string): Promise<InviteCode | null>
  list(): Promise<InviteCode[]>
  markUsed(id: InviteCodeId, userId: UserId): Promise<void>
  clearUsedBy(userId: UserId): Promise<void>
  delete(id: InviteCodeId): Promise<void>
}

export interface AgentRemoteContinuation {
  handleHash: string
  issuer: string
  audience: string
  expiresAt: number
  authenticatedAt: number
}

export interface AgentRemoteContinuationRepo {
  createOAuthState(stateHash: string, browserHash: string, returnPath: string, now: number): Promise<boolean>
  consumeOAuthState(stateHash: string, browserHash: string, now: number): Promise<string | null>
  create(value: AgentRemoteContinuation, session: UserSession): Promise<boolean>
  findActive(handleHash: string, issuer: string, audience: string, now: number): Promise<{
    subject: UserId; expiresAt: number; authenticatedAt: number
  } | null>
}

export interface SessionRepo {
  create(session: UserSession): Promise<void>
  findByToken(token: SessionToken): Promise<UserSession | null>
  deleteByToken(token: SessionToken): Promise<void>
  deleteByUserId(userId: UserId): Promise<void>
  deleteExpired(): Promise<void>
}

export interface ClientPresence {
  clientId: string
  clientName: string
  keyId: ApiKeyId | null
  keyName: string | null
  ownerId: UserId | null
  gatewayUrl: string | null
  lastSeenAt: string
}

export interface ClientPresenceRepo {
  upsert(presence: ClientPresence): Promise<void>
  list(): Promise<ClientPresence[]>
  listByOwner(ownerId: UserId): Promise<ClientPresence[]>
  listByKeyIds(keyIds: ApiKeyId[]): Promise<ClientPresence[]>
  pruneStale(olderThanMinutes: number): Promise<void>
}

export interface WebSearchUsageRecord {
  keyId: ApiKeyId
  hour: string
  searches: number
  successes: number
  failures: number
}

export interface WebSearchUsageRepo {
  record(keyId: ApiKeyId, hour: string, success: boolean): Promise<void>
  query(opts: { keyId?: ApiKeyId; keyIds?: ApiKeyId[]; start: string; end: string }): Promise<WebSearchUsageRecord[]>
  deleteAll(): Promise<void>
}

export interface WebSearchEngineUsageRecord {
  keyId: ApiKeyId
  engineId: string
  hour: string
  attempts: number
  successes: number
  failures: number
  emptyResults: number
  totalResults: number
  successDurationMs: number
  failureDurationMs: number
}

export interface WebSearchEngineUsageRepo {
  record(keyId: ApiKeyId, engineId: string, hour: string, attempt: { ok: boolean; resultCount: number; durationMs: number }): Promise<void>
  query(opts: { keyId?: ApiKeyId; keyIds?: ApiKeyId[]; start: string; end: string }): Promise<WebSearchEngineUsageRecord[]>
  deleteAll(): Promise<void>
}

export interface KeyAssignment {
  keyId: ApiKeyId
  userId: UserId
  assignedBy: UserId
  assignedAt: string
}

export interface KeyAssignmentRepo {
  assign(keyId: ApiKeyId, userId: UserId, assignedBy: UserId): Promise<void>
  unassign(keyId: ApiKeyId, userId: UserId): Promise<void>
  listByUser(userId: UserId): Promise<KeyAssignment[]>
  listByKey(keyId: ApiKeyId): Promise<KeyAssignment[]>
  deleteByKey(keyId: ApiKeyId): Promise<void>
  deleteByUser(userId: UserId): Promise<void>
}

export interface ObservabilityShare {
  ownerId: UserId
  viewerId: UserId
  grantedBy: UserId
  grantedAt: string
}

export interface ObservabilityShareRepo {
  share(ownerId: UserId, viewerId: UserId, grantedBy: UserId): Promise<void>
  unshare(ownerId: UserId, viewerId: UserId): Promise<void>
  listByOwner(ownerId: UserId): Promise<ObservabilityShare[]>
  listByViewer(viewerId: UserId): Promise<ObservabilityShare[]>
  isGranted(ownerId: UserId, viewerId: UserId): Promise<boolean>
  deleteByOwner(ownerId: UserId): Promise<void>
  deleteByViewer(viewerId: UserId): Promise<void>
}

export interface DeviceCode {
  deviceCode: DeviceCodeToken
  userCode: string
  expiresAt: string
  userId?: UserId
  sessionToken?: SessionToken
  createdAt: string
}

export interface DeviceCodeRepo {
  create(code: DeviceCode): Promise<void>
  findByDeviceCode(deviceCode: DeviceCodeToken): Promise<DeviceCode | null>
  findByUserCode(userCode: string): Promise<DeviceCode | null>
  verify(deviceCode: DeviceCodeToken, userId: UserId, sessionToken: SessionToken): Promise<void>
  deleteExpired(): Promise<void>
  delete(deviceCode: DeviceCodeToken): Promise<void>
}

/**
 * A stored Responses-API output item that the gateway minted on the client's
 * behalf (currently only `web_search_call`). Persisted so that when a SDK
 * client echoes the item id back in a multi-turn request input, the gateway
 * can restore the private payload (search results, queries) and replay it
 * into the chat-fallback conversation.
 *
 * `itemJson` is the public-facing item exactly as the gateway emitted it.
 * `privateJson` is gateway-side state (e.g. raw search results) the client
 * never sees but is needed to reconstruct an equivalent tool call/response
 * pair on the next turn.
 */
export interface ResponsesItemRecord {
  id: ResponsesItemId
  apiKeyId: ApiKeyId | null
  kind: string
  itemJson: string
  privateJson: string | null
  createdAt: string
  expiresAt: string | null
}

export interface ResponsesItemsRepo {
  insertMany(records: ResponsesItemRecord[]): Promise<void>
  /**
   * Look up stored items by id, optionally restricted to a single owning
   * api key. Pass `apiKeyId` to enforce cross-account isolation — items
   * minted under a different key (or items whose owner is null) are filtered
   * out. Omit to read across all owners (admin / migration paths only).
   */
  lookupMany(ids: ResponsesItemId[], apiKeyId?: ApiKeyId): Promise<ResponsesItemRecord[]>
  deleteExpired(now: string): Promise<void>
  deleteAll(): Promise<void>
}

/**
 * Singleton global search config for the ported Responses server-tool shim
 * (Phase 13-C). Blob-style: `get()` returns `null` when unset so callers can
 * apply defaults; `save()` writes the validated shape.
 *
 * Ported 1:1 from copilot-gateway `SearchConfigRepo` — see repo/types.ts:255
 * in the reference project.
 */
export interface Repo {
  /** Monotonic configuration revision, advanced transactionally by database triggers. */
  configurationRevision?(): Promise<number>
  apiKeys: ApiKeyRepo
  apiKeyGroups: ApiKeyGroupRepo
  github: GitHubRepo
  upstreams: UpstreamRepo
  catalogs: CatalogRepo
  usage: UsageRepo
  cache: CacheRepo
  latency: LatencyRepo
  performance: PerformanceRepo
  performanceMetrics: PerformanceMetricsRepo
  users: UserRepo
  inviteCodes: InviteCodeRepo
  sessions: SessionRepo
  setupLeases: SetupLeaseRepo
  agentRemoteContinuations: AgentRemoteContinuationRepo
  presence: ClientPresenceRepo
  webSearchUsage: WebSearchUsageRepo
  webSearchEngineUsage: WebSearchEngineUsageRepo
  keyAssignments: KeyAssignmentRepo
  observabilityShares: ObservabilityShareRepo
  syncDevices: SyncDeviceRepo
  syncSources: SyncSourceRepo
  telemetry: TelemetryRepo
  protection: ProtectionRepo
  quotaBalance: QuotaBalanceRepo
  deviceCodes: DeviceCodeRepo
  responsesItems: ResponsesItemsRepo
  proxies: ProxyRepo
  proxyBackoffs: ProxyBackoffRepo
}
