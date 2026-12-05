import { useCallback, useEffect, useRef, useState } from "react"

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

/** A collapse map that belongs to one user, so one user's map is never shown or saved for another. */
export interface UserCollapseState {
  readonly userId: string | null
  readonly map: CollapsedGroups
}

/** The state for `userId`: the given state if it already belongs to that user, otherwise that user's saved map. */
export function stateForUser(state: UserCollapseState, userId: string | null, storage: KeyValueStorage | null): UserCollapseState {
  if (state.userId === userId) return state
  return { userId, map: userId === null ? {} : readCollapsed(storage, userId) }
}

/** Toggles one group on the latest state of `userId`, switching to that user's saved map first if the state is stale. */
export function toggleForUser(state: UserCollapseState, userId: string | null, id: string, storage: KeyValueStorage | null): UserCollapseState {
  const base = stateForUser(state, userId, storage)
  return base.userId === null ? base : { userId: base.userId, map: toggleCollapsed(base.map, id) }
}

/** Collapse state of the signed-in user's key groups, kept in localStorage under `vnext.keyGroups.collapsed.<userId>`. */
export function useCollapsedKeyGroups(userId: string | null, groupIds: readonly string[]): [CollapsedGroups, (id: string) => void] {
  const [state, setState] = useState<UserCollapseState>(() => stateForUser({ userId: null, map: {} }, userId, browserStorage()))
  // Adjust state during render when the user changed, so no render pairs one user's map with another user.
  const current = stateForUser(state, userId, browserStorage())
  if (current !== state) setState(current)

  const latest = useRef(current)
  const latestGroupIds = useRef(groupIds)
  useEffect(() => {
    latest.current = current
    latestGroupIds.current = groupIds
  }, [current, groupIds])

  const toggle = useCallback((id: string) => {
    const storage = browserStorage()
    const next = toggleForUser(latest.current, userId, id, storage)
    if (next.userId === null) return
    latest.current = next
    setState(next)
    writeCollapsed(storage, next.userId, next.map, latestGroupIds.current)
  }, [userId])
  return [current.map, toggle]
}
