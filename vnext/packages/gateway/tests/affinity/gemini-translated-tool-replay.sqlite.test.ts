import { bunSocketDial } from "../../../../apps/platform-bun/src/bun-socket-dial.ts"
import { afterEach, expect, test } from "bun:test"
import { __resetPlatformForTests, initSocketDial, initBackground } from "@vibe-core/platform"
import { setupTestPlatform } from "../_setup-platform.ts"
import { serveGemini } from "../../src/data-plane/chat-flow/gemini/serve.ts"

// A Gemini client served by a chat_completions-only upstream (e.g. Copilot's
// gemini models). The signed thoughtSignature on a functionCall part is
// required state; it was issued through this very translation, so the replay
// must route back through it instead of demanding a native Gemini endpoint.

const cleanup: Array<() => void> = []
afterEach(() => { for (const close of cleanup.splice(0)) close(); __resetPlatformForTests() })
const opaque = "native-reasoning-opaque"

async function fixture(firstDelta: Record<string, unknown> | Array<Record<string, unknown>>) {
  const { db, repo } = setupTestPlatform()
  initSocketDial(bunSocketDial)
  initBackground({ waitUntil: () => {} })
  cleanup.push(() => db.close())
  db.run("INSERT INTO api_keys (id, name, key, owner_id, created_at) VALUES ('key', 'test', 'fixture-key', 'owner', 'now')")
  const sent: Record<string, unknown>[] = []
  const upstream = Bun.serve({ port: 0, hostname: "127.0.0.1", async fetch(request) {
    sent.push(await request.json() as Record<string, unknown>)
    const deltas = sent.length === 1 ? [firstDelta].flat() : [{ role: "assistant", content: "hello" }]
    const chunk = (choice: Record<string, unknown>, extra: Record<string, unknown> = {}) => `data: ${JSON.stringify({ id: "chat", object: "chat.completion.chunk", created: 0, model: "model", choices: [choice], ...extra })}\n\n`
    const finish = sent.length === 1 && deltas.some(delta => delta.tool_calls !== undefined) ? "tool_calls" : "stop"
    return new Response(deltas.map(delta => chunk({ index: 0, delta, finish_reason: null })).join("")
      + chunk({ index: 0, delta: {}, finish_reason: finish }, { usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } })
      + "data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } })
  } })
  cleanup.unshift(() => { upstream.stop(true) })
  await repo.upstreams.save({ id: "up", provider: "custom", ownerId: "owner", name: "test", enabled: true, sortOrder: 0,
    config: { name: "test", baseUrl: upstream.url.toString().replace(/\/$/, ""), authStyle: "none", endpoints: ["chat_completions"], models: ["model"] }, state: {},
    flagOverrides: {}, disabledPublicModelIds: [], proxyFallbackList: [], createdAt: "now", updatedAt: "now" })
  const gateway = Bun.serve({ port: 0, hostname: "127.0.0.1", async fetch(request) {
    const raw = await request.json()
    return serveGemini({ raw, auth: { userId: "owner", apiKeyId: "key" }, obsCtx: {}, signal: request.signal, model: "model", forceStream: true })
  } })
  cleanup.unshift(() => { gateway.stop(true) })
  return { sent, call: (body: Record<string, unknown>) => fetch(gateway.url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ...body, generationConfig: { thinkingConfig: { includeThoughts: true } } }) }) }
}

const toolCall = (index: number, id: string) => ({ index, id, type: "function", function: { name: "run_command", arguments: JSON.stringify({ CommandLine: "echo hello" }) } })

test("Gemini functionCall state issued via chat_completions translation replays through the same route", async () => {
  const f = await fixture({ role: "assistant", reasoning_opaque: opaque, tool_calls: [toolCall(0, "call_1")] })
  const user = { role: "user", parts: [{ text: "run echo hello" }] }
  const first = await f.call({ contents: [user] })
  expect(first.status).toBe(200)
  // Antigravity accumulates streamed parts into one model turn.
  const parts = (await first.text()).split("\n").filter(line => line.startsWith("data: "))
    .flatMap(line => (JSON.parse(line.slice(6)) as { candidates?: Array<{ content?: { parts?: Array<Record<string, unknown>> } }> }).candidates?.[0]?.content?.parts ?? [])
  const model = { role: "model", parts }
  const call = parts.find(part => part.functionCall !== undefined)
  expect(call?.thoughtSignature).toStartWith("vnextAffinityV1A")
  const second = await f.call({ contents: [user, model, { role: "model", parts: [{ functionResponse: { id: "call_1", name: "run_command", response: { output: "hello" } } }] }] })
  expect(second.status).toBe(200)
  await second.text()
  expect(f.sent).toHaveLength(2)
  expect(JSON.stringify(f.sent[1])).toContain(opaque)
  expect(JSON.stringify(f.sent[1])).not.toContain("vnextAffinityV")
})

