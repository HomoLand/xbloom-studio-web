"""Deterministic unit normalization for recipe candidates.

Applied before core object construction. Does not invent missing required fields.
"""

from __future__ import annotations

import math
import re
from typing import Any

import yaml
from xbloom_storage import StorageError, canonicalize_recipe_content

from public_contract import redact_paths, reject_browser_unsafe_payload

MAX_RECIPE_BYTES = 32768

_NUMBER_RE = re.compile(
    r"^\s*([+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?)\s*"
    r"(g|gram|grams|ml|milliliter|milliliters|mL|c|C|°c|°C|celsius|s|sec|secs|second|seconds|rpm)?\s*$",
    re.IGNORECASE,
)


def _to_number(value: Any) -> Any:
    if isinstance(value, bool):
        return value
    if isinstance(value, (int, float)):
        return value
    if not isinstance(value, str):
        return value
    text = value.strip()
    if text.upper() in {"RT", "BP"}:
        return text.upper()
    match = _NUMBER_RE.match(text)
    if not match:
        return value
    num_s = match.group(1)
    try:
        number: float | int
        if "." in num_s or "e" in num_s.lower():
            number = float(num_s)
        else:
            number = int(num_s)
    except ValueError:
        return value
    if isinstance(number, float) and not math.isfinite(number):
        raise ValueError("recipe numbers must be finite")
    return number


def _normalize_temp(value: Any) -> Any:
    if isinstance(value, str):
        upper = value.strip().upper()
        if upper in {"RT", "BP"}:
            return upper
        # "93C" / "93°C"
        cleaned = value.strip().replace("°", "")
        if cleaned.upper().endswith("C"):
            cleaned = cleaned[:-1]
        return _to_number(cleaned)
    return _to_number(value)


def _normalize_mapping(
    data: dict[str, Any], numeric_keys: set[str], temp_keys: set[str]
) -> dict[str, Any]:
    out: dict[str, Any] = {}
    for key, value in data.items():
        if key in temp_keys:
            out[key] = _normalize_temp(value)
        elif key in numeric_keys:
            out[key] = _to_number(value)
        else:
            out[key] = value
    return out


def normalize_recipe_candidate(candidate: dict[str, Any]) -> dict[str, Any]:
    """Return a shallow-normalized copy of a recipe candidate mapping.

    Converts common string forms like ``"15g"``, ``"93C"``, ``"3.0 ml/s"`` into
    bare numbers (or ``RT``/``BP``). Unknown shapes are left unchanged for
    subsequent schema/core validation to reject.
    """

    if not isinstance(candidate, dict):
        raise TypeError("recipe candidate must be a dict")

    top_numeric = {
        "dose_g",
        "grind",
        "ratio",
        "water_ml",
        "hot_water_ml",
        "bypass_ml",
        "ice_g",
        "leaf_g",
        "output_ml_per_steep",
    }
    top_temp = {"bypass_temp_c"}
    out = _normalize_mapping(dict(candidate), top_numeric, top_temp)
    if "kind" in out and isinstance(out["kind"], str):
        out["kind"] = out["kind"].strip().lower()
        if out["kind"] in {"iced", "flash", "japanese-iced", "japanese-iced-coffee"}:
            out["kind"] = "flash-brew"
    elif "leaf_g" not in out and "output_ml_per_steep" not in out:
        out["kind"] = "hot"

    pours = out.get("pours")
    if isinstance(pours, list):
        pour_numeric = {"ml", "pause_s", "rpm", "flow_ml_s"}
        pour_temp = {"temp_c"}
        normalized_pours: list[Any] = []
        for pour in pours:
            if isinstance(pour, dict):
                np = _normalize_mapping(dict(pour), pour_numeric, pour_temp)
                if isinstance(np.get("pattern"), str):
                    np["pattern"] = np["pattern"].strip().lower()
                if isinstance(np.get("vibration"), str):
                    np["vibration"] = np["vibration"].strip().lower()
                # flow may arrive as "3.2 ml/s"
                flow = np.get("flow_ml_s")
                if isinstance(flow, str) and flow.strip().lower().endswith("ml/s"):
                    np["flow_ml_s"] = _to_number(flow.strip()[:-4])
                normalized_pours.append(np)
            else:
                normalized_pours.append(pour)
        out["pours"] = normalized_pours

    # Default dripper for coffee when omitted (core allows missing; schema recommends Omni).
    if out.get("kind") != "tea" and "leaf_g" not in out and not out.get("dripper"):
        out["dripper"] = "Omni Dripper 2"

    return out


