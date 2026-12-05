import { Hono, type Context, type MiddlewareHandler } from "hono"
import { z } from "zod"
import type { Env } from "../../app.ts"
import { getRepo } from "../../repo/index.ts"
import type { ApiKeyGroupId, ApiKeyId, UserId } from "../../repo/branded-ids.ts"
import type { ApiKeyGroup } from "../../repo/types.ts"
import type { FullAuthCtx } from "../../shared/credential-auth.ts"

interface Viewer { userId: UserId; isAdmin: boolean }
type Vars = { auth: FullAuthCtx | undefined; viewer: Viewer }
type RouterEnv = { Bindings: Env; Variables: Vars }

export const API_KEY_GROUP_NAME_MAX = 64
const NO_STORE = { "cache-control": "no-store" }
const fail = (status: 400 | 403 | 404 | 409, code: string) =>
  new Response(JSON.stringify({ error: { code } }), { status, headers: { "content-type": "application/json", ...NO_STORE } })
const notFound = () => fail(404, "not_found")

const groupId = z.string().regex(/^kg_[0-9a-f]{32}$/).transform(value => value as ApiKeyGroupId)
const keyId = z.string().min(1).max(200).transform(value => value as ApiKeyId)
const nameBody = z.object({ name: z.string().max(1024) })
const orderBody = z.object({ ids: z.array(z.string()).max(1000) })
const memberBody = z.object({ group_id: z.string().nullable() })

/** Trimmed and 1–64 characters long (counted in code points), or null. */
export function cleanGroupName(raw: string): string | null {
  const name = raw.trim()
  const length = [...name].length
  return length >= 1 && length <= API_KEY_GROUP_NAME_MAX ? name : null
}

const toDto = (group: ApiKeyGroup) => ({ id: group.id, name: group.name, sort_order: group.sortOrder })
const readJson = (c: Context<RouterEnv>): Promise<unknown> => c.req.json().catch(() => null)

/** The keys `GET /api/keys` lists for this viewer: every key for an admin, owned and assigned ones for a user. */
async function visibleKeys(viewer: Viewer): Promise<ReadonlySet<ApiKeyId> | "all"> {
  return viewer.isAdmin ? "all" : new Set(await getRepo().apiKeys.listAccessibleIds(viewer.userId))
}

async function canSeeKey(viewer: Viewer, id: ApiKeyId): Promise<boolean> {
  if (viewer.isAdmin) return (await getRepo().apiKeys.getById(id)) !== null
  return (await getRepo().apiKeys.listAccessibleIds(viewer.userId)).includes(id)
}

/** Grouping belongs to a person: a signed-in admin or user. API-key-only sessions have no userId and get 403. */
const requireUser: MiddlewareHandler<RouterEnv> = async (c, next) => {
  const auth = c.get("auth")
  if (!auth?.userId || auth.apiKeyId || auth.authKind === "apiKey" || !(auth.isAdmin === true || auth.isUser === true)) return fail(403, "user_required")
  c.set("viewer", { userId: auth.userId, isAdmin: auth.isAdmin === true })
  await next()
}

/** `/api/key-groups`: each signed-in user's own grouping of the keys they can see. */
export const apiKeyGroupsRouter = new Hono<RouterEnv>()
apiKeyGroupsRouter.use("*", requireUser)

apiKeyGroupsRouter.get("/", async (c) => {
  const viewer = c.get("viewer")
  const repo = getRepo()
  const [groups, members, visible] = await Promise.all([
    repo.apiKeyGroups.listByUser(viewer.userId), repo.apiKeyGroups.listMembers(viewer.userId), visibleKeys(viewer),
  ])
  // Rows of keys the user was unassigned from stay in the table; they only drop out of the answer.
  const memberships: Record<string, string> = {}
  for (const member of members) if (visible === "all" || visible.has(member.keyId)) memberships[member.keyId] = member.groupId
  return c.json({ groups: groups.map(toDto), memberships }, 200, NO_STORE)
})

apiKeyGroupsRouter.post("/", async (c) => {
  const parsed = nameBody.safeParse(await readJson(c))
  if (!parsed.success) return fail(400, "invalid_body")
  const name = cleanGroupName(parsed.data.name)
  if (name === null) return fail(400, "invalid_name")
  const created = await getRepo().apiKeyGroups.create(c.get("viewer").userId, name)
  if (created === "name_taken") return fail(409, "name_taken")
  return c.json({ group: toDto(created) }, 201, NO_STORE)
})

apiKeyGroupsRouter.patch("/:id", async (c) => {
  const id = groupId.safeParse(c.req.param("id"))
  if (!id.success) return notFound()
  const parsed = nameBody.safeParse(await readJson(c))
  if (!parsed.success) return fail(400, "invalid_body")
  const name = cleanGroupName(parsed.data.name)
  if (name === null) return fail(400, "invalid_name")
  const result = await getRepo().apiKeyGroups.rename(c.get("viewer").userId, id.data, name)
  if (result === "not_found") return notFound()
  if (result === "name_taken") return fail(409, "name_taken")
  return c.json({ group: toDto(result) }, 200, NO_STORE)
})

apiKeyGroupsRouter.delete("/:id", async (c) => {
  const id = groupId.safeParse(c.req.param("id"))
  if (!id.success) return notFound()
  const viewer = c.get("viewer")
  const result = await getRepo().apiKeyGroups.delete(viewer.userId, id.data, await visibleKeys(viewer))
  if (result === "not_found") return notFound()
  if (result === "not_empty") return fail(409, "group_not_empty")
  return c.body(null, 204, NO_STORE)
})

apiKeyGroupsRouter.put("/order", async (c) => {
  const parsed = orderBody.safeParse(await readJson(c))
  if (!parsed.success) return fail(400, "invalid_body")
  const userId = c.get("viewer").userId
  const own = (await getRepo().apiKeyGroups.listByUser(userId)).map(group => group.id)
  const ordered = parsed.data.ids.flatMap(raw => own.filter(id => id === raw))
  if (parsed.data.ids.length !== own.length || ordered.length !== own.length || new Set(ordered).size !== own.length) return fail(400, "invalid_order")
  await getRepo().apiKeyGroups.reorder(userId, ordered)
  return c.body(null, 204, NO_STORE)
})

apiKeyGroupsRouter.put("/members/:keyId", async (c) => {
  const key = keyId.safeParse(c.req.param("keyId"))
  if (!key.success) return notFound()
  const parsed = memberBody.safeParse(await readJson(c))
  if (!parsed.success) return fail(400, "invalid_body")
  const viewer = c.get("viewer")
  // Grouping needs only sight of the key, not the right to manage it.
  if (!(await canSeeKey(viewer, key.data))) return notFound()
  let target: ApiKeyGroupId | null = null
  if (parsed.data.group_id !== null) {
    const id = groupId.safeParse(parsed.data.group_id)
    if (!id.success) return notFound()
    target = id.data
  }
  if (!(await getRepo().apiKeyGroups.setMembership(viewer.userId, key.data, target))) return notFound()
  return c.body(null, 204, NO_STORE)
})
