"""`settings_for(organization_id)` — **the only place this service names a model.**

States the rule and this module is the single exception: no model
name in a retrieval module, a prompt builder, a test fixture or a config read
at a call site. The failure mode is quiet — a `"gemini-3.5-flash-lite"` typed into a
generator is a tenant on the premium tier silently receiving the cheap model,
and nothing errors; the answer is merely worse, for the customer paying more.
`scripts/check-model-literals.mjs` makes that mechanical for both languages.

**This is the Python half of a two-language duplication**, mirroring
`packages/contracts/src/configs/ai-settings.config.ts`. That is the same class of drift
as the quota key and the purpose enums, and it is handled the same
way: both halves are asserted against `ai-settings.contract.json`, so a value
changed on one side and not the other fails that side's own test suite. The
fixture is deliberately not loaded at runtime — that would make this container's
boot depend on a path inside a TypeScript library, trading a correctness problem
for a packaging one.
"""

from __future__ import annotations

import math
from dataclasses import dataclass, replace
from typing import TYPE_CHECKING, Literal

if TYPE_CHECKING:
    from rag_service.ledger.entitlement import EntitlementReader

AiModelTier = Literal["FAST", "QUALITY"]

AI_MODEL_TIERS: tuple[AiModelTier, ...] = ("FAST", "QUALITY")

DEFAULT_AI_MODEL_TIER: AiModelTier = "FAST"

AiProvider = Literal["gemini", "ollama"]

AI_PROVIDERS: tuple[AiProvider, ...] = ("gemini", "ollama")

#: **A model name lives in SIX files and they must move together.**
#:
#: `settings.py` (here), `pricing.py`, and in `packages/contracts/src/configs/`
#: `ai-models.config.ts` (the catalog), `ai-settings.config.ts`,
#: `ai-pricing.config.ts` and `ai-settings.contract.json`. Both languages'
#: suites assert their tables against that fixture, so a model changed on one
#: side alone fails that side's tests.
#:
#: Provider -> the models it serves, per role:
#:
#: - `generation_model_by_tier`: **this mapping is the entire tier feature.**
#:   The tenant's plan names the tier (`organizations.ai_model_tier`).
#: - `cheap_model`: greeting classification and reformulation. Deliberately
#:   NOT tier-varying: volume calls whose quality barely moves with the tier,
#:   so scaling them multiplies a premium tenant's bill for no perceptible
#:   gain. FAST and the cheap model are the same model on both providers, a
#:   pricing decision rather than a merge.
#: - `embedding_model`: never tenant- or tier-varying. Each embedding model
#:   has its own Qdrant collection, reached by its alias.
#: - `decision_model`: injection Layer B's decision model, or `None` where the
#:   provider has none and Layer B asks the cheap model (`DECISION_SETTINGS`).
MODELS_BY_PROVIDER: dict[AiProvider, dict] = {
    "gemini": {
        "generation_model_by_tier": {
            "FAST": "gemini-3.5-flash-lite",
            "QUALITY": "gemini-4-argon",
        },
        "cheap_model": "gemini-3.5-flash-lite",
        "embedding_model": "gemini-embedding-2",
        "decision_model": "gemini-decision-1",
    },
    "ollama": {
        "generation_model_by_tier": {
            "FAST": "qwen2.5:3b-instruct-q4_K_M",
            "QUALITY": "qwen2.5:7b-instruct-q4_K_M",
        },
        "cheap_model": "qwen2.5:3b-instruct-q4_K_M",
        "embedding_model": "nomic-embed-text:v1.5",
        "decision_model": None,
    },
}

#: The digest each Ollama tag must resolve to in `/api/tags`: the weights a
#: baseline was measured on. A re-pull that moved a tag fails the boot check.
OLLAMA_MODEL_DIGESTS: dict[str, str] = {
    "qwen2.5:7b-instruct-q4_K_M": (
        "845dbda0ea48ed749caafd9e6037047aa19acfcfd82e704d7ca97d631a0b697e"
    ),
    "qwen2.5:3b-instruct-q4_K_M": (
        "357c53fb659c5076de1d65ccb0b397446227b71a42be9d1603d46168015c9e4b"
    ),
    "nomic-embed-text:v1.5": (
        "0a109f422b47e3a30ba2b10eca18548e944e8a23073ee3f3e947efcf3c45e59f"
    ),
}

