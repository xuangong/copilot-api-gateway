import { expect, test } from "bun:test"
import type { StoredUpstreamRecord } from "@vibe-core/upstream-repo"
import type { ProviderRequest } from "@vibe-llm/provider-llm"
import { LokiProvider } from "../provider"
import { normalizeLokiModels } from "../models"
import type { LokiState } from "../state"

// Loki answers 400 with this body while its content safety service is down
// (docs/loki-safety-check-2026-11-14.md). It is transient, so the gateway
// hands clients a status they retry on their own.
const SAFETY_MESSAGE = "Required content safety checks are currently unavailable."
const SAFETY_UNAVAILABLE = { error: { type: "content_filter_error", message: SAFETY_MESSAGE } }

function provider(respond: () => Response) {
  const state: LokiState = { version: 1, profileId: "loki-df-v1", generation: "generation", revision: 1,
    syncSecretHash: "hash", assistantStatus: "authorized", account: { homeAccountId: "home", tenantId: "11111111-1111-4111-8111-111111111111" },
    credential: { accessToken: "test-private-token", tokenType: "Bearer", expiresAt: Date.now() + 3_600_000,
      account: { homeAccountId: "home", tenantId: "11111111-1111-4111-8111-111111111111" } } }
  const row: StoredUpstreamRecord<LokiState> = { id: "up_loki", rowIncarnation: "incarnation", ownerId: "owner", provider: "loki",
    name: "Loki", enabled: true, sortOrder: 0, config: { profileId: "loki-df-v1" }, state,
    catalogGeneration: 0, credentialGeneration: 0, flagOverrides: {}, disabledPublicModelIds: [], proxyFallbackList: [], createdAt: "", updatedAt: "" }
  const loki = new LokiProvider(row, async () => row, async () => respond())
  loki.setModelCatalog(normalizeLokiModels({ data: [
    { id: "claude-opus-5.5", supported_endpoints: ["/v1/messages"], capabilities: { limits: { max_context_window_tokens: 1_000 } } },
    { id: "gpt-6-sol", supported_endpoints: ["/responses", "/chat/completions"], capabilities: { limits: { max_context_window_tokens: 1_000 } } },
  ] }))
  return loki
}

const request = (endpoint: ProviderRequest["endpoint"], chars = 100): ProviderRequest => ({
  endpoint, headers: new Headers(), sourceApi: endpoint === "messages" ? "anthropic" : "openai",
  payload: endpoint === "messages"
    ? { model: "claude-opus-5.5", max_tokens: 64, messages: [{ role: "user", content: "a".repeat(chars) }] }
    : endpoint === "responses"
      ? { model: "gpt-6-sol", input: "a".repeat(chars) }
      : { model: "gpt-6-sol", messages: [{ role: "user", content: "a".repeat(chars) }] },
})

const read = async (response: { status: number; headers: Headers; body: ReadableStream<Uint8Array> | null }) =>
  ({ status: response.status, headers: response.headers, text: await new Response(response.body).text() })

test("Messages: Loki's safety-check outage becomes a 529 overloaded_error that Claude Code retries", async () => {
  const result = await read(await provider(() => Response.json(SAFETY_UNAVAILABLE, { status: 400,
    headers: { "x-should-retry": "false", "x-request-id": "req_1" } })).fetch(request("messages")))
  expect(result.status).toBe(529)
  expect(JSON.parse(result.text)).toEqual({ type: "error", error: { type: "overloaded_error", message: SAFETY_MESSAGE } })
  expect(result.headers.get("content-type")).toBe("application/json")
  expect(result.headers.get("x-should-retry")).toBe("true")
  expect(result.headers.get("x-request-id")).toBe("req_1")
})

test("Messages: the outage is mapped even for a request near the context window", async () => {
  // A large request would otherwise be considered for the overflow relabel; the outage takes precedence.
  const result = await read(await provider(() => Response.json(SAFETY_UNAVAILABLE, { status: 400 })).fetch(request("messages", 100_000)))
  expect(result.status).toBe(529)
  expect(JSON.parse(result.text).error.type).toBe("overloaded_error")
})

