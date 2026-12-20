"""Read-only, fail-safe local bean cabinet context for design prompts (B3).

Never creates ``state.db`` when missing, never writes to SQLite, caps output at
2000 characters, and redacts absolute local paths before returning. Callers
must wrap the returned text inside ``_fence_untrusted("local_bean_cabinet", ...)``
so user-editable SQLite notes cannot bypass prompt-injection containment.
"""

from __future__ import annotations

import json
import logging
import re
import sqlite3
from datetime import date
from pathlib import Path
from typing import Any

logger = logging.getLogger(__name__)

MAX_CABINET_CONTEXT_CHARS = 2000
MAX_BEAN_NOTES_CHARS = 200
MAX_HISTORY_NOTE_CHARS = 120
MAX_MATCHED_BEANS = 5
MAX_RECIPES_PER_BEAN = 3
MAX_SUMMARY_BEANS = 8
MAX_HISTORY_EVENTS = 10

_ACTIVE_STATUSES = frozenset({"in_stock", "frozen"})
_DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")
_TOKEN_RE = re.compile(r"[A-Za-z0-9]{2,}|[\u4e00-\u9fff]{2,}")
_STOP_WORDS = frozenset(
    {
        "the",
        "and",
        "for",
        "with",
        "from",
        "that",
        "this",
        "coffee",
        "bean",
        "beans",
        "roast",
        "roaster",
        "drip",
        "brew",
        "pour",
        "recipe",
        "design",
        "hot",
        "iced",
        "flash",
        "washed",
        "natural",
        "honey",
        "light",
        "medium",
        "dark",
        "咖啡",
        "豆子",
        "咖啡豆",
        "配方",
        "设计",
        "冲煮",
        "手冲",
        "帮我",
        "一杯",
        "怎么",
        "想要",
        "一个",
        "水洗",
        "日晒",
        "蜜处理",
        "浅烘",
        "中烘",
        "深烘",
        "中浅",
        "中深",
    }
)


def _collapse(value: Any, *, max_chars: int) -> str:
    text = re.sub(r"\s+", " ", str(value or "")).strip()
    if len(text) > max_chars:
        return text[: max(0, max_chars - 1)].rstrip() + "…"
    return text


def _age_days(roast_date: Any, today: date) -> int | None:
    if not isinstance(roast_date, str):
        return None
    cleaned = roast_date.strip()
    if not _DATE_RE.match(cleaned):
        return None
    try:
        parsed = date.fromisoformat(cleaned)
    except ValueError:
        return None
    delta = (today - parsed).days
    return delta if delta >= 0 else None


def _tokens(text: str) -> set[str]:
    return {
        tok.casefold()
        for tok in _TOKEN_RE.findall(text or "")
        if tok.casefold() not in _STOP_WORDS
    }


def _bean_matches(bean: dict[str, Any], user_cf: str, user_tokens: set[str]) -> bool:
    if not user_cf:
        return False
    meta = bean.get("metadata") if isinstance(bean.get("metadata"), dict) else {}
    fields = [
        str(bean.get("name") or "").strip(),
        str(meta.get("roaster") or "").strip(),
        str(bean.get("origin") or "").strip(),
    ]
    for field in fields:
        if not field:
            continue
        field_cf = field.casefold()
        if len(field_cf) >= 2 and field_cf in user_cf:
            return True
        field_tokens = _tokens(field)
        if any(tok in user_cf for tok in field_tokens):
            return True
        if user_tokens and any(ut in field_cf for ut in user_tokens):
            return True
    return False


def _format_pour_summary(pour: Any) -> str:
    if not isinstance(pour, dict):
        return ""
    ml = pour.get("ml")
    temp = pour.get("temp_c")
    rpm = pour.get("rpm")
    vib = pour.get("vibration")
    parts = []
    if ml is not None:
        parts.append(f"{ml}ml")
    if temp is not None:
        parts.append(f"@{temp}C")
    head = "".join(parts)
    details = []
    if rpm is not None:
        details.append(f"{rpm}rpm")
    if vib:
        details.append(f"vib={vib}")
    if details:
        return f"{head}/{'/'.join(details)}" if head else "/".join(details)
    return head


