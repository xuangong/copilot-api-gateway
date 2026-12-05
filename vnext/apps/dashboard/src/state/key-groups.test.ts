import { expect, test } from "bun:test"
import type { KeyGroup } from "../api/key-groups"
import { KeyGroupsController, type KeyGroupsApi, type KeyGroupsSnapshot } from "./key-groups"

const g = (id: string, sort_order: number): KeyGroup => ({ id, name: id.toUpperCase(), sort_order })

/** Lets every already-queued microtask and the controller's queue run. */
const settle = () => new Promise<void>(resolve => setTimeout(resolve, 0))

/**
 * A stand-in server: records calls and applies every call it accepts to its own lists (`data`), which is what `list`
 * answers with. `state.refuse` is how many of the next calls it refuses. `hold()` makes the next call wait until the
 * returned function is called.
 */
function server(initialGroups: KeyGroup[], initialMemberships: Record<string, string> = {}) {
  const calls: string[] = []
  const state = { refuse: 0, gate: null as Promise<void> | null }
  const data = { groups: [...initialGroups], memberships: { ...initialMemberships } }
  const hold = () => {
    let release: () => void = () => undefined
    state.gate = new Promise<void>(resolve => { release = resolve })
    return release
  }
  const step = async (call: string) => {
    calls.push(call)
    const refused = state.refuse > 0
    if (refused) state.refuse--
    const gate = state.gate
    if (gate !== null) { state.gate = null; await gate }
    if (refused) throw new Error("refused")
  }
  const api: KeyGroupsApi = {
    list: async () => { await step("list"); return { groups: data.groups.map(group => ({ ...group })), memberships: { ...data.memberships } } },
    create: async (name) => {
      await step(`create ${name}`)
      const group = { id: `new_${name}`, name, sort_order: data.groups.length }
      data.groups.push(group)
      return { ...group }
    },
    rename: async (id, name) => {
      await step(`rename ${id} ${name}`)
      data.groups = data.groups.map(group => (group.id === id ? { ...group, name } : group))
      return { id, name, sort_order: 0 }
    },
    remove: async (id) => { await step(`remove ${id}`); data.groups = data.groups.filter(group => group.id !== id) },
    reorder: async (ids) => {
      await step(`reorder ${ids.join(",")}`)
      data.groups = ids.flatMap((id, index) => data.groups.filter(group => group.id === id).map(group => ({ ...group, sort_order: index })))
    },
    setMembership: async (keyId, groupId) => {
      await step(`member ${keyId} ${groupId}`)
      if (groupId === null) delete data.memberships[keyId]
      else data.memberships[keyId] = groupId
    },
  }
  return { api, calls, state, data, hold }
}

function controller(api: KeyGroupsApi) {
  const seen: KeyGroupsSnapshot[] = []
  const errors: unknown[] = []
  const c = new KeyGroupsController(api, s => seen.push(s), e => errors.push(e))
  return { c, seen, errors }
}

test("load sorts groups and marks the snapshot loaded", async () => {
  const s = server([g("b", 1), g("a", 0)], { k1: "a" })
  const { c } = controller(s.api)
  expect(c.snapshot.loaded).toBe(false)
  await c.load()
  expect(c.snapshot).toEqual({ loaded: true, failed: false, groups: [g("a", 0), g("b", 1)], memberships: { k1: "a" } })
})

test("a membership change shows before the server answers", async () => {
  const s = server([g("a", 0)])
  const { c, seen } = controller(s.api)
  await c.load()
  const release = s.hold()
  const done = c.setMembership("k1", "a")
  await settle()
  expect(seen.at(-1)?.memberships).toEqual({ k1: "a" })
  release()
  expect(await done).toBe(true)
  expect(s.calls).toEqual(["list", "member k1 a"])
})

test("a refused change is reported and the server's state reloaded", async () => {
  const s = server([g("a", 0), g("b", 1)], { k1: "a" })
  const { c, errors } = controller(s.api)
  await c.load()
  s.state.refuse = 1
  expect(await c.remove("b")).toBe(false)
  expect(c.snapshot.groups.map(group => group.id)).toEqual(["a", "b"])
  s.state.refuse = 1
  expect(await c.rename("a", "Renamed")).toBe(false)
  expect(c.snapshot.groups[0]?.name).toBe("A")
  s.state.refuse = 1
  expect(await c.move("b", -1)).toBe(false)
  expect(c.snapshot.groups.map(group => group.id)).toEqual(["a", "b"])
  expect(errors).toHaveLength(3)
})

