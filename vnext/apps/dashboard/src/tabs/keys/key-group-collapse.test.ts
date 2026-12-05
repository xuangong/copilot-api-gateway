import { expect, test } from "bun:test"
import { collapseStorageKey, readCollapsed, toggleCollapsed, writeCollapsed, type KeyValueStorage } from "./key-group-collapse"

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
  for (const raw of ["not json", "[1,2]", "null", "\"x\"", "{\"kg_a\":\"yes\",\"kg_b\":true}"]) {
    const read = readCollapsed(memoryStorage({ "vnext.keyGroups.collapsed.u1": raw }), "u1")
    expect({ raw, read }).toEqual({ raw, read: raw.includes("kg_b") ? { kg_b: true } : {} })
  }
  expect(readCollapsed(null, "u1")).toEqual({})
})

test("a storage that throws (private mode, quota) never breaks the page", () => {
  const throwing: KeyValueStorage = { getItem: () => { throw new Error("denied") }, setItem: () => { throw new Error("quota") } }
  expect(readCollapsed(throwing, "u1")).toEqual({})
  expect(() => writeCollapsed(throwing, "u1", { kg_a: true }, ["kg_a"])).not.toThrow()
})
