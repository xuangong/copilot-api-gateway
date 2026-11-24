# Several Responses reasoning items on Chat Completions

Date: 2026-11-24. Trigger: the museum key got 502 `Multiple signed reasoning blocks cannot be represented by Chat.` on gpt-6-luna.

## Evidence

- On a Copilot Responses upstream, gpt-6-luna returns two signed `reasoning` items in about two of every three responses, with or without tools. The gateway's own origin carrier (`vnext-affinity:2:`) adds one more item on `/v1/responses`.
- `chat-completions-via-responses` rejected more than one signed item (C01, 2026-09-29) because Chat has a single `reasoning_opaque` slot. So these requests failed whenever the upstream happened to return two items.

## Survey

| Gateway | Several reasoning items in Chat |
|---|---|
| OpenRouter | A `reasoning_details` array with `reasoning.summary` / `reasoning.encrypted` entries (`id`, `format: "openai-responses-v1"`, sequential `index`). Clients pass them back unchanged. https://openrouter.ai/docs/guides/best-practices/reasoning-tokens#reasoning-details-api-shape |
| Reference copilot-gateway (Menci) | All of the turn's native state goes into one gateway-owned sidecar carried as `reasoning_details` (`packages/translate/src/protocols/openai-chat-completions/as-source/round-trip.ts`). It never rejects. |
| LiteLLM | By default only the last reasoning item before each message is kept. A keep-all mode carries every item in `reasoning_items`. (`litellm/completion_extras/litellm_responses_transformation/transformation.py`; read via an AI summary, not checked line by line against the source.) |

Nobody rejects. The two gateways that preserve full state use an array carrier.

## Decision (the user chose B: keep every item)

- **Exactly one item:** unchanged. It travels as `reasoning_text` + raw `reasoning_opaque`.
- **Several items:**
  - `reasoning_text` holds the joined summaries.
  - `reasoning_details` holds, per item and in order, a `reasoning.summary` entry (when its text is non-empty) and a `reasoning.encrypted` entry. Both share the item's id and use `format: "openai-responses-v1"` and a sequential `index`.
  - No `reasoning_opaque`.
- **Streaming:** `reasoning_text` is still emitted per item. The single carrier (`reasoning_opaque` or `reasoning_details`) is emitted once, at `response.completed` / `response.incomplete`, before the finish chunk.
- **Request side:** encrypted `reasoning_details` in a history message become the same number of reasoning items, in order, placed before the assistant message and its function calls. In that case they take precedence over `reasoning_text` / `reasoning_opaque`. Summary-only details leave the old path in charge.
- **Affinity:** no changes. Encrypted detail `data` was already stamped and unstamped per entry (48fe7e48).
- **Out of scope:** the Messages hub (`chat-completions-via-messages`) still rejects several signed thinking blocks. Interleaved thinking order matters there and needs its own design.

## Verification

- Unit tests:
  - `translate/tests/chat-completions-via-responses/reasoning-details.test.ts`.
  - The gateway round-trip test `gateway/tests/affinity/egress.test.ts` ("several Responses reasoning items survive the Chat affinity round trip"), which fails on the old translator with the production error.
- Live check through production `/v1/responses` with the museum key: the Copilot upstream accepted history with 2 real reasoning items carrying fresh `rs_` ids, followed by an assistant message, and answered 200. It also accepted 2 reasoning items followed by a function_call and its output.
