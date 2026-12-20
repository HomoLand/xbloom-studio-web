import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { BeanRecord, LiveBridgeEvent, RecipeRecord } from "../api.ts";
import {
  appendBridgeTelemetrySamples,
  initialTelemetryCarry,
} from "./brewTelemetry.ts";
import {
  extractXpodRecipeFromRecord,
  findBeanByXpodXid,
  liveEventToBridgeEvent,
  normalizeWireXpodXid,
  prepareXpodCupBrewContent,
  reducePassiveBridgeNfc,
  resetPassiveNfcState,
  xpodRecipeToCoffeeContent,
} from "./nfcXpod.ts";
import { coffeeContentToProtocol } from "../ble/coffeeRecipe.ts";
import { defaultCoffeeRecipe, defaultTeaRecipe } from "./recipeDomain.ts";
import { extractXpodMeta, normaliseCloudRecipe } from "./cloudCatalog.ts";

describe("normalizeWireXpodXid", () => {
  it("normalizes valid 1-6 ASCII alphanumeric XIDs and strips NUL/whitespace", () => {
    assert.equal(normalizeWireXpodXid("ab12cd"), "AB12CD");
    assert.equal(normalizeWireXpodXid("x9\0\0\0\0"), "X9");
    assert.equal(normalizeWireXpodXid("  k7m  "), "K7M");
    assert.equal(normalizeWireXpodXid("\0 A1 \0"), "A1");
    assert.equal(normalizeWireXpodXid("1"), "1");
  });

  it("rejects empty, overly long, internal NUL, non-ASCII, or non-string values", () => {
    assert.equal(normalizeWireXpodXid(""), null);
    assert.equal(normalizeWireXpodXid("   \0\0 "), null);
    assert.equal(normalizeWireXpodXid("ABCDEFG"), null);
    assert.equal(normalizeWireXpodXid("AB-12"), null);
    assert.equal(normalizeWireXpodXid("A\0B"), null);
    assert.equal(normalizeWireXpodXid("é123"), null);
    assert.equal(normalizeWireXpodXid("ß"), null);
    assert.equal(normalizeWireXpodXid("ß1"), null);
    assert.equal(normalizeWireXpodXid(12345), null);
    assert.equal(normalizeWireXpodXid(null), null);
    assert.equal(normalizeWireXpodXid(undefined), null);
  });
});

