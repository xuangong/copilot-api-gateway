import { bunSocketDial } from "../../../../../../apps/platform-bun/src/bun-socket-dial.ts"
import { afterEach, expect, test } from "bun:test"
import { __resetPlatformForTests, initSocketDial, initBackground } from "@vibe-core/platform"
import { setupTestPlatform } from "../../../_setup-platform.ts"
import { serveChatCompletions } from "../../../../src/data-plane/chat-flow/chat-completions/serve.ts"
import { envelopeRootToolSchema, unwrapToolArguments } from "../../../../src/data-plane/chat-flow/messages/interceptors/with-root-tool-schema-enveloped.ts"

const cleanup: Array<() => void> = []
afterEach(() => { for (const close of cleanup.splice(0)) close(); __resetPlatformForTests() })

// An MCP tool built from a zod union: its root is a combinator Anthropic rejects.
const union = { anyOf: [{ type: "object", properties: { id: { type: "integer" } }, required: ["id"] }, { $ref: "#/$defs/byName" }], $defs: { byName: { type: "object", properties: { name: { type: "string" } } } } }

test("envelope relocates local references and unwraps only enveloped arguments", () => {
  expect(envelopeRootToolSchema(union)).toEqual({
    type: "object", required: ["arguments"], additionalProperties: false,
    properties: { arguments: { ...union, anyOf: [union.anyOf[0], { $ref: "#/properties/arguments/$defs/byName" }] } },
  })
  expect(envelopeRootToolSchema({ anyOf: [{ $dynamicRef: "#x" }] })).toBeUndefined()
  expect(unwrapToolArguments('{"arguments":{"id":1}}')).toBe('{"id":1}')
  expect(unwrapToolArguments('{"id":1}')).toBe('{"id":1}')
})

test("a Chat client's root-union tool reaches Claude enveloped and comes back unwrapped", async () => {
  const { db, repo } = setupTestPlatform()
  initSocketDial(bunSocketDial)
  initBackground({ waitUntil: () => {} })
  cleanup.push(() => db.close())
  db.run("INSERT INTO api_keys (id, name, key, owner_id, created_at) VALUES ('key', 'test', 'fixture-key', 'owner', 'now')")
  const sent: Record<string, unknown>[] = []
  const sse = (events: unknown[]) => new Response(events.map(e => `event: ${(e as { type: string }).type}\ndata: ${JSON.stringify(e)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } })
  const upstream = Bun.serve({ port: 0, hostname: "127.0.0.1", async fetch(request) {
    sent.push(await request.json() as Record<string, unknown>)
    const message = { id: "msg", type: "message", role: "assistant", model: "model", content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } }
    return sse([
      { type: "message_start", message },
      { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "toolu_1", name: "lookup", input: {} } },
      { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '{"argum' } },
      { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: 'ents":{"id":7}}' } },
      { type: "content_block_stop", index: 0 },
      { type: "message_delta", delta: { stop_reason: "tool_use", stop_sequence: null }, usage: { output_tokens: 1 } },
      { type: "message_stop" },
    ])
  } })
  cleanup.unshift(() => { upstream.stop(true) })
  await repo.upstreams.save({ id: "up", provider: "custom", ownerId: "owner", name: "claude", enabled: true, sortOrder: 0,
    config: { name: "claude", baseUrl: upstream.url.toString().replace(/\/$/, ""), authStyle: "none", endpoints: ["messages"], models: ["model"] }, state: {},
    flagOverrides: {}, disabledPublicModelIds: [], proxyFallbackList: [], createdAt: "now", updatedAt: "now" })
  const auth = { userId: "owner", apiKeyId: "key" }
  const tools = [{ type: "function", function: { name: "lookup", parameters: union } }]
  const first = await serveChatCompletions({ raw: { model: "model", tools, messages: [{ role: "user", content: "find 7" }] }, auth, obsCtx: {}, signal: new AbortController().signal })
  expect(first.status).toBe(200)
  const body = await first.json() as { choices: Array<{ message: { tool_calls: Array<{ id: string; function: { name: string; arguments: string } }> } }> }
  const call = body.choices[0]!.message.tool_calls[0]!
  expect(JSON.parse(call.function.arguments)).toEqual({ id: 7 })
  expect((sent[0]!.tools as Array<{ input_schema: unknown }>)[0]!.input_schema).toEqual(envelopeRootToolSchema(union))

  // Replay: the client's unwrapped call is enveloped again for Claude.
  await serveChatCompletions({ raw: { model: "model", tools, messages: [
    { role: "user", content: "find 7" },
    { role: "assistant", content: null, tool_calls: [{ id: call.id, type: "function", function: { name: "lookup", arguments: call.function.arguments } }] },
    { role: "tool", tool_call_id: call.id, content: "found" },
  ] }, auth, obsCtx: {}, signal: new AbortController().signal }).then(response => response.text())
  const replayed = JSON.stringify(sent[1]!.messages)
  expect(replayed).toContain('"input":{"arguments":{"id":7}}')
})
