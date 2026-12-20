"""Bean API tests against an isolated schema-v5 StateStore, without a BLE daemon."""

from concurrent.futures import ThreadPoolExecutor
from datetime import UTC, datetime

import pytest
from routes.recipes import state_store
from tests.test_phase_b9_recipes import VALID_COFFEE
from tests.test_phase_c1_security import _proxy_headers, lan_client, loopback_client


@pytest.fixture(autouse=True)
def isolated_state(monkeypatch, tmp_path):
    monkeypatch.setenv("XBLOOM_STATE_DIR", str(tmp_path / "state"))


@pytest.fixture
def client(monkeypatch, tmp_path):
    with loopback_client(monkeypatch, tmp_path) as (api, _, _):
        yield api


def _create(client, name="Kenya", **fields):
    response = client.post("/api/beans", json={"name": name, **fields})
    assert response.status_code == 200, response.text
    return response.json()["bean"]


def _recipe(client):
    response = client.post("/api/recipes", json={"content": VALID_COFFEE, "tags": ["washed"]})
    assert response.status_code == 200, response.text
    data = response.json()
    return data["recipe"]["recipe_id"], data["revision"]["revision_id"]


def _bind(client, recipe_id, bean_id):
    response = client.post(f"/api/recipes/{recipe_id}/bean", json={"bean_id": bean_id})
    assert response.status_code == 200, response.text
    return response.json()["recipe"]


def _inventory(client):
    return {b["name"]: b for b in client.get("/api/beans").json()["beans"]}


def _brew(store, revision, dose=15, *, outcome="completed", kind="workflow"):
    with store.transaction() as conn:
        workflow = store.create_workflow(
            kind="coffee",
            state=outcome,
            recipe_revision_id=revision,
            snapshot={"dose_g": dose},
            conn=conn,
        )
        wid = workflow["workflow_id"]
        store.append_history_event(
            {"workflow_id": wid, "outcome": outcome, "event_kind": kind},
            dedupe_key=f"workflow:{wid}:terminal",
            conn=conn,
        )
    return wid


def _sync(client):
    response = client.post("/api/beans/sync-brews")
    assert response.status_code == 200, response.text
    return response.json()


