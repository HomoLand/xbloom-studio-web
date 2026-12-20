"""Bean inventory, explicit consumption and cursor-based Bridge settlement."""

from __future__ import annotations

import json
import re
import sqlite3
from collections import Counter
from collections.abc import Iterator
from contextlib import contextmanager
from typing import Annotated, Any, Literal

from fastapi import APIRouter
from public_contract import SafeValidationRoute
from pydantic import Field, StringConstraints, field_validator
from routes.recipes import (
    StrictRequestModel,
    _map_storage_error,
    _raise_http,
    state_store,
)
from xbloom_storage import StateStore, StorageError, canonical_json, utc_now

router = APIRouter(prefix="/api/beans", tags=["beans"], route_class=SafeValidationRoute)

BeanStatus = Literal["in_stock", "frozen", "finished"]
BeanName = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=120)]
_STATUS_RANK = {"in_stock": 0, "frozen": 1, "finished": 2}
_COLUMNS = {"name", "origin", "process", "roast_level", "altitude", "flavor_notes", "roast_date"}
_META_FIELDS = {
    "roaster",
    "status",
    "weight_g",
    "pack_unit",
    "pack_size_g",
    "notes",
    "xpod_xid",
    "xpod_recipe",
}
_XPOD_XID_RE = re.compile(r"^[A-Za-z0-9]{1,6}$")


def _clean_xpod_str(value: str) -> str:
    return value.strip("\x00 \t\r\n")


def _normalize_xpod_xid(value: str | None) -> str | None:
    if value is None:
        return None
    cleaned = _clean_xpod_str(value)
    if not cleaned:
        return None
    if not _XPOD_XID_RE.fullmatch(cleaned):
        raise ValueError("xpod_xid must be 1-6 ASCII alphanumeric characters")
    return cleaned.upper()


def _meta_xpod_xid(meta: dict[str, Any]) -> str | None:
    raw = meta.get("xpod_xid")
    if not isinstance(raw, str):
        return None
    cleaned = _clean_xpod_str(raw)
    return cleaned.upper() if cleaned else None


class XpodPourMeta(StrictRequestModel):
    ml: float = Field(gt=0, le=500)
    temp_c: float = Field(ge=0, le=100)
    pattern: str = Field(default="spiral", max_length=32)
    pause_s: float = Field(default=0, ge=0, le=600)
    flow_ml_s: float | None = Field(default=None, gt=0, le=10)
    rpm: int | None = Field(default=None, ge=0, le=300)
    vibration: str | None = Field(default=None, max_length=32)
    label: str | None = Field(default=None, max_length=80)


class XpodRecipeMeta(StrictRequestModel):
    name: str = Field(min_length=1, max_length=160)
    dose_g: float | None = Field(default=None, gt=0, le=100)
    grind: int | None = Field(default=None, ge=0, le=100)
    water_ml: float | None = Field(default=None, gt=0, le=1000)
    ratio: float | None = Field(default=None, gt=0, le=50)
    table_id: int | None = Field(default=None, ge=1)
    region: Literal["china", "international"] | None = None
    pods_xid: str | None = Field(default=None, max_length=32)
    pods_name: str | None = Field(default=None, max_length=160)
    note: str | None = Field(default=None, max_length=500)
    pours: list[XpodPourMeta] = Field(default_factory=list, max_length=12)


