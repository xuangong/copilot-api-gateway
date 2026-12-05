import { beforeEach, expect, test } from "bun:test"
import { setupTestPlatform } from "./_setup-platform.ts"
import type { ApiKeyGroupId, ApiKeyId, UserId } from "../src/repo/branded-ids.ts"
import type { ApiKeyGroup } from "../src/repo/types.ts"
import { createApiKey } from "../src/control-plane/lib/api-keys.ts"

let repo: ReturnType<typeof setupTestPlatform>["repo"]
let db: ReturnType<typeof setupTestPlatform>["db"]
beforeEach(() => { ({ repo, db } = setupTestPlatform()) })

const ALICE = "u_alice" as UserId
const BOB = "u_bob" as UserId

async function group(userId: UserId, name: string): Promise<ApiKeyGroup> {
  const created = await repo.apiKeyGroups.create(userId, name)
  if (created === "name_taken") throw new Error(`fixture name taken: ${name}`)
  return created
}

test("create appends after the user's last group and lists in saved order", async () => {
  const a = await group(ALICE, "Work")
  const b = await group(ALICE, "Personal")
  await group(BOB, "Bob's")
  expect(a.id).toMatch(/^kg_[0-9a-f]{32}$/)
  expect([a.sortOrder, b.sortOrder]).toEqual([0, 1])
  expect((await repo.apiKeyGroups.listByUser(ALICE)).map(g => g.name)).toEqual(["Work", "Personal"])
  expect((await repo.apiKeyGroups.listByUser(BOB)).map(g => g.sortOrder)).toEqual([0])
})

test("names clash per user without regard to case", async () => {
  await group(ALICE, "Work")
  expect(await repo.apiKeyGroups.create(ALICE, "WORK")).toBe("name_taken")
  expect(await repo.apiKeyGroups.create(BOB, "work")).not.toBe("name_taken")
})

test("rename checks owner and name clash, and may change the case of its own name", async () => {
  const work = await group(ALICE, "Work")
  const home = await group(ALICE, "Home")
  expect(await repo.apiKeyGroups.rename(ALICE, home.id, "work")).toBe("name_taken")
  expect(await repo.apiKeyGroups.rename(BOB, work.id, "Stolen")).toBe("not_found")
  expect(await repo.apiKeyGroups.rename(ALICE, "kg_00000000000000000000000000000000" as ApiKeyGroupId, "X")).toBe("not_found")
  const renamed = await repo.apiKeyGroups.rename(ALICE, work.id, "WORK")
  expect(renamed).toMatchObject({ id: work.id, name: "WORK", sortOrder: 0 })
  expect(db.query("SELECT name FROM api_key_groups WHERE id = ?").get(work.id)).toEqual({ name: "WORK" })
})

const count = (sql: string, ...binds: string[]) => (db.query(sql).get(...binds) as { n: number }).n
const members = (userId: UserId) => repo.apiKeyGroups.listMembers(userId)

test("setMembership moves a key between the user's own groups and null removes it", async () => {
  const key = await createApiKey("k", ALICE)
  const work = await group(ALICE, "Work")
  const home = await group(ALICE, "Home")
  expect(await repo.apiKeyGroups.setMembership(ALICE, key.id, work.id)).toBe(true)
  expect(await repo.apiKeyGroups.setMembership(ALICE, key.id, home.id)).toBe(true)
  expect(await members(ALICE)).toEqual([{ keyId: key.id, groupId: home.id }])
  expect(await repo.apiKeyGroups.setMembership(ALICE, key.id, null)).toBe(true)
  expect(await members(ALICE)).toEqual([])
})

test("setMembership refuses another user's group", async () => {
  const key = await createApiKey("k", ALICE)
  const bobs = await group(BOB, "Bob's")
  expect(await repo.apiKeyGroups.setMembership(ALICE, key.id, bobs.id)).toBe(false)
  expect(await members(ALICE)).toEqual([])
  expect(await members(BOB)).toEqual([])
})

test("the same key sits in different groups for different users", async () => {
  const key = await createApiKey("k", ALICE)
  const mine = await group(ALICE, "Mine")
  const theirs = await group(BOB, "Theirs")
  await repo.apiKeyGroups.setMembership(ALICE, key.id, mine.id)
  await repo.apiKeyGroups.setMembership(BOB, key.id, theirs.id)
  expect(await members(ALICE)).toEqual([{ keyId: key.id, groupId: mine.id }])
  expect(await members(BOB)).toEqual([{ keyId: key.id, groupId: theirs.id }])
})

