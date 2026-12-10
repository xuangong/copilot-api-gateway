# Loki "content safety checks unavailable" becomes a retryable error

## Problem

Loki sometimes answers HTTP 400 with

```json
{"error":{"type":"content_filter_error","message":"Required content safety checks are currently unavailable."}}
```

The failure comes and goes. On 2026-11-14 every prompt over 10,000 characters
failed (`docs/loki-safety-check-2026-11-14.md`). On 2026-12-06 a
10,500-character request succeeded. The gateway forwards the 400 as is.
Claude Code treats a 400 as final and stops the turn. For this user, Loki is
the only upstream for `claude-opus-5.5`, so there is nothing to fail over to.

## Decision

`packages/provider-loki/src/rejections.ts` gets
`lokiSafetyCheckUnavailable(response, endpoint)`. `LokiProvider.fetch` applies
it on all three inference endpoints before the existing Messages relabel.

A response matches only when all of these hold:
- the status is 400;
- the body is JSON within the size bound;
- `error.type === "content_filter_error"`;
- `error.message` is exactly `Required content safety checks are currently unavailable.`.

| Endpoint | Status | Body |
|---|---|---|
| `messages` | 529 | `{"type":"error","error":{"type":"overloaded_error","message":<original>}}` |
| `responses`, `chat_completions` | 503 | `{"error":{"type":"server_error","code":<original code or null>,"message":<original>}}` |

Why these statuses:
- **529 `overloaded_error`:** this is Anthropic's documented "temporarily
  overloaded" error. Claude Code and the Anthropic SDK retry it with backoff.
- **503:** OpenAI SDKs and Codex retry any 5xx. The upstream protection
  classifier counts 5xx as `upstream`, which is not a risky class, so the
  remapped error can no longer push Loki towards an automatic pause. A 400
  counts as `rejected`, which is risky.

Header changes:
- `content-length` and `content-encoding` are dropped, because the body
  changes.
- `content-type` is set to JSON.
- `x-should-retry: true` is set, so an upstream `false` cannot suppress the
  SDK retry.

Every other response keeps its original bytes. That covers other 400s, other
`content_filter_error` messages, and the existing DLP and overflow relabels.

## Tests (written first)

In `packages/provider-loki/src/__tests__/safety-check-unavailable.test.ts`. The existing `context-rejection.test.ts` stays unchanged:
- Messages: the exact error becomes 529 `overloaded_error` with the original
  message and `x-should-retry: true`.
- Responses and Chat Completions: the exact error becomes 503 `server_error`.
- Pass-through byte for byte:
  - a `content_filter_error` with a different message;
  - the same message under another type;
  - the same body with status 422 or 500;
  - a non-JSON 400.
- The existing DLP and overflow tests stay unchanged and keep passing.

## Release

Run the `bun run ci:local` gate from a clean worktree. Then merge to `vNext`,
push, and deploy Docker, the lab and Cloudflare following the deploy memory.
