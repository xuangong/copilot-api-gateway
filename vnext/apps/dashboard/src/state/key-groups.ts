import { useEffect, useMemo, useState } from "react"
import * as liveApi from "../api/key-groups"
import type { KeyGroup, KeyGroupsResponse } from "../api/key-groups"
import { applyOrder, moveGroupIds, withMembership } from "../tabs/keys/key-grouping"
import { keyGroupErrorText } from "../tabs/keys/key-group-errors"
import { useT } from "./i18n"
import { useToast } from "./toast"

export interface KeyGroupsApi {
  list(): Promise<KeyGroupsResponse>
  create(name: string): Promise<KeyGroup>
  rename(id: string, name: string): Promise<KeyGroup>
  remove(id: string): Promise<void>
  reorder(ids: string[]): Promise<void>
  setMembership(keyId: string, groupId: string | null): Promise<void>
}

export const LIVE_KEY_GROUPS_API: KeyGroupsApi = {
  list: liveApi.listKeyGroups,
  create: liveApi.createKeyGroup,
  rename: liveApi.renameKeyGroup,
  remove: liveApi.deleteKeyGroup,
  reorder: liveApi.reorderKeyGroups,
  setMembership: liveApi.setKeyGroupMembership,
}

export interface KeyGroupsSnapshot {
  loaded: boolean
  groups: KeyGroup[]
  memberships: Record<string, string>
}

export const EMPTY_KEY_GROUPS: KeyGroupsSnapshot = { loaded: false, groups: [], memberships: {} }

const sorted = (groups: readonly KeyGroup[]) => [...groups].sort((a, b) => a.sort_order - b.sort_order)

/**
 * The signed-in user's key groups. Every change shows at once. If the server refuses it, the snapshot from before
 * the change is restored and `onError` gets the refusal. A refusal can therefore also undo another change made
 * while it was in flight, which is acceptable for a view preference; reloading the page gives the server's truth.
 */
export class KeyGroupsController {
  private state: KeyGroupsSnapshot = EMPTY_KEY_GROUPS

  constructor(
    private readonly api: KeyGroupsApi,
    private readonly onChange: (snapshot: KeyGroupsSnapshot) => void,
    private readonly onError: (error: unknown) => void,
  ) {}

  get snapshot(): KeyGroupsSnapshot {
    return this.state
  }

  private set(next: KeyGroupsSnapshot): void {
    this.state = next
    this.onChange(next)
  }

  private async optimistic(next: KeyGroupsSnapshot, send: () => Promise<unknown>): Promise<boolean> {
    const before = this.state
    this.set(next)
    try {
      await send()
      return true
    } catch (error) {
      this.set(before)
      this.onError(error)
      return false
    }
  }

  async load(): Promise<void> {
    try {
      const response = await this.api.list()
      this.set({ loaded: true, groups: sorted(response.groups), memberships: response.memberships })
    } catch (error) {
      this.onError(error)
    }
  }

  /** Not optimistic: the id comes from the server. */
  async create(name: string): Promise<KeyGroup | null> {
    try {
      const group = await this.api.create(name)
      this.set({ ...this.state, groups: sorted([...this.state.groups, group]) })
      return group
    } catch (error) {
      this.onError(error)
      return null
    }
  }

  rename(id: string, name: string): Promise<boolean> {
    return this.optimistic({ ...this.state, groups: this.state.groups.map(group => (group.id === id ? { ...group, name } : group)) }, () => this.api.rename(id, name))
  }

  /** The UI offers this only for an empty group; the server still answers 409 if a key arrived meanwhile, and the group comes back. */
  remove(id: string): Promise<boolean> {
    return this.optimistic({ ...this.state, groups: this.state.groups.filter(group => group.id !== id) }, () => this.api.remove(id))
  }

  async move(id: string, delta: -1 | 1): Promise<boolean> {
    const ids = moveGroupIds(this.state.groups, id, delta)
    if (ids === null) return false
    return this.optimistic({ ...this.state, groups: applyOrder(this.state.groups, ids) }, () => this.api.reorder(ids))
  }

  setMembership(keyId: string, groupId: string | null): Promise<boolean> {
    return this.optimistic({ ...this.state, memberships: withMembership(this.state.memberships, keyId, groupId) }, () => this.api.setMembership(keyId, groupId))
  }

  async createAndMove(keyId: string, name: string): Promise<boolean> {
    const group = await this.create(name)
    return group === null ? false : this.setMembership(keyId, group.id)
  }
}

/** Key groups of `userId` (null: legacy session without a user, no grouping). Errors become toasts. */
export function useKeyGroups(userId: string | null): { snapshot: KeyGroupsSnapshot; controller: KeyGroupsController | null } {
  const { push: toast } = useToast()
  const t = useT()
  const [snapshot, setSnapshot] = useState<KeyGroupsSnapshot>(EMPTY_KEY_GROUPS)
  const controller = useMemo(
    () => (userId === null ? null : new KeyGroupsController(LIVE_KEY_GROUPS_API, setSnapshot, (error) => toast(keyGroupErrorText(error, t), "error"))),
    [userId, toast, t],
  )
  useEffect(() => {
    setSnapshot(EMPTY_KEY_GROUPS)
    void controller?.load()
  }, [controller])
  return { snapshot, controller }
}
