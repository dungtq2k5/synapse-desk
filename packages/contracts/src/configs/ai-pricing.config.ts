/**
 * @file What AI costs, and what happens when a tenant runs out of it.
 *
 * Three things live here because all three are needed by more than one service
 * and one of them will shortly be needed by a service written in a different
 * language:
 *
 *   - the PRICING table, which turns tokens into money
 *   - the QUOTA KEY format, which `rag-service` will also build (in Python)
 *   - the per-SURFACE policy at the cap, which is a product decision rather
 *     than something each caller should improvise
 */

import type { AiModel } from './ai-models.config';

/**
 * Cost per million tokens, in micros (millionths of a currency unit).
 *
 * Micros rather than floats: money in floating point accumulates error over
 * millions of rows, and a metering ledger is exactly where that compounds. Per
 * MILLION tokens rather than per token because the per-token figures are
 * fractions too small to express as integers.
 *
 * **A model missing from this table is a STARTUP error, not a silent zero.**
 * An unpriced model meters as free, which is precisely the hole the table
 * exists to close — and it would close it invisibly, reporting a tenant well
 * under budget while they spent freely. `assertPricingTableCovers` is what
 * turns that into a boot failure.
 */
export type ModelPricing = {
  /** Micros per 1,000,000 input tokens. */
  promptMicrosPerMillion: number;
  /** Micros per 1,000,000 output tokens. Zero for an embedding model. */
  completionMicrosPerMillion: number;
};

export const MODEL_PRICING: Record<AiModel, ModelPricing> = {
  // Generation — the QUALITY tier. Priced at the rate from 2026-12-01
  // ($4 / $20), not the launch rate ($2 / $10), so it never under-counts.
  // Output includes thinking tokens, which Google bills as output.
  'gemini-4-argon': {
    promptMicrosPerMillion: 4_000_000,
    completionMicrosPerMillion: 20_000_000,
  },
  // Embedding. No completion side at all, which is why the column is 0 rather
  // than absent: `completionTokens` is always 0 for EMBEDDING, so any non-zero
  // rate here would be unreachable and misleading.
  'gemini-embedding-2': {
    promptMicrosPerMillion: 200_000,
    completionMicrosPerMillion: 0,
  },
  // Injection Layer B's decision model: input only, since a decision model
  // produces no text ($0.10 per million input tokens, Gemini's price page).
  'gemini-decision-1': {
    promptMicrosPerMillion: 100_000,
    completionMicrosPerMillion: 0,
  },
  // The FAST tier's generation model AND the cheap tier used for greeting
  // classification, reformulation and injection detection. One model, two
  // roles, one price — see `GENERATION_MODEL_BY_TIER` for why that is a
  // pricing decision rather than a merge.
  'gemini-3.5-flash-lite': {
    promptMicrosPerMillion: 300_000,
    completionMicrosPerMillion: 2_500_000,
  },

  // Local models, priced by the electricity they burn:
  //
  //   micros per 1M tokens = watts / 1000 × (1,000,000 / tokens per second)
  //                          / 3600 × LOCAL_ENERGY_PRICE_MICROS_PER_KWH
  //
  // Measured 2026-11-12 with Ollama 0.40.13 at num_ctx 8192; tokens per
  // second from Ollama's own `prompt_eval_*` / `eval_*`. Each row is the
  // HIGHEST of its runs, so a model never prices below what it can cost:
  //
  //   GPU (RX 6600, Vulkan), watts measured from `power1_average`:
  //     7B     prompt 579.7 tok/s at 96.8 W    completion 43.9 tok/s at 98.2 W
  //     3B     prompt 840.6 tok/s at 73.7 W    completion 86.8 tok/s at 94.8 W
  //     nomic         6,897 tok/s at 52.4 W
  //   CPU (i5-12400F): `LOCAL_MODEL_CPU` below, its rated watts and each
  //   model's tokens per second on it.
  //
  // So every row is the CPU's. That also keeps the 7B (QUALITY) above the 3B
  // (FAST), the order `ai-tier.spec.ts` holds every provider to.
  'qwen2.5:7b-instruct-q4_K_M': {
    promptMicrosPerMillion: 47_978,
    completionMicrosPerMillion: 386_377,
  },
  'qwen2.5:3b-instruct-q4_K_M': {
    promptMicrosPerMillion: 22_464,
    completionMicrosPerMillion: 171_470,
  },
  'nomic-embed-text:v1.5': {
    promptMicrosPerMillion: 1_870,
    completionMicrosPerMillion: 0,
  },
};