test("a thought-bearing parallel tool turn replays as Antigravity rebuilds it", async () => {
  const f = await fixture({ role: "assistant", reasoning_text: "plan", reasoning_opaque: opaque, tool_calls: [toolCall(0, "call_1"), toolCall(1, "call_2")] })
  const user = { role: "user", parts: [{ text: "run echo hello twice" }] }
  const first = await f.call({ contents: [user] })
  expect(first.status).toBe(200)
  const parts = (await first.text()).split("\n").filter(line => line.startsWith("data: "))
    .flatMap(line => (JSON.parse(line.slice(6)) as { candidates?: Array<{ content?: { parts?: Array<Record<string, unknown>> } }> }).candidates?.[0]?.content?.parts ?? [])
  const calls = parts.filter(part => part.functionCall !== undefined)
  expect(calls).toHaveLength(2)
  expect(calls[0]?.thoughtSignature).toStartWith("vnextAffinityV1A")
  expect(calls[1]?.thoughtSignature).toBeUndefined()
  // Antigravity replays the calls (dropping thought text) and their results in model-role turns.
  const results = { role: "model", parts: ["call_1", "call_2"].map(id => ({ functionResponse: { id, name: "run_command", response: { output: "hello" } } })) }
  const second = await f.call({ contents: [user, { role: "model", parts: calls }, results] })
  expect(second.status).toBe(200)
  await second.text()
  expect(JSON.stringify(f.sent[1])).toContain(opaque)
  expect(JSON.stringify(f.sent[1])).not.toContain("vnextAffinityV")
})

// Antigravity folds a streamed turn into one thought Part and one text Part and
// concatenates every signature's bytes, in arrival order, onto the text Part.
function antigravityTurn(parts: Array<Record<string, unknown>>): Record<string, unknown> {
  const thought = parts.filter(part => part.thought === true).map(part => String(part.text)).join("")
  const text = parts.filter(part => part.thought !== true && typeof part.text === "string").map(part => String(part.text)).join("")
  const signatures = parts.flatMap(part => typeof part.thoughtSignature === "string" ? [Buffer.from(part.thoughtSignature, "base64")] : [])
  return { role: "model", parts: [
    ...(thought ? [{ text: thought, thought: true }] : []),
    { text, ...(signatures.length ? { thoughtSignature: Buffer.concat(signatures).toString("base64") } : {}) },
  ] }
}

test("a text turn whose signatures Antigravity merged onto its answer still replays", async () => {
  const f = await fixture([
    { role: "assistant", content: "first " },
    { content: "second " },
    { content: "third" },
    { reasoning_text: "plan", reasoning_opaque: opaque },
  ])
  const user = { role: "user", parts: [{ text: "explain" }] }
  const first = await f.call({ contents: [user] })
  expect(first.status).toBe(200)
  const parts = (await first.text()).split("\n").filter(line => line.startsWith("data: "))
    .flatMap(line => (JSON.parse(line.slice(6)) as { candidates?: Array<{ content?: { parts?: Array<Record<string, unknown>> } }> }).candidates?.[0]?.content?.parts ?? [])
  // The origin frame on the answer plus the late natural one on the thought.
  expect(parts.filter(part => typeof part.thoughtSignature === "string")).toHaveLength(2)
  const second = await f.call({ contents: [user, antigravityTurn(parts), { role: "user", parts: [{ text: "more" }] }] })
  expect(second.status).toBe(200)
  await second.text()
  expect(JSON.stringify(f.sent[1])).toContain(opaque)
  expect(JSON.stringify(f.sent[1])).not.toContain("vnextAffinityV")
})