def test_crud_normalization_filter_sort_and_partial_patch(client):
    assert client.get("/api/beans").json() == {"count": 0, "beans": []}
    bean = _create(
        client,
        "  加蒂纳  ",
        roaster="治光师",
        origin="Kenya Nyeri",
        process="washed",
        roast_level="light",
        altitude="1800m",
        flavor_notes="黑加仑",
        roast_date="2026-12-08",
        weight_g=100.24,
        notes="test",
    )
    assert set(bean) == {
        "bean_id",
        "name",
        "roaster",
        "origin",
        "process",
        "roast_level",
        "altitude",
        "flavor_notes",
        "roast_date",
        "status",
        "weight_g",
        "remaining_g",
        "pack_unit",
        "pack_size_g",
        "weight_baseline_at",
        "notes",
        "xpod_xid",
        "xpod_recipe",
        "recipe_count",
        "created_at",
        "updated_at",
        "metadata",
    }
    assert bean["name"] == "加蒂纳" and bean["roaster"] == "治光师"
    assert bean["status"] == "in_stock" and bean["recipe_count"] == 0
    assert bean["weight_g"] == 100.24 and bean["remaining_g"] == 100.2
    assert bean["pack_unit"] is None and bean["pack_size_g"] is None
    assert datetime.fromisoformat(bean["weight_baseline_at"]).tzinfo == UTC
    assert bean["metadata"]["bridge_cursor_id"] == 0
    bid = bean["bean_id"]
    path = f"/api/beans/{bid}"
    _create(client, "Finished", status="finished")
    _create(client, "Frozen", status="frozen", origin="Kenya")
    with state_store() as store, store.transaction() as conn:
        store.upsert_bean(name="Old", metadata={"status": "legacy"})
        conn.execute("UPDATE beans SET updated_at = '2000-01-01' WHERE name = 'Old'")
        conn.execute(
            "UPDATE beans SET metadata_json = json_set(metadata_json, '$.custom', 42) WHERE bean_id = ?",
            (bid,),
        )
    inventory = _inventory(client)
    assert list(inventory) == ["加蒂纳", "Old", "Frozen", "Finished"]
    assert inventory["Old"]["status"] == "in_stock"
    assert _sync(client)["beans"] == list(inventory.values())
    filtered = client.get("/api/beans", params={"query": "keNYa", "status": "frozen"}).json()
    assert filtered == {"count": 1, "beans": [inventory["Frozen"]]}
    assert client.get("/api/beans", params={"query": "黑加仑"}).json()["count"] == 1

    key = "webble:1"
    client.post(path + "/consume", json={"grams": 10, "dedupe_key": key}).raise_for_status()
    patched = client.patch(path, json={"name": " New ", "origin": None, "weight_g": 150}).json()[
        "bean"
    ]
    assert patched["name"] == "New" and patched["origin"] is None
    assert patched["remaining_g"] == 90.2 and patched["weight_g"] == 150
    assert patched["metadata"]["custom"] == 42
    assert patched["metadata"]["consumed_keys"] == [key]
    assert patched["metadata"]["bridge_cursor_id"] == 0
    for field in ("weight_baseline_at", "roaster", "process", "notes", "roast_date", "created_at"):
        assert patched[field] == bean[field]
    assert _inventory(client)["New"] == patched
    cleared = client.patch(path, json={"remaining_g": None}).json()["bean"]
    assert cleared["remaining_g"] is None and cleared["weight_baseline_at"] is None
    assert (
        not {"remaining_g", "weight_baseline_at", "bridge_cursor_id"} & cleared["metadata"].keys()
    )
    assert cleared["metadata"]["consumed_keys"] == [key]
    assert client.delete(path).json() == {"deleted": True, "bean_id": bid, "unlinked_recipes": 0}
    assert client.patch(path, json={"name": "Gone"}).status_code == 404
    assert client.delete(path).status_code == 404
    assert client.post(path + "/consume", json={"grams": 15}).status_code == 404
    assert client.get("/api/beans").json()["count"] == 3


def test_validation_and_browser_boundary(client):
    bid = _create(client, roast_date="")["bean_id"]
    path = f"/api/beans/{bid}"
    for invalid in (
        {"name": " "},
        {"name": None},
        {"name": "x" * 121},
        {"roast_date": "01/02/2026"},
        {"weight_g": 0},
        {"weight_g": 50001},
        {"remaining_g": -1},
        {"remaining_g": 50001},
        {"pack_unit": "条"},
        {"pack_size_g": 16},
        {"pack_unit": "  ", "pack_size_g": 16},
        {"pack_unit": "x" * 17, "pack_size_g": 16},
        {"pack_unit": "条", "pack_size_g": 0},
        {"pack_unit": "条", "pack_size_g": 0.01},
        {"pack_unit": "条", "pack_size_g": 500.01},
        {"pack_unit": "条", "pack_size_g": True},
        {"status": "unknown"},
        {"notes": "/tmp/unsafe.txt"},
        {"bridge_cursor_id": 1},
    ):
        for response in (
            client.post("/api/beans", json={"name": "invalid", **invalid}),
            client.patch(path, json=invalid),
        ):
            assert response.status_code == 422
            assert response.json()["detail"]["category"] == "validation"
            assert "unsafe.txt" not in response.text
    for body in ({"grams": 0}, {"grams": 501}, {"grams": 1, "dedupe_key": ""}):
        assert client.post(path + "/consume", json=body).status_code == 422
    assert client.get("/api/beans?status=bad").status_code == 422
    assert client.post("/api/recipes/unknown/bean", json={"bean_id": ""}).status_code == 422
    assert client.get("/api/beans").json()["count"] == 1