test("Responses and Chat Completions: the outage becomes a 503 server_error", async () => {
  for (const endpoint of ["responses", "chat_completions"] as const) {
    const result = await read(await provider(() => Response.json(SAFETY_UNAVAILABLE, { status: 400 })).fetch(request(endpoint)))
    expect(result.status).toBe(503)
    expect(JSON.parse(result.text)).toEqual({ error: { type: "server_error", code: null, message: SAFETY_MESSAGE } })
    expect(result.headers.get("x-should-retry")).toBe("true")
  }
})

test("an upstream error code is kept on the remapped OpenAI-shaped body", async () => {
  const body = { error: { ...SAFETY_UNAVAILABLE.error, code: "content_safety_unavailable" } }
  const result = await read(await provider(() => Response.json(body, { status: 400 })).fetch(request("responses")))
  expect(result.status).toBe(503)
  expect(JSON.parse(result.text).error.code).toBe("content_safety_unavailable")
})

test("other 400s, including other content_filter_error messages, pass through byte for byte", async () => {
  const cases: Array<[() => Response, ProviderRequest]> = []
  for (const endpoint of ["messages", "responses", "chat_completions"] as const) {
    cases.push(
      [() => new Response(JSON.stringify({ error: { type: "content_filter_error", message: "Your prompt was blocked by content filtering." } }), { status: 400 }), request(endpoint)],
      [() => new Response(JSON.stringify({ error: { type: "content_filter_error", message: `${SAFETY_MESSAGE} ` } }), { status: 400 }), request(endpoint)],
      [() => new Response(JSON.stringify({ error: { type: "invalid_request_error", message: SAFETY_MESSAGE } }), { status: 400 }), request(endpoint)],
      [() => new Response(JSON.stringify(SAFETY_UNAVAILABLE), { status: 422 }), request(endpoint)],
      [() => new Response(JSON.stringify(SAFETY_UNAVAILABLE), { status: 500 }), request(endpoint)],
      [() => new Response(`not json: ${SAFETY_MESSAGE}`, { status: 400 }), request(endpoint)],
      [() => new Response(JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: "messages: field required" } }), { status: 400 }), request(endpoint)],
    )
  }
  for (const [response, req] of cases) {
    const expected = await response().clone().text()
    const expectedStatus = response().status
    const result = await read(await provider(response).fetch(req))
    expect({ status: result.status, text: result.text }).toEqual({ status: expectedStatus, text: expected })
    expect(result.headers.get("x-should-retry")).toBeNull()
  }
})

test("an oversized 400 body is relayed unread", async () => {
  const body = JSON.stringify(SAFETY_UNAVAILABLE)
  const result = await read(await provider(() => new Response(body, { status: 400, headers: { "content-length": "70000" } })).fetch(request("messages")))
  expect(result).toMatchObject({ status: 400, text: body })
})

test("an unmatched 400 on Responses and Chat Completions keeps its status text and headers", async () => {
  for (const endpoint of ["responses", "chat_completions"] as const) {
    const body = JSON.stringify({ error: { type: "invalid_request_error", message: "Unsupported parameter." } })
    const result = await provider(() => new Response(body, { status: 400, statusText: "Bad Request",
      headers: { "content-type": "application/json; charset=utf-8", "x-request-id": "req_2" } })).fetch(request(endpoint))
    expect(result.status).toBe(400)
    expect(result.headers.get("content-type")).toBe("application/json; charset=utf-8")
    expect(result.headers.get("x-request-id")).toBe("req_2")
    expect(await new Response(result.body).text()).toBe(body)
  }
})

test("a remapped response drops the upstream body's length and encoding headers", async () => {
  const result = await read(await provider(() => new Response(JSON.stringify(SAFETY_UNAVAILABLE), { status: 400,
    headers: { "content-type": "text/plain", "content-encoding": "gzip", "content-length": "88" } })).fetch(request("messages")))
  expect(result.status).toBe(529)
  expect(result.headers.get("content-encoding")).toBeNull()
  expect(result.headers.get("content-length")).toBeNull()
  expect(result.headers.get("content-type")).toBe("application/json")
})
