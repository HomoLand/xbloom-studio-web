import assert from "node:assert/strict";
import { test } from "node:test";
import type { BeanRecord, RecipeContent, RecipeRecord } from "../api.ts";
import {
  beanPackCounts,
  buildBeanIndex,
  daysSinceRoast,
  defaultBeanQuickDose,
  estimatedCups,
  evaluateBeanFreshness,
  formatPackNumber,
  isBeanAvailable,
  isPackTrackedBean,
  recipeBeanId,
  resolveFreshnessWindow,
} from "./beanDomain.ts";
import {
  defaultCoffeeRecipe,
  defaultTeaRecipe,
  isNonExecutableXpodRecipe,
  isXpodRecipeContent,
} from "./recipeDomain.ts";
import { coffeeContentToProtocol } from "../ble/coffeeRecipe.ts";
import { importCloudSyncTargets, normaliseCloudRecipe } from "./cloudCatalog.ts";
import { toRecipeRecord } from "./localRecipes.ts";

function makeBean(
  bean_id: string,
  overrides: Partial<BeanRecord> = {},
): BeanRecord {
  return {
    bean_id,
    name: `Bean ${bean_id}`,
    status: "in_stock",
    recipe_count: 0,
    ...overrides,
  };
}

function makeRecipe(
  recipe_id: string,
  overrides: Partial<RecipeRecord> & { content?: RecipeContent } = {},
): RecipeRecord {
  const { content, ...rest } = overrides;
  const resolved = content ?? defaultCoffeeRecipe();
  return {
    recipe_id,
    name: `Recipe ${recipe_id}`,
    kind: resolved.kind === "tea" ? "tea" : "coffee",
    source: "web",
    latest_revision: {
      revision_id: `rev_${recipe_id}`,
      revision_number: 1,
      content: resolved,
    },
    ...rest,
  };
}

test("isBeanAvailable treats in_stock and frozen with null or positive remaining_g as available", () => {
  assert.equal(isBeanAvailable({ status: "in_stock", remaining_g: null }), true);
  assert.equal(isBeanAvailable({ status: "in_stock", remaining_g: 120 }), true);
  assert.equal(isBeanAvailable({ status: "in_stock", remaining_g: 0 }), false);
  assert.equal(isBeanAvailable({ status: "frozen", remaining_g: null }), true);
  assert.equal(isBeanAvailable({ status: "frozen", remaining_g: 15 }), true);
  assert.equal(isBeanAvailable({ status: "frozen", remaining_g: 0 }), false);
  assert.equal(isBeanAvailable({ status: "finished", remaining_g: 100 }), false);
  assert.equal(isBeanAvailable({ status: "finished", remaining_g: null }), false);
});

test("daysSinceRoast validates strict YYYY-MM-DD against local calendar date", () => {
  const now = new Date(2026, 11, 20, 18, 30, 0); // 2026-12-20 local
  assert.equal(daysSinceRoast("2026-12-20", now), 0);
  assert.equal(daysSinceRoast("2026-12-10", now), 10);
  assert.equal(daysSinceRoast(" 2026-11-20 ", now), 30);
  assert.equal(daysSinceRoast("2026-12-21", now), null); // future
  assert.equal(daysSinceRoast("2026-02-30", now), null); // invalid calendar date
  assert.equal(daysSinceRoast("2026-13-01", now), null);
  assert.equal(daysSinceRoast("2026/12/10", now), null);
  assert.equal(daysSinceRoast("2026-12-10T00:00:00Z", now), null);
  assert.equal(daysSinceRoast("", now), null);
  assert.equal(daysSinceRoast(null, now), null);
});

