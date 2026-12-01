import type { SelectBindingOk } from "./select-binding.ts"

/**
 * In-request failover across the candidates that serve one model, adapted from
 * reference copilot-gateway 11c4f3c25 (#741).
 *
 * An attempt that fails before any output reached the client — an upstream HTTP
 * rejection that another account may not share, or a dial failure the upstream
 * never saw a byte of — moves on to the next eligible candidate instead of
 * answering the client with that one account's failure. A started stream never
 * switches. On exhaustion the failure carrying the earliest Retry-After answers,
 * or the last failure when none carried a usable hint.
 *
 * Rejections that every candidate would share (400, 413, 422: the request
 * itself) and ambiguous transport errors (the upstream may already have run
 * and billed the request) do not fail over.
 */

interface SelectionLike { readonly kind: string }
interface FailoverArgs<S> { readonly selectBinding?: (args: never) => Promise<S> }
/** Only the failure shapes are inspected; any other result is a success. */
interface FailureView {
  readonly type?: unknown
  readonly status?: unknown
  readonly headers?: unknown
  readonly error?: unknown
  readonly reason?: unknown
  readonly retryAfterSeconds?: unknown
}

const FAILOVER_STATUSES = new Set([401, 402, 403, 404, 408, 429])

/** A dial failure: the upstream observed none of the request (see ProxyDialError). */
function isDialFailure(error: unknown, depth = 0): boolean {
  if (!error || typeof error !== "object" || depth > 4) return false
  if ((error as { name?: unknown }).name === "ProxyDialError") return true
  if (error instanceof AggregateError && error.errors.length > 0) return error.errors.every(inner => isDialFailure(inner, depth + 1))
  return isDialFailure((error as { cause?: unknown }).cause, depth + 1)
}

export function isFailoverEligible(result: object): boolean {
  const view = result as FailureView
  if (view.type === "upstream-error" && typeof view.status === "number") return FAILOVER_STATUSES.has(view.status) || view.status >= 500
  if (view.type === "internal-error") return view.reason === undefined && isDialFailure(view.error)
  return false
}

// https://www.rfc-editor.org/rfc/rfc9110.html#section-10.2.3
export function retryTime(result: object, now = Date.now()): number | null {
  const view = result as FailureView
  if (view.type === "internal-error" && typeof view.retryAfterSeconds === "number") return now + view.retryAfterSeconds * 1000
  const value = view.headers instanceof Headers ? view.headers.get("retry-after")?.trim() : undefined
  if (!value) return null
  if (/^\d+(?:\.\d+)?$/.test(value)) {
    const time = now + Number(value) * 1000
    return Number.isFinite(time) ? time : null
  }
  const date = Date.parse(value)
  return Number.isNaN(date) ? null : Math.max(now, date)
}

export async function generateWithCandidateFailover<A extends FailoverArgs<S>, S extends SelectionLike, R extends object>(
  args: A,
  defaultSelect: NonNullable<A["selectBinding"]>,
  generate: (args: A) => Promise<R>,
  signal?: AbortSignal,
): Promise<R> {
  const select = (args.selectBinding ?? defaultSelect) as (args: unknown) => Promise<S>
  let current: S | undefined
  const tried = new Set<string>()
  let held: { result: R; time: number } | undefined
  for (;;) {
    const fixed = current
    const selectBinding = fixed !== undefined ? async () => fixed : async (selectArgs: unknown) => (current = await select(selectArgs))
    const result = await generate({ ...args, selectBinding } as A)
    const chosen = current as (S & Partial<SelectBindingOk>) | undefined
    if (chosen?.kind !== "ok" || !chosen.binding || !chosen.next || signal?.aborted || !isFailoverEligible(result)) {
      return held && isFailoverEligible(result) && (retryTime(result) ?? Infinity) >= held.time ? held.result : result
    }
    tried.add(chosen.binding.upstream)
    const time = retryTime(result)
    if (time !== null && (!held || time < held.time)) held = { result, time }
    let next = await chosen.next()
    while (next && tried.has(next.binding.upstream)) next = await next.next?.()
    if (!next) return held?.result ?? result
    console.warn(`[routing] ${chosen.bareModel ?? "model"} failed on ${chosen.binding.upstream} (${String((result as FailureView).status ?? (result as FailureView).type)}); failing over to ${next.binding.upstream}`)
    current = next as unknown as S
  }
}
