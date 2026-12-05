import { beforeEach, expect, test } from "bun:test"
import { Hono } from "hono"
import { setupTestPlatform } from "./_setup-platform.ts"
import type { ApiKeyGroupId, ApiKeyId, UserId } from "../src/repo/branded-ids.ts"
import type { FullAuthCtx } from "../src/shared/credential-auth.ts"
import { apiKeyGroupsRouter } from "../src/control-plane/api-key-groups/routes.ts"
import { controlPlane } from "../src/control-plane/routes.ts"
import { createApiKey } from "../src/control-plane/lib/api-keys.ts"

let repo: ReturnType<typeof setupTestPlatform>["repo"]
beforeEach(() => { ({ repo } = setupTestPlatform()) })

const ALICE = "u_alice" as UserId
const BOB = "u_bob" as UserId
const asUser = (userId: UserId): FullAuthCtx => ({ authKind: "session", isUser: true, userId })
const asAdmin = (userId: UserId): FullAuthCtx => ({ authKind: "session", isAdmin: true, userId })
const MISSING_GROUP = "kg_00000000000000000000000000000000"

function call(auth: FullAuthCtx, method: string, path: string, body?: unknown): Promise<Response> {
  const app = new Hono()
  app.use("*", (c, next) => { c.set("auth", auth); return next() })
  app.route("/api/key-groups", apiKeyGroupsRouter)
  const init: RequestInit = body === undefined ? { method } : { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) }
  return app.request(`/api/key-groups${path === "/" ? "" : path}`, init)
}

async function newGroup(auth: FullAuthCtx, name: string): Promise<string> {
  const res = await call(auth, "POST", "/", { name })
  expect(res.status).toBe(201)
  return ((await res.json()) as { group: { id: string } }).group.id
}

const errorCode = async (res: Response) => ((await res.json()) as { error: { code: string } }).error.code

test("every route answers 403 without a signed-in user", async () => {
  const anonymous: FullAuthCtx[] = [{}, { authKind: "apiKey", apiKeyId: "k1" as ApiKeyId }, { authKind: "session", isAdmin: true }]
  const routes: Array<[string, string, unknown?]> = [
    ["GET", "/"], ["POST", "/", { name: "x" }], ["PATCH", `/${MISSING_GROUP}`, { name: "x" }], ["DELETE", `/${MISSING_GROUP}`],
    ["PUT", "/order", { ids: [] }], ["PUT", "/members/k1", { group_id: null }],
  ]
  for (const auth of anonymous) {
    for (const [method, path, body] of routes) {
      const res = await call(auth, method, path, body)
      expect(`${method} ${path} ${res.status}`).toBe(`${method} ${path} 403`)
      expect(await errorCode(res)).toBe("user_required")
    }
  }
})

test("the control plane mounts the router at /api/key-groups", async () => {
  const res = await controlPlane.request("/api/key-groups")
  expect(res.status).toBe(403)
})

test("create, list and rename a group", async () => {
  const id = await newGroup(asUser(ALICE), "  Work  ")
  await newGroup(asUser(ALICE), "Home")
  const list = await call(asUser(ALICE), "GET", "/")
  expect(list.status).toBe(200)
  expect(list.headers.get("cache-control")).toBe("no-store")
  expect(await list.json()).toEqual({ groups: [{ id, name: "Work", sort_order: 0 }, { id: expect.any(String), name: "Home", sort_order: 1 }], memberships: {} })
  const renamed = await call(asUser(ALICE), "PATCH", `/${id}`, { name: "Office" })
  expect(renamed.status).toBe(200)
  expect(await renamed.json()).toEqual({ group: { id, name: "Office", sort_order: 0 } })
})

