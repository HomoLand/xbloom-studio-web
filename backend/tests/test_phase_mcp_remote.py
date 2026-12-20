"""Track 1: exercise the actual stateless MCP transport, security gate and SQLite stores."""

from __future__ import annotations

import asyncio
import hashlib
import inspect
import json
import sqlite3
import threading
from contextlib import asynccontextmanager, closing
from datetime import datetime, timedelta
from unittest.mock import Mock

import pytest
import yaml
from fastapi.testclient import TestClient
from xbloom_ble.bridge import BridgeError
from xbloom_knowledge import build_manifest, write_manifest
from xbloom_storage import StorageError, default_db_path

import bridge_client
import main
import mcp_remote
import mcp_server
from routes import recipes
from tests.test_beans import _brew
from tests.test_phase_b9_recipes import VALID_COFFEE, _coffee
from tests.test_phase_c1_security import (
    _empty_lifespan,
    _lan_config,
    _loopback_config,
    _proxy_headers,
    lan_client,
    loopback_client,
)
from web_security.middleware import MCP_AUTH_SCOPE, MCP_AUTH_TOKEN_ID

TOKENS = "/api/auth/tokens"
MCP = "/api/mcp"
CABINET = "xbloom://cabinet/summary"
ACCEPT = {"Accept": "application/json, text/event-stream"}
TOOLS = {
    "beans_list",
    "beans_create",
    "beans_update",
    "beans_consume",
    "recipes_list",
    "recipes_get",
    "recipes_validate",
    "recipes_create",
    "recipes_add_revision",
    "recipes_bind_bean",
    "history_list",
    "catalog_search",
    "machine_status",
    "machine_coffee_load",
    "machine_coffee_start",
    "machine_control",
}


@pytest.fixture(autouse=True)
def isolated(monkeypatch, tmp_path):
    monkeypatch.setenv("XBLOOM_STATE_DIR", str(tmp_path / "state"))
    monkeypatch.delenv("XBLOOM_HISTORY_PATH", raising=False)


@pytest.fixture
def client(monkeypatch, tmp_path):
    with loopback_client(monkeypatch, tmp_path) as (api, _, _):
        yield api


def _bearer(token):
    return {"Authorization": f"Bearer {token}"}


def _rpc(client, method="tools/list", params=None, *, headers=None, path=MCP, status=200):
    response = client.post(
        path,
        headers={**ACCEPT, **(headers or {})},
        follow_redirects=False,
        json={"jsonrpc": "2.0", "method": method, "id": 1, "params": params or {}},
    )
    assert response.status_code == status, response.text
    if status != 200:
        return response.json()["error"]["code"]
    assert "mcp-session-id" not in response.headers
    assert response.headers["content-type"].startswith("application/json")
    body = response.json()
    assert "result" in body, body
    return body["result"]


def _call(client, tool, *, headers=None, error=None, **arguments):
    result = _rpc(client, "tools/call", {"name": tool, "arguments": arguments}, headers=headers)
    if error:
        assert result["isError"] is True, result
        text = result["content"][0]["text"]
        assert f"[{error}]" in text, text
        return text
    assert result["isError"] is False, result
    return result["structuredContent"]


def _read(client, uri):
    return _rpc(client, "resources/read", {"uri": uri})["contents"][0]["text"]