test("resolveFreshnessWindow and evaluateBeanFreshness classify roast, process, xPod, and frozen accurately", () => {
  const now = new Date(2026, 11, 21, 9, 0, 0); // 2026-12-21 local

  // Light washed resting (D+3 < 7)
  const resting = evaluateBeanFreshness(
    { roast_date: "2026-12-18", roast_level: "浅烘", process: "水洗", status: "in_stock" },
    now,
  );
  assert.ok(resting);
  assert.equal(resting.stage, "resting");
  assert.equal(resting.daysUntilPeak, 4);
  assert.equal(resting.window.peakStartDay, 7);
  assert.equal(resting.window.peakEndDay, 45);

  // Light washed peak (治光师 2026-12-11 -> D+10)
  const peak = evaluateBeanFreshness(
    { roast_date: "2026-12-11", roast_level: "浅烘", process: "水洗", status: "in_stock" },
    now,
  );
  assert.ok(peak);
  assert.equal(peak.stage, "peak");
  assert.equal(peak.ageDays, 10);
  assert.equal(peak.daysLeftInPeak, 35);

  // Cold-fermented natural light roast uses extended D+10..55 window (NIO 2026-06-14 -> past)
  const nioWin = resolveFreshnessWindow({ roast_level: "浅烘", process: "冷发酵日晒" });
  assert.equal(nioWin.peakStartDay, 10);
  assert.equal(nioWin.peakEndDay, 55);
  const nio = evaluateBeanFreshness(
    { roast_date: "2026-06-14", roast_level: "浅烘", process: "冷发酵日晒", status: "in_stock" },
    now,
  );
  assert.equal(nio?.stage, "past");

  // Medium & Dark roasts shorten resting and peak windows
  const med = resolveFreshnessWindow({ roast_level: "中烘", process: "水洗" });
  assert.deepEqual([med.peakStartDay, med.peakEndDay], [5, 35]);
  const dark = resolveFreshnessWindow({ roast_level: "深烘", process: "水洗" });
  assert.deepEqual([dark.peakStartDay, dark.peakEndDay], [4, 25]);
  const lightMed = resolveFreshnessWindow({ roast_level: "中浅烘", process: "日晒" });
  assert.deepEqual([lightMed.peakStartDay, lightMed.peakEndDay], [7, 45]);

  // Nitrogen-flushed xPod (小满 2026-04-28 -> D+237 -> sealed late window 181..270)
  const xpod = evaluateBeanFreshness(
    { roast_date: "2026-04-28", roast_level: "中浅烘", process: "日晒", status: "in_stock", xpod_xid: "XMC006" },
    now,
  );
  assert.ok(xpod);
  assert.equal(xpod.window.isSealedPod, true);
  assert.equal(xpod.stage, "late");

  // Frozen bean locks flavor instead of marking past
  const frozen = evaluateBeanFreshness(
    { roast_date: "2026-05-01", roast_level: "浅烘", status: "frozen" },
    now,
  );
  assert.equal(frozen?.stage, "frozen");

  // Finished or missing roast_date -> null
  assert.equal(
    evaluateBeanFreshness({ roast_date: "2026-12-10", status: "finished" }, now),
    null,
  );
  assert.equal(
    evaluateBeanFreshness({ roast_date: null, status: "in_stock" }, now),
    null,
  );

  // High-expansion full hot-air (SteamKissed® / 高膨胀 / 蒸汽烘焙) -> D+4..120, tail 180
  const skWin = resolveFreshnessWindow({
    roast_level: "浅烘",
    process: "水洗",
    notes: "Buhler SteamKissed® roast",
  });
  assert.deepEqual(skWin, {
    peakStartDay: 4,
    peakEndDay: 120,
    tailEndDay: 180,
    isSealedPod: false,
  });
  const skZhWin = resolveFreshnessWindow({
    roast_level: "蒸汽烘焙 浅烘",
    process: "日晒",
  });
  assert.deepEqual([skZhWin.peakStartDay, skZhWin.peakEndDay, skZhWin.tailEndDay], [4, 120, 180]);
  const skPeak = evaluateBeanFreshness(
    {
      roast_date: "2026-09-22", // D+90
      roast_level: "浅烘",
      process: "水洗",
      notes: "高膨胀全热风",
      status: "in_stock",
    },
    now,
  );
  assert.equal(skPeak?.stage, "peak");
  assert.equal(skPeak?.daysLeftInPeak, 30);

  // Sealed xPod still takes precedence over SteamKissed notes
  const skPod = resolveFreshnessWindow({
    roast_level: "浅烘",
    notes: "SteamKissed®",
    xpod_xid: "SK01",
  });
  assert.equal(skPod.isSealedPod, true);
  assert.equal(skPod.peakEndDay, 180);

  // Standard full hot-air roaster (Loring / 热风烘) on light non-ferment -> D+5..45, tail 75
  const loringWin = resolveFreshnessWindow({
    roast_level: "浅烘",
    process: "水洗",
    notes: "Loring S15 roasted",
  });
  assert.deepEqual(loringWin, {
    peakStartDay: 5,
    peakEndDay: 45,
    tailEndDay: 75,
    isSealedPod: false,
  });
  const loringZhWin = resolveFreshnessWindow({
    roast_level: "热风烘 浅烘",
    process: "水洗",
  });
  assert.deepEqual([loringZhWin.peakStartDay, loringZhWin.peakEndDay], [5, 45]);
  // Loring does NOT override dark, medium, or extended-rest ferment windows
  assert.deepEqual(
    resolveFreshnessWindow({ roast_level: "深烘", notes: "Loring S15" }),
    { peakStartDay: 4, peakEndDay: 25, tailEndDay: 45, isSealedPod: false },
  );
  assert.deepEqual(
    resolveFreshnessWindow({ roast_level: "中烘", notes: "Loring S15" }),
    { peakStartDay: 5, peakEndDay: 35, tailEndDay: 60, isSealedPod: false },
  );
  assert.deepEqual(
    resolveFreshnessWindow({ roast_level: "浅烘", process: "厌氧日晒", notes: "Loring S15" }),
    { peakStartDay: 10, peakEndDay: 55, tailEndDay: 85, isSealedPod: false },
  );
});

