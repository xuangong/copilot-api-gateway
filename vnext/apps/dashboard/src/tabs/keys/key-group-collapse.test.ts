import { expect, test } from "bun:test"
import { collapseStorageKey, readCollapsed, stateForUser, toggleCollapsed, toggleForUser, writeCollapsed, type KeyValueStorage } from "./key-group-collapse"

function memoryStorage(initial: Record<string, string> = {}): KeyValueStorage & { data: Map<string, string> } {
  const data = new Map(Object.entries(initial))
  return { data, getItem: key => data.get(key) ?? null, setItem: (key, value) => { data.set(key, value) } }
}

test("the key is per user", () => {
  expect(collapseStorageKey("42")).toBe("vnext.keyGroups.collapsed.42")
})

test("a toggle written for one user is read back for that user only", () => {
  const storage = memoryStorage()
  const next = toggleCollapsed({}, "kg_a")
  writeCollapsed(storage, "u1", next, ["kg_a", "kg_b"])
  expect(readCollapsed(storage, "u1")).toEqual({ kg_a: true })
  expect(readCollapsed(storage, "u2")).toEqual({})
  expect(toggleCollapsed(next, "kg_a")).toEqual({})
})

test("writing drops ids of groups that no longer exist", () => {
  const storage = memoryStorage()
  writeCollapsed(storage, "u1", { kg_a: true, kg_gone: true }, ["kg_a"])
  expect(JSON.parse(storage.data.get("vnext.keyGroups.collapsed.u1") ?? "")).toEqual({ kg_a: true })
})

test("unreadable or odd stored values read as nothing collapsed", () => {
  const cases: [string, Record<string, boolean>][] = [
    ["not json", {}],
    ["[1,2]", {}],
    ["null", {}],
    ["\"x\"", {}],
    ["{\"kg_a\":\"yes\",\"kg_b\":true}", { kg_b: true }],
  ]
  for (const [raw, expected] of cases) {
    const read = readCollapsed(memoryStorage({ "vnext.keyGroups.collapsed.u1": raw }), "u1")
    expect({ raw, read }).toEqual({ raw, read: expected })
  }
  expect(readCollapsed(null, "u1")).toEqual({})
})

test("two toggles in a row both land because each builds on the latest state", () => {
  const storage = memoryStorage()
  const first = toggleForUser({ userId: "u1", map: {} }, "u1", "kg_a", storage)
  const second = toggleForUser(first, "u1", "kg_b", storage)
  expect(second).toEqual({ userId: "u1", map: { kg_a: true, kg_b: true } })
})

test("a user switch loads that user's map and a toggle never carries the old map over", () => {
  const storage = memoryStorage({ "vnext.keyGroups.collapsed.u2": "{\"kg_z\":true}" })
  const a = { userId: "u1", map: { kg_a: true } }
  expect(stateForUser(a, "u1", storage)).toBe(a)
  expect(stateForUser(a, "u2", storage)).toEqual({ userId: "u2", map: { kg_z: true } })
  expect(stateForUser(a, null, storage)).toEqual({ userId: null, map: {} })
  expect(toggleForUser(a, "u2", "kg_y", storage)).toEqual({ userId: "u2", map: { kg_z: true, kg_y: true } })
  expect(toggleForUser(a, null, "kg_y", storage)).toEqual({ userId: null, map: {} })
})

test("a storage that throws (private mode, quota) never breaks the page", () => {
  const throwing: KeyValueStorage = { getItem: () => { throw new Error("denied") }, setItem: () => { throw new Error("quota") } }
  expect(readCollapsed(throwing, "u1")).toEqual({})
  expect(() => writeCollapsed(throwing, "u1", { kg_a: true }, ["kg_a"])).not.toThrow()
})
