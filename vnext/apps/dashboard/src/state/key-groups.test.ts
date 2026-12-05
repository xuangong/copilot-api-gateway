import { expect, test } from "bun:test"
import type { KeyGroup } from "../api/key-groups"
import { KeyGroupsController, type KeyGroupsApi, type KeyGroupsSnapshot } from "./key-groups"

const g = (id: string, sort_order: number): KeyGroup => ({ id, name: id.toUpperCase(), sort_order })

/** A stand-in server: records calls, and refuses the next call when `refuseNext` is set. */
function server(groups: KeyGroup[], memberships: Record<string, string> = {}) {
  const calls: string[] = []
  const state = { refuseNext: false }
  const step = async (call: string) => {
    calls.push(call)
    if (state.refuseNext) { state.refuseNext = false; throw new Error("refused") }
  }
  const api: KeyGroupsApi = {
    list: async () => { await step("list"); return { groups, memberships } },
    create: async (name) => { await step(`create ${name}`); return { id: `new_${name}`, name, sort_order: groups.length } },
    rename: async (id, name) => { await step(`rename ${id} ${name}`); return { id, name, sort_order: 0 } },
    remove: async (id) => { await step(`remove ${id}`) },
    reorder: async (ids) => { await step(`reorder ${ids.join(",")}`) },
    setMembership: async (keyId, groupId) => { await step(`member ${keyId} ${groupId}`) },
  }
  return { api, calls, state }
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
  expect(c.snapshot).toEqual({ loaded: true, groups: [g("a", 0), g("b", 1)], memberships: { k1: "a" } })
})

test("a membership change shows before the server answers", async () => {
  const s = server([g("a", 0)])
  const { c, seen } = controller(s.api)
  await c.load()
  const done = c.setMembership("k1", "a")
  expect(seen.at(-1)?.memberships).toEqual({ k1: "a" })
  expect(await done).toBe(true)
  expect(s.calls).toEqual(["list", "member k1 a"])
})

test("a refused change is rolled back and reported", async () => {
  const s = server([g("a", 0), g("b", 1)], { k1: "a" })
  const { c, errors } = controller(s.api)
  await c.load()
  s.state.refuseNext = true
  expect(await c.remove("b")).toBe(false)
  expect(c.snapshot.groups.map(group => group.id)).toEqual(["a", "b"])
  s.state.refuseNext = true
  expect(await c.rename("a", "Renamed")).toBe(false)
  expect(c.snapshot.groups[0]?.name).toBe("A")
  s.state.refuseNext = true
  expect(await c.move("b", -1)).toBe(false)
  expect(c.snapshot.groups.map(group => group.id)).toEqual(["a", "b"])
  expect(errors).toHaveLength(3)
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
  expect(c.snapshot.groups.map(group => group.id)).toEqual(["a", "new_Fresh"])
  expect(c.snapshot.memberships).toEqual({ k1: "new_Fresh" })
  s.state.refuseNext = true
  expect(await c.createAndMove("k2", "Clash")).toBe(false)
  expect(s.calls.filter(call => call.startsWith("member"))).toEqual(["member k1 new_Fresh"])
})

test("a failed load reports and stays unloaded", async () => {
  const s = server([])
  const { c, errors } = controller(s.api)
  s.state.refuseNext = true
  await c.load()
  expect(c.snapshot.loaded).toBe(false)
  expect(errors).toHaveLength(1)
})