def test_pack_create_get_and_partial_patch_preserve_inventory(client):
    _, rev = _recipe(client)
    with state_store() as store:
        _brew(store, rev)
    bean = _create(client, pack_unit="条", pack_size_g=16, remaining_g=32)
    assert bean["pack_unit"] == "条" and bean["pack_size_g"] == 16.0
    assert bean["remaining_g"] == 32.0 and bean["metadata"]["bridge_cursor_id"] == 1
    assert _inventory(client)["Kenya"] == bean

    # An unrelated edit must not advance the cursor past a pending event.
    with state_store() as store:
        _brew(store, rev)
    path = f"/api/beans/{bean['bean_id']}"
    edits = {"name": "New", "roast_date": "2026-12-08"}
    patched = client.patch(path, json=edits).json()["bean"]
    assert patched["name"] == "New" and patched["roast_date"] == edits["roast_date"]
    assert patched["metadata"] == bean["metadata"]
    assert patched["pack_unit"] == "条" and patched["pack_size_g"] == 16.0
    assert patched["remaining_g"] == 32.0

    for invalid in ({"pack_size_g": None}, {"pack_unit": None, "pack_size_g": 15}):
        assert client.patch(path, json=invalid).status_code == 422
    assert _inventory(client)["New"] == patched
    cleared = client.patch(path, json={"pack_unit": None}).json()["bean"]
    assert cleared["pack_unit"] is None and cleared["pack_size_g"] is None
    assert not {"pack_unit", "pack_size_g"} & cleared["metadata"].keys()
    assert cleared["remaining_g"] == 32.0 and cleared["metadata"]["bridge_cursor_id"] == 1
    assert _inventory(client)["New"] == cleared


def test_pack_patch_normalizes_and_validates_merged_fields(client):
    bean = _create(client, pack_unit="  ")
    assert bean["pack_unit"] is None and bean["pack_size_g"] is None
    path = f"/api/beans/{bean['bean_id']}"
    pack = {"pack_unit": "  pod  ", "pack_size_g": 15.96}
    configured = client.patch(path, json=pack).json()["bean"]
    assert configured["pack_unit"] == "pod" and configured["pack_size_g"] == 16.0
    resized = client.patch(path, json={"pack_size_g": 15.24}).json()["bean"]
    assert resized["pack_unit"] == "pod" and resized["pack_size_g"] == 15.2
    renamed = client.patch(path, json={"pack_unit": "包"}).json()["bean"]
    assert renamed["pack_unit"] == "包" and renamed["pack_size_g"] == 15.2
    cleared = client.patch(path, json={"pack_unit": " "}).json()["bean"]
    assert cleared["pack_unit"] is None and cleared["pack_size_g"] is None


def test_bridge_deducts_one_pack_per_completed_brew_regardless_of_dose(client):
    rid, rev = _recipe(client)
    bean = _create(client, pack_unit="条", pack_size_g=16, remaining_g=32)
    _bind(client, rid, bean["bean_id"])
    with state_store() as store:
        _brew(store, rev, outcome="cancelled")
        wid = _brew(store, rev, dose=15.0)
    result = _sync(client)
    assert result["synced_count"] == 1
    assert result["deductions"][0]["workflow_id"] == wid
    assert result["deductions"][0]["grams"] == 16.0
    assert result["beans"][0]["remaining_g"] == 16.0
    assert _sync(client)["synced_count"] == 0
    with state_store() as store:
        _brew(store, rev, dose=None)
    assert _sync(client)["deductions"][0]["grams"] == 16.0
    assert _inventory(client)["Kenya"]["remaining_g"] == 0.0


