import { Database } from "bun:sqlite"

import type { Repo, SqlExecutor } from "@vibe-llm/gateway/repo"
import { buildSharedRepo } from "@vibe-llm/gateway/repo"
import { applyMigrations } from "./migrate.ts"

/**
 * Brings `db` up to the current schema. The SQL corpus in
 * `packages/gateway/migrations/` is the single source of truth: Wrangler
 * applies the same files to D1, so both runtimes converge on one definition.
 */
export function initSqlite(db: Database): void {
  applyMigrations(db)
}

class SqliteExecutor implements SqlExecutor {
  constructor(private db: Database) {}

  async all<T = any>(sql: string, binds: unknown[]): Promise<T[]> {
    return this.db.query(sql).all(...(binds as any[])) as T[]
  }

  async first<T = any>(sql: string, binds: unknown[]): Promise<T | null> {
    return (this.db.query(sql).get(...(binds as any[])) ?? null) as T | null
  }

  async run(sql: string, binds: unknown[]): Promise<{ changes: number }> {
    const r = this.db.query(sql).run(...(binds as any[]))
    return { changes: Number(r.changes) || 0 }
  }

  async batch(statements: readonly { sql: string; binds: unknown[] }[]): Promise<{ changes: number }[]> {
    const transaction = this.db.transaction((items: readonly { sql: string; binds: unknown[] }[]) =>
      items.map(item => ({ changes: Number(this.db.query(item.sql).run(...(item.binds as any[])).changes) || 0 })))
    return transaction(statements)
  }
}

export class BunSqliteRepo implements Repo {
  configurationRevision: Repo["configurationRevision"]
  apiKeys: Repo["apiKeys"]
  apiKeyGroups: Repo["apiKeyGroups"]
  github: Repo["github"]
  upstreams: Repo["upstreams"]
  catalogs: Repo["catalogs"]
  usage: Repo["usage"]
  cache: Repo["cache"]
  latency: Repo["latency"]
  performance: Repo["performance"]
  performanceMetrics: Repo["performanceMetrics"]
  users: Repo["users"]
  inviteCodes: Repo["inviteCodes"]
  sessions: Repo["sessions"]
  setupLeases: Repo["setupLeases"]
  agentRemoteContinuations: Repo["agentRemoteContinuations"]
  presence: Repo["presence"]
  webSearchUsage: Repo["webSearchUsage"]
  webSearchEngineUsage: Repo["webSearchEngineUsage"]
  keyAssignments: Repo["keyAssignments"]
  observabilityShares: Repo["observabilityShares"]
  syncDevices: Repo["syncDevices"]
  syncSources: Repo["syncSources"]
  telemetry: Repo["telemetry"]
  protection: Repo["protection"]
  quotaBalance: Repo["quotaBalance"]
  deviceCodes: Repo["deviceCodes"]
  responsesItems: Repo["responsesItems"]
  proxies: Repo["proxies"]
  proxyBackoffs: Repo["proxyBackoffs"]

  constructor(db: Database) {
    initSqlite(db)
    const shared = buildSharedRepo(new SqliteExecutor(db))
    this.configurationRevision = shared.configurationRevision
    this.apiKeys = shared.apiKeys
    this.apiKeyGroups = shared.apiKeyGroups
    this.github = shared.github
    this.upstreams = shared.upstreams
    this.catalogs = shared.catalogs
    this.usage = shared.usage
    this.cache = shared.cache
    this.latency = shared.latency
    this.performance = shared.performance
    this.performanceMetrics = shared.performanceMetrics
    this.users = shared.users
    this.inviteCodes = shared.inviteCodes
    this.sessions = shared.sessions
    this.setupLeases = shared.setupLeases
    this.agentRemoteContinuations = shared.agentRemoteContinuations
    this.presence = shared.presence
    this.webSearchUsage = shared.webSearchUsage
    this.webSearchEngineUsage = shared.webSearchEngineUsage
    this.keyAssignments = shared.keyAssignments
    this.observabilityShares = shared.observabilityShares
    this.syncDevices = shared.syncDevices
    this.syncSources = shared.syncSources
    this.telemetry = shared.telemetry
    this.protection = shared.protection
    this.quotaBalance = shared.quotaBalance
    this.deviceCodes = shared.deviceCodes
    this.responsesItems = shared.responsesItems
    this.proxies = shared.proxies
    this.proxyBackoffs = shared.proxyBackoffs
  }
}

export function createSqliteDb(path: string): Database {
  return new Database(path)
}
