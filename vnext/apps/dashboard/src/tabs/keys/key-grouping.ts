import type { KeyGroup } from "../../api/key-groups"

export interface KeySection<K> { group: KeyGroup; keys: K[] }
export interface KeyLayout<K> { ungrouped: K[]; sections: KeySection<K>[] }

export type MoveMenuEntry =
  | { kind: "group"; id: string; name: string; current: boolean }
  | { kind: "new" }
  | { kind: "remove" }

/** Stable, so groups with equal sort_order keep the server's (created_at) order. */
const inOrder = (groups: readonly KeyGroup[]): KeyGroup[] => [...groups].sort((a, b) => a.sort_order - b.sort_order)

/**
 * Ungrouped keys first (no header), then every group in its saved order, empty ones too. Keys keep their list order
 * inside a section. A membership that points at a group the viewer does not have counts as ungrouped.
 */
export function groupKeys<K extends { id: string }>(keys: readonly K[], groups: readonly KeyGroup[], memberships: Readonly<Record<string, string>>): KeyLayout<K> {
  const ordered = inOrder(groups)
  const buckets = new Map<string, K[]>(ordered.map(group => [group.id, []]))
  const ungrouped: K[] = []
  for (const key of keys) {
    const groupId = memberships[key.id]
    const bucket = groupId === undefined ? undefined : buckets.get(groupId)
    if (bucket) bucket.push(key)
    else ungrouped.push(key)
  }
  return { ungrouped, sections: ordered.map(group => ({ group, keys: buckets.get(group.id) ?? [] })) }
}

/** The group ids after moving `id` one place up (-1) or down (+1); null at either end or for an unknown id. */
export function moveGroupIds(groups: readonly KeyGroup[], id: string, delta: -1 | 1): string[] | null {
  const ids = inOrder(groups).map(group => group.id)
  const from = ids.indexOf(id)
  const to = from + delta
  const neighbour = ids[to]
  if (from < 0 || neighbour === undefined) return null
  ids[to] = id
  ids[from] = neighbour
  return ids
}

/** The groups renumbered 0, 1, 2 … in the order of `ids`, sorted. */
export function applyOrder(groups: readonly KeyGroup[], ids: readonly string[]): KeyGroup[] {
  const rank = new Map(ids.map((id, index) => [id, index]))
  return inOrder(groups.map(group => ({ ...group, sort_order: rank.get(group.id) ?? group.sort_order })))
}

export function withMembership(memberships: Readonly<Record<string, string>>, keyId: string, groupId: string | null): Record<string, string> {
  const { [keyId]: _previous, ...rest } = memberships
  return groupId === null ? rest : { ...rest, [keyId]: groupId }
}

/** The "Move to group…" menu of one key: the viewer's groups, then "New group…", then "Remove from group" when the key is in one. */
export function moveMenuEntries(groups: readonly KeyGroup[], currentGroupId: string | undefined): MoveMenuEntry[] {
  const ordered = inOrder(groups)
  const inGroup = currentGroupId !== undefined && ordered.some(group => group.id === currentGroupId)
  return [
    ...ordered.map((group): MoveMenuEntry => ({ kind: "group", id: group.id, name: group.name, current: group.id === currentGroupId })),
    { kind: "new" },
    ...(inGroup ? [{ kind: "remove" } as const] : []),
  ]
}