def test_recipe_links_archive_and_delete_preserve_metadata_and_revisions(client):
    bid = _create(client)["bean_id"]
    rid, revision = _recipe(client)
    other, other_rev = _recipe(client)
    path = f"/api/recipes/{rid}"
    assert client.post("/api/recipes/missing/bean", json={"bean_id": bid}).status_code == 404
    assert client.post(path + "/bean", json={"bean_id": "missing"}).status_code == 404
    bound = _bind(client, rid, bid)
    assert bound["latest_revision"]["revision_id"] == revision
    assert bound["metadata"] == {"tags": ["washed"], "bean_id": bid}
    assert _bind(client, rid, None)["metadata"] == {"tags": ["washed"]}
    assert _inventory(client)["Kenya"]["recipe_count"] == 0

    cloud = {"table_id": 42, "region": "china"}
    with ThreadPoolExecutor(max_workers=2) as pool:
        link = pool.submit(_bind, client, rid, bid)
        save = pool.submit(client.post, path + "/cloud-meta", json=cloud)
        link.result()
        save.result().raise_for_status()
    assert client.get(path).json()["recipe"]["metadata"] == {
        "bean_id": bid,
        "tags": ["washed"],
        "cloud_sync": cloud,
    }
    _bind(client, other, bid)
    assert _inventory(client)["Kenya"]["recipe_count"] == 2
    client.post(
        f"/api/recipes/{other}/archive", json={"expected_latest_revision_id": other_rev}
    ).raise_for_status()
    assert client.post(f"/api/recipes/{other}/bean", json={"bean_id": None}).status_code == 409
    assert _inventory(client)["Kenya"]["recipe_count"] == 1
    with state_store() as store, store.transaction() as conn:
        conn.execute("UPDATE recipes SET updated_at = '2000-01-01'")
        decoy = store.upsert_recipe(metadata={"tags": [bid], "bean_id": bid + "_other"})
    before = [client.get(f"/api/recipes/{r}").json() for r in (rid, other)]
    assert client.delete(f"/api/beans/{bid}").json()["unlinked_recipes"] == 2
    for r, expected in zip((rid, other), before):
        expected["recipe"]["metadata"].pop("bean_id")
        assert client.get(f"/api/recipes/{r}").json() == expected
        assert client.get(f"/api/recipes/{r}/revisions").json()["count"] == 1
    with state_store() as store:
        assert store.get_recipe(decoy["recipe_id"]) == decoy


def test_tag_revision_and_concurrent_delete_cannot_restore_a_dangling_link(client):
    rid, revision = _recipe(client)
    bid = _create(client)["bean_id"]
    _bind(client, rid, bid)
    path = f"/api/recipes/{rid}"
    edit = {
        "content": {**VALID_COFFEE, "grind": 57},
        "expected_parent_revision_id": revision,
        "tags": ["new"],
    }
    with ThreadPoolExecutor(max_workers=2) as pool:
        revise = pool.submit(client.post, path + "/revisions", json=edit)
        delete = pool.submit(client.delete, f"/api/beans/{bid}")
        revise.result().raise_for_status()
        assert delete.result().json()["unlinked_recipes"] == 1
    assert client.get(path).json()["recipe"]["metadata"] == {"tags": ["new"]}


def test_explicit_consume_idempotency_clamping_and_untracked(client):
    bid = _create(client, weight_g=20)["bean_id"]
    path = f"/api/beans/{bid}/consume"
    payload = {"grams": 12.3, "dedupe_key": "webble:w1"}
    first = client.post(path, json=payload).json()
    assert first["deducted_g"] == 12.3 and first["bean"]["remaining_g"] == 7.7
    assert not first["duplicate"] and not first["skipped_untracked"]
    duplicate = client.post(path, json=payload).json()
    assert duplicate == {**first, "deducted_g": 0, "duplicate": True}
    empty = client.post(path, json={"grams": 20, "mark_finished_if_empty": True}).json()
    assert empty["deducted_g"] == 7.7 and empty["bean"]["remaining_g"] == 0
    assert empty["bean"]["status"] == "finished"
    untracked = _create(client, weight_g=100, remaining_g=None)
    assert untracked["remaining_g"] is None
    skipped = client.post(f"/api/beans/{untracked['bean_id']}/consume", json=payload).json()
    assert skipped == {
        "bean": untracked,
        "deducted_g": 0,
        "duplicate": False,
        "skipped_untracked": True,
    }


