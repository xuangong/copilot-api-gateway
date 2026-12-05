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
  /** The last reported load failed (the UI then falls back to the flat table). Cleared by a successful load. */
  failed: boolean
  groups: KeyGroup[]
  memberships: Record<string, string>
}

export const EMPTY_KEY_GROUPS: KeyGroupsSnapshot = { loaded: false, failed: false, groups: [], memberships: {} }

const sorted = (groups: readonly KeyGroup[]) => [...groups].sort((a, b) => a.sort_order - b.sort_order)

/** What an optimistic change does: the snapshot to show at once, and the request that makes it true. */
interface Plan {
  next: KeyGroupsSnapshot
  send: () => Promise<unknown>
}

/**
 * The signed-in user's key groups. Operations run one at a time, each starting from the state the previous one left.
 * A change shows as soon as its turn starts (at once when nothing else is in flight). If the server refuses it,
 * `onError` gets the refusal and the state is reloaded from the server, or the change is undone if the reload fails
 * too. Running one at a time means the reload never races another change.
 */
export class KeyGroupsController {
  private state: KeyGroupsSnapshot = EMPTY_KEY_GROUPS
  private queue: Promise<unknown> = Promise.resolve()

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

  /** Runs `job` after every earlier job has finished, whether or not it failed. */
  private enqueue<T>(job: () => Promise<T>): Promise<T> {
    const run = this.queue.then(job, job)
    this.queue = run.catch(() => undefined)
    return run
  }

  /** Reloads from the server. Returns false on failure; a reported failure also marks the snapshot `failed`. */
  private async fetch(report: boolean): Promise<boolean> {
    try {
      const response = await this.api.list()
      this.set({ loaded: true, failed: false, groups: sorted(response.groups), memberships: response.memberships })
      return true
    } catch (error) {
      if (report) {
        this.onError(error)
        this.set({ ...this.state, failed: true })
      }
      return false
    }
  }

  private optimistic(plan: (current: KeyGroupsSnapshot) => Plan | null): Promise<boolean> {
    return this.enqueue(async () => {
      const before = this.state
      const step = plan(before)
      if (step === null) return false
      this.set(step.next)
      try {
        await step.send()
        return true
      } catch (error) {
        this.onError(error)
        if (!(await this.fetch(false))) this.set(before)
        return false
      }
    })
  }

  async load(): Promise<void> {
    await this.enqueue(() => this.fetch(true))
  }

  /** Not optimistic: the id comes from the server. */
  create(name: string): Promise<KeyGroup | null> {
    return this.enqueue(async () => {
      try {
        const group = await this.api.create(name)
        this.set({ ...this.state, groups: sorted([...this.state.groups, group]) })
        return group
      } catch (error) {
        this.onError(error)
        return null
      }
    })
  }

  rename(id: string, name: string): Promise<boolean> {
    return this.optimistic(s => ({
      next: { ...s, groups: s.groups.map(group => (group.id === id ? { ...group, name } : group)) },
      send: () => this.api.rename(id, name),
    }))
  }

  /** The UI offers this only for an empty group; the server still answers 409 if a key arrived meanwhile, and the group comes back. */
  remove(id: string): Promise<boolean> {
    return this.optimistic(s => ({
      next: { ...s, groups: s.groups.filter(group => group.id !== id) },
      send: () => this.api.remove(id),
    }))
  }

  move(id: string, delta: -1 | 1): Promise<boolean> {
    return this.optimistic(s => {
      const ids = moveGroupIds(s.groups, id, delta)
      return ids === null ? null : { next: { ...s, groups: applyOrder(s.groups, ids) }, send: () => this.api.reorder(ids) }
    })
  }

  setMembership(keyId: string, groupId: string | null): Promise<boolean> {
    return this.optimistic(s => ({
      next: { ...s, memberships: withMembership(s.memberships, keyId, groupId) },
      send: () => this.api.setMembership(keyId, groupId),
    }))
  }

  /**
   * Resolves true as soon as the group exists, so a name dialog can close (resubmitting would only hit name_taken).
   * The move is queued right after; if the server refuses it, `onError` reports it like any other change.
   */
  async createAndMove(keyId: string, name: string): Promise<boolean> {
    const group = await this.create(name)
    if (group === null) return false
    void this.setMembership(keyId, group.id)
    return true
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
