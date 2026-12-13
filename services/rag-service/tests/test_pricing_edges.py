"""The boot check that refuses an unpriced model."""

from __future__ import annotations

import pytest

from rag_service.pricing import assert_pricing_table_covers


def test_names_every_unpriced_model_and_the_fix():
    with pytest.raises(RuntimeError) as raised:
        assert_pricing_table_covers(["a-plain-model", "another-plain-model"])

    assert str(raised.value) == (
        "Unpriced model(s) configured: a-plain-model, another-plain-model. "
        "Add them to MODEL_PRICING before boot — an unpriced model meters as free."
    )