def _format_recipe_line(recipe: dict[str, Any]) -> str:
    latest = recipe.get("latest_revision")
    content = latest.get("content") if isinstance(latest, dict) and isinstance(latest.get("content"), dict) else {}
    rname = _collapse(recipe.get("name") or content.get("name") or recipe.get("recipe_id"), max_chars=80)
    kind = _collapse(content.get("kind") or recipe.get("kind") or "coffee", max_chars=24)
    attrs = [kind]
    for key, label in (("grind", "grind"), ("ratio", "ratio"), ("water_ml", "water")):
        val = content.get(key)
        if val is not None:
            suffix = "ml" if key == "water_ml" else ""
            attrs.append(f"{label}={val}{suffix}")
    pours = content.get("pours")
    if isinstance(pours, list) and pours:
        pour_text = ", ".join(p for p in (_format_pour_summary(x) for x in pours[:5]) if p)
        if pour_text:
            attrs.append(f"pours=[{pour_text}]")
    return f"  Recipe: {rname} ({'; '.join(attrs)})"


def _format_bean_line(bean: dict[str, Any], today: date) -> str:
    meta = bean.get("metadata") if isinstance(bean.get("metadata"), dict) else {}
    name = _collapse(bean.get("name"), max_chars=80)
    status = str(meta.get("status") or "in_stock")
    fields = [f"status={status}"]
    for val, label in (
        (meta.get("roaster"), "roaster"),
        (bean.get("origin"), "origin"),
        (bean.get("process"), "process"),
        (bean.get("roast_level"), "roast"),
        (bean.get("altitude"), "alt"),
    ):
        if val:
            fields.append(f"{label}={_collapse(val, max_chars=60)}")
    roast_date = bean.get("roast_date")
    if roast_date:
        age = _age_days(roast_date, today)
        if age is not None:
            fields.append(f"roast_date={_collapse(roast_date, max_chars=16)} (age={age}d)")
        else:
            fields.append(f"roast_date={_collapse(roast_date, max_chars=16)}")
    remaining = meta.get("remaining_g")
    if remaining is not None:
        fields.append(f"remaining={remaining}g")
    flavor = bean.get("flavor_notes")
    if flavor:
        fields.append(f"flavor={_collapse(flavor, max_chars=100)}")
    notes = meta.get("notes")
    if notes:
        fields.append(f"notes={_collapse(notes, max_chars=MAX_BEAN_NOTES_CHARS)}")
    return f"- Bean: {name} | " + ", ".join(fields)


def _format_summary_line(bean: dict[str, Any], today: date) -> str:
    meta = bean.get("metadata") if isinstance(bean.get("metadata"), dict) else {}
    name = _collapse(bean.get("name"), max_chars=60)
    parts: list[str] = []
    status = str(meta.get("status") or "in_stock")
    if status == "frozen":
        parts.append("frozen")
    for val in (meta.get("roaster"), bean.get("process"), bean.get("roast_level")):
        if val:
            parts.append(_collapse(val, max_chars=40))
    age = _age_days(bean.get("roast_date"), today)
    if age is not None:
        parts.append(f"age={age}d")
    remaining = meta.get("remaining_g")
    if remaining is not None:
        parts.append(f"{remaining}g")
    return f"- {name}" + (f" ({', '.join(parts)})" if parts else "")


def _format_history_line(event: dict[str, Any]) -> str:
    parts = [f"outcome={_collapse(event.get('outcome') or 'unknown', max_chars=32)}"]
    elapsed = event.get("elapsed_s")
    if elapsed is None:
        elapsed = event.get("duration_s")
    if elapsed is None:
        elapsed = event.get("brew_time_s")
    if elapsed is not None:
        parts.append(f"elapsed={elapsed}s")
    rating = event.get("rating")
    if rating is not None:
        parts.append(f"rating={_collapse(rating, max_chars=16)}")
    rname = event.get("recipe_name")
    if rname:
        parts.append(f"recipe={_collapse(rname, max_chars=60)}")
    note = event.get("note")
    if note:
        parts.append(f"note={_collapse(note, max_chars=MAX_HISTORY_NOTE_CHARS)}")
    return "  Brew: " + ", ".join(parts)


