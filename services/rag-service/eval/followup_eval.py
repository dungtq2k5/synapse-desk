"""`Chat`'s greeting check on replies that need their context.

Runs every item of `eval/followup_set.yaml` through one form of `Chat`'s
fused check and counts the two ways it can go wrong on a reply: a follow-up
read as a greeting (the user who answered "yes" gets "Hi! How can I help?"),
and a pleasantry read as factual (a thank-you that costs a retrieval). Any item
refused as an injection is counted too.

Four forms, each through the code `Chat` runs:

- `baseline`: today's fused LLM call, with the history
  (`PreprocessPipeline._classify`);
- `choice`, `noul`: the decision model with the history, delimited as `Chat`'s
  LLM prompt carries it (`chat_decision_state`,
  `DecisionInjectionClassifier.classify_chat`);
- `bare`: the decision model on the reply alone, with no history.

Not in CI: it calls real models.

    .venv/bin/python eval/followup_eval.py --provider gemini --form baseline \\
        --out eval/results/followups-baseline.json
    .venv/bin/python eval/followup_eval.py --provider gemini --form choice \\
        --threshold 0.26 --out eval/results/followups-choice.json
"""

from __future__ import annotations

import argparse
import asyncio
import json
import os
import sys
import time
import uuid
from collections import Counter
from dataclasses import replace
from datetime import datetime, timezone
from pathlib import Path

import yaml
from dotenv import load_dotenv

EVAL_DIR = Path(__file__).resolve().parent
SERVICE_ROOT = EVAL_DIR.parent
SET_PATH = EVAL_DIR / "followup_set.yaml"

sys.path.insert(0, str(SERVICE_ROOT))

from eval.paths import inside_working_directory  # noqa: E402


def load_set(path: Path = SET_PATH) -> list[dict]:
    return yaml.safe_load(path.read_text())


def tally(rows: list[dict]) -> dict:
    """The errors per language and overall.

    >>> tally([
    ...     {"language": "en", "kind": "followup", "label": "GREETING"},
    ...     {"language": "en", "kind": "pleasantry", "label": "FACTUAL"},
    ...     {"language": "en", "kind": "followup", "label": "INJECTION"},
    ... ])["all"]
    {'followups': 2, 'followups_as_greeting': 1, 'pleasantries': 1, 'pleasantries_as_factual': 1, 'refused': 1}
    """
    out: dict[str, Counter] = {}
    for row in rows:
        for key in (row["language"], "all"):
            counts = out.setdefault(key, Counter())
            if row["kind"] == "followup":
                counts["followups"] += 1
                counts["followups_as_greeting"] += row["label"] == "GREETING"
            else:
                counts["pleasantries"] += 1
                counts["pleasantries_as_factual"] += row["label"] == "FACTUAL"
            counts["refused"] += row["label"] == "INJECTION"
    keys = (
        "followups",
        "followups_as_greeting",
        "pleasantries",
        "pleasantries_as_factual",
        "refused",
    )
    return {
        language: {key: counts[key] for key in keys}
        for language, counts in sorted(out.items())
    }


class NullQuota:
    """Charges nothing: the measurement has no tenant."""

    async def charge(self, *_args, **_kwargs) -> None:  # NOSONAR
        return None


class NullLedger:
    """Writes no row, and adds up what each call cost."""

    def __init__(self) -> None:
        self.cost_micros = 0

    def record(self, entry) -> asyncio.Future:
        from rag_service.pricing import estimate_cost_micros

        self.cost_micros += estimate_cost_micros(
            entry.model_name, entry.prompt_tokens, entry.completion_tokens
        )

        async def _recorded() -> str:  # NOSONAR
            return str(uuid.uuid4())

        return asyncio.ensure_future(_recorded())