test("estimatedCups floors remaining / dose and handles nulls/invalid doses", () => {
  assert.equal(estimatedCups(null, 15), null);
  assert.equal(estimatedCups(undefined, 15), null);
  assert.equal(estimatedCups(100, 0), null);
  assert.equal(estimatedCups(100, -5), null);
  assert.equal(estimatedCups(0, 15), 0);
  assert.equal(estimatedCups(14, 15), 0);
  assert.equal(estimatedCups(15, 15), 1);
  assert.equal(estimatedCups(199, 15), 13);
  assert.equal(estimatedCups(200, 18), 11);
});

test("recipeBeanId trims metadata.bean_id and returns null otherwise", () => {
  assert.equal(recipeBeanId(null), null);
  assert.equal(recipeBeanId(makeRecipe("r1")), null);
  assert.equal(recipeBeanId(makeRecipe("r1", { metadata: { bean_id: "   " } })), null);
  assert.equal(
    recipeBeanId(makeRecipe("r1", { metadata: { bean_id: " bean_kenya " } })),
    "bean_kenya",
  );
});

test("defaultBeanQuickDose picks first valid coffee dose rounded or defaults to 15", () => {
  assert.equal(defaultBeanQuickDose([]), 15);
  assert.equal(
    defaultBeanQuickDose([makeRecipe("tea", { content: defaultTeaRecipe() })]),
    15,
  );
  assert.equal(
    defaultBeanQuickDose([
      makeRecipe("tea", { content: defaultTeaRecipe() }),
      makeRecipe("c1", { content: { ...defaultCoffeeRecipe(), dose_g: 16.4 } }),
      makeRecipe("c2", { content: { ...defaultCoffeeRecipe(), dose_g: 18 } }),
    ]),
    16,
  );
});

test("buildBeanIndex tracks inStockRecipeIds and unlinkedHostCoffeeRecipes correctly", () => {
  const bIn = makeBean("b-in", { status: "in_stock", remaining_g: 180 });
  const bFrozen = makeBean("b-fr", { status: "frozen", remaining_g: null });
  const bEmpty = makeBean("b-em", { status: "in_stock", remaining_g: 0 });
  const bDone = makeBean("b-dn", { status: "finished", remaining_g: 50 });

  const rIn = makeRecipe("r-in", { metadata: { bean_id: "b-in" } });
  const rFr = makeRecipe("r-fr", { metadata: { bean_id: "b-fr" } });
  const rEm = makeRecipe("r-em", { metadata: { bean_id: "b-em" } });
  const rDone = makeRecipe("r-dn", { metadata: { bean_id: "b-dn" } });
  const rUnlinked = makeRecipe("r-unlinked");
  const rOrphan = makeRecipe("r-orphan", { metadata: { bean_id: "deleted-bean" } });
  const rOfficial = makeRecipe("r-off", { source: "official" });
  const rTea = makeRecipe("r-tea", { content: defaultTeaRecipe() });
  const rArchived = makeRecipe("r-arch", { archived_at: "2026-12-19" });

  const index = buildBeanIndex(
    [bIn, bFrozen, bEmpty, bDone],
    [rIn, rFr, rEm, rDone, rUnlinked, rOrphan, rOfficial, rTea, rArchived],
  );

  assert.equal(index.byId.size, 4);
  assert.deepEqual(
    [...index.inStockRecipeIds].sort(),
    ["r-fr", "r-in"],
  );
  assert.deepEqual(
    index.recipesByBeanId.get("b-in")?.map((r) => r.recipe_id),
    ["r-in"],
  );
  assert.deepEqual(
    index.unlinkedHostCoffeeRecipes.map((r) => r.recipe_id),
    ["r-unlinked", "r-orphan"],
  );
});