test("a refused membership change goes back to the server's value and reloads", async () => {
  const s = server([g("a", 0), g("b", 1)], { k1: "a" })
  const { c, errors } = controller(s.api)
  await c.load()
  s.state.refuse = 1
  expect(await c.setMembership("k1", "b")).toBe(false)
  expect(c.snapshot.memberships).toEqual({ k1: "a" })
  expect(s.calls).toEqual(["list", "member k1 b", "list"])
  expect(errors).toHaveLength(1)
  expect(errors[0]).toBeInstanceOf(Error)
  expect((errors[0] as Error).message).toBe("refused")
})

test("a refusal whose reload also fails undoes the change and reports once", async () => {
  const s = server([g("a", 0), g("b", 1)], { k1: "a" })
  const { c, errors } = controller(s.api)
  await c.load()
  const before = c.snapshot
  s.state.refuse = 2
  expect(await c.setMembership("k1", "b")).toBe(false)
  expect(c.snapshot).toEqual(before)
  expect(s.calls).toEqual(["list", "member k1 b", "list"])
  expect(errors).toHaveLength(1)
})

test("changes run one at a time; a refused change does not undo one that follows it", async () => {
  const s = server([g("a", 0), g("b", 1)])
  const { c, errors } = controller(s.api)
  await c.load()
  s.state.refuse = 1
  const release = s.hold()
  const refused = c.rename("a", "Renamed")
  const accepted = c.setMembership("k1", "a")
  await settle()
  expect(s.calls).toEqual(["list", "rename a Renamed"])
  release()
  expect(await refused).toBe(false)
  expect(await accepted).toBe(true)
  expect(s.calls).toEqual(["list", "rename a Renamed", "list", "member k1 a"])
  expect(errors).toHaveLength(1)
  expect(c.snapshot.groups).toEqual(s.data.groups)
  expect(c.snapshot.memberships).toEqual(s.data.memberships)
  expect(c.snapshot.memberships).toEqual({ k1: "a" })
  expect(c.snapshot.groups[0]?.name).toBe("A")
})

test("move reorders locally and sends the full id list; at an end it does nothing", async () => {
  const s = server([g("a", 0), g("b", 1)])
  const { c } = controller(s.api)
  await c.load()
  expect(await c.move("b", -1)).toBe(true)
  expect(c.snapshot.groups.map(group => [group.id, group.sort_order])).toEqual([["b", 0], ["a", 1]])
  expect(await c.move("b", -1)).toBe(false)
  expect(s.calls).toEqual(["list", "reorder b,a"])
})

test("create appends the server's group; createAndMove then moves the key into it", async () => {
  const s = server([g("a", 0)])
  const { c } = controller(s.api)
  await c.load()
  expect(await c.createAndMove("k1", "Fresh")).toBe(true)
  await settle()
  expect(c.snapshot.groups.map(group => group.id)).toEqual(["a", "new_Fresh"])
  expect(c.snapshot.memberships).toEqual({ k1: "new_Fresh" })
  s.state.refuse = 1
  expect(await c.createAndMove("k2", "Clash")).toBe(false)
  await settle()
  expect(s.calls.filter(call => call.startsWith("member"))).toEqual(["member k1 new_Fresh"])
})

test("createAndMove succeeds once the group exists, even if the move is then refused", async () => {
  const s = server([g("a", 0)])
  const refusingMove: KeyGroupsApi = { ...s.api, setMembership: async () => { throw new Error("refused") } }
  const { c, errors } = controller(refusingMove)
  await c.load()
  expect(await c.createAndMove("k1", "Fresh")).toBe(true)
  expect(c.snapshot.groups.map(group => group.id)).toEqual(["a", "new_Fresh"])
  await settle()
  expect(s.calls).toEqual(["list", "create Fresh", "list"])
  expect(errors).toHaveLength(1)
  expect(c.snapshot.groups.map(group => group.id)).toEqual(["a", "new_Fresh"])
  expect(c.snapshot.memberships).toEqual({})
})

test("a failed load reports, stays unloaded and marks the snapshot failed; a later load clears it", async () => {
  const s = server([g("a", 0)])
  const { c, errors } = controller(s.api)
  s.state.refuse = 1
  await c.load()
  expect(c.snapshot.loaded).toBe(false)
  expect(c.snapshot.failed).toBe(true)
  expect(errors).toHaveLength(1)
  await c.load()
  expect(c.snapshot.loaded).toBe(true)
  expect(c.snapshot.failed).toBe(false)
})

test("a reload that fails after a refused change does not mark the snapshot failed", async () => {
  const s = server([g("a", 0)])
  const { c } = controller(s.api)
  await c.load()
  s.state.refuse = 2
  expect(await c.rename("a", "Renamed")).toBe(false)
  expect(c.snapshot.failed).toBe(false)
  expect(c.snapshot.loaded).toBe(true)
})
