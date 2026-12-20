"""Typed SQLite recipe CRUD routes (Phase B9).

SQLite via ``xbloom_storage.StateStore`` is authoritative. Each handler opens
and closes its own store on the same worker thread (no module-global connection
and no generator dependency that may tear down on another thread).

Browser-facing surfaces never accept or return local file paths. Templates are
read only from the server-side ``XBLOOM_ASSETS_DIR`` and core-validated before
exposure.
"""

from __future__ import annotations

import os
from collections.abc import Iterator
from contextlib import contextmanager
from pathlib import Path
from typing import Any, Literal

import yaml
from fastapi import APIRouter, HTTPException, Query
from pydantic import BaseModel, ConfigDict, Field, model_validator
from xbloom_storage import (
    StorageConflictError,
    StorageError,
    canonicalize_recipe_content,
    open_store,
)

from public_contract import (
    SafeValidationRoute,
    redact_paths,
    reject_browser_unsafe_payload,
)
from recipe_validation import _content_summary, validate_recipe_content

router = APIRouter(
    prefix="/api/recipes",
    tags=["recipes"],
    route_class=SafeValidationRoute,
)

_SOURCE_WEB = "web"
_CREATION_WEB = "web"


# ---------------------------------------------------------------------------
# StateStore lifecycle (same-thread open/close)
# ---------------------------------------------------------------------------


@contextmanager
def state_store() -> Iterator[Any]:
    """Open a StateStore for one request and always close it on the same thread."""

    store = open_store()
    try:
        yield store
    finally:
        store.close()


# ---------------------------------------------------------------------------
# Request models (extra fields forbidden + browser-unsafe rejection)
# ---------------------------------------------------------------------------


class StrictRequestModel(BaseModel):
    """Base for every B9 request body: forbid extras and unsafe browser data."""

    model_config = ConfigDict(extra="forbid")

    @model_validator(mode="before")
    @classmethod
    def _reject_browser_unsafe(cls, data: Any) -> Any:
        if data is not None:
            reject_browser_unsafe_payload(data)
        return data


class ValidateBody(BaseModel):
    """Legacy mappings keep their 422 guard; pasted text is checked after parsing."""

    model_config = ConfigDict(extra="forbid")
    content: dict[str, Any] | str

    @model_validator(mode="after")
    def _check_mapping(self) -> ValidateBody:
        if isinstance(self.content, dict):
            reject_browser_unsafe_payload(self.content)
        return self


class CreateRecipeBody(StrictRequestModel):
    content: dict[str, Any]
    bean_id: str | None = None
    name: str | None = None
    tags: list[str] | None = None
    provenance: dict[str, Any] | None = None


class CreateRevisionBody(StrictRequestModel):
    content: dict[str, Any]
    expected_parent_revision_id: str = Field(min_length=1)
    name: str | None = None
    tags: list[str] | None = None
    provenance: dict[str, Any] | None = None


class ArchiveRestoreBody(StrictRequestModel):
    expected_latest_revision_id: str = Field(min_length=1)


class RecipeBeanBody(StrictRequestModel):
    bean_id: str | None = Field(default=None, min_length=1, max_length=120)


class CloudSyncMetaBody(StrictRequestModel):
    """Persist or clear xBloom account cloud-sync linkage on a host recipe."""

    table_id: int | None = Field(default=None, ge=1)
    region: Literal["china", "international"] | None = None
    share_link: str | None = Field(default=None, max_length=500)

    @model_validator(mode="after")
    def _validate_cloud_meta(self) -> CloudSyncMetaBody:
        if self.table_id is not None and self.region is None:
            raise ValueError("region is required when table_id is set")
        if self.share_link is not None:
            cleaned = self.share_link.strip()
            self.share_link = cleaned or None
            if self.share_link and not self.share_link.startswith(("https://", "http://")):
                raise ValueError("share_link must be an http(s) URL")
        return self


# ---------------------------------------------------------------------------
# Error mapping / path hygiene
# ---------------------------------------------------------------------------


def _error_detail(category: str, message: str) -> dict[str, Any]:
    """Device-style detail: ``detail.category`` / ``detail.message`` (not nested)."""

    return {
        "category": category,
        "message": redact_paths(message),
    }


def _raise_http(status: int, category: str, message: str) -> None:
    raise HTTPException(status_code=status, detail=_error_detail(category, message))


def _map_storage_error(exc: StorageError) -> None:
    """Map StorageError / StorageConflictError to stable HTTP categories."""

    if isinstance(exc, StorageConflictError):
        _raise_http(409, "conflict", str(exc))
    msg = str(exc)
    lower = msg.lower()
    if "unknown recipe" in lower:
        _raise_http(404, "not_found", msg)
    # Validation / domain / forbidden provenance / bad args.
    _raise_http(400, "validation", msg)