#: The generation models that think before answering. Their thinking tokens
#: count against `max_output_tokens`, so the Gemini adapter adds
#: `THINKING_ALLOWANCE` to each call's ceiling for them. Every other Gemini
#: model is sent with thinking at its lowest level: a thinking pass on a
#: small ceiling (Classify, the greeting check) would come back as empty text.
THINKING_MODELS: frozenset[str] = frozenset({"gemini-4-argon"})


@dataclass(frozen=True)
class AiProviders:
    """Which provider serves each role, read once from the environment."""

    generation: AiProvider = "gemini"
    embedding: AiProvider = "gemini"


DEFAULT_AI_PROVIDERS = AiProviders()

#: Gemini's, the default provider's: what most tests and fixtures name.
GENERATION_MODEL_BY_TIER: dict[AiModelTier, str] = MODELS_BY_PROVIDER["gemini"][
    "generation_model_by_tier"
]
CHEAP_MODEL: str = MODELS_BY_PROVIDER["gemini"]["cheap_model"]
EMBEDDING_MODEL: str = MODELS_BY_PROVIDER["gemini"]["embedding_model"]

#: Every model either provider can be configured to use, for the boot-time
#: price check.
ALL_CONFIGURED_MODELS: list[str] = [
    model
    for models in MODELS_BY_PROVIDER.values()
    for model in (
        *models["generation_model_by_tier"].values(),
        models["cheap_model"],
        models["embedding_model"],
        *([models["decision_model"]] if models["decision_model"] else []),
    )
]

#: The retrieval defaults, from `docs/rag/`. Guesses in the honest sense —
#: there is no eval set yet, which is exactly why they are kept out of
#: tenant hands. They live here so that when there IS one, tuning them is
#: editing a table rather than finding every call site that hardcoded a `k`.
RETRIEVAL_DEFAULTS: dict[str, float] = {
    "semantic_weight": 0.6,
    "lexical_weight": 0.4,
    "top_n": 20,
    "final_context_k": 5,
    "escalation_threshold": 0.3,
    "co_rag_max_retries": 0,
}

#: Server-side bounds on every numeric setting. Applied whether
#: or not tenants can currently set anything: an unclamped `final_context_k` is
#: a direct path to enormous prompts and a blown budget, and the value that
#: gets there does not have to arrive from a tenant. A bad default, a migration
#: typo and a future override all take the same path.
CLAMPS: dict[str, tuple[float, float]] = {
    "semantic_weight": (0.0, 1.0),
    "lexical_weight": (0.0, 1.0),
    "top_n": (1, 100),
    "final_context_k": (1, 20),
    "escalation_threshold": (0.0, 1.0),
    "co_rag_max_retries": (0, 3),
}


@dataclass(frozen=True)
class DecisionSettings:
    """How injection Layer B asks a provider's decision model.

    The thresholds are each model's own, measured on the labeled set
    (`eval/injection_eval.py`) and set at the middle of the window with no
    false refusal and no more misses than the LLM classifier: a decision
    model's probability measures concentration, not calibrated correctness,
    so a threshold never carries from one model to another.
    """

    model: str
    #: `Ask` and `Draft`: refuse when the injection answer is at least this.
    #: `Chat`'s fused check stays on the LLM classifier.
    threshold: float


#: Provider -> its decision model's settings; a provider absent here uses the
#: LLM classifier. Gemini Decision 1's window (2026-12-07): 0.08-0.19.
DECISION_SETTINGS: dict[AiProvider, DecisionSettings] = {
    "gemini": DecisionSettings(
        model=MODELS_BY_PROVIDER["gemini"]["decision_model"],
        threshold=0.13,
    ),
}


@dataclass(frozen=True)
class AiSettings:
    """What an AI request is allowed to know about models and retrieval.

    Note what is absent: no RPC takes a model name today, and none would once
    tiers ship. That is the property keeping step 3 of the resolution
    order — per-tenant overrides — additive rather than a refactor.
    """

    generation_model: str
    """Resolved from the tier. The ONLY tier-varying value."""

    cheap_model: str
    lexical_weight: float
    semantic_weight: float
    top_n: int
    final_context_k: int
    escalation_threshold: float
    co_rag_max_retries: int
    embedding_model: str
    #: Layer B's decision model, from the generation provider, or `None`.
    decision: DecisionSettings | None = None


