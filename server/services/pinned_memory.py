"""Metadata rules for pinned memories.

``metadata.pinned`` is independent of ``type`` and ``capture_kind``:

* ``True`` - approved by an admin through ``POST /admin/memories/{id}/pin``.
* ``"pending"`` - requested by an agent write, awaiting admin approval.
* absent or ``None`` - not pinned.

Agent write paths can never store ``True``. Admin generic metadata edits and
copies never carry the key across, so only the pin endpoint changes it.
"""

from __future__ import annotations

from copy import deepcopy
from typing import Any

from api_models import PinnedState

PINNED_METADATA_KEY: str = "pinned"
PINNED_PENDING: str = "pending"

def coerce_agent_pinned(metadata: dict[str, Any] | None) -> dict[str, Any] | None:
    """Return *metadata* with ``pinned`` coerced for an agent write.

    A requested pin (any truthy non-string value, or the string ``"pending"``)
    becomes ``"pending"``. Every other value, including ``True`` sent as a
    string and falsy values, drops the key. The input is not mutated.
    """
    if not isinstance(metadata, dict) or PINNED_METADATA_KEY not in metadata:
        return metadata
    value = metadata[PINNED_METADATA_KEY]
    requested = value == PINNED_PENDING if isinstance(value, str) else bool(value)
    coerced = dict(metadata)
    if requested:
        coerced[PINNED_METADATA_KEY] = PINNED_PENDING
    else:
        coerced.pop(PINNED_METADATA_KEY)
    return coerced


def strip_pinned(metadata: dict[str, Any] | None) -> dict[str, Any]:
    """Return a deep copy of *metadata* without the ``pinned`` key."""
    prepared = deepcopy(metadata) if metadata else {}
    prepared.pop(PINNED_METADATA_KEY, None)
    return prepared


def preserve_pinned(
    metadata: dict[str, Any], existing_metadata: dict[str, Any] | None
) -> dict[str, Any]:
    """Return *metadata* with ``pinned`` set to the existing record's value.

    The key is removed when the existing record has none, so a generic edit
    cannot grant or revoke a pin.
    """
    prepared = dict(metadata)
    prepared.pop(PINNED_METADATA_KEY, None)
    if existing_metadata and PINNED_METADATA_KEY in existing_metadata:
        prepared[PINNED_METADATA_KEY] = existing_metadata[PINNED_METADATA_KEY]
    return prepared


def pinned_state(metadata: dict[str, Any] | None) -> PinnedState:
    """Return the read-side pin state: ``True``, ``"pending"`` or ``None``."""
    if not isinstance(metadata, dict):
        return None
    value = metadata.get(PINNED_METADATA_KEY)
    if value is True:
        return True
    if value == PINNED_PENDING and isinstance(value, str):
        return PINNED_PENDING
    return None
