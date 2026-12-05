import { useEffect, useMemo, useRef, useState } from "react"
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
 * The signed-in user's key groups. Every change shows at once. If the server refuses it, `onError` gets the refusal
 * and the state is reloaded from the server, whose state is the truth after a refusal. Restoring a saved snapshot
 * instead would also undo other changes that succeeded while the refused one was in flight.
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
    this.set(next)
    try {
      await send()
      return true
    } catch (error) {
      this.onError(error)
      await this.load()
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
  const report = useRef({ toast, t })
  useEffect(() => {
    report.current = { toast, t }
  }, [toast, t])
  // The state names the controller that wrote it, so a late answer for a previous user is never shown for this one.
  const [state, setState] = useState<{ owner: KeyGroupsController | null; snapshot: KeyGroupsSnapshot }>({ owner: null, snapshot: EMPTY_KEY_GROUPS })
  const controller = useMemo(() => {
    if (userId === null) return null
    const c: KeyGroupsController = new KeyGroupsController(
      LIVE_KEY_GROUPS_API,
      (snapshot) => setState({ owner: c, snapshot }),
      (error) => report.current.toast(keyGroupErrorText(error, report.current.t), "error"),
    )
    return c
  }, [userId])
  useEffect(() => {
    void controller?.load()
  }, [controller])
  return { snapshot: state.owner === controller ? state.snapshot : EMPTY_KEY_GROUPS, controller }
}
