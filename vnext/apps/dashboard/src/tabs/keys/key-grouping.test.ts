import { expect, test } from "bun:test"
import type { KeyGroup } from "../../api/key-groups"
import { applyOrder, groupKeys, moveGroupIds, moveMenuEntries, withMembership } from "./key-grouping"

const g = (id: string, sort_order: number, name = id.toUpperCase()): KeyGroup => ({ id, name, sort_order })
const keys = ["k1", "k2", "k3", "k4"].map(id => ({ id }))

test("groupKeys: ungrouped first, then every group in saved order, keys in list order", () => {
  const cases: Array<{ name: string; groups: KeyGroup[]; memberships: Record<string, string>; ungrouped: string[]; sections: Array<[string, string[]]> }> = [
    { name: "no groups", groups: [], memberships: {}, ungrouped: ["k1", "k2", "k3", "k4"], sections: [] },
    { name: "empty group still shown", groups: [g("a", 0)], memberships: {}, ungrouped: ["k1", "k2", "k3", "k4"], sections: [["a", []]] },
    { name: "saved order, not array order", groups: [g("b", 1), g("a", 0)], memberships: { k3: "b", k1: "b", k2: "a" }, ungrouped: ["k4"], sections: [["a", ["k2"]], ["b", ["k1", "k3"]]] },
    { name: "membership to an unknown group counts as ungrouped", groups: [g("a", 0)], memberships: { k1: "gone" }, ungrouped: ["k1", "k2", "k3", "k4"], sections: [["a", []]] },
  ]
  for (const c of cases) {
    const layout = groupKeys(keys, c.groups, c.memberships)
    expect({ name: c.name, ungrouped: layout.ungrouped.map(k => k.id), sections: layout.sections.map(s => [s.group.id, s.keys.map(k => k.id)]) })
      .toEqual({ name: c.name, ungrouped: c.ungrouped, sections: c.sections })
  }
})

test("groupKeys keeps the given order for groups with equal sort_order", () => {
  const layout = groupKeys(keys, [g("b", 0), g("a", 0)], {})
  expect(layout.sections.map(s => s.group.id)).toEqual(["b", "a"])
})

test("helpers do not mutate their inputs", () => {
  const groups = [g("b", 1), g("a", 0)].map(group => Object.freeze(group))
  Object.freeze(groups)
  const frozenKeys = Object.freeze(keys.map(key => Object.freeze({ ...key })))
  const memberships = Object.freeze({ k1: "a", k2: "b" })
  const ids = Object.freeze(["a", "b"])
  const snapshot = JSON.stringify({ groups, frozenKeys, memberships, ids })
  expect(() => {
    groupKeys(frozenKeys, groups, memberships)
    moveGroupIds(groups, "a", 1)
    applyOrder(groups, ids)
    withMembership(memberships, "k1", null)
    withMembership(memberships, "k3", "a")
    moveMenuEntries(groups, "a")
  }).not.toThrow()
  expect(JSON.stringify({ groups, frozenKeys, memberships, ids })).toBe(snapshot)
})

test("moveGroupIds swaps with the neighbour and stops at either end", () => {
  const groups = [g("a", 0), g("b", 1), g("c", 2)]
  expect(moveGroupIds(groups, "b", -1)).toEqual(["b", "a", "c"])
  expect(moveGroupIds(groups, "b", 1)).toEqual(["a", "c", "b"])
  expect(moveGroupIds(groups, "a", -1)).toBeNull()
  expect(moveGroupIds(groups, "c", 1)).toBeNull()
  expect(moveGroupIds(groups, "zz", 1)).toBeNull()
})

test("applyOrder renumbers to the given order", () => {
  expect(applyOrder([g("a", 0), g("b", 1)], ["b", "a"])).toEqual([g("b", 0, "B"), g("a", 1, "A")])
})

test("withMembership sets, moves and clears without touching other keys", () => {
  expect(withMembership({ k1: "a" }, "k2", "b")).toEqual({ k1: "a", k2: "b" })
  expect(withMembership({ k1: "a" }, "k1", "b")).toEqual({ k1: "b" })
  expect(withMembership({ k1: "a", k2: "b" }, "k1", null)).toEqual({ k2: "b" })
})

test("moveMenuEntries lists groups in order, marks the current one, then New group and Remove", () => {
  const groups = [g("b", 1, "Beta"), g("a", 0, "Alpha")]
  expect(moveMenuEntries(groups, undefined)).toEqual([
    { kind: "group", id: "a", name: "Alpha", current: false },
    { kind: "group", id: "b", name: "Beta", current: false },
    { kind: "new" },
  ])
  expect(moveMenuEntries(groups, "b")).toEqual([
    { kind: "group", id: "a", name: "Alpha", current: false },
    { kind: "group", id: "b", name: "Beta", current: true },
    { kind: "new" },
    { kind: "remove" },
  ])
  expect(moveMenuEntries([], "gone")).toEqual([{ kind: "new" }])
})