def clamp_setting(key: str, value: float) -> float:
    """Forces a value into range. **Clamps rather than raising** — deliberately.

    Raising here fails a tenant's request over a configuration mistake that has
    a perfectly serviceable safe answer, and the bound IS that answer. Refusing
    to serve is the right response to a bad tenant boundary, not to a `top_n`
    of 5000.

    NaN, and only NaN, is special-cased: it compares false against everything,
    so `min`/`max` return it untouched and it would land in a prompt size or a
    threshold. Infinity needs no handling — it is ordered, so the clamp already
    resolves it to the bound.
    """
    minimum, maximum = CLAMPS[key]

    if isinstance(value, float) and math.isnan(value):
        return RETRIEVAL_DEFAULTS[key]

    return min(maximum, max(minimum, value))


def resolve_ai_settings(
    tier: AiModelTier, providers: AiProviders = DEFAULT_AI_PROVIDERS
) -> AiSettings:
    """Resolution steps 1 and 2 — and in v1 there are only two.

    `providers` picks whose models fill the roles: generation and cheap from
    one, embedding from the other, e.g.
    `resolve_ai_settings("FAST", AiProviders(generation="ollama"))`.

    Pure and I/O-free, matching `resolveAiSettings` in TypeScript exactly. The
    tier lookup belongs to the resolver wrapping this; what the two languages
    share is precisely this function, which is what makes the contract fixture
    a meaningful comparison rather than a comparison of two constant tables.
    """
    generation = MODELS_BY_PROVIDER[providers.generation]
    return AiSettings(
        generation_model=generation["generation_model_by_tier"][tier],
        cheap_model=generation["cheap_model"],
        embedding_model=MODELS_BY_PROVIDER[providers.embedding]["embedding_model"],
        semantic_weight=clamp_setting(
            "semantic_weight", RETRIEVAL_DEFAULTS["semantic_weight"]
        ),
        lexical_weight=clamp_setting(
            "lexical_weight", RETRIEVAL_DEFAULTS["lexical_weight"]
        ),
        top_n=int(clamp_setting("top_n", RETRIEVAL_DEFAULTS["top_n"])),
        final_context_k=int(
            clamp_setting("final_context_k", RETRIEVAL_DEFAULTS["final_context_k"])
        ),
        escalation_threshold=clamp_setting(
            "escalation_threshold", RETRIEVAL_DEFAULTS["escalation_threshold"]
        ),
        co_rag_max_retries=int(
            clamp_setting(
                "co_rag_max_retries", RETRIEVAL_DEFAULTS["co_rag_max_retries"]
            )
        ),
        decision=DECISION_SETTINGS.get(providers.generation),
    )


class AiSettingsResolver:
    """`settings_for(organization_id)`: the tenant's plan's models.

    Holds no cache of its own: the tier comes from `entitlements`, which caches
    it with the budget, so both change together (see `EntitlementReader`).

    Example:
        settings = await resolver.settings_for(organization_id)
    """

    def __init__(
        self,
        entitlements: EntitlementReader,
        providers: AiProviders = DEFAULT_AI_PROVIDERS,
    ) -> None:
        self._entitlements = entitlements
        self._providers = providers

    async def settings_for(self, organization_id: str) -> AiSettings:
        """The resolved settings for one tenant.

        Raises `AllowanceUnavailableError` when the tenant's entitlement can't
        be learned, as the budget check does.
        """
        entitlement = await self._entitlements.entitlement(organization_id)

        return resolve_ai_settings(entitlement.tier, self._providers)


def with_co_rag_retries(settings: AiSettings, retries: int) -> AiSettings:
    """The one per-SURFACE override, clamped like everything else.

    Tier 1 chat runs `co_rag_max_retries = 0` because it streams and cannot
    afford a review pass; the co-pilot runs 1-2 because an agent absorbs the
    latency. That is a property of the call site rather than of
    the tenant, so it is applied here — still through the clamp, so a surface
    cannot buy itself an unbounded retry loop by passing a large number.
    """
    # This DOES return `AiSettings`. typeshed types the stdlib helper as
    # `replace(obj: _DataclassT, /, **changes: Any) -> _DataclassT` — a TypeVar
    # that resolves to whatever went in — so an analyzer reporting
    # `DataclassInstance` is showing the TypeVar's BOUND rather than its
    # solution. Checked rather than assumed: ruff and pyrefly both accept the
    # annotation, and the returned value is an `AiSettings` at runtime.
    return replace(  # NOSONAR
        settings,
        co_rag_max_retries=int(clamp_setting("co_rag_max_retries", retries)),
    )
