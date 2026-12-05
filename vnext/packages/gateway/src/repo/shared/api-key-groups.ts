import type { ApiKeyGroupId, UserId } from "../branded-ids.ts"
import type { ApiKeyGroup, ApiKeyGroupRepo } from "../types.ts"
import type { SqlExecutor } from "./executor.ts"

interface GroupRow { id: string; user_id: string; name: string; sort_order: number; created_at: string; updated_at: string }
const COLS = "id, user_id, name, sort_order, created_at, updated_at"
const toGroup = (row: GroupRow): ApiKeyGroup => ({
  id: row.id as ApiKeyGroupId, userId: row.user_id as UserId, name: row.name, sortOrder: Number(row.sort_order), createdAt: row.created_at, updatedAt: row.updated_at,
})
const newId = () => `kg_${crypto.randomUUID().replace(/-/g, "")}`

// SQLite's lower() folds ASCII only, so "Work" and "WORK" clash but "Ä" and "ä" do not. Group names are a view label; that is acceptable.
const NAME_TAKEN = "SELECT 1 FROM api_key_groups o WHERE o.user_id = ? AND o.id <> ? AND lower(o.name) = lower(?)"

export class SharedApiKeyGroupRepo implements ApiKeyGroupRepo {
  constructor(private x: SqlExecutor) {}

  private async find(userId: UserId, id: ApiKeyGroupId): Promise<ApiKeyGroup | null> {
    const row = await this.x.first<GroupRow>(`SELECT ${COLS} FROM api_key_groups WHERE id = ? AND user_id = ?`, [id, userId])
    return row ? toGroup(row) : null
  }

  async listByUser(userId: UserId): Promise<ApiKeyGroup[]> {
    const rows = await this.x.all<GroupRow>(`SELECT ${COLS} FROM api_key_groups WHERE user_id = ? ORDER BY sort_order ASC, created_at ASC, id ASC`, [userId])
    return rows.map(toGroup)
  }

  async create(userId: UserId, name: string): Promise<ApiKeyGroup | "name_taken"> {
    const id = newId()
    const now = new Date().toISOString()
    const row = await this.x.first<GroupRow>(
      `INSERT INTO api_key_groups (${COLS})
       SELECT ?, ?, ?, COALESCE((SELECT MAX(sort_order) FROM api_key_groups WHERE user_id = ?), -1) + 1, ?, ?
       WHERE NOT EXISTS (${NAME_TAKEN})
       RETURNING ${COLS}`,
      [id, userId, name, userId, now, now, userId, id, name])
    return row ? toGroup(row) : "name_taken"
  }

  async rename(userId: UserId, id: ApiKeyGroupId, name: string): Promise<ApiKeyGroup | "not_found" | "name_taken"> {
    const row = await this.x.first<GroupRow>(
      `UPDATE api_key_groups SET name = ?, updated_at = ? WHERE id = ? AND user_id = ? AND NOT EXISTS (${NAME_TAKEN}) RETURNING ${COLS}`,
      [name, new Date().toISOString(), id, userId, userId, id, name])
    if (row) return toGroup(row)
    return (await this.find(userId, id)) ? "name_taken" : "not_found"
  }
}