def test_token_management_contract_hash_expiry_and_revocation(monkeypatch, tmp_path):
    with lan_client(
        monkeypatch,
        tmp_path,
        config=_lan_config(lan_pairing_required=False),
        peer=("127.0.0.1", 1234),
    ) as (api, store, clock, _):
        assert api.get(TOKENS).json() == {"tokens": []}
        response = api.post(TOKENS, json={"label": "  Desktop  ", "expires_in_days": 1})
        assert response.status_code == 200 and response.headers["cache-control"] == "no-store"
        data = response.json()
        token, record = data["token"], data["record"]
        assert set(data) == {"token", "record"} and token.startswith("xbt_")
        assert set(record) == {
            "token_id",
            "label",
            "scope",
            "created_at",
            "expires_at",
            "last_used_at",
            "revoked_at",
        }
        assert record["label"] == "Desktop" and record["scope"] == "library"
        assert record["token_id"].startswith("agt_")
        assert record["last_used_at"] is record["revoked_at"] is None
        created = datetime.fromisoformat(record["created_at"])
        assert created.utcoffset() == timedelta(0)
        assert datetime.fromisoformat(record["expires_at"]) - created == timedelta(days=1)
        with closing(sqlite3.connect(store.db_path)) as conn:
            digest = conn.execute("SELECT token_hash FROM agent_tokens").fetchone()[0]
            assert digest == hashlib.sha256(token.encode()).hexdigest()
            assert token not in "".join(conn.iterdump())
            assert "idx_agent_tokens_hash" in {
                r[1] for r in conn.execute("PRAGMA index_list(agent_tokens)")
            }
        listing = api.get(TOKENS)
        assert listing.json() == {"tokens": [record]}
        assert listing.headers["cache-control"] == "no-store"
        assert token not in listing.text and digest not in listing.text
        _rpc(api, headers=_bearer(token))
        assert api.get(TOKENS).json()["tokens"][0]["last_used_at"] == record["created_at"]
        clock.advance(86400)
        assert _rpc(api, headers=_bearer(token), status=401) == "session_invalid"
        other = api.post(
            TOKENS, json={"label": "B", "scope": "control", "expires_in_days": None}
        ).json()
        assert other["record"]["expires_at"] is None
        tid = other["record"]["token_id"]
        revoked = api.post(f"{TOKENS}/{tid}/revoke")
        assert revoked.headers["cache-control"] == "no-store"
        assert revoked.json() == {
            "revoked": True,
            "token_id": tid,
            "revoked_at": record["expires_at"],
        }
        assert _rpc(api, headers=_bearer(other["token"]), status=401) == "session_invalid"
        assert api.post(f"{TOKENS}/agt_unknown/revoke").status_code == 404
        assert len(store.list_agent_tokens()) == 2


def test_token_request_validation(client):
    for bad in (
        {"label": " "},
        {"label": "x" * 81},
        {"scope": "admin"},
        {"extra": 1},
        *({"expires_in_days": value} for value in (0, 3651, True, "30", 1.5)),
    ):
        response = client.post(TOKENS, json={"label": "x", **bad})
        assert response.status_code == 422, bad
    assert client.get(TOKENS).json() == {"tokens": []}
    assert client.post(TOKENS, json={"label": "x" * 80, "expires_in_days": 3650}).status_code == 200