def test_baselines_per_bean_cursors_and_completed_workflows_only(client):
    rid, rev = _recipe(client)
    with state_store() as store:
        _brew(store, rev)
    assert _sync(client)["synced_count"] == 0
    a = _create(client, "A", weight_g=100)
    assert a["metadata"]["bridge_cursor_id"] == 1
    _bind(client, rid, a["bean_id"])
    b = _create(client, "B", weight_g=80)
    with state_store() as store, store.transaction() as conn:
        _brew(store, rev)
        conn.execute(
            "UPDATE beans SET updated_at = '2000-01-01' WHERE bean_id = ?", (b["bean_id"],)
        )
    adjusted = client.patch(f"/api/beans/{a['bean_id']}", json={"remaining_g": 90.26}).json()[
        "bean"
    ]
    assert adjusted["remaining_g"] == 90.3 and adjusted["metadata"]["bridge_cursor_id"] == 2
    with state_store() as store, store.transaction():
        wid = _brew(store, rev, 12.3)
        _brew(store, rev, outcome="cancelled")
        _brew(store, rev, outcome="failed")
        _brew(store, rev, kind="note")
        for dose in (None, 0, -1, 501, "15", True):
            _brew(store, rev, dose)
    # GET never settles pending events, and B's earlier cursor must not replay A's first brew.
    assert _inventory(client)["A"] == adjusted
    result = _sync(client)
    assert result["synced_count"] == 1
    assert result["deductions"] == [
        {
            "bean_id": a["bean_id"],
            "bean_name": "A",
            "workflow_id": wid,
            "grams": 12.3,
            "remaining_g": 78.0,
        }
    ]
    assert result["beans"] == list(_inventory(client).values())
    for bean in result["beans"]:
        assert bean["metadata"]["bridge_cursor_id"] == 12
    assert result["beans"][1]["updated_at"] == "2000-01-01"
    assert _sync(client) == {"synced_count": 0, "deductions": [], "beans": result["beans"]}


def test_rebind_settles_old_link_and_failed_rebind_rolls_back(client):
    rid, rev = _recipe(client)
    a = _create(client, "A", remaining_g=100)
    b = _create(client, "B", remaining_g=100)
    _bind(client, rid, a["bean_id"])
    with state_store() as store:
        _brew(store, rev)
    before = _inventory(client)
    assert client.post(f"/api/recipes/{rid}/bean", json={"bean_id": "missing"}).status_code == 404
    assert _inventory(client) == before
    _bind(client, rid, b["bean_id"])
    inventory = _inventory(client)
    assert inventory["A"]["remaining_g"] == 85 and inventory["B"]["remaining_g"] == 100
    assert all(bean["metadata"]["bridge_cursor_id"] == 1 for bean in inventory.values())
    assert _sync(client)["synced_count"] == 0
    with state_store() as store:
        _brew(store, rev, 10)
    _bind(client, rid, None)
    assert _inventory(client)["B"]["remaining_g"] == 90
    assert _sync(client)["synced_count"] == 0


def test_legacy_cursor_initializes_without_replay_and_empty_bags_advance(client):
    rid, rev = _recipe(client)
    with state_store() as store, store.transaction():
        legacy = store.upsert_bean(name="Legacy", metadata={"remaining_g": 10})
        store.upsert_recipe(recipe_id=rid, metadata={"bean_id": legacy["bean_id"]})
        _brew(store, rev)
    first = _sync(client)
    assert first["synced_count"] == 0
    assert first["beans"][0]["metadata"]["bridge_cursor_id"] == 1
    with state_store() as store:
        _brew(store, rev)
        _brew(store, rev)
    result = _sync(client)
    assert result["synced_count"] == 1 and result["deductions"][0]["grams"] == 10
    assert result["beans"][0]["remaining_g"] == 0
    assert result["beans"][0]["metadata"]["bridge_cursor_id"] == 3


