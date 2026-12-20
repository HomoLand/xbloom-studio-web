import assert from "node:assert/strict";
import { test } from "node:test";
import type { RecipeContent, RecipeRecord } from "../api.ts";
import { defaultCoffeeRecipe, defaultTeaRecipe } from "./recipeDomain.ts";
import {
  defaultExcludeOfficial,
  defaultInStockOnly,
  filterRandomCandidates,
  pickRandomRecipe,
} from "./randomRecipe.ts";

function makeRecipe(
  id: string,
  overrides: {
    name?: string;
    kind?: string;
    source?: string;
    content?: RecipeContent | null;
    missingRevision?: boolean;
  } = {},
): RecipeRecord {
  const content =
    overrides.content === undefined ? defaultCoffeeRecipe() : overrides.content;
  return {
    recipe_id: id,
    name: overrides.name ?? `Recipe ${id}`,
    kind: overrides.kind ?? (content?.kind === "tea" ? "tea" : "coffee"),
    source: overrides.source ?? "web",
    latest_revision: overrides.missingRevision
      ? null
      : {
          revision_id: `rev_${id}`,
          revision_number: 1,
          content: content as RecipeContent,
        },
  };
}

test("filterRandomCandidates supports all 5 modes and skips malformed/missing revisions", () => {
  const hot = makeRecipe("hot-1", {
    name: "Ethiopia Hot",
    content: { ...defaultCoffeeRecipe(), kind: "hot", note: "Jasmine peach" },
  });
  const flash = makeRecipe("flash-1", {
    name: "Kenya Flash",
    content: {
      ...defaultCoffeeRecipe(),
      kind: "flash-brew",
      ice_g: 100,
      note: "Blackcurrant iced",
    },
  });
  const tea = makeRecipe("tea-1", {
    name: "Alishan Oolong",
    content: defaultTeaRecipe(),
  });
  const missingRev = makeRecipe("missing", { missingRevision: true });
  const badContent = makeRecipe("bad", {
    content: { kind: "unknown" } as unknown as RecipeContent,
  });
  const nullContent = makeRecipe("null-c", { content: null });

  const all = [hot, flash, tea, missingRev, badContent, nullContent];

  assert.deepEqual(
    filterRandomCandidates(all, { mode: "all", excludeOfficial: false }).map(
      (r) => r.recipe_id,
    ),
    ["hot-1", "flash-1", "tea-1"],
  );
  assert.deepEqual(
    filterRandomCandidates(all, { mode: "coffee", excludeOfficial: false }).map(
      (r) => r.recipe_id,
    ),
    ["hot-1", "flash-1"],
  );
  assert.deepEqual(
    filterRandomCandidates(all, {
      mode: "flash-brew",
      excludeOfficial: false,
    }).map((r) => r.recipe_id),
    ["flash-1"],
  );
  assert.deepEqual(
    filterRandomCandidates(all, { mode: "hot", excludeOfficial: false }).map(
      (r) => r.recipe_id,
    ),
    ["hot-1"],
  );
  assert.deepEqual(
    filterRandomCandidates(all, { mode: "tea", excludeOfficial: false }).map(
      (r) => r.recipe_id,
    ),
    ["tea-1"],
  );
});

test("filterRandomCandidates excludeOfficial keeps non-official sources and excludes official", () => {
  const sources = [
    "official",
    "web",
    "bridge_load",
    "shared",
    "design",
    "skill-catalog",
  ];
  const recipes = sources.map((source) =>
    makeRecipe(`r-${source}`, { source }),
  );

  const excluded = filterRandomCandidates(recipes, {
    mode: "all",
    excludeOfficial: true,
  });
  assert.deepEqual(
    excluded.map((r) => r.source),
    ["web", "bridge_load", "shared", "design", "skill-catalog"],
  );

  const included = filterRandomCandidates(recipes, {
    mode: "all",
    excludeOfficial: false,
  });
  assert.equal(included.length, sources.length);
});

test("filterRandomCandidates matches query against name, recipe_id, kind, and coffee note", () => {
  const r1 = makeRecipe("id-alpha-01", {
    name: "Morning Pour",
    kind: "coffee",
    content: { ...defaultCoffeeRecipe(), kind: "hot", note: "Sweet caramel" },
  });
  const r2 = makeRecipe("id-beta-02", {
    name: "Evening Oolong",
    kind: "tea",
    content: defaultTeaRecipe(),
  });
  const r3 = makeRecipe("id-gamma-03", {
    name: "",
    kind: "coffee",
    content: {
      ...defaultCoffeeRecipe(),
      name: "Fallback Content Name",
      kind: "flash-brew",
      note: "Citrus bergamot",
    },
  });

  const list = [r1, r2, r3];
  assert.deepEqual(
    filterRandomCandidates(list, {
      mode: "all",
      excludeOfficial: false,
      query: "  morning ",
    }).map((r) => r.recipe_id),
    ["id-alpha-01"],
  );
  assert.deepEqual(
    filterRandomCandidates(list, {
      mode: "all",
      excludeOfficial: false,
      query: "BETA-02",
    }).map((r) => r.recipe_id),
    ["id-beta-02"],
  );
  assert.deepEqual(
    filterRandomCandidates(list, {
      mode: "all",
      excludeOfficial: false,
      query: "tea",
    }).map((r) => r.recipe_id),
    ["id-beta-02"],
  );
  assert.deepEqual(
    filterRandomCandidates(list, {
      mode: "all",
      excludeOfficial: false,
      query: "bergamot",
    }).map((r) => r.recipe_id),
    ["id-gamma-03"],
  );
  assert.deepEqual(
    filterRandomCandidates(list, {
      mode: "all",
      excludeOfficial: false,
      query: "fallback content",
    }).map((r) => r.recipe_id),
    ["id-gamma-03"],
  );
});