def _event_matches_bean(
    event: dict[str, Any],
    bean: dict[str, Any],
    linked_recipes: list[dict[str, Any]],
) -> bool:
    ev_sha = str(event.get("recipe_sha256") or "").strip().casefold()
    ev_name = str(event.get("recipe_name") or "").strip().casefold()
    bean_name = str(bean.get("name") or "").strip().casefold()

    if bean_name and ev_name and bean_name in ev_name:
        return True
    for recipe in linked_recipes:
        rname = str(recipe.get("name") or "").strip().casefold()
        if rname and ev_name and (rname == ev_name or rname in ev_name):
            return True
        latest = recipe.get("latest_revision")
        if isinstance(latest, dict):
            rsha = str(latest.get("content_sha256") or "").strip().casefold()
            if rsha and ev_sha and rsha == ev_sha:
                return True
    return False


def _finalize(lines: list[str]) -> str | None:
    if not lines:
        return None
    from design.service import redact_public_string

    text = redact_public_string("\n".join(lines).strip())
    if not text:
        return None
    if len(text) > MAX_CABINET_CONTEXT_CHARS:
        text = text[: MAX_CABINET_CONTEXT_CHARS - 1].rstrip() + "…"
    return text


def _json_dict(raw: Any) -> dict[str, Any]:
    if not isinstance(raw, str) or not raw:
        return {}
    try:
        parsed = json.loads(raw)
    except json.JSONDecodeError:
        return {}
    return parsed if isinstance(parsed, dict) else {}


def _connect_readonly(db_path: Path) -> sqlite3.Connection:
    uri = db_path.resolve().as_uri() + "?mode=ro"
    conn = sqlite3.connect(uri, uri=True, timeout=1.0)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA query_only = ON")
    conn.execute("PRAGMA busy_timeout = 500")
    return conn


def _read_beans_ro(conn: sqlite3.Connection) -> list[dict[str, Any]]:
    try:
        rows = conn.execute(
            "SELECT bean_id, name, origin, process, roast_level, altitude, "
            "flavor_notes, roast_date, metadata_json "
            "FROM beans ORDER BY updated_at DESC"
        ).fetchall()
    except sqlite3.OperationalError:
        return []
    beans: list[dict[str, Any]] = []
    for row in rows:
        item = dict(row)
        item["metadata"] = _json_dict(item.pop("metadata_json", None))
        beans.append(item)
    return beans


def _read_recipes_ro(conn: sqlite3.Connection, *, limit: int = 200) -> list[dict[str, Any]]:
    try:
        rows = conn.execute(
            """
            SELECT r.recipe_id, r.name, r.kind, r.archived_at, r.metadata_json,
                   rev.content_json AS latest_content_json,
                   rev.content_sha256 AS latest_content_sha256
            FROM recipes r
            LEFT JOIN recipe_revisions rev
              ON rev.recipe_id = r.recipe_id
             AND rev.revision_number = (
                    SELECT MAX(rr.revision_number)
                    FROM recipe_revisions rr
                    WHERE rr.recipe_id = r.recipe_id
             )
            WHERE r.archived_at IS NULL
            ORDER BY r.updated_at DESC, r.recipe_id ASC
            LIMIT ?
            """,
            (limit,),
        ).fetchall()
    except sqlite3.OperationalError:
        return []
    recipes: list[dict[str, Any]] = []
    for row in rows:
        content = _json_dict(row["latest_content_json"])
        sha = row["latest_content_sha256"]
        recipes.append(
            {
                "recipe_id": row["recipe_id"],
                "name": row["name"],
                "kind": row["kind"],
                "archived_at": row["archived_at"],
                "metadata": _json_dict(row["metadata_json"]),
                "latest_revision": (
                    {"content": content, "content_sha256": sha}
                    if content or sha
                    else None
                ),
            }
        )
    return recipes