class _BeanFields(StrictRequestModel):
    roaster: str | None = Field(default=None, max_length=120)
    origin: str | None = Field(default=None, max_length=120)
    process: str | None = Field(default=None, max_length=80)
    roast_level: str | None = Field(default=None, max_length=80)
    altitude: str | None = Field(default=None, max_length=80)
    flavor_notes: str | None = Field(default=None, max_length=300)
    roast_date: str | None = Field(default=None, pattern=r"^(?:[0-9]{4}-[0-9]{2}-[0-9]{2})?$")
    weight_g: float | None = Field(default=None, gt=0, le=50000)
    remaining_g: float | None = Field(default=None, ge=0, le=50000)
    pack_unit: str | None = Field(default=None, max_length=16)
    pack_size_g: float | None = Field(default=None, strict=True, gt=0, le=500)
    notes: str | None = Field(default=None, max_length=1000)
    xpod_xid: str | None = None
    xpod_recipe: XpodRecipeMeta | None = None

    @field_validator("pack_unit", mode="before")
    @classmethod
    def _trim_pack_unit(cls, value: Any) -> Any:
        if isinstance(value, str):
            return value.strip() or None
        return value

    @field_validator("pack_size_g")
    @classmethod
    def _round_pack_size(cls, value: float | None) -> float | None:
        return None if value is None else round(value, 1)

    @field_validator("xpod_xid", mode="before")
    @classmethod
    def _validate_xpod_xid(cls, value: Any) -> Any:
        if isinstance(value, str):
            return _normalize_xpod_xid(value)
        return value


class CreateBeanBody(_BeanFields):
    name: BeanName
    status: BeanStatus = "in_stock"


class UpdateBeanBody(_BeanFields):
    name: BeanName | None = None
    status: BeanStatus | None = None

    @field_validator("name", "status")
    @classmethod
    def _not_null_if_supplied(cls, value: str | None) -> str:
        if value is None:
            raise ValueError("field cannot be null")
        return value


class ConsumeBeanBody(StrictRequestModel):
    grams: float = Field(gt=0, le=500)
    dedupe_key: str | None = Field(default=None, min_length=1, max_length=200)
    mark_finished_if_empty: bool = False
    expected_xpod_xid: str | None = Field(default=None, max_length=16)

    @field_validator("expected_xpod_xid")
    @classmethod
    def _validate_expected_xpod_xid(cls, value: str | None) -> str | None:
        if value is None:
            return None
        cleaned = _normalize_xpod_xid(value)
        if cleaned is None:
            raise ValueError("expected_xpod_xid must not be empty")
        return cleaned


@contextmanager
def _bean_transaction() -> Iterator[tuple[StateStore, sqlite3.Connection]]:
    try:
        with state_store() as store, store.transaction() as conn:
            yield store, conn
    except StorageError as exc:
        _map_storage_error(exc)
        raise  # pragma: no cover


def _json_object(raw: str | None) -> dict[str, Any]:
    try:
        value = json.loads(raw or "{}")
    except json.JSONDecodeError:
        return {}
    return value if isinstance(value, dict) else {}


def _bean_dict(row: sqlite3.Row) -> dict[str, Any]:
    bean = dict(row)
    bean["metadata"] = _json_object(bean.pop("metadata_json"))
    return bean


def _get_bean(conn: sqlite3.Connection, bean_id: str) -> dict[str, Any]:
    row = conn.execute("SELECT * FROM beans WHERE bean_id = ?", (bean_id,)).fetchone()
    if row is None:
        _raise_http(404, "not_found", f"unknown bean_id {bean_id!r}")
    return _bean_dict(row)


def _recipe_counts(conn: sqlite3.Connection) -> Counter[str]:
    counts: Counter[str] = Counter()
    for row in conn.execute("SELECT metadata_json FROM recipes WHERE archived_at IS NULL"):
        bean_id = _json_object(row["metadata_json"]).get("bean_id")
        if isinstance(bean_id, str):
            counts[bean_id] += 1
    return counts


def _normalize_bean(row_dict: dict[str, Any], recipe_count: int) -> dict[str, Any]:
    meta = row_dict["metadata"]
    status = meta.get("status")
    raw_recipe = meta.get("xpod_recipe")
    return {
        **row_dict,
        "status": status if isinstance(status, str) and status in _STATUS_RANK else "in_stock",
        "roaster": meta.get("roaster"),
        "weight_g": meta.get("weight_g"),
        "remaining_g": meta.get("remaining_g"),
        "pack_unit": meta.get("pack_unit"),
        "pack_size_g": meta.get("pack_size_g"),
        "weight_baseline_at": meta.get("weight_baseline_at"),
        "notes": meta.get("notes"),
        "xpod_xid": _meta_xpod_xid(meta),
        "xpod_recipe": raw_recipe if isinstance(raw_recipe, dict) else None,
        "recipe_count": recipe_count,
    }