/**
 * The household tariff a local model's power is billed at, in VND per kWh:
 * EVN's top tier from 2026-11-01 (3,844, Quyết định 2892/QĐ-BCT) plus 8% VAT,
 * rounded up. The top tier because a model's draw lands on top of the
 * household's other use.
 */
export const LOCAL_ENERGY_PRICE_VND_PER_KWH = 4_152;

/** Vietcombank's USD selling rate, 2026-11-12 21:40, which the prices above were derived at. */
export const VND_PER_USD = 25_870;

/** 4,152 / 25,870 USD, in micros, rounded up: the rate in the local rows above. */
export const LOCAL_ENERGY_PRICE_MICROS_PER_KWH = Math.ceil(
  (LOCAL_ENERGY_PRICE_VND_PER_KWH / VND_PER_USD) * 1_000_000,
);

/**
 * The CPU (i5-12400F) the local rows are priced on, measured 2026-11-12 as the
 * comment above them says: its RATED 65 W base power, not a measurement
 * (package power isn't readable without root), and each model's tokens per
 * second on it. Each local row is `watts / 1000 × (1,000,000 / tokens per
 * second) / 3600 × LOCAL_ENERGY_PRICE_MICROS_PER_KWH`, rounded up; an embedding
 * model has no completion.
 */
export const LOCAL_MODEL_CPU = {
  watts: 65,
  tokensPerSecond: {
    'qwen2.5:7b-instruct-q4_K_M': { prompt: 60.4, completion: 7.5 },
    'qwen2.5:3b-instruct-q4_K_M': { prompt: 129.0, completion: 16.9 },
    'nomic-embed-text:v1.5': { prompt: 1_549.7 },
  },
} as const satisfies {
  watts: number;
  tokensPerSecond: Partial<
    Record<AiModel, { prompt: number; completion?: number }>
  >;
};

/** The pricing entry, or a thrown error naming the model. Never a silent zero. */
export function pricingFor(modelName: string): ModelPricing {
  // Takes `string`, not `AiModel`: the name arrives from `ai_generations.
  // model_name`, a VarChar, so this lookup is exactly where a value outside the
  // catalog has to be caught rather than assumed away by the type.
  const pricing = (MODEL_PRICING as Record<string, ModelPricing | undefined>)[
    modelName
  ];
  if (!pricing) {
    throw new Error(
      `No pricing for model '${modelName}'. Add it to MODEL_PRICING — an unpriced model meters as free.`,
    );
  }

  return pricing;
}

/**
 * Tokens -> money, at write time.
 *
 * Rounded UP. A fractional micro rounded down on every call under-counts
 * systematically, and the direction matters: an under-count lets a tenant spend
 * past their cap, while an over-count of at most one micro per call costs
 * nobody anything measurable.
 */
export function estimateCostMicros(
  modelName: string,
  promptTokens: number,
  completionTokens: number,
): bigint {
  const pricing = pricingFor(modelName);

  const prompt = Math.ceil(
    (promptTokens * pricing.promptMicrosPerMillion) / 1_000_000,
  );
  const completion = Math.ceil(
    (completionTokens * pricing.completionMicrosPerMillion) / 1_000_000,
  );

  return BigInt(prompt + completion);
}

/**
 * Fails at BOOT if any model the system is configured to use is unpriced.
 *
 * Called from the settings layer's startup path, not lazily at first use: an
 * unpriced model discovered at first use has already been billed as free at
 * least once, and the whole point is that it never is.
 */
export function assertPricingTableCovers(modelNames: readonly string[]): void {
  const missing = modelNames.filter((name) => !MODEL_PRICING[name]);

  if (missing.length > 0) {
    throw new Error(
      `Unpriced model(s) configured: ${missing.join(', ')}. Add them to MODEL_PRICING before boot — an unpriced model meters as free.`,
    );
  }
}

// ---------------------------------------------------------------------------
// The quota counter's key
// ---------------------------------------------------------------------------