def _read_history_events_ro(conn: sqlite3.Connection, *, limit: int) -> list[dict[str, Any]]:
    try:
        rows = conn.execute(
            "SELECT payload_json FROM history_events ORDER BY id DESC LIMIT ?",
            (limit,),
        ).fetchall()
    except sqlite3.OperationalError:
        return []
    events: list[dict[str, Any]] = []
    for row in rows:
        payload = _json_dict(row["payload_json"])
        if payload:
            events.append(payload)
    return events


def build_cabinet_context(user_text: str) -> str | None:
    """Return compact, path-redacted local bean cabinet context or ``None``.

    Strictly read-only and fail-safe: opens existing SQLite files exclusively
    with ``mode=ro`` + ``PRAGMA query_only = ON``, never calls ``ensure_schema``
    or creates any database file, and returns ``None`` if unavailable.
    """

    try:
        from xbloom_history import DB_FILE_NAME, resolve_history_state_root
        from xbloom_storage import default_db_path

        db_path = default_db_path()
        if not db_path.is_file():
            return None

        history_db_path = resolve_history_state_root() / DB_FILE_NAME
        same_db = False
        try:
            same_db = history_db_path.resolve() == db_path.resolve()
        except OSError:
            same_db = False

        events: list[dict[str, Any]] = []
        conn = _connect_readonly(db_path)
        try:
            all_beans = _read_beans_ro(conn)
            active_beans = [
                b
                for b in all_beans
                if isinstance(b, dict)
                and str((b.get("metadata") or {}).get("status") or "in_stock") in _ACTIVE_STATUSES
            ]
            if not active_beans:
                return None
            recipes = _read_recipes_ro(conn, limit=200)
            if same_db:
                events = _read_history_events_ro(conn, limit=MAX_HISTORY_EVENTS)
        finally:
            conn.close()

        if not same_db and history_db_path.is_file():
            try:
                hist_conn = _connect_readonly(history_db_path)
                try:
                    events = _read_history_events_ro(hist_conn, limit=MAX_HISTORY_EVENTS)
                finally:
                    hist_conn.close()
            except Exception:
                events = []

        today = date.today()
        user_cf = (user_text or "").strip().casefold()
        user_tokens = _tokens(user_text or "")

        matched = [b for b in active_beans if _bean_matches(b, user_cf, user_tokens)]
        if matched:
            recipes_by_bean: dict[str, list[dict[str, Any]]] = {}
            for recipe in recipes:
                if not isinstance(recipe, dict) or recipe.get("archived_at"):
                    continue
                meta = recipe.get("metadata") if isinstance(recipe.get("metadata"), dict) else {}
                bid = meta.get("bean_id")
                if isinstance(bid, str) and bid.strip():
                    recipes_by_bean.setdefault(bid.strip(), []).append(recipe)

            lines: list[str] = ["Matched beans in local cabinet:"]
            for bean in matched[:MAX_MATCHED_BEANS]:
                lines.append(_format_bean_line(bean, today))
                bid = str(bean.get("bean_id") or "")
                linked = recipes_by_bean.get(bid, [])
                for recipe in linked[:MAX_RECIPES_PER_BEAN]:
                    lines.append(_format_recipe_line(recipe))
                matching_events = [
                    ev
                    for ev in events
                    if isinstance(ev, dict) and _event_matches_bean(ev, bean, linked)
                ]
                for ev in matching_events[:3]:
                    lines.append(_format_history_line(ev))
            return _finalize(lines)

        lines = ["Active local bean stash (no specific bean matched):"]
        for bean in active_beans[:MAX_SUMMARY_BEANS]:
            lines.append(_format_summary_line(bean, today))
        return _finalize(lines)
    except Exception:
        logger.debug("cabinet context unavailable", exc_info=True)
        return None