describe("extractXpodRecipeFromRecord & xpodRecipeToCoffeeContent", () => {
  it("extracts xPod metadata cleanly including zero pause_s and converts back for RecipeCard", () => {
    const base = defaultCoffeeRecipe();
    const record: RecipeRecord = {
      recipe_id: "cloud:china:42",
      name: "Kenya AA Pod",
      kind: "coffee",
      source: "official",
      metadata: {
        cloud_origin: "product",
        source_table_id: 42,
        source_region: "china",
        xpod_xid: "ab12",
        xpod_name: "Kenya Pod",
        executable: false,
      },
      latest_revision: {
        revision_id: "cloud:china:42:rev1",
        revision_number: 1,
        content: {
          ...base,
          name: "Kenya AA Pod",
          dripper: "xPod",
          dose_g: 15,
          grind: 0,
          water_ml: 225,
          ratio: 15,
          note: "Blackcurrant, citrus",
          pours: [
            {
              label: "Bloom",
              ml: 45,
              temp_c: 94,
              pattern: "center",
              vibration: "none",
              pause_s: 0,
              rpm: 0,
              flow_ml_s: 3.0,
            },
            {
              ml: 180,
              temp_c: "BP",
              pattern: "spiral",
              vibration: "after",
              pause_s: 15,
              rpm: 90,
              flow_ml_s: 3.5,
            },
          ],
        },
      },
    };

    const extracted = extractXpodRecipeFromRecord(record);
    assert.ok(extracted);
    assert.equal(extracted.xpod_xid, "AB12");
    assert.equal(extracted.defaultPackSizeG, 15);
    assert.equal(extracted.xpod_recipe.name, "Kenya AA Pod");
    assert.equal(extracted.xpod_recipe.table_id, 42);
    assert.equal(extracted.xpod_recipe.region, "china");
    assert.equal(extracted.xpod_recipe.pods_xid, "ab12");
    assert.equal(extracted.xpod_recipe.pods_name, "Kenya Pod");
    assert.equal(extracted.xpod_recipe.note, "Blackcurrant, citrus");
    assert.equal(extracted.xpod_recipe.pours[0]?.pause_s, 0);
    assert.equal(extracted.xpod_recipe.pours[1]?.temp_c, 98);

    const display = xpodRecipeToCoffeeContent(extracted.xpod_recipe);
    assert.equal(display.dripper, "xPod");
    assert.equal(display.kind, "hot");
    assert.equal(display.pours.length, 2);
    assert.equal(display.pours[0]?.pause_s, 0);
    assert.equal(display.pours[1]?.temp_c, 98);
    assert.equal(display.note, "Blackcurrant, citrus");
  });

  it("extracts podsVo.id / podsVo.theName / podsVo.introduce from live China product payloads", () => {
    const raw = {
      tableId: 888,
      theName: "花魁手冲",
      cupType: 1,
      dose: 15,
      isSetGrinderSize: 2,
      pourList: [{ volume: 225, temperature: 92, pattern: 2, pausing: 10, flowRate: 3.0 }],
      podsVo: {
        id: "XMC006",
        theName: "埃塞俄比亚 花魁",
        subtitle: "小满咖啡",
        introduce: "茉莉花香，白桃尾韵",
        flavor: "花香、白桃",
      },
    };
    const meta = extractXpodMeta(raw);
    assert.equal(meta.xpodXid, "XMC006");
    assert.equal(meta.xpodName, "埃塞俄比亚 花魁");

    const norm = normaliseCloudRecipe(raw, "auto");
    assert.ok(norm.content.kind === "hot");
    assert.equal(norm.content.note, "茉莉花香，白桃尾韵");

    const rawFlavorOnly = {
      ...raw,
      note: "   ",
      podsVo: { ...raw.podsVo, introduce: "" },
    };
    const normFlavor = normaliseCloudRecipe(rawFlavorOnly, "auto");
    assert.ok(normFlavor.content.kind === "hot");
    assert.equal(normFlavor.content.note, "花香、白桃");
  });

  it("returns null for executable Omni coffee or tea recipes", () => {
    const omniRecord: RecipeRecord = {
      recipe_id: "r_omni",
      name: "Omni Pour Over",
      kind: "coffee",
      latest_revision: {
        revision_id: "rev_1",
        revision_number: 1,
        content: defaultCoffeeRecipe(),
      },
    };
    assert.equal(extractXpodRecipeFromRecord(omniRecord), null);

    const teaRecord: RecipeRecord = {
      recipe_id: "r_tea",
      name: "Oolong",
      kind: "tea",
      metadata: { executable: false },
      latest_revision: {
        revision_id: "rev_t",
        revision_number: 1,
        content: defaultTeaRecipe(),
      },
    };
    assert.equal(extractXpodRecipeFromRecord(teaRecord), null);
  });

  it("keeps raw pods_xid when longer than 6 chars while setting wire xpod_xid to null", () => {
    const record: RecipeRecord = {
      recipe_id: "cloud:china:99",
      name: "Long XID Pod",
      kind: "coffee",
      metadata: {
        cloud_origin: "product",
        xpod_xid: "LONGXPOD1234",
      },
      latest_revision: {
        revision_id: "rev_99",
        revision_number: 1,
        content: { ...defaultCoffeeRecipe(), dripper: "xPod" },
      },
    };
    const extracted = extractXpodRecipeFromRecord(record);
    assert.ok(extracted);
    assert.equal(extracted.xpod_xid, null);
    assert.equal(extracted.xpod_recipe.pods_xid, "LONGXPOD1234");
  });
});