test("delete refuses a group that holds a visible key and leaves it intact", async () => {
  const key = await createApiKey("k", ALICE)
  const work = await group(ALICE, "Work")
  await repo.apiKeyGroups.setMembership(ALICE, key.id, work.id)
  expect(await repo.apiKeyGroups.delete(ALICE, work.id, new Set([key.id]))).toBe("not_empty")
  expect(await repo.apiKeyGroups.delete(ALICE, work.id, "all")).toBe("not_empty")
  expect((await repo.apiKeyGroups.listByUser(ALICE)).map(g => g.id)).toEqual([work.id])
  expect(await members(ALICE)).toEqual([{ keyId: key.id, groupId: work.id }])
})

test("delete removes an empty group, and with it rows of keys the user can no longer see", async () => {
  const shared = await createApiKey("shared", BOB)
  const empty = await group(ALICE, "Empty")
  const leftover = await group(ALICE, "Leftover")
  await repo.apiKeyGroups.setMembership(ALICE, shared.id, leftover.id)
  expect(await repo.apiKeyGroups.delete(ALICE, empty.id, new Set())).toBe("deleted")
  // Alice was unassigned from `shared`: it is no longer in her visible set.
  expect(await repo.apiKeyGroups.delete(ALICE, leftover.id, new Set<ApiKeyId>())).toBe("deleted")
  expect(await repo.apiKeyGroups.listByUser(ALICE)).toEqual([])
  expect(count("SELECT COUNT(*) AS n FROM api_key_group_members")).toBe(0)
})

test("delete answers not_found for a missing or foreign group", async () => {
  const bobs = await group(BOB, "Bob's")
  expect(await repo.apiKeyGroups.delete(ALICE, bobs.id, "all")).toBe("not_found")
  expect(await repo.apiKeyGroups.delete(ALICE, "kg_00000000000000000000000000000000" as ApiKeyGroupId, "all")).toBe("not_found")
  expect((await repo.apiKeyGroups.listByUser(BOB)).map(g => g.id)).toEqual([bobs.id])
})

test("triggers: deleting a key drops its memberships for every user", async () => {
  const key = await createApiKey("k", ALICE)
  await repo.apiKeyGroups.setMembership(ALICE, key.id, (await group(ALICE, "A")).id)
  await repo.apiKeyGroups.setMembership(BOB, key.id, (await group(BOB, "B")).id)
  await repo.apiKeys.delete(key.id)
  expect(count("SELECT COUNT(*) AS n FROM api_key_group_members WHERE key_id = ?", key.id)).toBe(0)
  expect(await repo.apiKeyGroups.listByUser(ALICE)).toHaveLength(1)
})

test("triggers: deleting a user drops their groups and memberships only", async () => {
  await repo.users.create({ id: ALICE, name: "Alice", createdAt: "2026-12-04T00:00:00.000Z", disabled: false })
  const key = await createApiKey("k", BOB)
  await repo.apiKeyGroups.setMembership(ALICE, key.id, (await group(ALICE, "A")).id)
  await repo.apiKeyGroups.setMembership(BOB, key.id, (await group(BOB, "B")).id)
  await repo.users.delete(ALICE)
  expect(await repo.apiKeyGroups.listByUser(ALICE)).toEqual([])
  expect(await members(ALICE)).toEqual([])
  expect(await members(BOB)).toHaveLength(1)
})

test("triggers: a group deleted directly takes its membership rows with it", async () => {
  const key = await createApiKey("k", ALICE)
  const work = await group(ALICE, "Work")
  await repo.apiKeyGroups.setMembership(ALICE, key.id, work.id)
  db.query("DELETE FROM api_key_groups WHERE id = ?").run(work.id)
  expect(await members(ALICE)).toEqual([])
})

test("reorder renumbers the user's groups in the given order and never touches another user's", async () => {
  const a = await group(ALICE, "A")
  const b = await group(ALICE, "B")
  const c = await group(ALICE, "C")
  const bobs = await group(BOB, "Bob's")
  await repo.apiKeyGroups.reorder(ALICE, [c.id, a.id, b.id])
  expect((await repo.apiKeyGroups.listByUser(ALICE)).map(g => [g.name, g.sortOrder])).toEqual([["C", 0], ["A", 1], ["B", 2]])
  await repo.apiKeyGroups.reorder(ALICE, [a.id, bobs.id])
  expect((await repo.apiKeyGroups.listByUser(BOB)).map(g => g.sortOrder)).toEqual([0])
  expect((await group(ALICE, "D")).sortOrder).toBe(3)
})

test("delete with \"all\" ignores membership rows of keys that no longer exist", async () => {
  const g = await group(ALICE, "Ghosts")
  await repo.apiKeyGroups.setMembership(ALICE, "missing" as ApiKeyId, g.id)
  expect(await repo.apiKeyGroups.delete(ALICE, g.id, "all")).toBe("deleted")
})