def _metadata_from_tags(
    tags: list[str] | None,
    existing_metadata: dict[str, Any] | None = None,
) -> dict[str, Any] | None:
    """Merge browser-supplied tags into existing recipe metadata."""

    if tags is None:
        return None
    merged = dict(existing_metadata or {})
    merged["tags"] = list(tags)
    return merged


def _assets_dir() -> Path | None:
    configured = os.environ.get("XBLOOM_ASSETS_DIR", "").strip()
    if configured:
        return Path(configured).expanduser()
    return None


# ---------------------------------------------------------------------------
# Fixed routes (declared before dynamic {recipe_id})
# ---------------------------------------------------------------------------


@router.get("/templates")
def list_templates() -> dict[str, Any]:
    """List bundled recipe templates from server-side assets only.

    Returns ``template_id``, ``name``, ``kind``, summary fields, and canonical
    ``content``. Never returns file, path, assets_dir, or absolute paths.
    """

    templates: list[dict[str, Any]] = []
    assets = _assets_dir()
    if assets is None or not assets.is_dir():
        return {"templates": templates}

    for path in sorted(assets.glob("*.yaml")):
        if path.is_symlink() or not path.is_file():
            continue
        try:
            raw = path.read_text(encoding="utf-8")
            data = yaml.safe_load(raw)
        except Exception:
            continue
        if not isinstance(data, dict):
            continue
        try:
            canonical, storage_kind = canonicalize_recipe_content(data)
        except StorageError:
            # Skip non-recipe assets (e.g. bean-input.yaml).
            continue
        summary = _content_summary(canonical, storage_kind)
        domain_kind = str(canonical.get("kind") or summary["kind"])
        templates.append(
            {
                "template_id": path.stem,
                "name": str(canonical.get("name") or path.stem),
                "kind": domain_kind,
                **{
                    k: v
                    for k, v in summary.items()
                    if k not in {"name", "kind"}
                },
                "content": canonical,
            }
        )
    return {"templates": templates}


@router.post("/validate")
def validate_recipe(body: ValidateBody) -> dict[str, Any]:
    """Validate a recipe mapping or pasted YAML/JSON; never read a path."""

    return validate_recipe_content(body.content)


@router.get("")
@router.get("/")
def list_recipes(
    kind: Literal["coffee", "tea"] | None = Query(None),
    query: str | None = Query(None),
    limit: int = Query(50, ge=1, le=500),
    offset: int = Query(0, ge=0),
    include_archived: bool = Query(False),
) -> dict[str, Any]:
    """List recipes from StateStore (authoritative SQLite)."""

    try:
        with state_store() as store:
            recipes = store.list_recipes(
                kind=kind,
                query=query,
                limit=limit,
                offset=offset,
                include_archived=include_archived,
            )
    except StorageError as exc:
        _map_storage_error(exc)
        raise  # pragma: no cover
    return {"count": len(recipes), "recipes": recipes}


@router.post("")
@router.post("/")
def create_recipe(body: CreateRecipeBody) -> dict[str, Any]:
    """Atomically create a recipe plus its first immutable revision."""

    metadata = _metadata_from_tags(body.tags) or {}
    try:
        with state_store() as store, store.transaction():
            if body.bean_id:
                if store.get_bean(body.bean_id) is None:
                    _raise_http(404, "not_found", f"unknown bean_id {body.bean_id!r}")
                metadata["bean_id"] = body.bean_id
            result = store.create_recipe_with_revision(
                body.content,
                name=body.name,
                source=_SOURCE_WEB,
                provenance=body.provenance,
                metadata=metadata,
                creation_source=_CREATION_WEB,
            )
    except StorageError as exc:
        _map_storage_error(exc)
        raise  # pragma: no cover
    return result


# ---------------------------------------------------------------------------
# Dynamic recipe_id routes (after fixed paths)
# ---------------------------------------------------------------------------


@router.get("/{recipe_id}")
def get_recipe(recipe_id: str) -> dict[str, Any]:
    """Return one recipe plus its latest_revision; 404 if unknown."""

    try:
        with state_store() as store:
            recipe = store.get_recipe(recipe_id)
            if recipe is None:
                _raise_http(404, "not_found", f"unknown recipe_id {recipe_id!r}")
            latest = store.get_latest_recipe_revision(recipe_id)
    except StorageError as exc:
        _map_storage_error(exc)
        raise  # pragma: no cover
    return {"recipe": recipe, "latest_revision": latest}


@router.get("/{recipe_id}/revisions")
def list_revisions(recipe_id: str) -> dict[str, Any]:
    """Stable revision history; 404 if recipe unknown."""

    try:
        with state_store() as store:
            recipe = store.get_recipe(recipe_id)
            if recipe is None:
                _raise_http(404, "not_found", f"unknown recipe_id {recipe_id!r}")
            revisions = store.list_recipe_revisions(recipe_id)
    except StorageError as exc:
        _map_storage_error(exc)
        raise  # pragma: no cover
    return {"recipe_id": recipe_id, "count": len(revisions), "revisions": revisions}