test("names: blank, too long and malformed bodies are 400; a clash is 409", async () => {
  const id = await newGroup(asUser(ALICE), "Work")
  await newGroup(asUser(ALICE), "Home")
  const cases: Array<[string, string, unknown, number, string]> = [
    ["POST", "/", { name: "   " }, 400, "invalid_name"],
    ["POST", "/", { name: "x".repeat(65) }, 400, "invalid_name"],
    ["POST", "/", { title: "x" }, 400, "invalid_body"],
    ["POST", "/", { name: "work" }, 409, "name_taken"],
    ["PATCH", `/${id}`, { name: "HOME" }, 409, "name_taken"],
    ["PATCH", `/${id}`, { name: "" }, 400, "invalid_name"],
  ]
  for (const [method, path, body, status, code] of cases) {
    const res = await call(asUser(ALICE), method, path, body)
    expect(`${method} ${JSON.stringify(body)} ${res.status} ${await errorCode(res)}`).toBe(`${method} ${JSON.stringify(body)} ${status} ${code}`)
  }
  expect((await call(asUser(ALICE), "POST", "/", { name: "x".repeat(64) })).status).toBe(201)
})

test("users never see or rename each other's groups", async () => {
  const alices = await newGroup(asUser(ALICE), "Work")
  expect(await (await call(asUser(BOB), "GET", "/")).json()).toEqual({ groups: [], memberships: {} })
  const res = await call(asUser(BOB), "PATCH", `/${alices}`, { name: "Mine now" })
  expect(res.status).toBe(404)
  expect((await call(asUser(BOB), "PATCH", "/not-an-id", { name: "x" })).status).toBe(404)
  expect((await repo.apiKeyGroups.listByUser(ALICE)).map(g => g.name)).toEqual(["Work"])
})

test("an admin groups with their own groups, separate from users'", async () => {
  await newGroup(asUser(ALICE), "Work")
  expect(await (await call(asAdmin("u_admin" as UserId), "GET", "/")).json()).toEqual({ groups: [], memberships: {} })
})

test("DELETE on a group that still holds a key is 409 group_not_empty and changes nothing", async () => {
  const key = await createApiKey("k", ALICE)
  const id = await newGroup(asUser(ALICE), "Work")
  await repo.apiKeyGroups.setMembership(ALICE, key.id, id as ApiKeyGroupId)
  const res = await call(asUser(ALICE), "DELETE", `/${id}`)
  expect(res.status).toBe(409)
  expect(await errorCode(res)).toBe("group_not_empty")
  expect(await (await call(asUser(ALICE), "GET", "/")).json()).toEqual({ groups: [{ id, name: "Work", sort_order: 0 }], memberships: { [key.id]: id } })
})

test("DELETE removes an empty group; a foreign or unknown one is 404", async () => {
  const id = await newGroup(asUser(ALICE), "Work")
  expect((await call(asUser(BOB), "DELETE", `/${id}`)).status).toBe(404)
  expect((await call(asUser(ALICE), "DELETE", `/${MISSING_GROUP}`)).status).toBe(404)
  const res = await call(asUser(ALICE), "DELETE", `/${id}`)
  expect(res.status).toBe(204)
  expect(await repo.apiKeyGroups.listByUser(ALICE)).toEqual([])
})

test("an admin cannot delete a group holding any existing key", async () => {
  const admin = "u_admin" as UserId
  const key = await createApiKey("k", ALICE)
  const id = await newGroup(asAdmin(admin), "Ops")
  await repo.apiKeyGroups.setMembership(admin, key.id, id as ApiKeyGroupId)
  expect((await call(asAdmin(admin), "DELETE", `/${id}`)).status).toBe(409)
})

test("PUT /order takes exactly the user's group ids", async () => {
  const a = await newGroup(asUser(ALICE), "A")
  const b = await newGroup(asUser(ALICE), "B")
  const bobs = await newGroup(asUser(BOB), "Bob's")
  for (const ids of [[a], [a, a], [a, bobs], [a, b, bobs], [a, "nope"]]) {
    const res = await call(asUser(ALICE), "PUT", "/order", { ids })
    expect(`${JSON.stringify(ids)} ${res.status}`).toBe(`${JSON.stringify(ids)} 400`)
    expect(await errorCode(res)).toBe("invalid_order")
  }
  expect((await call(asUser(ALICE), "PUT", "/order", { ids: "a" })).status).toBe(400)
  const res = await call(asUser(ALICE), "PUT", "/order", { ids: [b, a] })
  expect(res.status).toBe(204)
  expect(((await (await call(asUser(ALICE), "GET", "/")).json()) as { groups: { name: string }[] }).groups.map(g => g.name)).toEqual(["B", "A"])
})
