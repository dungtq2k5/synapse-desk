"""The caller-context lists the gateway packs: absent is empty, malformed refuses."""

import json

import pytest

from rag_service.common.metadata import (
    CONTEXT_METADATA,
    MalformedCallerContextError,
    unpack_caller_context,
)

TENANT = (CONTEXT_METADATA["organization_id"], "org-1")


def test_an_absent_or_empty_list_reads_as_empty():
    context = unpack_caller_context(
        [TENANT, (CONTEXT_METADATA["permission_codes"], "")]
    )

    assert context.department_ids == []
    assert context.permission_codes == []


def test_a_list_of_strings_is_read_as_sent():
    context = unpack_caller_context(
        [
            TENANT,
            (CONTEXT_METADATA["department_ids"], json.dumps(["d-1", "d-2"])),
            (CONTEXT_METADATA["permission_codes"], b'["document.read"]'),
        ]
    )

    assert context.department_ids == ["d-1", "d-2"]
    assert context.permission_codes == ["document.read"]


@pytest.mark.parametrize(
    "key", [CONTEXT_METADATA["department_ids"], CONTEXT_METADATA["permission_codes"]]
)
@pytest.mark.parametrize(
    "raw",
    [
        pytest.param("not json", id="not-json"),
        pytest.param('{"a": 1}', id="an-object"),
        pytest.param('"d-1"', id="a-string"),
        pytest.param('["d-1", 2]', id="a-non-string-entry"),
    ],
)
def test_a_malformed_list_is_refused_naming_its_key(key, raw):
    with pytest.raises(MalformedCallerContextError) as raised:
        unpack_caller_context([TENANT, (key, raw)])

    assert raised.value.key == key
    assert str(raised.value) == f"The {key} metadata is not a JSON list of strings"
