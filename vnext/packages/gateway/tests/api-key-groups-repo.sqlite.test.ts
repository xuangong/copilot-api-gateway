import { beforeEach, expect, test } from "bun:test"
import { setupTestPlatform } from "./_setup-platform.ts"
import type { ApiKeyGroupId, UserId } from "../src/repo/branded-ids.ts"
import type { ApiKeyGroup } from "../src/repo/types.ts"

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