@pytest.mark.parametrize("pairing", [True, False])
def test_lan_browser_and_agent_auth_are_disjoint(monkeypatch, tmp_path, pairing):
    cfg = _lan_config(lan_pairing_required=pairing)
    with lan_client(monkeypatch, tmp_path, config=cfg) as (api, store, _, _):
        proxy = _proxy_headers()
        same_origin = {**proxy, "Origin": cfg.public_origin, "Sec-Fetch-Site": "same-origin"}
        assert _rpc(api, headers=proxy, status=401) == "auth_required"
        assert api.get(MCP + "/info", headers=proxy).status_code == (401 if pairing else 200)
        assert api.post("/api/auth/pairing/new", headers=proxy).status_code == 401
        assert (
            api.get(TOKENS, headers={**proxy, "Sec-Fetch-Site": "cross-site"}).status_code == 403
        )
        assert (
            api.get(TOKENS, headers={**proxy, "Sec-Fetch-Site": "same-site"}).status_code == 403
        )
        if pairing:
            assert api.get(TOKENS, headers=proxy).status_code == 401
            assert api.post(TOKENS, headers=same_origin, json={"label": "no"}).status_code == 401
            assert api.post(TOKENS + "/agt_any/revoke", headers=same_origin).status_code == 401
        else:
            # Trusted private-LAN browser can manage tokens when pairing is explicitly disabled,
            # while missing-Origin proxied mutations and cross-site requests stay blocked.
            no_origin = {k: v for k, v in proxy.items() if k.lower() != "origin"}
            assert api.get(TOKENS, headers=same_origin).json() == {"tokens": []}
            assert api.post(TOKENS, headers=no_origin, json={"label": "no-origin"}).status_code == 403
            lan_open = api.post(TOKENS, headers=same_origin, json={"label": "LAN-open"})
            assert lan_open.status_code == 200
            open_tid = lan_open.json()["record"]["token_id"]
            assert api.post(f"{TOKENS}/{open_tid}/revoke", headers=no_origin).status_code == 403
            assert api.post(f"{TOKENS}/{open_tid}/revoke", headers=same_origin).status_code == 200
        pairing_token = store.create_pairing(ttl_s=60, public_origin=cfg.public_origin).token
        paired = api.post("/api/auth/pair", headers=proxy, json={"token": pairing_token}).json()
        csrf = {**same_origin, "X-CSRF-Token": api.cookies[cfg.csrf_cookie_name]}
        assert _rpc(api, headers=csrf, status=401) == "auth_required"
        assert api.get(TOKENS, headers=proxy).status_code == 403
        assert api.post(TOKENS, headers=proxy, json={"label": "denied"}).status_code == 403
        assert len(api.get(TOKENS, headers=csrf).json()["tokens"]) == (0 if pairing else 1)
        data = api.post(TOKENS, headers=csrf, json={"label": "LAN"}).json()
        tid = data["record"]["token_id"]
        with closing(sqlite3.connect(store.db_path)) as conn:
            assert (
                conn.execute(
                    "SELECT created_by_session_id FROM agent_tokens WHERE token_id = ?", (tid,)
                ).fetchone()[0]
                == paired["session_id"]
            )
        bearer = {**proxy, **_bearer(data["token"])}
        assert _rpc(api, headers=bearer)["tools"]
        assert (
            _rpc(api, headers={**bearer, "X-Forwarded-Host": "invalid.test"}, status=403)
            == "network_denied"
        )
        assert (
            _rpc(api, headers={**bearer, "Origin": "https://invalid.test"}, status=403)
            == "origin_denied"
        )
        for path in ("/api/beans", "/api/auth/config", TOKENS, MCP + "/info"):
            assert api.get(path, headers={**csrf, **bearer}).status_code == 401
        assert api.post(f"{TOKENS}/{tid}/revoke", headers=proxy).status_code == 403
        assert api.post(f"{TOKENS}/{tid}/revoke", headers=csrf).status_code == 200
        assert _rpc(api, headers=bearer, status=401) == "session_invalid"


@pytest.mark.parametrize("pairing", [True, False])
def test_direct_lan_still_requires_bearer_and_local_host(monkeypatch, tmp_path, pairing):
    with lan_client(
        monkeypatch,
        tmp_path,
        config=_lan_config(lan_pairing_required=pairing),
        peer=("127.0.0.1", 1111),
    ) as (api, store, _, _):
        assert api.get(TOKENS).status_code == (401 if pairing else 200)
        assert api.post(TOKENS, json={"label": "local"}).status_code == (401 if pairing else 200)
        assert _rpc(api, status=401) == "auth_required"
        auth = _bearer(store.create_agent_token("local")["token"])
        assert (
            _rpc(api, headers={**auth, "Host": "studio.local.test"}, status=403) == "origin_denied"
        )
        assert _rpc(api, headers=auth)["tools"]


def test_loopback_host_origin_and_invalid_authorization_never_fallback(client):
    for host in ("localhost:8000", "127.0.0.1", "[::1]:8080", "testserver"):
        assert _rpc(client, headers={"Host": host})["tools"]
    for host in ("evil.test", "localhost.evil.test:8000", "evil@localhost", "localhost:invalid"):
        assert _rpc(client, headers={"Host": host}, status=403) == "origin_denied"
    assert _rpc(client, headers={"Origin": "https://evil.test"}, status=403) == "origin_denied"
    for value in ("", "Bearer", "Bearer xbt_invalid", "Basic bad", "Bearer a b"):
        assert _rpc(client, headers={"Authorization": value}, status=401) == "session_invalid"
    auth = _bearer(client.post(TOKENS, json={"label": "X"}).json()["token"])
    assert client.get(TOKENS, headers=auth).status_code == 401
    assert (
        client.post("/api/recipes", json={"content": VALID_COFFEE}, headers=auth).status_code == 401
    )