test("isPackTrackedBean detects valid pack unit and positive finite pack_size_g", () => {
  assert.equal(
    isPackTrackedBean({ pack_unit: "条", pack_size_g: 16 }),
    true,
  );
  assert.equal(
    isPackTrackedBean({ pack_unit: " stick ", pack_size_g: 15.5 }),
    true,
  );
  assert.equal(isPackTrackedBean({ pack_unit: null, pack_size_g: 16 }), false);
  assert.equal(isPackTrackedBean({ pack_unit: "", pack_size_g: 16 }), false);
  assert.equal(isPackTrackedBean({ pack_unit: "   ", pack_size_g: 16 }), false);
  assert.equal(isPackTrackedBean({ pack_unit: "条", pack_size_g: null }), false);
  assert.equal(
    isPackTrackedBean({ pack_unit: "条", pack_size_g: undefined }),
    false,
  );
  assert.equal(isPackTrackedBean({ pack_unit: "条", pack_size_g: 0 }), false);
  assert.equal(isPackTrackedBean({ pack_unit: "条", pack_size_g: -15 }), false);
  assert.equal(
    isPackTrackedBean({ pack_unit: "条", pack_size_g: Number.NaN }),
    false,
  );
  assert.equal(
    isPackTrackedBean({ pack_unit: "条", pack_size_g: Number.POSITIVE_INFINITY }),
    false,
  );
  assert.equal(isPackTrackedBean({}), false);
});

test("beanPackCounts computes integer and fractional pack counts and falls back to null in gram mode", () => {
  assert.equal(
    beanPackCounts({
      pack_unit: null,
      pack_size_g: null,
      remaining_g: 100,
      weight_g: 200,
    }),
    null,
  );
  assert.equal(
    beanPackCounts({
      pack_unit: "条",
      pack_size_g: 0,
      remaining_g: 32,
      weight_g: 64,
    }),
    null,
  );
  assert.deepEqual(
    beanPackCounts({
      pack_unit: " 条 ",
      pack_size_g: 16,
      remaining_g: 32,
      weight_g: 64,
    }),
    { unit: "条", sizeG: 16, remaining: 2, total: 4 },
  );
  assert.deepEqual(
    beanPackCounts({
      pack_unit: "发",
      pack_size_g: 15,
      remaining_g: 20,
      weight_g: 50,
    }),
    { unit: "发", sizeG: 15, remaining: 1.3, total: 3.3 },
  );
  assert.deepEqual(
    beanPackCounts({
      pack_unit: "包",
      pack_size_g: 16,
      remaining_g: 48,
      weight_g: null,
    }),
    { unit: "包", sizeG: 16, remaining: 3, total: null },
  );
  assert.deepEqual(
    beanPackCounts({
      pack_unit: "根",
      pack_size_g: 15,
      remaining_g: 0,
      weight_g: 0,
    }),
    { unit: "根", sizeG: 15, remaining: 0, total: null },
  );
  assert.deepEqual(
    beanPackCounts({
      pack_unit: "stick",
      pack_size_g: 16,
      remaining_g: null,
      weight_g: 80,
    }),
    { unit: "stick", sizeG: 16, remaining: null, total: 5 },
  );
});

test("formatPackNumber strips trailing .0 and keeps 1 decimal when fractional", () => {
  assert.equal(formatPackNumber(2), "2");
  assert.equal(formatPackNumber(2.0), "2");
  assert.equal(formatPackNumber(2.04), "2");
  assert.equal(formatPackNumber(1.34), "1.3");
  assert.equal(formatPackNumber(1.36), "1.4");
  assert.equal(formatPackNumber(-0.01), "0");
});