def test_bridge_has_no_fifo_rollover_and_preserves_explicit_keys(client):
    rid, rev = _recipe(client)
    keys = [f"webble:{i}" for i in range(200)]
    with state_store() as store:
        bean = store.upsert_bean(
            name="Bulk",
            metadata={
                "remaining_g": 1000,
                "bridge_cursor_id": 0,
                "consumed_keys": keys,
            },
        )
    _bind(client, rid, bean["bean_id"])
    path = f"/api/beans/{bean['bean_id']}/consume"
    client.post(path, json={"grams": 1, "dedupe_key": "webble:200"}).raise_for_status()
    with state_store() as store, store.transaction():
        workflows = [_brew(store, rev, 1) for _ in range(205)]
    result = _sync(client)
    assert result["synced_count"] == 205
    assert [d["workflow_id"] for d in result["deductions"]] == workflows
    assert result["beans"][0]["remaining_g"] == 794
    assert result["beans"][0]["metadata"]["bridge_cursor_id"] == 205
    assert result["beans"][0]["metadata"]["consumed_keys"] == keys[1:] + ["webble:200"]
    assert _sync(client)["synced_count"] == 0
    with state_store() as store:
        _brew(store, rev, 2)
    last = _sync(client)
    assert last["synced_count"] == 1 and last["beans"][0]["remaining_g"] == 792
    assert last["beans"][0]["metadata"]["bridge_cursor_id"] == 206


def test_lan_auth_and_csrf(monkeypatch, tmp_path):
    mutations = [
        ("POST", "/api/beans"),
        ("POST", "/api/beans/sync-brews"),
        ("PATCH", "/api/beans/b"),
        ("DELETE", "/api/beans/b"),
        ("POST", "/api/beans/b/consume"),
        ("POST", "/api/recipes/r/bean"),
    ]
    with lan_client(monkeypatch, tmp_path) as (api, store, _, config):
        headers = _proxy_headers()
        assert api.get("/api/beans", headers=headers).status_code == 401
        for method, path in mutations:
            assert api.request(method, path, headers=headers).status_code == 401
        pairing = store.create_pairing(public_origin=config.public_origin, ttl_s=300)
        api.post(
            "/api/auth/pair", json={"token": pairing.token}, headers=headers
        ).raise_for_status()
        assert api.get("/api/beans", headers=headers).status_code == 200
        for method, path in mutations:
            assert api.request(method, path, headers=headers).status_code == 403
        headers[config.csrf_header_name] = api.cookies[config.csrf_cookie_name]
        api.headers.update(headers)
        bid = _create(api, "LAN")["bean_id"]
        rid, _ = _recipe(api)
        assert _bind(api, rid, bid)["metadata"]["bean_id"] == bid
        assert _sync(api)["beans"][0]["recipe_count"] == 1


def _sample_xpod_recipe(**overrides):
    base = {
        "name": "Blue Bottle Bella",
        "dose_g": 15.0,
        "grind": 60,
        "water_ml": 225.0,
        "ratio": 15.0,
        "table_id": 12345,
        "region": "international",
        "pods_xid": "abc123",
        "pods_name": "Bella Donovan",
        "note": "Sweet chocolate",
        "pours": [
            {
                "ml": 45.0,
                "temp_c": 92.0,
                "pattern": "spiral",
                "pause_s": 0,
                "flow_ml_s": 3.0,
                "rpm": 90,
                "vibration": "before",
                "label": "Bloom",
            },
            {"ml": 180.0, "temp_c": 92.0},
        ],
    }
    base.update(overrides)
    return base