describe("findBeanByXpodXid", () => {
  it("matches case-insensitively across top-level and metadata xpod_xid", () => {
    const beans: BeanRecord[] = [
      { bean_id: "b1", name: "Pod A", status: "in_stock", recipe_count: 0, xpod_xid: "ABC123" },
      {
        bean_id: "b2",
        name: "Pod B",
        status: "in_stock",
        recipe_count: 0,
        metadata: { xpod_xid: "zz9" },
      },
    ];
    assert.equal(findBeanByXpodXid(beans, "abc123")?.bean_id, "b1");
    assert.equal(findBeanByXpodXid(beans, "ZZ9\0")?.bean_id, "b2");
    assert.equal(findBeanByXpodXid(beans, "NOPE"), null);
    assert.equal(findBeanByXpodXid(beans, "TOOLONG1"), null);
  });
});

describe("liveEventToBridgeEvent", () => {
  it("adapts passive live events for brewTelemetry appendBridgeTelemetrySamples", () => {
    const baseSec = Math.floor(Date.parse("2026-12-20T12:00:00Z") / 1000);
    const live: LiveBridgeEvent[] = [
      { seq: 1, time: baseSec, state: "brewing", dispensed_water_ml: 30, cup_weight_g: 5 },
      { seq: 2, time: baseSec + 2, state: "brewing", dispensed_water_ml: 80, cup_weight_g: 42 },
    ];
    const adapted = live.map(liveEventToBridgeEvent);
    const res = appendBridgeTelemetrySamples([], adapted, initialTelemetryCarry());
    assert.equal(res.samples.length, 2);
    assert.equal(res.samples[0]?.dispensedWaterMl, 30);
    assert.equal(res.samples[0]?.cupWeightG, 5);
    assert.equal(res.samples[1]?.dispensedWaterMl, 80);
    assert.equal(res.samples[1]?.cupWeightG, 42);
  });
});

