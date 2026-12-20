import assert from "node:assert/strict";
import { test } from "node:test";
import type { BeanRecord, RecipeContent, RecipeRecord } from "../api.ts";
import {
  buildBeanIndex,
  daysSinceRoast,
  defaultBeanQuickDose,
  estimatedCups,
  isBeanAvailable,
  recipeBeanId,
} from "./beanDomain.ts";
import { defaultCoffeeRecipe, defaultTeaRecipe } from "./recipeDomain.ts";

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