test("defaultExcludeOfficial is scoped to current mode and query", () => {
  const userCoffee = makeRecipe("u-coffee", {
    name: "My Kenya",
    source: "web",
    content: { ...defaultCoffeeRecipe(), kind: "hot" },
  });
  const officialTea = makeRecipe("o-tea", {
    name: "Official Oolong",
    source: "official",
    content: defaultTeaRecipe(),
  });
  const officialCoffee = makeRecipe("o-coffee", {
    name: "Roaster Special",
    source: "official",
    content: { ...defaultCoffeeRecipe(), kind: "flash-brew" },
  });
  const lib = [userCoffee, officialTea, officialCoffee];

  assert.equal(defaultExcludeOfficial(lib, "all"), true);
  assert.equal(defaultExcludeOfficial(lib, "coffee"), true);
  assert.equal(defaultExcludeOfficial(lib, "hot"), true);
  assert.equal(defaultExcludeOfficial(lib, "tea"), false);
  assert.equal(defaultExcludeOfficial(lib, "flash-brew"), false);
  assert.equal(defaultExcludeOfficial(lib, "all", "Roaster"), false);
  assert.equal(defaultExcludeOfficial(lib, "all", "Kenya"), true);
});

test("pickRandomRecipe handles empty, single, full no-repeat cycle, reset without repeating lastId, and rng edges", () => {
  assert.equal(pickRandomRecipe([]), null);

  const single = makeRecipe("only-1");
  const singleRes = pickRandomRecipe([single], {
    seenIds: new Set(["only-1"]),
    lastId: "only-1",
    rng: () => 0.99,
  });
  assert.deepEqual(singleRes, { recipe: single, resetCycle: false });

  const pool = [makeRecipe("a"), makeRecipe("b"), makeRecipe("c"), makeRecipe("d")];
  const seen = new Set<string>();
  let lastId: string | null = null;
  const order: string[] = [];

  for (let i = 0; i < pool.length; i += 1) {
    const res = pickRandomRecipe(pool, {
      seenIds: seen,
      lastId,
      rng: () => 0,
    });
    assert.ok(res);
    assert.equal(res.resetCycle, false);
    assert.equal(seen.has(res.recipe.recipe_id), false);
    seen.add(res.recipe.recipe_id);
    lastId = res.recipe.recipe_id;
    order.push(res.recipe.recipe_id);
  }
  assert.equal(new Set(order).size, pool.length);

  // Exhausted cycle must resetCycle=true and never pick lastId
  for (const edgeRng of [0, 0.5, 0.9999, 1, Number.NaN]) {
    const next = pickRandomRecipe(pool, {
      seenIds: seen,
      lastId,
      rng: () => edgeRng,
    });
    assert.ok(next);
    assert.equal(next.resetCycle, true);
    assert.notEqual(next.recipe.recipe_id, lastId);
  }

  // Edge rng values when picking from unseen array
  const first = pickRandomRecipe(pool, { rng: () => 0 });
  const nearEnd = pickRandomRecipe(pool, { rng: () => 0.9999 });
  const one = pickRandomRecipe(pool, { rng: () => 1 });
  assert.equal(first?.recipe.recipe_id, "a");
  assert.equal(nearEnd?.recipe.recipe_id, "d");
  assert.equal(one?.recipe.recipe_id, "d");

  // Also works with readonly string[] seenIds
  const fromArray = pickRandomRecipe(pool, {
    seenIds: ["a", "b", "c"],
    rng: () => 0,
  });
  assert.equal(fromArray?.recipe.recipe_id, "d");
  assert.equal(fromArray?.resetCycle, false);
});

test("inStockOnly filters coffee modes, fails closed when set missing, and bypasses tea mode", () => {
  const cIn = makeRecipe("c-in", {
    name: "Kenya In Stock",
    source: "web",
    content: { ...defaultCoffeeRecipe(), kind: "hot" },
  });
  const cOut = makeRecipe("c-out", {
    name: "Peru Finished",
    source: "web",
    content: { ...defaultCoffeeRecipe(), kind: "flash-brew" },
  });
  const tea = makeRecipe("tea-1", {
    name: "Oolong",
    source: "web",
    content: defaultTeaRecipe(),
  });
  const lib = [cIn, cOut, tea];
  const inStockIds = new Set(["c-in"]);

  assert.deepEqual(
    filterRandomCandidates(lib, {
      mode: "all",
      excludeOfficial: false,
      inStockOnly: true,
      inStockRecipeIds: inStockIds,
    }).map((r) => r.recipe_id),
    ["c-in"],
  );
  // Missing set fails closed on non-tea modes
  assert.deepEqual(
    filterRandomCandidates(lib, {
      mode: "coffee",
      excludeOfficial: false,
      inStockOnly: true,
    }),
    [],
  );
  // Tea mode automatically bypasses inStockOnly
  assert.deepEqual(
    filterRandomCandidates(lib, {
      mode: "tea",
      excludeOfficial: false,
      inStockOnly: true,
      inStockRecipeIds: inStockIds,
    }).map((r) => r.recipe_id),
    ["tea-1"],
  );

  assert.equal(defaultInStockOnly(lib, "all", true, inStockIds), true);
  assert.equal(defaultInStockOnly(lib, "hot", true, inStockIds), true);
  assert.equal(defaultInStockOnly(lib, "flash-brew", true, inStockIds), false);
  assert.equal(defaultInStockOnly(lib, "tea", true, inStockIds), false);
  assert.equal(defaultInStockOnly(lib, "all", true, new Set()), false);
});