def test_stateless_transport_both_paths_and_repeated_composed_lifespan():
    entered, exited = [], []

    @asynccontextmanager
    async def injected(app):
        entered.append(app.state.mcp_asgi_app)
        yield
        exited.append(app.state.mcp_asgi_app)

    app = main.create_app(web_config=_loopback_config(), lifespan_handler=injected)
    for _ in range(2):
        with TestClient(app) as api:
            init = _rpc(
                api,
                "initialize",
                {
                    "protocolVersion": "2025-06-18",
                    "capabilities": {},
                    "clientInfo": {"name": "tests", "version": "1"},
                },
            )
            assert init["serverInfo"]["name"] == "xbloom-studio" and init["instructions"]
            for path in (MCP, MCP + "/"):
                tools = {t["name"]: t["inputSchema"] for t in _rpc(api, path=path)["tools"]}
                assert tools.keys() == TOOLS
                assert set(tools["machine_coffee_load"]["properties"]) == {
                    "recipe_revision_id",
                    "request_id",
                }
                assert tools["machine_coffee_load"]["required"] == ["recipe_revision_id"]
                assert "UpdateBeanBody" in tools["beans_update"]["$defs"]
            prompts = _rpc(api, "prompts/list")["prompts"]
            assert {p["name"] for p in prompts} == {
                "onboard_beans",
                "design_recipe",
                "dial_in_last_brew",
            }
            assert _rpc(
                api, "prompts/get", {"name": "design_recipe", "arguments": {"bean_query": "bean"}}
            )["messages"]
        assert app.state.mcp_asgi_app is None
    assert entered == exited and len(entered) == 2 and entered[0] is not entered[1]


def test_thread_ownership_and_context_reset(client, monkeypatch):
    loop_threads, workers, closed = set(), [], []
    original, original_call = recipes.open_store, mcp_remote._RemoteMCP.call_tool

    async def observe(self, *args, **kwargs):
        loop_threads.add(threading.get_ident())
        return await original_call(self, *args, **kwargs)

    def tracked_store():
        store = original()
        workers.append((threading.get_ident(), MCP_AUTH_SCOPE.get(), MCP_AUTH_TOKEN_ID.get()))
        close = store.close

        def tracked_close():
            closed.append(threading.get_ident())
            close()

        store.close = tracked_close
        return store

    monkeypatch.setattr(mcp_remote._RemoteMCP, "call_tool", observe)
    monkeypatch.setattr(recipes, "open_store", tracked_store)
    data = client.post(TOKENS, json={"label": "ctl", "scope": "control"}).json()
    _call(client, "beans_list", headers=_bearer(data["token"]))
    _call(client, "beans_list")
    assert [item[1:] for item in workers] == [
        ("control", data["record"]["token_id"]),
        ("library", None),
    ]
    assert [item[0] for item in workers] == closed and loop_threads.isdisjoint(closed)
    assert MCP_AUTH_SCOPE.get() is MCP_AUTH_TOKEN_ID.get() is None
    server = mcp_remote.build_remote_mcp_server()
    assert all(inspect.iscoroutinefunction(tool.fn) for tool in server._tool_manager.list_tools())