@router.post("/{recipe_id}/revisions")
def create_revision(recipe_id: str, body: CreateRevisionBody) -> dict[str, Any]:
    """Create a new revision with mandatory expected-parent OCC (409 on stale)."""

    try:
        # A stale tags merge could restore a bean link that was just removed.
        with state_store() as store, store.transaction():
            metadata: dict[str, Any] | None = None
            if body.tags is not None:
                existing = store.get_recipe(recipe_id)
                if existing is None:
                    _raise_http(404, "not_found", f"unknown recipe_id {recipe_id!r}")
                metadata = _metadata_from_tags(body.tags, existing.get("metadata"))
            result = store.create_recipe_revision(
                recipe_id,
                body.content,
                expected_parent_revision_id=body.expected_parent_revision_id,
                name=body.name,
                source=_SOURCE_WEB,
                provenance=body.provenance,
                metadata=metadata,
                creation_source=_CREATION_WEB,
            )
    except StorageError as exc:
        _map_storage_error(exc)
        raise  # pragma: no cover
    return result


def _editable_recipe_metadata(store: Any, recipe_id: str) -> dict[str, Any]:
    existing = store.get_recipe(recipe_id)
    if existing is None:
        _raise_http(404, "not_found", f"unknown recipe_id {recipe_id!r}")
    if existing.get("archived_at"):
        _raise_http(409, "conflict", f"recipe {recipe_id!r} is archived")
    return dict(existing.get("metadata") or {})


@router.post("/{recipe_id}/bean")
def update_recipe_bean(recipe_id: str, body: RecipeBeanBody) -> dict[str, Any]:
    """Settle completed brews against the old link before changing it."""

    # beans imports the shared request and storage helpers from this module.
    from routes.beans import sync_bridge_brews_in_tx

    try:
        with state_store() as store, store.transaction() as conn:
            sync_bridge_brews_in_tx(conn)
            meta = _editable_recipe_metadata(store, recipe_id)
            if body.bean_id is None:
                meta.pop("bean_id", None)
            else:
                if store.get_bean(body.bean_id) is None:
                    _raise_http(404, "not_found", f"unknown bean_id {body.bean_id!r}")
                meta["bean_id"] = body.bean_id
            updated = store.upsert_recipe(recipe_id=recipe_id, metadata=meta)
            latest = store.get_latest_recipe_revision(recipe_id)
    except StorageError as exc:
        _map_storage_error(exc)
        raise  # pragma: no cover
    return {"recipe": {**updated, "latest_revision": latest}}


@router.post("/{recipe_id}/cloud-meta")
def update_cloud_meta(recipe_id: str, body: CloudSyncMetaBody) -> dict[str, Any]:
    """Update or clear xBloom cloud sync metadata without creating a revision."""

    try:
        with state_store() as store, store.transaction():
            meta = _editable_recipe_metadata(store, recipe_id)
            if body.table_id is None:
                meta.pop("cloud_sync", None)
            else:
                cloud_sync: dict[str, Any] = {
                    "table_id": int(body.table_id),
                    "region": body.region,
                }
                if body.share_link:
                    cloud_sync["share_link"] = body.share_link
                meta["cloud_sync"] = cloud_sync
            updated = store.upsert_recipe(recipe_id=recipe_id, metadata=meta)
            latest = store.get_latest_recipe_revision(recipe_id)
    except StorageError as exc:
        _map_storage_error(exc)
        raise  # pragma: no cover
    return {"recipe": {**updated, "latest_revision": latest}}


@router.post("/{recipe_id}/archive")
def archive_recipe(recipe_id: str, body: ArchiveRestoreBody) -> dict[str, Any]:
    """Soft-archive with mandatory latest-revision guard."""

    try:
        with state_store() as store:
            recipe = store.archive_recipe(
                recipe_id,
                expected_latest_revision_id=body.expected_latest_revision_id,
            )
    except StorageError as exc:
        _map_storage_error(exc)
        raise  # pragma: no cover
    return {"recipe": recipe}


@router.post("/{recipe_id}/restore")
def restore_recipe(recipe_id: str, body: ArchiveRestoreBody) -> dict[str, Any]:
    """Restore a previously archived recipe with mandatory latest-revision guard."""

    try:
        with state_store() as store:
            recipe = store.restore_recipe(
                recipe_id,
                expected_latest_revision_id=body.expected_latest_revision_id,
            )
    except StorageError as exc:
        _map_storage_error(exc)
        raise  # pragma: no cover
    return {"recipe": recipe}