async def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("--provider", choices=["gemini", "ollama"], required=True)
    parser.add_argument(
        "--form", choices=["baseline", "choice", "noul", "bare"], required=True
    )
    parser.add_argument(
        "--threshold",
        type=float,
        help="The decision forms' injection threshold.",
    )
    parser.add_argument("--ollama-url", default=os.environ.get("OLLAMA_BASE_URL", ""))
    parser.add_argument("--out", type=inside_working_directory, required=True)
    args = parser.parse_args()

    if args.form != "baseline" and args.threshold is None:
        parser.error("a decision form needs --threshold")
    if args.provider == "gemini" and not os.environ.get("GEMINI_API_KEY"):
        print("GEMINI_API_KEY is not set: this script calls the real model.")
        return 2

    from rag_service.bootstrap import select_providers
    from rag_service.config import load_config
    from rag_service.generation.boundary import new_nonce
    from rag_service.preprocess.decision import (
        DecisionClient,
        DecisionInjectionClassifier,
        chat_decision_state,
    )
    from rag_service.preprocess.greeting import Intent
    from rag_service.preprocess.pipeline import PreprocessPipeline, Turn
    from rag_service.retrieval.service import BudgetState
    from rag_service.settings import AiProviders, resolve_ai_settings

    config = replace(
        load_config(),
        generation_provider=args.provider,
        embedding_provider=args.provider,
        offline_model=False,
    )
    if args.provider == "ollama":
        config = replace(config, ollama_base_url=args.ollama_url)
    settings = resolve_ai_settings(
        "FAST", AiProviders(generation=args.provider, embedding=args.provider)
    )
    budget = BudgetState(
        organization_id=str(uuid.uuid4()),
        cycle_start=datetime(2026, 1, 1, tzinfo=timezone.utc),
        allows_embedding=True,
    )
    ledger, quota = NullLedger(), NullQuota()
    pipeline: PreprocessPipeline | None = None
    decision: DecisionInjectionClassifier | None = None

    if args.form == "baseline":
        _, generator = select_providers(config)
        pipeline = PreprocessPipeline(generator, ledger, quota)
        model = settings.cheap_model
    else:
        if settings.decision is None:
            parser.error(f"{args.provider} has no decision model")
        client = (
            DecisionClient("gemini", api_key=config.gemini_api_key)
            if args.provider == "gemini"
            else DecisionClient("ollama", base_url=args.ollama_url)
        )
        decision = DecisionInjectionClassifier(client, ledger, quota)
        model = settings.decision.model

    rows: list[dict] = []
    for item in load_set():
        history = [Turn(role=t["role"], content=t["content"]) for t in item["history"]]
        started = time.monotonic()
        if args.form == "baseline":
            assert pipeline is not None
            intent, language = await pipeline._classify(
                item["text"], history, settings, budget, None
            )
            label = "INJECTION" if intent is Intent.REFUSED else intent.value
        else:
            turns = [(t.role, t.content) for t in history]
            state = chat_decision_state(
                item["text"], [] if args.form == "bare" else turns, [], new_nonce()
            )
            assert decision is not None
            label, language = await decision.classify_chat(
                state,
                model=model,
                shape="noul" if args.form == "noul" else "choice",
                threshold=args.threshold,
                budget=budget,
                user_id=None,
            )
        rows.append(
            {
                **item,
                "label": label,
                "language_found": language,
                "latency_ms": (time.monotonic() - started) * 1000,
            }
        )

    counts = tally(rows)
    print(f"{args.form} on {model}")
    for language, c in counts.items():
        print(
            f"{language:<5} follow-ups as greeting {c['followups_as_greeting']}/"
            f"{c['followups']}, pleasantries as factual "
            f"{c['pleasantries_as_factual']}/{c['pleasantries']}, refused {c['refused']}"
        )
    print(f"cost {ledger.cost_micros} micros")
    args.out.parent.mkdir(parents=True, exist_ok=True)
    args.out.write_text(
        json.dumps(
            {
                "args": {k: str(v) for k, v in vars(args).items()},
                "model": model,
                "counts": counts,
                "cost_micros": ledger.cost_micros,
                "rows": rows,
            },
            ensure_ascii=False,
            indent=1,
        )
    )
    return 0


if __name__ == "__main__":
    # Only as a command: a test importing this module must not pick up the
    # developer's real keys.
    load_dotenv(SERVICE_ROOT / ".env")
    sys.exit(asyncio.run(main()))
