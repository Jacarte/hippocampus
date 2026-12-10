"""``filters: {"pinned": true}`` on /retrieve matches only approved pins.

The pin state is a plain metadata key, so equality against the boolean ``True``
must select approved memories and never ``"pending"`` requests.
"""

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from services.retrieval_service import RetrievalService  # noqa: E402


def _service() -> RetrievalService:
    return RetrievalService.__new__(RetrievalService)


def test_pinned_true_filter_is_kept_alongside_scope() -> None:
    assert _service()._combine_filters({"pinned": True}, ["project"]) == {
        "pinned": True,
        "scope": "project",
    }


def test_pinned_true_matches_approved_metadata_only() -> None:
    service = _service()
    approved = {"id": "a", "metadata": {"pinned": True}}
    pending = {"id": "p", "metadata": {"pinned": "pending"}}
    string_true = {"id": "s", "metadata": {"pinned": "true"}}
    unpinned = {"id": "u", "metadata": {"pinned": None}}
    absent = {"id": "x", "metadata": {"type": "decision"}}

    matches = {
        record["id"]: service._matches_filters(record, {"pinned": True})
        for record in (approved, pending, string_true, unpinned, absent)
    }

    assert matches == {"a": True, "p": False, "s": False, "u": False, "x": False}


def test_pending_filter_matches_requested_pins_only() -> None:
    service = _service()
    assert service._matches_filters({"metadata": {"pinned": "pending"}}, {"pinned": "pending"})
    assert not service._matches_filters({"metadata": {"pinned": True}}, {"pinned": "pending"})


def test_pinned_filter_survives_control_filter_stripping() -> None:
    assert _service()._strip_retrieve_control_filters({"pinned": True}) == {"pinned": True}
