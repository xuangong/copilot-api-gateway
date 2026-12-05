import { api } from "./client"

/** Matches the server's limit (`cleanGroupName` in the gateway's api-key-groups routes). */
export const KEY_GROUP_NAME_MAX = 64

export interface KeyGroup {
  id: string
  name: string
  sort_order: number
}

export interface KeyGroupsResponse {
  groups: KeyGroup[]
  /** key id → group id, only for keys the viewer can see. */
  memberships: Record<string, string>
}

const BASE = "/api/key-groups"
const one = (id: string) => `${BASE}/${encodeURIComponent(id)}`

export function listKeyGroups(): Promise<KeyGroupsResponse> {
  return api<KeyGroupsResponse>(BASE)
}

export async function createKeyGroup(name: string): Promise<KeyGroup> {
  return (await api<{ group: KeyGroup }>(BASE, { method: "POST", body: { name } })).group
}

export async function renameKeyGroup(id: string, name: string): Promise<KeyGroup> {
  return (await api<{ group: KeyGroup }>(one(id), { method: "PATCH", body: { name } })).group
}

export async function deleteKeyGroup(id: string): Promise<void> {
  await api(one(id), { method: "DELETE" })
}

export async function reorderKeyGroups(ids: string[]): Promise<void> {
  await api(`${BASE}/order`, { method: "PUT", body: { ids } })
}

export async function setKeyGroupMembership(keyId: string, groupId: string | null): Promise<void> {
  await api(`${BASE}/members/${encodeURIComponent(keyId)}`, { method: "PUT", body: { group_id: groupId } })
}