def _ensure_unique_xpod_xid(
    conn: sqlite3.Connection, xpod_xid: str | None, *, exclude_bean_id: str | None = None
) -> None:
    if not xpod_xid:
        return
    for row in conn.execute("SELECT bean_id, metadata_json FROM beans"):
        if exclude_bean_id is not None and row["bean_id"] == exclude_bean_id:
            continue
        if _meta_xpod_xid(_json_object(row["metadata_json"])) == xpod_xid:
            _raise_http(
                409,
                "conflict",
                f"xpod_xid {xpod_xid!r} is already assigned to another bean",
            )


def list_normalized_beans(
    conn: sqlite3.Connection, query: str | None = None, status: BeanStatus | None = None
) -> list[dict[str, Any]]:
    counts = _recipe_counts(conn)
    needle = (query or "").strip().casefold()
    beans = []
    for row in conn.execute("SELECT * FROM beans ORDER BY updated_at DESC"):
        bean = _normalize_bean(_bean_dict(row), counts[row["bean_id"]])
        if status and bean["status"] != status:
            continue
        if needle and not any(
            needle in str(bean[key] or "").casefold()
            for key in ("name", "origin", "flavor_notes", "roaster", "process", "notes")
        ):
            continue
        beans.append(bean)
    # Stable sort keeps the most recently updated beans first within each status.
    beans.sort(key=lambda bean: _STATUS_RANK[bean["status"]])
    return beans


def _current_history_high_watermark(conn: sqlite3.Connection) -> int:
    return conn.execute("SELECT COALESCE(MAX(id), 0) FROM history_events").fetchone()[0]


def _set_baseline(conn: sqlite3.Connection, meta: dict[str, Any], remaining: float | None) -> None:
    if remaining is None:
        for key in ("remaining_g", "weight_baseline_at", "bridge_cursor_id"):
            meta.pop(key, None)
    else:
        meta["remaining_g"] = remaining
        meta["weight_baseline_at"] = utc_now()
        meta["bridge_cursor_id"] = _current_history_high_watermark(conn)


def _valid_grams(value: Any) -> bool:
    return isinstance(value, (int, float)) and not isinstance(value, bool) and 0 < value <= 500


def _normalize_pack(meta: dict[str, Any], body: _BeanFields) -> None:
    if meta.get("pack_unit") is None:
        # Clearing the unit drops an inherited size, but never discard a newly supplied size.
        if body.pack_size_g is not None:
            _raise_http(422, "validation", "pack_size_g requires pack_unit")
        meta.pop("pack_unit", None)
        meta.pop("pack_size_g", None)
    elif not _valid_grams(meta.get("pack_size_g")):
        _raise_http(422, "validation", "pack_unit requires a positive pack_size_g")


def _deduct(meta: dict[str, Any], grams: float) -> float:
    # Consumption never resets the manual baseline or skips pending Bridge events.
    old = float(meta["remaining_g"])
    meta["remaining_g"] = round(max(0.0, old - grams), 1)
    return round(old - meta["remaining_g"], 1)


def _save_metadata(conn: sqlite3.Connection, bean: dict[str, Any]) -> None:
    conn.execute(
        "UPDATE beans SET metadata_json = ?, updated_at = ? WHERE bean_id = ?",
        (canonical_json(bean["metadata"]), bean["updated_at"], bean["bean_id"]),
    )


_BRIDGE_BREWS = """
    SELECT h.id, h.dedupe_key, h.workflow_id, h.recorded_at, w.snapshot_json, r.metadata_json
    FROM history_events h
    JOIN workflows w ON w.workflow_id = h.workflow_id
    JOIN recipe_revisions rr ON rr.revision_id = w.recipe_revision_id
    JOIN recipes r ON r.recipe_id = rr.recipe_id
    WHERE h.id > ? AND h.event_kind = 'workflow' AND h.outcome = 'completed'
      AND h.workflow_id IS NOT NULL
    ORDER BY h.id ASC
"""


