/**
 * Per-public-model pricing catalog used by the Copilot provider. `match` targets
 * the public model id that survives Claude variant merging (e.g.
 * `claude-opus-4-7`, `gpt-5.4`). `pricingForCopilotModelKey` strips raw-id
 * variant suffixes (`-high`, `-xhigh`, `-1m`, `-1m-internal`, trailing date)
 * using the same rules as `copilotPublicModelId` in variants.ts so it can be
 * fed the modelKey persisted in `usage.model_key`. Values are USD per million
 * tokens, aligned with sst/models.dev `Cost`.
 *
 * `tiers[0]` is the default tier and is the only tier billing reads. Later
 * tiers are the long-context bands GitHub publishes; they are recorded for
 * reference but are not yet billed (see the design spec).
 *
 * The entry list is order-sensitive: the first matcher that hits wins, so a
 * specific id must precede any prefix regex that would also match it.
 *
 * Source of truth for Copilot pricing updates: COPILOT_PRICING_SOURCE below.
 */

import { copilotPublicModelId } from "./variants"
import type { ModelPricing } from "@vibe-llm/protocols/common"

// verifiedOn dates the last full catalog audit. Individually verified additions
// carry their own source date below; historical/internal prices stay lookup-only.
export const COPILOT_PRICING_SOURCE = {
  url: "https://docs.github.com/en/copilot/reference/copilot-billing/models-and-pricing",
  verifiedOn: "2026-11-18",
} as const

export interface PricingTier {
  /** Tier name as printed in the docs, e.g. "Default", "Long context". */
  readonly label: string
  /** Input-token count above which this tier applies. Absent on the default tier. */
  readonly contextThreshold?: number
  readonly pricing: ModelPricing
}

export interface CopilotModelPricing {
  /**
   * Model name exactly as printed in the audited docs, e.g. "GPT-5.5".
   * Absent on historical and internal lookup-only fallbacks.
   */
  readonly displayName?: string
  /** Matcher against the public model id. */
  readonly match: string | RegExp
  readonly tiers: readonly PricingTier[]
}

const only = (pricing: ModelPricing): readonly PricingTier[] => [{ label: "Default", pricing }]

const OPUS_4X_5: ModelPricing = { input: 5, input_cache_read: 0.5, input_cache_write: 6.25, output: 25 }
const SONNET_4X: ModelPricing = { input: 3, input_cache_read: 0.3, input_cache_write: 3.75, output: 15 }
const GEMINI_FLASH_PROMO: ModelPricing = { input: 0.75, input_cache_read: 0.075, output: 3.75 }
const SOL: readonly PricingTier[] = [
  { label: "Default", pricing: { input: 4, input_cache_read: 0.4, input_cache_write: 5, output: 20 } },
  {
    label: "Long context",
    contextThreshold: 272_000,
    pricing: { input: 8, input_cache_read: 0.8, input_cache_write: 10, output: 30 },
  },
]
const GROK_4X: readonly PricingTier[] = [
  { label: "Default", pricing: { input: 2, input_cache_read: 0.5, output: 6 } },
  {
    label: "Long context",
    contextThreshold: 200_000,
    pricing: { input: 4, input_cache_read: 1, output: 12 },
  },
]