def test_xpod_xid_normalization_validation_and_uniqueness(client):
    first = _create(client, "Pod A", xpod_xid="  a1b2c\x00\n ")
    assert first["xpod_xid"] == "A1B2C"
    assert first["metadata"]["xpod_xid"] == "A1B2C"
    assert first["xpod_recipe"] is None

    empty_xid = _create(client, "Pod Empty", xpod_xid="  \x00  ")
    assert empty_xid["xpod_xid"] is None
    assert "xpod_xid" not in empty_xid["metadata"]

    # Duplicate on create (case/whitespace/NUL insensitive) -> 409 conflict
    dup = client.post("/api/beans", json={"name": "Pod Dup", "xpod_xid": " a1b2c\x00"})
    assert dup.status_code == 409
    assert dup.json()["detail"]["category"] == "conflict"

    # Duplicate on PATCH another bean -> 409 conflict
    other = _create(client, "Pod B", xpod_xid="XYZ999")
    dup_patch = client.patch(
        f"/api/beans/{other['bean_id']}", json={"xpod_xid": "a1b2c"}
    )
    assert dup_patch.status_code == 409
    assert dup_patch.json()["detail"]["category"] == "conflict"

    # Self-PATCH with same normalized XID succeeds
    self_patch = client.patch(
        f"/api/beans/{first['bean_id']}", json={"xpod_xid": " a1b2c "}
    )
    assert self_patch.status_code == 200
    assert self_patch.json()["bean"]["xpod_xid"] == "A1B2C"

    # Invalid / >6 char / internal-NUL / non-ASCII (e.g. ß->SS) XIDs are rejected with 422
    for bad in ("ABCDEFG", "1234567", "AB-12", "AB 12", "A\x00B", "ß", "咖啡", 12345):
        res_create = client.post("/api/beans", json={"name": "Bad", "xpod_xid": bad})
        assert res_create.status_code == 422, f"expected 422 for {bad!r}"
        res_patch = client.patch(
            f"/api/beans/{other['bean_id']}", json={"xpod_xid": bad}
        )
        assert res_patch.status_code == 422, f"expected 422 for {bad!r}"

    # Explicit null removes key from metadata_json instead of leaving JSON null
    cleared = client.patch(f"/api/beans/{first['bean_id']}", json={"xpod_xid": None})
    assert cleared.status_code == 200
    assert cleared.json()["bean"]["xpod_xid"] is None
    assert "xpod_xid" not in cleared.json()["bean"]["metadata"]

    # After clearing, another bean can claim A1B2C
    reassigned = client.patch(
        f"/api/beans/{other['bean_id']}", json={"xpod_xid": "A1B2C"}
    )
    assert reassigned.status_code == 200
    assert reassigned.json()["bean"]["xpod_xid"] == "A1B2C"