def test_scope_hardware_and_immutable_revision(client, monkeypatch):
    created = _call(client, "recipes_create", name=None, content=VALID_COFFEE)
    rid, first = created["recipe"]["recipe_id"], created["revision"]["revision_id"]
    _call(
        client,
        "recipes_add_revision",
        recipe_id=rid,
        expected_parent_revision_id=first,
        content=_coffee(name="new"),
    )
    library = _bearer(client.post(TOKENS, json={"label": "lib"}).json()["token"])
    control = _bearer(
        client.post(TOKENS, json={"label": "ctl", "scope": "control"}).json()["token"]
    )

    def load(**kwargs):
        with pytest.raises(RuntimeError):
            asyncio.get_running_loop()
        return {"workflow_id": "wf_1", "serial_number": "hidden"}

    mocked = Mock(side_effect=load)
    monkeypatch.setattr(bridge_client, "coffee_load", mocked)
    monkeypatch.setattr(bridge_client, "status", lambda: {"connected": False, "path": "/tmp/local"})
    assert _call(client, "machine_status", headers=library) == {"connected": False}
    for headers in (None, library):
        _call(
            client,
            "machine_coffee_load",
            headers=headers,
            recipe_revision_id=first,
            error="scope_denied",
        )
        _call(
            client,
            "machine_coffee_start",
            headers=headers,
            workflow_id="wf_1",
            confirmation="ok",
            error="scope_denied",
        )
        _call(
            client,
            "machine_control",
            headers=headers,
            action="stop",
            workflow_id="wf_1",
            error="scope_denied",
        )
    _call(client, "machine_coffee_load", headers=control, recipe_id=rid, error="validation")
    _call(
        client,
        "machine_coffee_load",
        headers=control,
        recipe_revision_id=first,
        recipe="other",
        error="validation",
    )
    mocked.assert_not_called()
    assert _call(
        client, "machine_coffee_load", headers=control, recipe_revision_id=first, request_id="req"
    ) == {"workflow_id": "wf_1"}
    mocked.assert_called_once_with(
        recipe_revision_id=first, request_id="req", address=None, scan_timeout=8.0
    )
    for action in ("coffee_start", "pause", "resume", "stop", "cancel"):
        fn = Mock(return_value={"ok": True})
        monkeypatch.setattr(bridge_client, action, fn)
        params = {"workflow_id": "wf_1", "request_id": "req2"}
        if action == "coffee_start":
            _call(client, "machine_coffee_start", headers=control, confirmation="ready", **params)
            fn.assert_called_once_with(confirmation="ready", **params)
        else:
            _call(client, "machine_control", headers=control, action=action, **params)
            fn.assert_called_once_with(
                **params, **({"emergency": False} if action in {"stop", "cancel"} else {})
            )
    mocked.side_effect = BridgeError("bad /tmp/secret.yaml", category="invalid_request")
    error = _call(
        client,
        "machine_coffee_load",
        headers=control,
        recipe_revision_id=first,
        error="invalid_request",
    )
    assert "secret" not in error


def test_bean_partial_updates_atomic_binding_and_settlement(client):
    a = _call(client, "beans_create", bean={"name": "A", "weight_g": 100})["bean"]
    b = _call(client, "beans_create", bean={"name": "B", "remaining_g": 80})["bean"]
    assert a["remaining_g"] == 100 and a["weight_baseline_at"]
    patch = _call(client, "beans_update", bean_id=a["bean_id"], patch={"notes": "citrus"})["bean"]
    assert patch["notes"] == "citrus" and patch["remaining_g"] == 100
    assert patch["weight_baseline_at"] == a["weight_baseline_at"]
    for _ in range(2):
        _call(client, "beans_consume", bean_id=b["bean_id"], grams=10, dedupe_key="retry")
    invalid = {"content": VALID_COFFEE, "bean_id": "missing"}
    response = client.post("/api/recipes", json=invalid)
    assert response.status_code == 404 and response.json()["detail"]["category"] == "not_found"
    _call(client, "recipes_create", name=None, error="not_found", **invalid)
    assert _call(client, "recipes_list")["count"] == 0
    recipe = _call(
        client,
        "recipes_create",
        name="test",
        content=yaml.safe_dump(VALID_COFFEE),
        bean_id=a["bean_id"],
        tags=["tag"],
        provenance={"creation_channel": "wrong", "note": "bag"},
    )
    rid, first = recipe["recipe"]["recipe_id"], recipe["revision"]["revision_id"]
    assert recipe["recipe"]["metadata"] == {"bean_id": a["bean_id"], "tags": ["tag"]}
    assert (
        recipe["recipe"]["source"] == "web"
        and recipe["revision"]["provenance"]["creation_channel"] == "mcp"
    )
    assert recipe["revision"]["provenance"]["note"] == "bag"
    other = client.post(
        "/api/recipes", json={"content": VALID_COFFEE, "bean_id": b["bean_id"]}
    ).json()
    assert other["recipe"]["metadata"]["bean_id"] == b["bean_id"]
    assert (
        _call(client, "recipes_list", bean_id=a["bean_id"], limit=1)["recipes"][0]["recipe_id"]
        == rid
    )
    with recipes.state_store() as store:
        _brew(store, first)
    _call(client, "recipes_bind_bean", recipe_id=rid, bean_id="missing", error="not_found")
    assert _call(client, "beans_list", query="citrus")["beans"][0]["remaining_g"] == 100
    _call(client, "recipes_bind_bean", recipe_id=rid, bean_id=b["bean_id"])
    assert {row["name"]: row["remaining_g"] for row in _call(client, "beans_list")["beans"]} == {
        "A": 85,
        "B": 70,
    }
    revision = {
        "recipe_id": rid,
        "expected_parent_revision_id": first,
        "content": _coffee(name="v2"),
    }
    new = _call(client, "recipes_add_revision", **revision)
    assert (
        new["recipe"]["source"] == "web"
        and new["revision"]["provenance"]["creation_channel"] == "mcp"
    )
    _call(client, "recipes_add_revision", error="conflict", **revision)
    detail = _call(client, "recipes_get", recipe_id=rid)
    assert detail["latest_revision"]["revision_id"] == new["revision"]["revision_id"]
    assert len(detail["revisions"]) == 2 and detail["revisions"][0]["revision_id"] == first
    assert detail["recipe"]["metadata"]["bean_id"] == b["bean_id"]
    _call(client, "recipes_bind_bean", recipe_id=rid, bean_id=None)
    assert "bean_id" not in _call(client, "recipes_get", recipe_id=rid)["recipe"]["metadata"]


