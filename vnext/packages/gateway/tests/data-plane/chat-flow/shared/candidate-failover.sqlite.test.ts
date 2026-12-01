import { bunSocketDial } from "../../../../../../apps/platform-bun/src/bun-socket-dial.ts"
import { afterEach, expect, test } from "bun:test"
import { __resetPlatformForTests, initSocketDial, initBackground } from "@vibe-core/platform"
import { setupTestPlatform } from "../../../_setup-platform.ts"
import { serveChatCompletions } from "../../../../src/data-plane/chat-flow/chat-completions/serve.ts"
import { serveMessages } from "../../../../src/data-plane/chat-flow/messages/serve.ts"

const cleanup: Array<() => void> = []
afterEach(() => { for (const close of cleanup.splice(0)) close(); __resetPlatformForTests() })

type Reply = { status: number; headers?: Record<string, string> }
async function fixture(replies: Record<string, Reply>) {
  const { db, repo } = setupTestPlatform()
  initSocketDial(bunSocketDial)
  initBackground({ waitUntil: () => {} })
  cleanup.push(() => db.close())
  db.run("INSERT INTO api_keys (id, name, key, owner_id, created_at) VALUES ('key', 'test', 'fixture-key', 'owner', 'now')")
  const hits: string[] = []
  let order = 0
  for (const [id, reply] of Object.entries(replies)) {
    const server = Bun.serve({ port: 0, hostname: "127.0.0.1", async fetch(request) {
      await request.text()
      hits.push(id)
      if (reply.status !== 200) return Response.json({ error: { type: "rate_limit_error", message: `${id} unavailable` } }, { status: reply.status, headers: reply.headers })
      return Response.json({ id: "chat", object: "chat.completion", created: 0, model: "model",
        choices: [{ index: 0, message: { role: "assistant", content: `served by ${id}` }, finish_reason: "stop" }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } })
    } })
    cleanup.unshift(() => { server.stop(true) })
    await repo.upstreams.save({ id, provider: "custom", ownerId: "owner", name: id, enabled: true, sortOrder: order++,
      config: { name: id, baseUrl: server.url.toString().replace(/\/$/, ""), authStyle: "none", endpoints: ["chat_completions"], models: ["model"] }, state: {},
      flagOverrides: {}, disabledPublicModelIds: [], proxyFallbackList: [], createdAt: "now", updatedAt: "now" })
  }
  const auth = { userId: "owner", apiKeyId: "key" }
  return {
    hits,
    chat: async () => serveChatCompletions({ raw: { model: "model", messages: [{ role: "user", content: "hi" }] }, auth, obsCtx: {}, signal: new AbortController().signal }),
    messages: async () => serveMessages({ raw: { model: "model", max_tokens: 16, messages: [{ role: "user", content: "hi" }] }, auth, obsCtx: {}, signal: new AbortController().signal }),
  }
}

test("a rate-limited account fails over to the next upstream serving the model", async () => {
  const f = await fixture({ up_a: { status: 429, headers: { "retry-after": "30" } }, up_b: { status: 200 } })
  const response = await f.chat()
  expect(response.status).toBe(200)
  expect(JSON.stringify(await response.json())).toContain("served by up_b")
  expect(f.hits).toEqual(["up_a", "up_b"])
})

test("translated requests fail over too", async () => {
  const f = await fixture({ up_a: { status: 503 }, up_b: { status: 200 } })
  const response = await f.messages()
  expect(response.status).toBe(200)
  expect(JSON.stringify(await response.json())).toContain("served by up_b")
  expect(f.hits).toEqual(["up_a", "up_b"])
})

test("when every account is limited, the earliest Retry-After answers", async () => {
  const f = await fixture({ up_a: { status: 429, headers: { "retry-after": "120" } }, up_b: { status: 429, headers: { "retry-after": "7" } } })
  const response = await f.chat()
  expect(response.status).toBe(429)
  expect(response.headers.get("retry-after")).toBe("7")
  expect(f.hits).toEqual(["up_a", "up_b"])
})

test("a rejection of the request itself is not retried elsewhere", async () => {
  const f = await fixture({ up_a: { status: 400 }, up_b: { status: 200 } })
  const response = await f.chat()
  expect(response.status).toBe(400)
  expect(f.hits).toEqual(["up_a"])
})