/**
 * THE Redis key for a tenant's spend this cycle.
 *
 * One function, and it will shortly have a Python twin in `rag-service` —
 * because every service that spends increments this counter DIRECTLY rather
 * than over gRPC to whoever owns the ledger table. A cross-service hop on the
 * charge path would put a network round trip on every AI request to avoid
 * duplicating one string format; the format is duplicated instead, with a
 * contract test on both sides.
 *
 * **The cycle start is in the key on purpose.** A billing reset invalidates the
 * counter for free — no cache bust, no migration, no job. The old key simply
 * stops being read and expires on its own.
 *
 * Seconds, not milliseconds: Python's `datetime.timestamp()` yields seconds and
 * JavaScript's `getTime()` yields milliseconds, and that mismatch is the single
 * most likely way the two implementations silently disagree.
 */
export function quotaCounterKey(
  organizationId: string,
  billingCycleStart: Date,
): `quota:${string}` {
  return `quota:${organizationId}:${cycleEpochSeconds(billingCycleStart)}`;
}

/**
 * What rag-service's outbox still owes the ledger for one tenant's cycle, in
 * micros: the twin of `quota_pending_key` in rag-service's ledger client,
 * beside the counter and with its TTL. Reconciliation reads it, so spend that
 * is merely waiting to be written isn't mistaken for spend lost.
 *
 * @example quotaPendingKey('org-1', new Date('2026-08-01T00:00:00Z')) // 'quota-pending:org-1:1785542400'
 */
export function quotaPendingKey(
  organizationId: string,
  billingCycleStart: Date,
): string {
  return `quota-pending:${organizationId}:${cycleEpochSeconds(billingCycleStart)}`;
}

/**
 * The cycle start as whole epoch seconds, the form every quota key carries.
 *
 * @example cycleEpochSeconds(new Date('2026-08-01T00:00:00.999Z')) // 1785542400
 */
export function cycleEpochSeconds(billingCycleStart: Date): number {
  return Math.floor(billingCycleStart.getTime() / 1000);
}

/**
 * The `notifications.event_id` for a threshold alert.
 *
 * Idempotency comes free from `UNIQUE (recipient_id, event_id)` — each
 * threshold fires exactly once per cycle with no extra bookkeeping, and because
 * the cycle start is in the key a billing reset re-arms every alert
 * automatically.
 */
export function quotaThresholdEventId(
  organizationId: string,
  billingCycleStart: Date,
  threshold: AlertThreshold,
): `quota:${string}` {
  return `${quotaCounterKey(organizationId, billingCycleStart)}:${threshold}`;
}

/** 80 / 95 / 100, in the order they fire. */
export const QUOTA_ALERT_THRESHOLDS = [80, 95, 100] as const;

/** One rung of the alert ladder: the budget's and every level limit's. */
export type AlertThreshold = (typeof QUOTA_ALERT_THRESHOLDS)[number];

// ---------------------------------------------------------------------------
// What happens at the cap, per surface
// ---------------------------------------------------------------------------

/**
 * Every place the system spends AI budget.
 *
 * A surface is not the same thing as an `AiGenerationPurpose`: the purpose says
 * what the call WAS, this says what the caller should do when there is no money
 * left. `SUMMARY` appears twice below because a manually requested summary and
 * an escalation-triggered one are the same purpose with different answers at
 * the cap — which is exactly the distinction a bare purpose cannot make.
 */
export enum AiSurface {
  CHAT_ANSWER = 'CHAT_ANSWER',
  DRAFT = 'DRAFT',
  CLASSIFY = 'CLASSIFY',
  SUGGESTIONS = 'SUGGESTIONS',
  /** Requested by an agent pressing a button. Discretionary. */
  MANUAL_SUMMARY = 'MANUAL_SUMMARY',
  /** Fired automatically by `POST /tickets/:id/escalate`. */
  ESCALATION_SUMMARY = 'ESCALATION_SUMMARY',
  GREETING_CLASSIFY = 'GREETING_CLASSIFY',
  REFORMULATION = 'REFORMULATION',
  KNOWLEDGE_SEARCH = 'KNOWLEDGE_SEARCH',
  KNOWLEDGE_ASK = 'KNOWLEDGE_ASK',
  INGESTION_EMBEDDING = 'INGESTION_EMBEDDING',
  /** The nightly judge of two similar passages from different documents. */
  DOCUMENT_CONFLICT_CHECK = 'DOCUMENT_CONFLICT_CHECK',
}