describe("reducePassiveBridgeNfc (B3/B4/S3 rules)", () => {
  const ctxLive = { instanceId: "inst1", isBootstrap: false };
  const ctxBoot = { instanceId: "inst1", isBootstrap: true };

  it("bootstrap replay populates historical state and never emits autoSettleCandidate", () => {
    const s0 = resetPassiveNfcState();
    const s1 = reducePassiveBridgeNfc(
      s0,
      [
        { seq: 1, report: "xpod_detected", report_values: { xpod_xid: "ab12" } },
        { seq: 2, state: "brewing", dispensed_water_ml: 20 },
        { seq: 3, state: "ready" },
      ],
      ctxBoot,
    );
    assert.equal(s1.activeXid, "AB12");
    assert.equal(s1.sawActive, true);
    assert.equal(s1.completed, true);
    assert.equal(s1.isHistorical, true);
    assert.equal(s1.autoSettleCandidate, null);
  });

  it("mid-brew discovered in bootstrap does not auto-settle when live ready arrives", () => {
    const sBoot = reducePassiveBridgeNfc(
      resetPassiveNfcState(),
      [
        { seq: 10, command_code: 40501, xpod_xid: "POD1" },
        { seq: 11, state: "brewing" },
      ],
      ctxBoot,
    );
    assert.equal(sBoot.isHistorical, true);
    assert.equal(sBoot.completed, false);

    const sLive = reducePassiveBridgeNfc(
      sBoot,
      [{ seq: 12, state: "ready" }],
      ctxLive,
    );
    assert.equal(sLive.completed, true);
    assert.equal(sLive.autoSettleCandidate, null);
  });

  it("preserves detectSeq & dedupeKey on repeat same XID before sawActive; replaces on new XID", () => {
    let s = resetPassiveNfcState();
    s = reducePassiveBridgeNfc(
      s,
      [{ seq: 5, command_code: 40501, xpod_xid: "AAA1" }],
      ctxLive,
    );
    assert.equal(s.detectSeq, 5);
    assert.equal(s.dedupeKey, "nfc-xpod:inst1:AAA1:5");

    s = reducePassiveBridgeNfc(
      s,
      [{ seq: 6, command_code: 40501, xpod_xid: "aaa1" }],
      ctxLive,
    );
    assert.equal(s.detectSeq, 5);
    assert.equal(s.dedupeKey, "nfc-xpod:inst1:AAA1:5");

    s = reducePassiveBridgeNfc(
      s,
      [{ seq: 7, command_code: 40501, xpod_xid: "BBB2" }],
      ctxLive,
    );
    assert.equal(s.activeXid, "BBB2");
    assert.equal(s.detectSeq, 7);
    assert.equal(s.dedupeKey, "nfc-xpod:inst1:BBB2:7");
  });

  it("ignores 40501 re-tap during sawActive && !completed and emits autoSettleCandidate once", () => {
    let s = resetPassiveNfcState();
    s = reducePassiveBridgeNfc(
      s,
      [
        { seq: 1, command_code: 40501, xpod_xid: "POD1" },
        { seq: 2, state: "brewing" },
        { seq: 3, command_code: 40501, xpod_xid: "POD2" },
      ],
      ctxLive,
    );
    assert.equal(s.activeXid, "POD1");
    assert.equal(s.sawActive, true);
    assert.equal(s.completed, false);

    s = reducePassiveBridgeNfc(s, [{ seq: 4, state: "ready" }], ctxLive);
    assert.equal(s.completed, true);
    assert.deepEqual(s.autoSettleCandidate, {
      xid: "POD1",
      dedupeKey: "nfc-xpod:inst1:POD1:1",
    });

    // Subsequent terminal is ignored
    const s2 = reducePassiveBridgeNfc(s, [{ seq: 5, state: "complete" }], ctxLive);
    assert.equal(s2.completed, true);
    assert.equal(s2.autoSettleCandidate, null);
  });

  it("starting -> idle clears dangling XID so a later water pour cannot auto-settle", () => {
    const s = reducePassiveBridgeNfc(
      resetPassiveNfcState(),
      [
        { seq: 1, command_code: 40501, xpod_xid: "POD9" },
        { seq: 2, state: "starting" },
        { seq: 3, state: "idle" },
        { seq: 4, state: "brewing", dispensed_water_ml: 45 },
        { seq: 5, state: "idle" },
      ],
      ctxLive,
    );
    assert.equal(s.activeXid, null);
    assert.equal(s.sawStarting, false);
    assert.equal(s.sawActive, false);
    assert.equal(s.completed, false);
    assert.equal(s.autoSettleCandidate, null);
  });

  it("dispensed_water_ml > 0 marks sawActive and idle afterward settles once", () => {
    const s = reducePassiveBridgeNfc(
      resetPassiveNfcState(),
      [
        { seq: 1, command_code: 40501, xpod_xid: "WTR1" },
        { seq: 2, state: "starting", dispensed_water_ml: 0 },
        { seq: 3, state: "starting", dispensed_water_ml: 12.5 },
        { seq: 4, state: "idle" },
      ],
      ctxLive,
    );
    assert.equal(s.sawActive, true);
    assert.equal(s.completed, true);
    assert.deepEqual(s.autoSettleCandidate, {
      xid: "WTR1",
      dedupeKey: "nfc-xpod:inst1:WTR1:1",
    });
  });

  it("starts a fresh live session after a completed bootstrap historical brew", () => {
    let s = reducePassiveBridgeNfc(
      resetPassiveNfcState(),
      [
        { seq: 1, command_code: 40501, xpod_xid: "POD1" },
        { seq: 2, state: "brewing" },
        { seq: 3, state: "ready" },
      ],
      ctxBoot,
    );
    assert.equal(s.isHistorical, true);
    assert.equal(s.completed, true);

    s = reducePassiveBridgeNfc(
      s,
      [
        { seq: 4, command_code: 40501, xpod_xid: "POD1" },
        { seq: 5, state: "brewing" },
        { seq: 6, state: "complete" },
      ],
      ctxLive,
    );
    assert.equal(s.isHistorical, false);
    assert.equal(s.completed, true);
    assert.deepEqual(s.autoSettleCandidate, {
      xid: "POD1",
      dedupeKey: "nfc-xpod:inst1:POD1:4",
    });
  });
});