def test_bound_recipe_failure_rolls_back_both_rows(client, monkeypatch):
    from xbloom_storage import StateStore

    bean = _call(client, "beans_create", bean={"name": "A"})["bean"]
    original = StateStore.create_recipe_with_revision

    def fail_after_insert(store, *args, **kwargs):
        created = original(store, *args, **kwargs)
        assert created["recipe"]["metadata"]["bean_id"] == bean["bean_id"]
        raise StorageError("injected failure after insert")

    monkeypatch.setattr(StateStore, "create_recipe_with_revision", fail_after_insert)
    body = {"content": VALID_COFFEE, "bean_id": bean["bean_id"]}
    assert client.post("/api/recipes", json=body).status_code == 400
    _call(client, "recipes_create", name=None, error="validation", **body)
    with closing(sqlite3.connect(default_db_path())) as db:
        assert db.execute("SELECT COUNT(*) FROM recipes").fetchone()[0] == 0
        assert db.execute("SELECT COUNT(*) FROM recipe_revisions").fetchone()[0] == 0


def test_validate_yaml_json_units_and_core_contract(client, monkeypatch):
    import recipe_validation

    core = Mock(wraps=recipe_validation.canonicalize_recipe_content)
    monkeypatch.setattr(recipe_validation, "canonicalize_recipe_content", core)
    candidate = _coffee(dose_g="15g")
    candidate.pop("dripper")
    candidate["pours"][1].update(temp_c="92°C", flow_ml_s="3.2 ml/s")
    for content in (candidate, yaml.safe_dump(candidate), json.dumps(candidate)):
        result = client.post("/api/recipes/validate", json={"content": content}).json()
        assert set(result) == {"valid", "kind", "storage_kind", "content", "summary"}
        assert result["valid"] and result["kind"] == "hot" and result["storage_kind"] == "coffee"
        assert result["summary"]["dose_g"] == 15 and result["summary"]["pours"] == 3
        assert result["content"]["dripper"] == "Omni Dripper 2"
        assert result["content"]["pours"][1]["flow_ml_s"] == 3.2
        assert result == _call(client, "recipes_validate", content=content)
    assert core.call_count == 6
    tea = {
        "kind": "tea",
        "name": "Tea",
        "leaf_g": "4g",
        "output_ml_per_steep": 120,
        "pours": [
            {"ml": 90, "temp_c": 85, "pattern": "circular", "pause_s": 20, "flow_ml_s": 3.5},
            {"ml": 90, "temp_c": 85, "pattern": "center", "pause_s": 15, "flow_ml_s": 3.5},
        ],
    }
    result = _call(client, "recipes_validate", content=tea)
    assert result["kind"] == result["storage_kind"] == "tea" and result["summary"]["leaf_g"] == 4
    for alias in ("japanese-iced", "japanese-iced-coffee", "iced", "flash"):
        iced = _coffee(kind=alias, ratio=10, hot_water_ml=150, ice_g="90g")
        for pour, ml in zip(iced["pours"], [40, 60, 50], strict=True):
            pour["ml"] = ml
        result = _call(client, "recipes_validate", content=iced)
        assert result["kind"] == "flash-brew" and result["summary"]["ice_g"] == 90