def sync_bridge_brews_in_tx(conn: sqlite3.Connection) -> tuple[list[dict], int]:
    """Settle the current recipe links. Caller holds the write transaction."""

    high = _current_history_high_watermark(conn)
    tracked = {}
    cursors = {}
    for row in conn.execute("SELECT * FROM beans"):
        bean = _bean_dict(row)
        meta = bean["metadata"]
        if meta.get("remaining_g") is not None:
            tracked[bean["bean_id"]] = bean
            # A legacy bag without a baseline must not inherit historical brews.
            cursors[bean["bean_id"]] = int(meta.get("bridge_cursor_id", high))
    if not tracked:
        return [], high

    deductions = []
    changed = set()
    min_cursor = min(cursors.values())
    if min_cursor < high:
        for event in conn.execute(_BRIDGE_BREWS, (min_cursor,)):
            bean_id = _json_object(event["metadata_json"]).get("bean_id")
            if (
                not isinstance(bean_id, str)
                or bean_id not in tracked
                or event["id"] <= cursors[bean_id]
            ):
                continue
            bean = tracked[bean_id]
            meta = bean["metadata"]
            dose = meta.get("pack_size_g")
            if not meta.get("pack_unit") or not _valid_grams(dose):
                dose = _json_object(event["snapshot_json"]).get("dose_g")
                if not _valid_grams(dose):
                    continue
            old = float(meta["remaining_g"])
            deducted = _deduct(meta, float(dose))
            if meta["remaining_g"] != old:
                changed.add(bean_id)
            if deducted > 0 or old > 0:
                deductions.append(
                    {
                        "bean_id": bean_id,
                        "bean_name": bean["name"],
                        "workflow_id": event["workflow_id"],
                        "grams": deducted,
                        "remaining_g": meta["remaining_g"],
                    }
                )

    # Advance even for unrelated or invalid events; cursor-only writes must not reorder bags.
    for bean_id, bean in tracked.items():
        meta = bean["metadata"]
        if bean_id in changed or meta.get("bridge_cursor_id") != high:
            meta["bridge_cursor_id"] = high
            if bean_id in changed:
                bean["updated_at"] = utc_now()
            _save_metadata(conn, bean)
    return deductions, high


@router.get("")
def list_beans(query: str | None = None, status: BeanStatus | None = None) -> dict[str, Any]:
    with _bean_transaction() as (_, conn):
        beans = list_normalized_beans(conn, query, status)
    return {"count": len(beans), "beans": beans}


@router.post("")
def create_bean(body: CreateBeanBody) -> dict[str, Any]:
    meta = body.model_dump(include=_META_FIELDS, exclude_none=True)
    _normalize_pack(meta, body)
    remaining = body.remaining_g
    if body.weight_g is not None and "remaining_g" not in body.model_fields_set:
        remaining = round(body.weight_g, 1)
    with _bean_transaction() as (store, conn):
        _ensure_unique_xpod_xid(conn, meta.get("xpod_xid"))
        _set_baseline(conn, meta, remaining)
        bean = store.upsert_bean(**body.model_dump(include=_COLUMNS), metadata=meta)
        return {"bean": _normalize_bean(bean, _recipe_counts(conn)[bean["bean_id"]])}


@router.post("/sync-brews")
def sync_brews() -> dict[str, Any]:
    with _bean_transaction() as (_, conn):
        deductions, _ = sync_bridge_brews_in_tx(conn)
        return {
            "synced_count": len(deductions),
            "deductions": deductions,
            "beans": list_normalized_beans(conn),
        }