describe("prepareXpodCupBrewContent", () => {
  it("converts real XMC006 (30+120+75=225ml, 3.5ml/s, 120rpm) into executable Omni content while keeping raw xPod blocked", () => {
    const raw = {
      ...defaultCoffeeRecipe(),
      name: "XMC006 花魁",
      kind: "hot" as const,
      dripper: "xPod",
      dose_g: 15,
      grind: 60,
      water_ml: 225,
      hot_water_ml: 225,
      ratio: 15,
      pours: [
        {
          label: "Bloom",
          ml: 30,
          temp_c: 92,
          pattern: "spiral" as const,
          vibration: "after" as const,
          pause_s: 30,
          rpm: 120,
          flow_ml_s: 3.5,
        },
        {
          label: "Pour 2",
          ml: 120,
          temp_c: 92,
          pattern: "circular" as const,
          vibration: "none" as const,
          pause_s: 15,
          rpm: 120,
          flow_ml_s: 3.5,
        },
        {
          label: "Pour 3",
          ml: 75,
          temp_c: 90,
          pattern: "center" as const,
          vibration: "none" as const,
          pause_s: 0,
          rpm: 120,
          flow_ml_s: 3.5,
        },
      ],
    };

    // Raw dripper="xPod" must remain rejected by coffeeContentToProtocol
    assert.throws(() => coffeeContentToProtocol(raw), /xPod/i);

    const exec = prepareXpodCupBrewContent(raw);
    assert.equal(exec.dripper, "Omni");
    assert.equal(exec.kind, "hot");
    assert.equal(exec.dose_g, 15);
    assert.equal(exec.grind, 60);
    assert.equal(exec.water_ml, 225);
    assert.equal(exec.hot_water_ml, 225);
    assert.equal(exec.ratio, 15);
    assert.deepEqual(
      exec.pours.map((p) => p.ml),
      [30, 120, 75],
    );
    assert.equal(exec.pours[0]?.flow_ml_s, 3.5);
    assert.equal(exec.pours[0]?.rpm, 120);
    assert.equal(exec.pours[1]?.rpm, 120);
    // Later center pour gets rpm=0
    assert.equal(exec.pours[2]?.pattern, "center");
    assert.equal(exec.pours[2]?.rpm, 0);

    const proto = coffeeContentToProtocol(exec);
    assert.equal(proto.dose, 15);
    assert.equal(proto.grind, 60);
    assert.equal(proto.pours.length, 3);
    assert.deepEqual(
      proto.pours.map((p) => p.ml),
      [30, 120, 75],
    );
  });

  it("preserves flash-brew kind, ice_g, bypass_ml/temp, and hot_water_ml cleanly", () => {
    const iced = {
      ...defaultCoffeeRecipe(),
      name: "Iced Kenya",
      kind: "flash-brew" as const,
      dripper: "xPod",
      dose_g: 15,
      grind: 52,
      ice_g: 100,
      bypass_ml: 20,
      bypass_temp_c: "RT" as const,
      pours: [
        {
          ml: 40,
          temp_c: 93,
          pattern: "spiral" as const,
          vibration: "after" as const,
          pause_s: 25,
          rpm: 90,
          flow_ml_s: 3.1,
        },
        {
          ml: 110,
          temp_c: 93,
          pattern: "circular" as const,
          vibration: "none" as const,
          pause_s: 10,
          rpm: 90,
          flow_ml_s: 3.2,
        },
      ],
    };

    const exec = prepareXpodCupBrewContent(iced);
    assert.equal(exec.dripper, "Omni");
    assert.equal(exec.kind, "flash-brew");
    assert.equal(exec.ice_g, 100);
    assert.equal(exec.bypass_ml, 20);
    assert.equal(exec.bypass_temp_c, "RT");
    assert.equal(exec.hot_water_ml, 150);
    assert.equal(exec.water_ml, 270);
    assert.equal(exec.ratio, 10);
    assert.equal(Math.round(exec.dose_g * (exec.ratio ?? 0)), exec.hot_water_ml);
    assert.ok(coffeeContentToProtocol(exec).bypass_ml === 20);
  });

  it("auto-splits single pours into 2-5 valid pours each 10..127ml within strict ratio envelope", () => {
    const base = { ...defaultCoffeeRecipe(), dripper: "xPod" };

    // 150ml @ 12g (1:12.5) -> exact 30/70 split (45 + 105)
    const s150 = prepareXpodCupBrewContent({
      ...base,
      dose_g: 12,
      pours: [{ ml: 150, temp_c: 92, pattern: "center", pause_s: 10, rpm: 80, flow_ml_s: 3.0 }],
    });
    assert.deepEqual(
      s150.pours.map((p) => p.ml),
      [45, 105],
    );
    assert.equal(s150.pours[0]?.pattern, "spiral");
    assert.equal(s150.pours[0]?.rpm, 80);

    // 225ml @ 15g (1:15) -> capped p2=127, p1=98, preserves full 225ml
    const s225 = prepareXpodCupBrewContent({
      ...base,
      dose_g: 15,
      pours: [{ ml: 225, temp_c: 92, pattern: "spiral", pause_s: 10, rpm: 90, flow_ml_s: 3.2 }],
    });
    assert.deepEqual(
      s225.pours.map((p) => p.ml),
      [98, 127],
    );
    assert.equal(s225.water_ml, 225);

    // 300ml @ 15g (1:20) -> 3 pours summing 300, each <= 127
    const s300 = prepareXpodCupBrewContent({
      ...base,
      dose_g: 15,
      pours: [{ ml: 300, temp_c: 92, pattern: "spiral", pause_s: 0, rpm: 100, flow_ml_s: 3.0 }],
    });
    assert.equal(s300.pours.length, 3);
    assert.equal(s300.water_ml, 300);
    for (const p of s300.pours) {
      assert.ok(p.ml >= 10 && p.ml <= 127);
    }

    // Tiny 12ml @ 5g -> bumped to >= 60ml (1:12)
    const s12 = prepareXpodCupBrewContent({
      ...base,
      dose_g: 5,
      pours: [{ ml: 12, temp_c: 92, pattern: "spiral", pause_s: 0, rpm: 90, flow_ml_s: 3.0 }],
    });
    assert.equal(s12.pours.length, 2);
    assert.equal(s12.water_ml, 60);
    for (const p of s12.pours) {
      assert.ok(p.ml >= 10 && p.ml <= 127);
    }
  });

  it("normalizes pour-1 center->spiral, ring->circular, merges >5 pours, and clamps out-of-range fields", () => {
    const weird = {
      ...defaultCoffeeRecipe(),
      name: "  Extreme Pod  ",
      kind: "flash-brew" as const,
      dripper: "xPod",
      dose_g: 25,
      grind: 90,
      ice_g: 250,
      bypass_ml: 150,
      bypass_temp_c: 99,
      pours: [
        { ml: 5, temp_c: 30, pattern: "center" as const, pause_s: -5, rpm: 45, flow_ml_s: 1.2 },
        { ml: 100, temp_c: "RT" as const, pattern: "ring" as const, pause_s: 120, rpm: 104, flow_ml_s: 3.26 },
        { ml: 100, temp_c: "BP" as const, pattern: "center" as const, pause_s: 15, rpm: 110, flow_ml_s: 5.0 },
        { ml: 80, temp_c: 20, pattern: "spiral" as const, pause_s: 10, rpm: 120, flow_ml_s: 3.0 },
        { ml: 60, temp_c: 98, pattern: "spiral" as const, pause_s: 5, rpm: 120, flow_ml_s: 3.0 },
        { ml: 90, temp_c: 97, pattern: "spiral" as const, pause_s: 5, rpm: 120, flow_ml_s: 3.0 },
      ],
    };

    const exec = prepareXpodCupBrewContent(weird);
    assert.equal(exec.name, "Extreme Pod");
    assert.equal(exec.dripper, "Omni");
    assert.equal(exec.dose_g, 18);
    assert.equal(exec.grind, 75);
    assert.ok((exec.ice_g ?? 0) >= 40 && (exec.ice_g ?? 0) <= 180);
    assert.equal(exec.bypass_ml, 100);
    assert.equal(exec.bypass_temp_c, 95);
    assert.equal(exec.pours.length, 5);
    assert.equal(exec.pours[0]?.pattern, "spiral");
    assert.equal(exec.pours[0]?.temp_c, 40);
    assert.equal(exec.pours[0]?.pause_s, 0);
    assert.equal(exec.pours[0]?.flow_ml_s, 3.0);
    assert.equal(exec.pours[0]?.rpm, 60);
    assert.equal(exec.pours[1]?.pattern, "circular");
    assert.equal(exec.pours[1]?.temp_c, "RT");
    assert.equal(exec.pours[1]?.pause_s, 60);
    assert.equal(exec.pours[1]?.flow_ml_s, 3.3);
    assert.equal(exec.pours[1]?.rpm, 60);
    assert.equal(exec.pours[2]?.pattern, "center");
    assert.equal(exec.pours[2]?.temp_c, "BP");
    assert.equal(exec.pours[2]?.rpm, 0);
    assert.equal(exec.pours[2]?.flow_ml_s, 3.5);
    assert.equal(exec.pours[3]?.temp_c, 20);
    assert.equal(exec.pours[4]?.temp_c, 98);
    const machineTotal = (exec.hot_water_ml ?? 0) + (exec.bypass_ml ?? 0);
    assert.ok(machineTotal >= 60 && machineTotal <= 360);
    assert.equal(exec.water_ml, machineTotal + (exec.ice_g ?? 0));
    assert.ok(exec.water_ml / exec.dose_g >= 12 && exec.water_ml / exec.dose_g <= 20);
    assert.equal(Math.round(exec.dose_g * (exec.ratio ?? 0)), exec.hot_water_ml);
    for (const p of exec.pours) {
      assert.ok(p.ml >= 10 && p.ml <= 127);
    }

    // grind === 0 sentinel is preserved
    const noGrind = prepareXpodCupBrewContent({
      ...defaultCoffeeRecipe(),
      dripper: "xPod",
      dose_g: 2,
      grind: 0,
    });
    assert.equal(noGrind.dose_g, 5);
    assert.equal(noGrind.grind, 0);
    assert.equal(coffeeContentToProtocol(noGrind).grind, 0);

    // Multi-pour recipe with a >127ml pour splits cleanly instead of truncating water
    const longPour = prepareXpodCupBrewContent({
      ...defaultCoffeeRecipe(),
      dripper: "xPod",
      dose_g: 15,
      grind: 60,
      pours: [
        { ml: 45, temp_c: 92, pattern: "spiral", pause_s: 30, rpm: 90, flow_ml_s: 3.0 },
        { ml: 180, temp_c: 92, pattern: "spiral", pause_s: 0, rpm: 90, flow_ml_s: 3.0 },
      ],
    });
    assert.deepEqual(
      longPour.pours.map((p) => p.ml),
      [45, 90, 90],
    );
    assert.equal(longPour.water_ml, 225);
    assert.equal(longPour.hot_water_ml, 225);
  });
});