def test_validate_utf8_byte_boundary_and_bad_inputs(client):
    raw = json.dumps(VALID_COFFEE)
    exact = raw.ljust(32768)
    assert client.post("/api/recipes/validate", json={"content": exact}).json()["valid"]
    for content in (
        exact + " ",
        "#" + "豆" * 11000 + "\n" + raw,
        "{}",
        "[",
        "[a, b]",
        "a: &a [*a]",
        "command: bad",
        "note: /tmp/private",
        "a: !!python/object:unknown {}",
        _coffee(pours=[]),
    ):
        bad = client.post("/api/recipes/validate", json={"content": content})
        assert bad.status_code == 200 and bad.json()["valid"] is False
        assert isinstance(bad.json()["error"], str) and "/tmp/private" not in bad.text
        _call(client, "recipes_validate", content=content, error="validation")
    assert client.get("/api/recipes").json()["count"] == 0


def test_errors_are_protocol_failures_without_raw_input_or_paths(client, monkeypatch):
    for name, args in [
        ("beans_update", {"bean_id": "a", "patch": {"notes": "/tmp/private"}}),
        (
            "recipes_create",
            {"name": None, "content": VALID_COFFEE, "provenance": {"token": "private"}},
        ),
    ]:
        assert "private" not in _call(client, name, error="validation", **args)
    assert "private" not in _call(
        client, "recipes_get", recipe_id="/tmp/private", error="not_found"
    )
    monkeypatch.setattr(
        recipes, "open_store", Mock(side_effect=StorageError("failure C:/Users/private/file"))
    )
    assert "private" not in _call(client, "recipes_list", error="validation")


def test_cabinet_missing_db_then_active_snapshot_history_and_stdio(client, monkeypatch):
    assert not default_db_path().exists()
    assert json.loads(_read(client, CABINET)) == {"beans": [], "history": []}
    assert not default_db_path().exists()
    _call(client, "beans_create", bean={"name": "Active"})
    _call(client, "beans_create", bean={"name": "Out", "status": "finished"})
    with recipes.state_store() as store:
        store.append_history_event(
            {"recipe_name": "Test", "outcome": "completed", "note": "/tmp/private"}
        )
    events = _call(client, "history_list", outcome="completed")
    assert events["count"] == 1 and "private" not in str(events)
    assert mcp_server.xbloom_history_list()["events"][0]["recipe_name"] == "Test"
    connect = Mock(wraps=sqlite3.connect)
    monkeypatch.setattr(sqlite3, "connect", connect)
    summary = json.loads(_read(client, CABINET))
    assert connect.call_count == 1 and connect.call_args.args[0].endswith("?mode=ro")
    assert connect.call_args.kwargs["uri"] is True
    assert [row["name"] for row in summary["beans"]] == ["Active"]
    assert summary["history"][0]["recipe_name"] == "Test" and "private" not in str(summary)


def test_knowledge_manifest_optional_files_and_startup_snapshot(monkeypatch, tmp_path):
    root = tmp_path / "knowledge"
    refs = root / "references"
    refs.mkdir(parents=True)
    (root / "assets").mkdir()
    (root / "assets" / "example.yaml").write_text("{}", encoding="utf-8")
    (root / "SKILL.md").write_text("verified skill", encoding="utf-8")
    for slug in ("recipe-design", "recipe-schema", "tea-brewing", "web-enrichment", "other"):
        (refs / f"{slug}.md").write_text(slug, encoding="utf-8")
    app = main.create_app(web_config=_loopback_config(), lifespan_handler=_empty_lifespan())
    with TestClient(app) as api:
        info = api.get(MCP + "/info").json()
        assert info == {
            "endpoint": MCP,
            "transport": "streamable-http",
            "scopes": ["library", "control"],
            "knowledge_loaded": False,
            "knowledge_version": None,
            "resources": [CABINET],
        }
    monkeypatch.setenv("XBLOOM_KNOWLEDGE_DEV_ROOT", str(root))
    with TestClient(app) as api:
        assert api.get(MCP + "/info").json()["knowledge_version"] == "dev"
    write_manifest(root / "manifest.json", build_manifest(root, version="1.3.0"))
    monkeypatch.setenv("XBLOOM_KNOWLEDGE_DIR", str(root))
    with TestClient(app) as api:
        info = api.get(MCP + "/info").json()
        assert info["knowledge_loaded"] and info["knowledge_version"] == "1.3.0"
        expected = [
            f"xbloom://knowledge/{s}"
            for s in ("skill", "recipe-design", "recipe-schema", "web-enrichment", "tea-brewing")
        ]
        assert info["resources"] == expected + [CABINET]
        assert [r["uri"] for r in _rpc(api, "resources/list")["resources"]] == info["resources"]
        (root / "SKILL.md").write_text("tampered", encoding="utf-8")
        assert _read(api, expected[0]) == "verified skill"
    with TestClient(app) as api:
        assert api.get(MCP + "/info").json()["resources"] == [CABINET]