test("isXpodRecipeContent, isNonExecutableXpodRecipe and coffeeContentToProtocol guard xPod execution", () => {
  const omni = defaultCoffeeRecipe();
  assert.equal(isXpodRecipeContent(omni), false);
  assert.equal(isNonExecutableXpodRecipe(omni, {}), false);

  const xpod = { ...omni, dripper: " xPod Capsule " };
  assert.equal(isXpodRecipeContent(xpod), true);
  assert.equal(isNonExecutableXpodRecipe(xpod), true);
  assert.equal(isXpodRecipeContent(defaultTeaRecipe()), false);

  assert.equal(isNonExecutableXpodRecipe(omni, { executable: false }), true);
  assert.equal(isNonExecutableXpodRecipe(omni, { cloud_origin: "product" }), true);
  assert.equal(isNonExecutableXpodRecipe(omni, { xpod_xid: "AB12" }), true);
  assert.equal(
    isNonExecutableXpodRecipe(omni, { catalog_envelope: { xpod: { id: 1 } } }),
    true,
  );
  assert.equal(
    isNonExecutableXpodRecipe(omni, { catalog_envelope: { executable: false } }),
    true,
  );

  assert.throws(
    () => coffeeContentToProtocol(xpod),
    /xPod recipes cannot be loaded over Omni BLE/i,
  );
});

test("cloudCatalog preserves zero pause_s/temp_c, note, and podsXid/podsName without polluting cloud_sync", () => {
  const norm = normaliseCloudRecipe({
    tableId: 777,
    cupType: 1,
    theName: "Zero Pause Pod",
    dose: 15,
    grinderSize: 0,
    describe: "Floral & clean",
    pourList: [
      {
        volume: 50,
        temperature: 0,
        pausing: 0,
        pattern: 1,
        flowRate: 30,
      },
      {
        volume: 170,
        temperature: 92,
        pausing: 0,
        pattern: 2,
        flowRate: 32,
      },
    ],
  });
  assert.equal(norm.content.kind, "hot");
  if (norm.content.kind !== "tea") {
    assert.equal(norm.content.dripper, "xPod");
    assert.equal(norm.content.note, "Floral & clean");
    assert.equal(norm.content.pours[0]?.temp_c, 0);
    assert.equal(norm.content.pours[0]?.pause_s, 0);
    assert.equal(norm.content.pours[1]?.pause_s, 0);
  }

  const prevStorage = (globalThis as { localStorage?: Storage }).localStorage;
  const store = new Map<string, string>();
  (globalThis as { localStorage?: Storage }).localStorage = {
    get length() {
      return store.size;
    },
    clear() {
      store.clear();
    },
    getItem(k: string) {
      return store.get(k) ?? null;
    },
    key(i: number) {
      return [...store.keys()][i] ?? null;
    },
    removeItem(k: string) {
      store.delete(k);
    },
    setItem(k: string, v: string) {
      store.set(k, v);
    },
  };
  try {
    const imported = importCloudSyncTargets(
      [
        {
          target: "product",
          endpoint: "/product",
          payload: [
            {
              tableId: 888,
              cupType: 1,
              theName: "Official Pod",
              dose: 15,
              grinderSize: 0,
              podsXid: "ab12",
              podsName: "Ethiopia Pod",
              note: "Jasmine",
              pourList: [{ volume: 220, temperature: 93, pausing: 0, pattern: 2 }],
            },
          ],
        },
      ],
      "china",
    );
    assert.equal(imported.entries.length, 1);
    const entry = imported.entries[0]!;
    assert.equal(entry.xpod_xid, "ab12");
    assert.equal(entry.xpod_name, "Ethiopia Pod");

    const rec = toRecipeRecord(entry);
    assert.equal(rec.metadata?.cloud_sync, undefined);
    assert.equal(rec.metadata?.cloud_origin, "product");
    assert.equal(rec.metadata?.source_table_id, 888);
    assert.equal(rec.metadata?.source_region, "china");
    assert.equal(rec.metadata?.xpod_xid, "ab12");
    assert.equal(rec.metadata?.xpod_name, "Ethiopia Pod");
    assert.equal(rec.metadata?.executable, false);
  } finally {
    if (prevStorage === undefined) {
      delete (globalThis as { localStorage?: Storage }).localStorage;
    } else {
      (globalThis as { localStorage?: Storage }).localStorage = prevStorage;
    }
  }
});

test("resolveFreshnessWindow uses word boundary for loring so exploring does not false-match", () => {
  const w = resolveFreshnessWindow({
    roast_level: "浅烘",
    process: "水洗",
    notes: "Still exploring different brew ratios",
    xpod_xid: null,
    xpod_recipe: null,
  });
  assert.deepEqual(w, {
    peakStartDay: 7,
    peakEndDay: 45,
    tailEndDay: 75,
    isSealedPod: false,
  });
});