/**
 * What a caller must do when the budget is gone.
 *
 * Returned rather than thrown, because three of these four are NOT errors — a
 * caller handed a bare exception would have to guess, and would guess
 * differently in each service.
 */
export enum AtCapAction {
  /** 402. The feature is unavailable and the user works without it. */
  REFUSE = 'REFUSE',
  /** Persist the user's message and route to a human. Never a bare error. */
  ESCALATE = 'ESCALATE',
  /** Answer anyway, with the free half. 200 plus a `degraded` marker. */
  DEGRADE = 'DEGRADE',
  /** Leave the work queued and resume at cycle roll. Never FAILED. */
  DEFER = 'DEFER',
}

/**
 * The at-cap policy table — RDM §1.14, decided here rather than discovered at
 * runtime.
 *
 * `graceRatio` is the escalation summary's exception, and it earns it: at the
 * cap two failures compound. Deflection stops, so ticket volume spikes 3-5x —
 * and every one of those tickets arrives WITHOUT a summary, because summaries
 * are an AI surface too. Agents get several times the work with none of the
 * context that makes them fast. An escalation summary is among the cheapest
 * calls the system makes and has its highest marginal value precisely when the
 * queue is flooded.
 *
 * The grace is BOUNDED at 10% rather than unlimited, because an unbounded
 * exemption is not a cap.
 */
export const AT_CAP_POLICY: Record<
  AiSurface,
  { action: AtCapAction; graceRatio: number }
> = {
  [AiSurface.CHAT_ANSWER]: { action: AtCapAction.ESCALATE, graceRatio: 0 },
  [AiSurface.DRAFT]: { action: AtCapAction.REFUSE, graceRatio: 0 },
  [AiSurface.CLASSIFY]: { action: AtCapAction.REFUSE, graceRatio: 0 },
  // The next steps are a generation and are refused; the articles beside them
  // are keyword retrieval with a local reranker and cost nothing. So the
  // surface answers with that free half and marks the response `degraded`.
  [AiSurface.SUGGESTIONS]: { action: AtCapAction.DEGRADE, graceRatio: 0 },
  [AiSurface.MANUAL_SUMMARY]: { action: AtCapAction.REFUSE, graceRatio: 0 },
  [AiSurface.ESCALATION_SUMMARY]: {
    action: AtCapAction.REFUSE,
    graceRatio: 0.1,
  },
  // Layer 2 stops; Layer 1's regex and the canned reply are free at any budget,
  // so a greeting is still answered for nothing.
  [AiSurface.GREETING_CLASSIFY]: { action: AtCapAction.REFUSE, graceRatio: 0 },
  [AiSurface.REFORMULATION]: { action: AtCapAction.REFUSE, graceRatio: 0 },
  // The FTS arm needs no embedding and therefore costs nothing. A flat 402 here
  // would take away corpus diagnostics at the exact moment somebody is trying
  // to understand what happened.
  [AiSurface.KNOWLEDGE_SEARCH]: { action: AtCapAction.DEGRADE, graceRatio: 0 },
  // Retrieval could degrade, but the answer is a generation and there is no
  // free version of it.
  [AiSurface.KNOWLEDGE_ASK]: { action: AtCapAction.REFUSE, graceRatio: 0 },
  [AiSurface.INGESTION_EMBEDDING]: { action: AtCapAction.DEFER, graceRatio: 0 },
  // The document stays unchecked and the next night's sweep picks it up.
  [AiSurface.DOCUMENT_CONFLICT_CHECK]: {
    action: AtCapAction.DEFER,
    graceRatio: 0,
  },
};

/** Allowed, or the specific thing this surface does instead. */
export type BudgetDecision =
  | { allowed: true; spentMicros: bigint; limitMicros: bigint }
  | {
      allowed: false;
      action: AtCapAction;
      spentMicros: bigint;
      limitMicros: bigint;
    };

/**
 * How long a tenant's AI spend counter lives in Redis: 70 days, comfortably
 * longer than any monthly cycle, so the live counter can't expire, and short
 * enough that keys for cycles nobody reads again don't accumulate. The cycle
 * is in the key, so expiry is cleanup, not correctness. rag-service writes the
 * same key; both sides are pinned to `ai-settings.contract.json`.
 */
export const QUOTA_COUNTER_TTL_SECONDS = 70 * 24 * 60 * 60;