/** Exported for tests only: invariants must cover billing-only entries too. */
export const COPILOT_MODEL_PRICING: readonly CopilotModelPricing[] = [
  // ── Anthropic ────────────────────────────────────────────────────────────
  // Claude ids may appear in either dot form (`claude-opus-4.7`, Copilot raw)
  // or dash form (`claude-opus-4-7`, Anthropic public id), so the matchers
  // accept `[.-]`. Historical lookup-only rows share pricing constants.
  { match: /^claude-opus-4[.-]5$/, tiers: only(OPUS_4X_5) },
  { match: /^claude-opus-4[.-]6$/, tiers: only(OPUS_4X_5) },
  { displayName: "Claude Opus 4.7", match: /^claude-opus-4[.-]7$/, tiers: only(OPUS_4X_5) },
  { displayName: "Claude Opus 4.8", match: /^claude-opus-4[.-]8$/, tiers: only(OPUS_4X_5) },
  { displayName: "Claude Opus 4.8 (fast mode) (preview)", match: "claude-opus-4.8-fast", tiers: only({ input: 10, input_cache_read: 1, input_cache_write: 12.5, output: 50 }) },
  { displayName: "Claude Opus 5", match: "claude-opus-5", tiers: only(OPUS_4X_5) },
  { displayName: "Claude Opus 5.5", match: /^claude-opus-5[.-]5$/, tiers: only({ input: 4, input_cache_read: 0.2, input_cache_write: 5, output: 20 }) },
  { displayName: "Claude Sonnet 4", match: /^claude-sonnet-4$/, tiers: only(SONNET_4X) },
  { match: /^claude-sonnet-4[.-]5$/, tiers: only(SONNET_4X) },
  { displayName: "Claude Sonnet 4.6", match: /^claude-sonnet-4[.-]6$/, tiers: only(SONNET_4X) },
  {
    displayName: "Claude Sonnet 5",
    match: "claude-sonnet-5",
    tiers: only({ input: 2, input_cache_read: 0.2, input_cache_write: 2.5, output: 10 }),
  },
  // Verified against COPILOT_PRICING_SOURCE on 2026-10-20. Cache reads cost
  // half as much as Sonnet 5; do not reuse that model's pricing vector.
  {
    displayName: "Claude Sonnet 5.5",
    match: /^claude-sonnet-5[.-]5$/,
    tiers: only({ input: 2, input_cache_read: 0.1, input_cache_write: 2.5, output: 10 }),
  },
  {
    displayName: "Claude Fable 5",
    match: "claude-fable-5",
    tiers: only({ input: 10, input_cache_read: 1, input_cache_write: 12.5, output: 50 }),
  },
  // Verified against COPILOT_PRICING_SOURCE on 2026-11-18. The upstream id is
  // inferred from the Claude naming above and has not been seen in /models.
  {
    displayName: "Claude Fable 5.2",
    match: /^claude-fable-5[.-]2$/,
    tiers: only({ input: 8, input_cache_read: 0.2, input_cache_write: 10, output: 40 }),
  },
  { displayName: "Claude Fable 5.1", match: /^claude-fable-5[.-]1$/, tiers: only({ input: 10, input_cache_read: 0.25, input_cache_write: 12.5, output: 50 }) },
  {
    displayName: "Claude Haiku 4.5",
    match: /^claude-haiku-4[.-]5$/,
    tiers: only({ input: 1, input_cache_read: 0.1, input_cache_write: 1.25, output: 5 }),
  },
  // Verified against COPILOT_PRICING_SOURCE on 2026-10-20. Unlike the other
  // Claude rows it has a Long context band, starting at 100K rather than the
  // 200K/272K used elsewhere. GitHub lists no Haiku 5.
  {
    displayName: "Claude Haiku 5.5",
    match: /^claude-haiku-5[.-]5$/,
    tiers: [
      { label: "Default", pricing: { input: 0.1, input_cache_read: 0.01, input_cache_write: 0.125, output: 0.5 } },
      { label: "Long context", contextThreshold: 100_000, pricing: { input: 0.5, input_cache_read: 0.05, input_cache_write: 0.625, output: 2.5 } },
    ],
  },

  // ── OpenAI ───────────────────────────────────────────────────────────────
  // Verified against COPILOT_PRICING_SOURCE on 2026-10-09. Cache reads cost
  // half as much as GPT-6 Sol; do not reuse that model's pricing vector.
  {
    displayName: "GPT-6.1 Sol",
    match: "gpt-6.1-sol",
    tiers: [
      { label: "Default", pricing: { input: 2, input_cache_read: 0.1, input_cache_write: 2.5, output: 10 } },
      { label: "Long context", contextThreshold: 272_000, pricing: { input: 4, input_cache_read: 0.2, input_cache_write: 5, output: 15 } },
    ],
  },
  // Verified against COPILOT_PRICING_SOURCE on 2026-11-18. Currently priced the
  // same as GPT-6.1 Sol; kept as its own entry so either can change alone.
  {
    displayName: "GPT-6.2 Sol",
    match: "gpt-6.2-sol",
    tiers: [
      { label: "Default", pricing: { input: 2, input_cache_read: 0.1, input_cache_write: 2.5, output: 10 } },
      { label: "Long context", contextThreshold: 272_000, pricing: { input: 4, input_cache_read: 0.2, input_cache_write: 5, output: 15 } },
    ],
  },
  // Verified against COPILOT_PRICING_SOURCE on 2026-11-18.
  {
    displayName: "GPT-6.2 Astra",
    match: "gpt-6.2-astra",
    tiers: [
      { label: "Default", pricing: { input: 8, input_cache_read: 0.4, input_cache_write: 10, output: 40 } },
      { label: "Long context", contextThreshold: 272_000, pricing: { input: 16, input_cache_read: 0.8, input_cache_write: 20, output: 60 } },
    ],
  },
  // Verified against COPILOT_PRICING_SOURCE on 2026-12-14, and matches the
  // token_prices in the live /models catalog. Currently priced the same as
  // GPT-6.2 Astra; kept as its own entry so either can change alone.
  {
    displayName: "GPT-6.3 Astra",
    match: "gpt-6.3-astra",
    tiers: [
      { label: "Default", pricing: { input: 8, input_cache_read: 0.4, input_cache_write: 10, output: 40 } },
      { label: "Long context", contextThreshold: 272_000, pricing: { input: 16, input_cache_read: 0.8, input_cache_write: 20, output: 60 } },
    ],
  },
  // Verified against COPILOT_PRICING_SOURCE on 2026-11-06.
  {
    displayName: "GPT-6.1 Terra",
    match: "gpt-6.1-terra",
    tiers: [
      { label: "Default", pricing: { input: 1, input_cache_read: 0.05, input_cache_write: 1.25, output: 5 } },
      { label: "Long context", contextThreshold: 272_000, pricing: { input: 2, input_cache_read: 0.1, input_cache_write: 2.5, output: 7.5 } },
    ],
  },
  // Verified against COPILOT_PRICING_SOURCE on 2026-11-06. An image model has
  // no text output rate. The $2 cached image input has no billing metric, so
  // only the text cache-read rate is recorded.
  {
    displayName: "GPT Image 2.5 Flare",
    match: "gpt-image-2.5-flare",
    tiers: only({ input: 5, input_cache_read: 1.25, input_image: 8, output_image: 30 }),
  },
  {
    displayName: "GPT-6 Astra",
    match: "gpt-6-astra",
    tiers: [
      { label: "Default", pricing: { input: 10, input_cache_read: 1, input_cache_write: 12.5, output: 50 } },
      { label: "Long context", contextThreshold: 272_000, pricing: { input: 20, input_cache_read: 2, input_cache_write: 25, output: 75 } },
    ],
  },
  {
    displayName: "GPT-6 Sol",
    match: "gpt-6-sol",
    tiers: [
      { label: "Default", pricing: { input: 2, input_cache_read: 0.2, input_cache_write: 2.5, output: 10 } },
      { label: "Long context", contextThreshold: 272_000, pricing: { input: 4, input_cache_read: 0.4, input_cache_write: 5, output: 15 } },
    ],
  },
  {
    displayName: "GPT-6 Luna",
    match: "gpt-6-luna",
    tiers: [
      { label: "Default", pricing: { input: 0.1, input_cache_read: 0.01, input_cache_write: 0.125, output: 0.5 } },
      { label: "Long context", contextThreshold: 272_000, pricing: { input: 0.2, input_cache_read: 0.02, input_cache_write: 0.25, output: 0.75 } },
    ],
  },
  {
    displayName: "GPT-5.6 Sol",
    match: "gpt-5.6-sol",
    tiers: SOL,
  },
  // Rates are written out rather than derived from SOL: fast tiers have no
  // fixed ratio to their base model (GitHub lists Opus 4.8 fast at 2x plain
  // Opus 4.8, but Opus 4.6/4.7 fast at 6x), so any multiplier would be a
  // coincidence dressed up as a rule — do not "simplify" this back into
  // `SOL.map(x => x * 2)`.
  //
  // This internal rate was confirmed against a separate catalog row on 2026-09-01
  // (in 400 / out 2000 / cache read 40 / cache write 500, in hundredths of a
  // cent per million). The Long context band is *not* in that table — the
  // catalog prints one 1M context column and no band split — so those four
  // figures remain unverified. They are unbilled today (`tiers[0]` is the only
  // tier billing reads) but would need checking before that changes.
  {
    match: "gpt-5.6-sol-fast",
    tiers: [
      { label: "Default", pricing: { input: 4, input_cache_read: 0.4, input_cache_write: 5, output: 20 } },
      {
        label: "Long context",
        contextThreshold: 272_000,
        pricing: { input: 8, input_cache_read: 0.8, input_cache_write: 10, output: 30 },
      },
    ],
  },
  {
    displayName: "GPT-5.6 Terra",
    match: "gpt-5.6-terra",
    tiers: [
      { label: "Default", pricing: { input: 2, input_cache_read: 0.2, input_cache_write: 2.5, output: 12 } },
      {
        label: "Long context",
        contextThreshold: 272_000,
        pricing: { input: 4, input_cache_read: 0.4, input_cache_write: 5, output: 18 },
      },
    ],
  },
  {
    displayName: "GPT-5.6 Luna",
    match: "gpt-5.6-luna",
    tiers: [
      { label: "Default", pricing: { input: 0.2, input_cache_read: 0.02, input_cache_write: 0.25, output: 1.2 } },
      {
        label: "Long context",
        contextThreshold: 200_000,
        pricing: { input: 0.4, input_cache_read: 0.04, input_cache_write: 0.5, output: 1.8 },
      },
    ],
  },
  {
    displayName: "GPT-5.5",
    match: "gpt-5.5",
    tiers: [
      { label: "Default", pricing: { input: 5, input_cache_read: 0.5, output: 30 } },
      {
        label: "Long context",
        contextThreshold: 272_000,
        pricing: { input: 10, input_cache_read: 1, output: 45 },
      },
    ],
  },
  {
    displayName: "GPT-5.4",
    match: "gpt-5.4",
    tiers: [
      { label: "Default", pricing: { input: 2.5, input_cache_read: 0.25, output: 15 } },
      {
        label: "Long context",
        contextThreshold: 272_000,
        pricing: { input: 5, input_cache_read: 0.5, output: 22.5 },
      },
    ],
  },
  {
    displayName: "GPT-5.4 mini",
    match: "gpt-5.4-mini",
    tiers: only({ input: 0.75, input_cache_read: 0.075, output: 4.5 }),
  },
  {
    displayName: "GPT-5.4 nano",
    match: "gpt-5.4-nano",
    tiers: only({ input: 0.2, input_cache_read: 0.02, output: 1.25 }),
  },
  // The page lists only GPT-5.3-Codex; the matcher also covers the 5.2 ids it
  // no longer lists, so this stays one entry (D2).
  {
    displayName: "GPT-5.3-Codex",
    match: /^gpt-5[.][23](-codex)?$/,
    tiers: only({ input: 1.75, input_cache_read: 0.175, output: 14 }),
  },
  // Billing-only from here in the OpenAI block.
  { match: "gpt-5.1-codex-mini", tiers: only({ input: 0.25, input_cache_read: 0.025, output: 2 }) },
  { match: /^gpt-5[.]1/, tiers: only({ input: 1.25, input_cache_read: 0.125, output: 10 }) },
  {
    displayName: "GPT-5 mini",
    match: "gpt-5-mini",
    tiers: only({ input: 0.25, input_cache_read: 0.025, output: 2 }),
  },
  { match: /^gpt-4[.]1/, tiers: only({ input: 2, input_cache_read: 0.5, output: 8 }) },
  { match: "gpt-41-copilot", tiers: only({ input: 2, input_cache_read: 0.5, output: 8 }) },
  { match: /^gpt-4o(-[0-9]{4}-[0-9]{2}-[0-9]{2})?$/, tiers: only({ input: 2.5, input_cache_read: 1.25, output: 10 }) },
  { match: "gpt-4-o-preview", tiers: only({ input: 2.5, input_cache_read: 1.25, output: 10 }) },
  { match: /^gpt-4o-mini/, tiers: only({ input: 0.15, input_cache_read: 0.075, output: 0.6 }) },
  { match: /^gpt-4(-0613)?$/, tiers: only({ input: 30, output: 60 }) },
  { match: "gpt-4-0125-preview", tiers: only({ input: 10, output: 30 }) },
  { match: "gpt-3.5-turbo", tiers: only({ input: 0.5, output: 1.5 }) },
  { match: "gpt-3.5-turbo-0613", tiers: only({ input: 1.5, output: 2 }) },

  // ── Google ───────────────────────────────────────────────────────────────
  { match: "gemini-2.5-pro", tiers: only({ input: 1.25, input_cache_read: 0.125, output: 10 }) },
  { match: "gemini-3-flash-preview", tiers: only({ input: 0.5, input_cache_read: 0.05, output: 3 }) },
  {
    match: "gemini-3.1-pro-preview",
    tiers: [
      { label: "Default", pricing: { input: 2, input_cache_read: 0.2, output: 12 } },
      {
        label: "Long context",
        contextThreshold: 200_000,
        pricing: { input: 4, input_cache_read: 0.4, output: 18 },
      },
    ],
  },
  {
    displayName: "Gemini 3.5 Flash",
    match: "gemini-3.5-flash",
    tiers: only({ input: 1.5, input_cache_read: 0.15, output: 9 }),
  },
  // Flash promotion rows expire 2026-12-31; the
  // standard rate is undisclosed, so they need re-checking after that date.
  {
    displayName: "Gemini 3.6 Flash",
    match: "gemini-3.6-flash",
    tiers: only(GEMINI_FLASH_PROMO),
  },
  {
    displayName: "Gemini 3.7 Flash",
    match: "gemini-3.7-flash",
    tiers: only(GEMINI_FLASH_PROMO),
  },
  { displayName: "Gemini 3.8 Flash", match: "gemini-3.8-flash", tiers: only(GEMINI_FLASH_PROMO) },
  // Standard rates verified against COPILOT_PRICING_SOURCE on 2026-12-03, after
  // the promotion ended 2026-12-01. Upstream ids are inferred from the Gemini
  // naming above and have not been seen in /models.
  {
    displayName: "Gemini 4 Argon",
    match: "gemini-4-argon",
    tiers: only({ input: 4, input_cache_read: 0.2, output: 20 }),
  },
  {
    displayName: "Gemini 4 Carbon",
    match: "gemini-4-carbon",
    tiers: only({ input: 4, input_cache_read: 0.2, output: 20 }),
  },
  // Verified against COPILOT_PRICING_SOURCE on 2026-11-18. Upstream id inferred
  // from the Gemini naming above; not yet seen in /models.
  {
    displayName: "Gemini 4 Hydrogen",
    match: "gemini-4-hydrogen",
    tiers: only({ input: 1.5, input_cache_read: 0.075, output: 7.5 }),
  },
  // Verified against COPILOT_PRICING_SOURCE on 2026-12-03. Upstream id inferred
  // from the Gemini naming above; not yet seen in /models.
  {
    displayName: "Gemini 4 Neon",
    match: "gemini-4-neon",
    tiers: only({ input: 3, input_cache_read: 0.15, output: 15 }),
  },

  // ── xAI ──────────────────────────────────────────────────────────────────
  { match: /^grok-code-fast/, tiers: only({ input: 0.2, output: 1.5 }) },
  { displayName: "Grok 4.5", match: "grok-4.5", tiers: GROK_4X },
  { displayName: "Grok 4.6", match: "grok-4.6", tiers: GROK_4X },
  { displayName: "Grok 4.7", match: "grok-4.7", tiers: GROK_4X },

  // ── Microsoft ────────────────────────────────────────────────────────────
  {
    displayName: "MAI-Code-1.1-Flash",
    match: "mai-code-1.1-flash",
    tiers: only({ input: 0.2, input_cache_read: 0.02, output: 1.2 }),
  },
  {
    match: "mai-code-1-flash",
    tiers: only({ input: 0.75, input_cache_read: 0.075, output: 4.5 }),
  },

  // ── Moonshot AI ──────────────────────────────────────────────────────────
  {
    displayName: "Kimi K2.7 Code",
    match: "kimi-k2.7-code",
    tiers: only({ input: 0.95, input_cache_read: 0.19, output: 4 }),
  },
  {
    displayName: "Kimi K3",
    match: "kimi-k3",
    tiers: only({ input: 3, input_cache_read: 0.3, output: 15 }),
  },

  // ── Fine-tuned (GitHub) ──────────────────────────────────────────────────
  {
    match: "raptor-mini",
    tiers: only({ input: 0.25, input_cache_read: 0.025, output: 2 }),
  },

  // ── Billing-only: not listed on the docs page ────────────────────────────
  { match: "goldeneye", tiers: only({ input: 1.25, input_cache_read: 0.125, output: 10 }) },
  { match: "minimax-m2.5", tiers: only({ input: 0.3, output: 1.2 }) },
  // Listed on the docs page as "MAI Code 2" and "MAI Code 2 Flash"
  // (verified 2026-11-18). Both are at a promotional rate until 2027-05-17;
  // standard rates afterwards: mai-code-2 1 / 0.05 / 5, mai-code-2-flash
  // 0.1 / 0.01 / 0.5 (input / cache read / output). Neither lists a cache-write
  // rate, so no write column is recorded.
  { displayName: "MAI Code 2", match: "mai-code-2", tiers: only({ input: 0.5, input_cache_read: 0.025, output: 2.5 }) },
  { displayName: "MAI Code 2 Flash", match: "mai-code-2-flash", tiers: only({ input: 0.05, input_cache_read: 0.005, output: 0.25 }) },
  { match: /^text-embedding-3-small/, tiers: only({ input: 0.02, output: 0 }) },
  { match: "text-embedding-ada-002", tiers: only({ input: 0.1, output: 0 }) },

  // ── Deliberately unpriced ────────────────────────────────────────────────
  // These appear in a live /models response (or in stored usage) but GitHub
  // publishes no rate for them, so they are left to match nothing and cost 0
  // rather than be assigned a guess:
  //   trajectory-compaction  — Fireworks; present on all six tenants
  //   deepseek-v4-flash      — seen in usage 2026-08-18, since delisted
  //   deepseek-v4-pro        — ditto
  //   gpt-61-sol             — unknown alias of unclear target; not priced
  // Their tokens still accumulate in `usage`; only the cost column is blank.
]

const ISO_DATE_SUFFIX = /-\d{4}-\d{2}-\d{2}$/

const matchPricing = (publicName: string): ModelPricing | null => {
  for (const entry of COPILOT_MODEL_PRICING) {
    const hit =
      typeof entry.match === "string" ? publicName === entry.match : entry.match.test(publicName)
    if (hit) return entry.tiers[0]?.pricing ?? null
  }
  const dateless = publicName.replace(ISO_DATE_SUFFIX, "")
  if (dateless !== publicName) return matchPricing(dateless)
  return null
}

export const pricingForCopilotPublicModelId = (publicName: string): ModelPricing | null =>
  matchPricing(publicName)

export const pricingForCopilotModelKey = (modelKey: string): ModelPricing | null =>
  matchPricing(copilotPublicModelId(modelKey))
