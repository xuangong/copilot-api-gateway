import { useCallback, useEffect, useState } from "react"

/** Group id → collapsed. Only `true` entries are kept; a missing id is expanded. */
export type CollapsedGroups = Readonly<Record<string, boolean>>

export interface KeyValueStorage {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
}

export const collapseStorageKey = (userId: string) => `vnext.keyGroups.collapsed.${userId}`

/** The stored map for this user. Anything unreadable reads as nothing collapsed. Ids of unknown groups are harmless: nothing looks them up. */
export function readCollapsed(storage: KeyValueStorage | null, userId: string): CollapsedGroups {
  if (!storage) return {}
  let parsed: unknown
  try {
    parsed = JSON.parse(storage.getItem(collapseStorageKey(userId)) ?? "{}")
  } catch {
    return {}
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {}
  const out: Record<string, boolean> = {}
  for (const [id, value] of Object.entries(parsed)) if (value === true) out[id] = true
  return out
}

/** Saves the map, pruned to the groups that still exist so the entry does not grow forever. Storage errors are ignored: this is a view preference. */
export function writeCollapsed(storage: KeyValueStorage | null, userId: string, collapsed: CollapsedGroups, knownGroupIds: readonly string[]): void {
  const known = new Set(knownGroupIds)
  const kept = Object.fromEntries(Object.entries(collapsed).filter(([id, value]) => value && known.has(id)))
  try {
    storage?.setItem(collapseStorageKey(userId), JSON.stringify(kept))
  } catch {
    // Private mode or a full quota: the toggle still works for this page view.
  }
}

export function toggleCollapsed(current: CollapsedGroups, id: string): CollapsedGroups {
  if (current[id] === true) {
    const { [id]: _was, ...rest } = current
    return rest
  }
  return { ...current, [id]: true }
}

function browserStorage(): KeyValueStorage | null {
  try {
    return typeof window === "undefined" ? null : window.localStorage
  } catch {
    return null
  }
}

/** Collapse state of the signed-in user's key groups, kept in localStorage under `vnext.keyGroups.collapsed.<userId>`. */
export function useCollapsedKeyGroups(userId: string | null, groupIds: readonly string[]): [CollapsedGroups, (id: string) => void] {
  const [collapsed, setCollapsed] = useState<CollapsedGroups>({})
  useEffect(() => {
    setCollapsed(userId === null ? {} : readCollapsed(browserStorage(), userId))
  }, [userId])
  const toggle = useCallback((id: string) => {
    if (userId === null) return
    const next = toggleCollapsed(collapsed, id)
    setCollapsed(next)
    writeCollapsed(browserStorage(), userId, next, groupIds)
  }, [collapsed, groupIds, userId])
  return [collapsed, toggle]
}