@router.patch("/{bean_id}")
def update_bean(bean_id: str, body: UpdateBeanBody) -> dict[str, Any]:
    with _bean_transaction() as (_, conn):
        bean = _get_bean(conn, bean_id)
        bean.update(body.model_dump(include=_COLUMNS, exclude_unset=True))
        meta = bean["metadata"]
        prev_xpod_xid = _meta_xpod_xid(meta)
        meta.update(
            body.model_dump(
                include=_META_FIELDS - {"xpod_xid", "xpod_recipe"},
                exclude_unset=True,
            )
        )
        if "xpod_xid" in body.model_fields_set:
            if body.xpod_xid is None:
                meta.pop("xpod_xid", None)
            else:
                meta["xpod_xid"] = body.xpod_xid
        if "xpod_recipe" in body.model_fields_set:
            if body.xpod_recipe is None:
                meta.pop("xpod_recipe", None)
            else:
                meta["xpod_recipe"] = body.xpod_recipe.model_dump(exclude_none=True)
        new_xpod_xid = _meta_xpod_xid(meta)
        if (
            "xpod_xid" in body.model_fields_set
            and "xpod_recipe" not in body.model_fields_set
            and new_xpod_xid is not None
            and new_xpod_xid != prev_xpod_xid
        ):
            existing_recipe = meta.get("xpod_recipe")
            if isinstance(existing_recipe, dict):
                raw_pods_xid = existing_recipe.get("pods_xid")
                if isinstance(raw_pods_xid, str):
                    norm_pods_xid = _clean_xpod_str(raw_pods_xid).upper()
                    if norm_pods_xid and norm_pods_xid != new_xpod_xid:
                        meta.pop("xpod_recipe", None)
        _normalize_pack(meta, body)
        _ensure_unique_xpod_xid(conn, new_xpod_xid, exclude_bean_id=bean_id)
        if "remaining_g" in body.model_fields_set:
            remaining = None if body.remaining_g is None else round(body.remaining_g, 1)
            _set_baseline(conn, meta, remaining)
        bean["updated_at"] = utc_now()
        conn.execute(
            """
            UPDATE beans SET name = :name, origin = :origin, process = :process,
                roast_level = :roast_level, altitude = :altitude, flavor_notes = :flavor_notes,
                roast_date = :roast_date, metadata_json = :metadata_json, updated_at = :updated_at
            WHERE bean_id = :bean_id
            """,
            {**bean, "metadata_json": canonical_json(meta)},
        )
        return {"bean": _normalize_bean(bean, _recipe_counts(conn)[bean_id])}


@router.delete("/{bean_id}")
def delete_bean(bean_id: str) -> dict[str, Any]:
    with _bean_transaction() as (_, conn):
        _get_bean(conn, bean_id)
        conn.execute("DELETE FROM beans WHERE bean_id = ?", (bean_id,))
        unlinked = 0
        rows = conn.execute(
            "SELECT recipe_id, metadata_json FROM recipes WHERE metadata_json LIKE ?",
            (f"%{bean_id}%",),
        ).fetchall()
        for row in rows:
            meta = _json_object(row["metadata_json"])
            if meta.get("bean_id") == bean_id:
                meta.pop("bean_id")
                conn.execute(
                    "UPDATE recipes SET metadata_json = ? WHERE recipe_id = ?",
                    (canonical_json(meta), row["recipe_id"]),
                )
                unlinked += 1
    return {"deleted": True, "bean_id": bean_id, "unlinked_recipes": unlinked}


@router.post("/{bean_id}/consume")
def consume_bean(bean_id: str, body: ConsumeBeanBody) -> dict[str, Any]:
    with _bean_transaction() as (_, conn):
        bean = _get_bean(conn, bean_id)
        meta = bean["metadata"]
        if body.expected_xpod_xid is not None and body.expected_xpod_xid != _meta_xpod_xid(meta):
            _raise_http(409, "conflict", "bean xpod_xid mismatch")
        untracked = meta.get("remaining_g") is None
        keys = list(meta.get("consumed_keys") or [])
        duplicate = not untracked and body.dedupe_key is not None and body.dedupe_key in keys
        deducted = 0.0
        if not untracked and not duplicate:
            deducted = _deduct(meta, body.grams)
            if body.dedupe_key:
                keys.append(body.dedupe_key)
                meta["consumed_keys"] = keys[-200:]
            if body.mark_finished_if_empty and meta["remaining_g"] <= 0:
                meta["status"] = "finished"
            bean["updated_at"] = utc_now()
            _save_metadata(conn, bean)
        return {
            "bean": _normalize_bean(bean, _recipe_counts(conn)[bean_id]),
            "deducted_g": deducted,
            "duplicate": duplicate,
            "skipped_untracked": untracked,
        }