def test_catalog_only_server_templates_and_sanitized_entries(monkeypatch, tmp_path, client):
    assets = tmp_path / "templates"
    assets.mkdir()
    monkeypatch.setenv("XBLOOM_ASSETS_DIR", str(assets))
    (assets / "ethiopia.yaml").write_text(yaml.safe_dump(VALID_COFFEE), encoding="utf-8")
    (assets / "invalid.yaml").write_text("not a recipe", encoding="utf-8")
    (tmp_path / "outside.yaml").write_text(yaml.safe_dump(VALID_COFFEE), encoding="utf-8")
    from routes import catalog

    monkeypatch.setattr(
        catalog,
        "_load",
        lambda: (
            {
                "entries": [
                    {"name": "Ethiopia /tmp/private", "kind": "coffee", "executable": True},
                    {"name": "Ethiopia other", "kind": "coffee", "executable": False},
                ]
            },
            tmp_path,
        ),
    )
    _call(client, "catalog_search", path="outside.yaml", error="validation")
    result = _call(client, "catalog_search", kind="coffee", query="Ethiopia", executable_only=True)
    assert len(result["entries"]) == 1 and "private" not in str(result) and "path" not in result
    assert [r["template_id"] for r in result["templates"]] == ["ethiopia"]
    assert not _call(client, "catalog_search", query="no matches")["templates"]


def test_retired_routes_absent(client):
    paths = client.get("/openapi.json").json()["paths"]
    assert not {"/api/design", "/api/design/config", "/api/recipes/from-design"}.intersection(paths)
    assert client.get("/api/design/config").status_code == 404
    assert client.post("/api/design").status_code in (404, 405)
    assert client.post("/api/recipes/from-design").status_code in (404, 405)


def test_audit_regressions_fenced_yaml_default_kind_cross_site_and_optional_name(client):
    # Fenced markdown YAML accepted by both HTTP /api/recipes/validate and MCP recipes_validate.
    fenced = f"```yaml\n{yaml.safe_dump(VALID_COFFEE).strip()}\n```"
    resp = client.post("/api/recipes/validate", json={"content": fenced})
    assert resp.status_code == 200 and resp.json()["valid"] is True
    assert resp.json()["kind"] == "hot"
    assert _call(client, "recipes_validate", content=fenced)["valid"] is True

    # Coffee omitting kind defaults to "hot" (never "coffee").
    no_kind = dict(VALID_COFFEE)
    no_kind.pop("kind")
    resp2 = client.post("/api/recipes/validate", json={"content": no_kind})
    assert resp2.status_code == 200 and resp2.json()["valid"] is True
    assert resp2.json()["kind"] == "hot"
    assert resp2.json()["content"]["kind"] == "hot"

    # Sec-Fetch-Site: cross-site rejected on /api/mcp.
    blocked = client.post(
        MCP,
        json={
            "jsonrpc": "2.0",
            "id": 1,
            "method": "initialize",
            "params": {
                "protocolVersion": "2025-03-26",
                "capabilities": {},
                "clientInfo": {"name": "test", "version": "1.0"},
            },
        },
        headers={"Accept": "application/json, text/event-stream", "Sec-Fetch-Site": "cross-site"},
    )
    assert blocked.status_code == 403

    # recipes_create works when name is omitted.
    created = _call(client, "recipes_create", content=fenced)
    assert created["recipe"]["name"] == VALID_COFFEE["name"]
