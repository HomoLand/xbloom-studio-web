"""Validated, immutable MCP knowledge snapshots. Never discover sibling checkouts."""

from __future__ import annotations

import hashlib
import logging
import os
from dataclasses import dataclass
from pathlib import Path

from xbloom_knowledge import (
    KnowledgeError,
    build_manifest,
    validate_bundle,
    validate_manifest_data,
)


class KnowledgeUnavailableError(RuntimeError):
    """An explicitly configured bundle is missing, incomplete or invalid."""


_REQUIRED = {"skill", "recipe-design", "recipe-schema", "tea-brewing"}
_FILES = {
    "skill": "SKILL.md",
    "recipe-design": "references/recipe-design.md",
    "recipe-baselines": "references/recipe-baselines.md",
    "recipe-schema": "references/recipe-schema.md",
    "web-enrichment": "references/web-enrichment.md",
    "tea-brewing": "references/tea-brewing.md",
}


@dataclass(frozen=True)
class KnowledgeBundle:
    root: Path
    version: str
    content_hash: str
    source: str
    skill_md: str
    recipe_design_md: str
    recipe_schema_md: str
    tea_brewing_md: str
    recipe_baselines_md: str = ""
    web_enrichment_md: str = ""

    def resources(self) -> dict[str, str]:
        return {
            f"xbloom://knowledge/{slug}": text
            for slug in _FILES
            if (text := getattr(self, slug.replace("-", "_") + "_md"))
        }

    def provenance(self) -> dict[str, str]:
        return {
            "knowledge_version": self.version,
            "knowledge_content_hash": self.content_hash,
            "knowledge_source": self.source,
        }


def load_knowledge_bundle(
    *, knowledge_dir: str | None, knowledge_dev_root: str | None
) -> KnowledgeBundle:
    configured = knowledge_dir or knowledge_dev_root
    if not configured:
        raise KnowledgeUnavailableError("no knowledge bundle configured")
    try:
        root = Path(configured).expanduser().resolve()
        if knowledge_dir or (root / "manifest.json").is_file():
            manifest = validate_bundle(root)
        else:
            manifest = validate_manifest_data(root, build_manifest(root, version="dev"))
        if not manifest.get("version") or not manifest.get("content_hash"):
            raise KnowledgeUnavailableError("incomplete knowledge manifest")
        texts = {}
        for slug, relative in _FILES.items():
            expected = manifest["files"].get(relative)
            if not expected and slug not in _REQUIRED:
                continue
            # Verify the bytes we actually publish, not just the earlier filesystem scan.
            data = (root / relative).read_bytes()
            if not expected or hashlib.sha256(data).hexdigest() != expected:
                raise KnowledgeUnavailableError("missing or modified knowledge file")
            texts[slug.replace("-", "_") + "_md"] = data.decode("utf-8")
        return KnowledgeBundle(
            root=root,
            version=str(manifest["version"]),
            content_hash=manifest["content_hash"],
            source="bundle" if knowledge_dir else "dev_root",
            **texts,
        )
    except (KnowledgeError, OSError, ValueError, TypeError) as exc:
        raise KnowledgeUnavailableError("knowledge bundle validation failed") from exc


def load_optional_knowledge_bundle_from_env() -> KnowledgeBundle | None:
    directory = os.environ.get("XBLOOM_KNOWLEDGE_DIR", "").strip()
    dev = os.environ.get("XBLOOM_KNOWLEDGE_DEV_ROOT", "").strip()
    if not directory and not dev:
        return None
    try:
        return load_knowledge_bundle(knowledge_dir=directory, knowledge_dev_root=dev)
    except KnowledgeUnavailableError:
        logging.getLogger(__name__).warning(
            "Invalid knowledge bundle; knowledge resources disabled"
        )
        return None