def test_xpod_recipe_validation_null_removal_and_stale_clear_on_xid_change(client):
    recipe = _sample_xpod_recipe(pods_xid="  abc123\x00 ")
    bean = _create(client, "Pod R", xpod_xid="ABC123", xpod_recipe=recipe)
    bid = bean["bean_id"]
    path = f"/api/beans/{bid}"
    assert bean["xpod_recipe"]["name"] == "Blue Bottle Bella"
    assert bean["xpod_recipe"]["pours"][0]["pause_s"] == 0
    assert bean["xpod_recipe"]["pours"][1]["pattern"] == "spiral"
    assert bean["xpod_recipe"]["pours"][1]["pause_s"] == 0

    # Extra fields rejected (StrictRequestModel)
    bad_extra = _sample_xpod_recipe(unknown_field=True)
    assert client.patch(path, json={"xpod_recipe": bad_extra}).status_code == 422
    bad_pour = _sample_xpod_recipe(pours=[{"ml": 0, "temp_c": 90}])
    assert client.patch(path, json={"xpod_recipe": bad_pour}).status_code == 422
    bad_region = _sample_xpod_recipe(region="mars")
    assert client.patch(path, json={"xpod_recipe": bad_region}).status_code == 422
    too_many_pours = _sample_xpod_recipe(pours=[{"ml": 20, "temp_c": 90}] * 13)
    assert client.patch(path, json={"xpod_recipe": too_many_pours}).status_code == 422
    bad_pour_extra = _sample_xpod_recipe(pours=[{"ml": 20, "temp_c": 90, "foo": 1}])
    assert client.patch(path, json={"xpod_recipe": bad_pour_extra}).status_code == 422

    # Same normalized XID preserves recipe
    same = client.patch(path, json={"xpod_xid": "abc123"}).json()["bean"]
    assert same["xpod_recipe"] is not None

    # Clearing xpod_xid to null preserves recipe
    nulled = client.patch(path, json={"xpod_xid": None}).json()["bean"]
    assert nulled["xpod_xid"] is None and nulled["xpod_recipe"] is not None

    # Re-binding to a DIFFERENT non-null XID clears stale recipe whose pods_xid differs
    changed = client.patch(path, json={"xpod_xid": "DEF456"}).json()["bean"]
    assert changed["xpod_xid"] == "DEF456"
    assert changed["xpod_recipe"] is None
    assert "xpod_recipe" not in changed["metadata"]

    # Recipe with empty/missing pods_xid is preserved when xpod_xid changes
    manual_recipe = _sample_xpod_recipe(pods_xid="")
    client.patch(path, json={"xpod_recipe": manual_recipe}).raise_for_status()
    kept = client.patch(path, json={"xpod_xid": "GHI789"}).json()["bean"]
    assert kept["xpod_xid"] == "GHI789" and kept["xpod_recipe"] is not None

    # Explicit xpod_recipe supplied alongside changed xpod_xid wins (not cleared)
    override_recipe = _sample_xpod_recipe(name="Override", pods_xid="OLD111")
    overridden = client.patch(
        path, json={"xpod_xid": "JKL012", "xpod_recipe": override_recipe}
    ).json()["bean"]
    assert overridden["xpod_recipe"]["name"] == "Override"

    # Explicit null removes xpod_recipe cleanly
    removed = client.patch(path, json={"xpod_recipe": None}).json()["bean"]
    assert removed["xpod_recipe"] is None
    assert "xpod_recipe" not in removed["metadata"]


def test_consume_expected_xpod_xid_guard(client):
    bean = _create(client, "Pod C", weight_g=48, xpod_xid="AB12CD")
    path = f"/api/beans/{bean['bean_id']}/consume"

    mismatch = client.post(
        path, json={"grams": 16, "expected_xpod_xid": "WRONG1"}
    )
    assert mismatch.status_code == 409
    assert mismatch.json()["detail"]["category"] == "conflict"
    assert _inventory(client)["Pod C"]["remaining_g"] == 48

    # Normalized match succeeds (trailing NUL + whitespace stripped)
    matched = client.post(
        path,
        json={"grams": 16, "expected_xpod_xid": " ab12cd\x00 ", "dedupe_key": "nfc:1"},
    )
    assert matched.status_code == 200
    assert matched.json()["deducted_g"] == 16
    assert matched.json()["bean"]["remaining_g"] == 32

    # Blank or invalid expected_xpod_xid fails Pydantic validation (never silently bypasses guard)
    for bad_expected in ("", "  \x00 ", "A\x00B", "X" * 7, "X" * 17):
        assert (
            client.post(
                path, json={"grams": 16, "expected_xpod_xid": bad_expected}
            ).status_code
            == 422
        )

    # Bean without xpod_xid rejects non-empty expected_xpod_xid
    plain = _create(client, "Plain", weight_g=100)
    plain_mismatch = client.post(
        f"/api/beans/{plain['bean_id']}/consume",
        json={"grams": 15, "expected_xpod_xid": "AB12CD"},
    )
    assert plain_mismatch.status_code == 409
    assert plain_mismatch.json()["detail"]["category"] == "conflict"