def _content_summary(canonical: dict[str, Any], storage_kind: str) -> dict[str, Any]:
    """Compact summary fields for templates / list helpers (no paths)."""

    pours = canonical.get("pours")
    pour_count = len(pours) if isinstance(pours, list) else 0
    domain_kind = str(canonical.get("kind") or storage_kind)
    summary: dict[str, Any] = {
        "name": canonical.get("name"),
        "kind": domain_kind,
        "pours": pour_count,
    }
    if storage_kind == "tea" or domain_kind == "tea":
        summary["leaf_g"] = canonical.get("leaf_g")
        summary["output_ml_per_steep"] = canonical.get("output_ml_per_steep")
    else:
        summary["dose_g"] = canonical.get("dose_g")
        summary["grind"] = canonical.get("grind")
        summary["water_ml"] = canonical.get("water_ml")
        if canonical.get("hot_water_ml") is not None:
            summary["hot_water_ml"] = canonical.get("hot_water_ml")
        if canonical.get("ice_g") is not None:
            summary["ice_g"] = canonical.get("ice_g")
    return summary


def _check_yaml_tree(value: Any) -> None:
    # SafeLoader still supports cycles, alias expansion and non-JSON scalars.
    # Bound traversal before the recursive public-contract and core validators.
    pending = [value]
    count = 0
    while pending:
        item = pending.pop()
        count += 1
        if count + len(pending) > MAX_RECIPE_BYTES:
            raise ValueError("recipe YAML is too complex")
        if isinstance(item, dict):
            if not all(isinstance(key, str) for key in item):
                raise ValueError("recipe keys must be strings")
            pending.extend(item.values())
        elif isinstance(item, list):
            pending.extend(item)
        elif isinstance(item, float) and not math.isfinite(item):
            raise ValueError("recipe numbers must be finite")
        elif item is not None and not isinstance(item, (str, int, float)):
            raise ValueError("unsupported YAML value")


_CODE_FENCE_RE = re.compile(
    r"^\s*```(?:ya?ml|json)?\s*\r?\n([\s\S]*?)\r?\n```\s*$",
    re.IGNORECASE,
)


def _unwrap_code_fence(raw: str) -> str:
    match = _CODE_FENCE_RE.match(raw)
    return match.group(1) if match else raw


def validate_recipe_content(content: dict[str, Any] | str) -> dict[str, Any]:
    """Shared HTTP and remote MCP import; only core decides domain validity."""
    try:
        if isinstance(content, str):
            if len(content.encode("utf-8")) > MAX_RECIPE_BYTES:
                raise ValueError("recipe exceeds 32768 UTF-8 bytes")
            content = yaml.safe_load(_unwrap_code_fence(content))
            _check_yaml_tree(content)
        if not isinstance(content, dict):
            return {"valid": False, "error": "recipe must be a mapping"}
        reject_browser_unsafe_payload(content)
        canonical, storage_kind = canonicalize_recipe_content(normalize_recipe_candidate(content))
    except (yaml.YAMLError, RecursionError, TypeError, OverflowError, AttributeError):
        # Parser diagnostics can include verbatim lines from the source document.
        return {"valid": False, "error": "invalid YAML/JSON recipe"}
    except (ValueError, StorageError) as exc:
        return {"valid": False, "error": redact_paths(str(exc))}
    return {
        "valid": True,
        "kind": canonical.get("kind") or storage_kind,
        "storage_kind": storage_kind,
        "content": canonical,
        "summary": _content_summary(canonical, storage_kind),
    }
