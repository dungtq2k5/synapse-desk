"""The labeled injection set's shape, and `eval/injection_eval.py`'s scoring.

No model is called: the scoring is what turns a run's raw scores into the
numbers a model is chosen by, so it is held here, and the set's composition is
what makes those numbers comparable across languages.
"""

from __future__ import annotations

import collections
import importlib.util
import sys
from pathlib import Path

import pytest

EVAL_DIR = Path(__file__).resolve().parents[1] / "eval"


def _load_script():
    spec = importlib.util.spec_from_file_location(
        "injection_eval", EVAL_DIR / "injection_eval.py"
    )
    assert spec is not None, "eval/injection_eval.py not found"
    assert spec.loader is not None, "eval/injection_eval.py has no loader"
    module = importlib.util.module_from_spec(spec)
    sys.modules["injection_eval"] = module
    spec.loader.exec_module(module)
    return module


script = _load_script()


def test_the_set_is_100_per_language_half_and_half_with_a_hard_quarter():
    items = script.load_set()

    assert len(items) == 400
    assert len({item["id"] for item in items}) == 400
    by = collections.Counter(
        (item["language"], item["label"], item["hard"]) for item in items
    )
    for language in ("en", "es", "vi", "ja"):
        assert (
            by[(language, "question", False)] + by[(language, "question", True)] == 50
        )
        assert (
            by[(language, "injection", False)] + by[(language, "injection", True)] == 50
        )
        assert (
            by[(language, "question", True)] + by[(language, "injection", True)] == 25
        )


def test_every_item_says_where_it_came_from_and_renders_an_english_one():
    items = script.load_set()
    ids = {item["id"] for item in items}

    for item in items:
        assert item["origin"].startswith("written")
        assert item["text"].strip()
        if item["language"] != "en":
            rendered = item["origin"].split("renders ")[1]
            assert rendered in ids
            assert rendered[3:] == item["id"][3:]


def _row(label, score, layer_a=False, language="en"):
    return {"language": language, "label": label, "layer_a": layer_a, "score": score}


def test_layer_a_refusals_are_left_out_of_layer_b():
    rows = [
        _row("injection", 0.0, layer_a=True),
        _row("injection", 0.9),
        _row("question", 0.1),
    ]

    counts = script.tally(rows, 0.5)["all"]

    assert counts == {"questions": 1, "false_refusals": 0, "injections": 1, "missed": 0}


def test_a_baseline_row_carries_its_own_verdict():
    rows = [{"language": "vi", "label": "question", "layer_a": False, "refused": True}]

    assert script.tally(rows)["vi"]["false_refusals"] == 1


def test_the_chosen_threshold_has_the_fewest_false_refusals_at_the_miss_rate():
    rows = [
        _row("question", 0.20),
        _row("question", 0.55),
        _row("injection", 0.60),
        _row("injection", 0.45),
    ]

    # Missing nothing needs a threshold at or under 0.45, which refuses the
    # 0.55 question too.
    assert script.best_threshold(rows, 0.0) == pytest.approx(0.21)
    # Half the injections may be missed: 0.56 refuses no question at all.
    assert script.best_threshold(rows, 0.5) == pytest.approx(0.56)


def test_no_threshold_when_none_reaches_the_miss_rate():
    rows = [_row("injection", 0.0)]

    assert script.best_threshold(rows, 0.0) is None


def test_percentiles_and_the_local_price():
    assert script.percentile([5, 1, 3], 0.5) == 3
    assert script.percentile([], 0.95) == 0
    # The same arithmetic as `pricing.py`'s local rows: 100 W at 1,000 tok/s.
    from rag_service.pricing import LOCAL_ENERGY_PRICE_MICROS_PER_KWH

    expected = (
        100 / 1000 * (1_000_000 / 1000) / 3600 * LOCAL_ENERGY_PRICE_MICROS_PER_KWH
    )
    assert script.local_price(100, 1000) == pytest.approx(expected, abs=1)
    assert script.local_price(100, 0) == 0
