import type { ApiKeyGroupId, ApiKeyId, UserId } from "../branded-ids.ts"
import type { ApiKeyGroup, ApiKeyGroupMembership, ApiKeyGroupRepo } from "../types.ts"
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

  async listMembers(userId: UserId): Promise<ApiKeyGroupMembership[]> {
    const rows = await this.x.all<{ key_id: string; group_id: string }>(
      "SELECT key_id, group_id FROM api_key_group_members WHERE user_id = ? ORDER BY key_id", [userId])
    return rows.map(row => ({ keyId: row.key_id as ApiKeyId, groupId: row.group_id as ApiKeyGroupId }))
  }

  async setMembership(userId: UserId, keyId: ApiKeyId, groupId: ApiKeyGroupId | null): Promise<boolean> {
    if (groupId === null) {
      await this.x.run("DELETE FROM api_key_group_members WHERE user_id = ? AND key_id = ?", [userId, keyId])
      return true
    }
    // Selecting from the user's own groups makes the ownership check and the write one statement.
    const { changes } = await this.x.run(
      `INSERT INTO api_key_group_members (user_id, key_id, group_id)
       SELECT ?, ?, id FROM api_key_groups WHERE id = ? AND user_id = ?
       ON CONFLICT (user_id, key_id) DO UPDATE SET group_id = excluded.group_id`,
      [userId, keyId, groupId, userId])
    return changes > 0
  }

  async delete(userId: UserId, id: ApiKeyGroupId, visibleKeyIds: ReadonlySet<ApiKeyId> | "all"): Promise<"deleted" | "not_found" | "not_empty"> {
    const visible = visibleKeyIds === "all" ? "m.key_id IN (SELECT id FROM api_keys)" : "m.key_id IN (SELECT value FROM json_each(?))"
    const visibleBinds = visibleKeyIds === "all" ? [] : [JSON.stringify([...visibleKeyIds])]
    const { changes } = await this.x.run(
      `DELETE FROM api_key_groups WHERE id = ? AND user_id = ? AND NOT EXISTS (
         SELECT 1 FROM api_key_group_members m WHERE m.group_id = ? AND m.user_id = ? AND ${visible})`,
      [id, userId, id, userId, ...visibleBinds])
    if (changes > 0) return "deleted"
    return (await this.find(userId, id)) ? "not_empty" : "not_found"
  }

  async reorder(userId: UserId, ids: readonly ApiKeyGroupId[]): Promise<void> {
    const list = JSON.stringify(ids)
    // One statement: a concurrent reader never sees a half-renumbered order.
    await this.x.run(
      `UPDATE api_key_groups
       SET sort_order = (SELECT CAST(j.key AS INTEGER) FROM json_each(?) j WHERE j.value = api_key_groups.id), updated_at = ?
       WHERE user_id = ? AND id IN (SELECT value FROM json_each(?))`,
      [list, new Date().toISOString(), userId, list])
  }
}
