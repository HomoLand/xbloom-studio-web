import type { RecipeContent, RecipeRecord } from "../api.ts";
import {
  isCoffeeContent,
  isTeaContent,
  recipeDisplayName,
} from "./recipeDomain.ts";

export type RandomPoolMode = "all" | "coffee" | "flash-brew" | "hot" | "tea";

export type RandomPoolOptions = {
  mode: RandomPoolMode;
  excludeOfficial: boolean;
  inStockOnly?: boolean;
  inStockRecipeIds?: ReadonlySet<string>;
  query?: string;
};

export type RandomPickResult = {
  recipe: RecipeRecord;
  resetCycle: boolean;
};

function matchesMode(content: RecipeContent, mode: RandomPoolMode): boolean {
  if (mode === "all") return true;
  if (mode === "coffee") return isCoffeeContent(content);
  if (mode === "flash-brew") {
    return isCoffeeContent(content) && content.kind === "flash-brew";
  }
  if (mode === "hot") {
    return isCoffeeContent(content) && content.kind === "hot";
  }
  return isTeaContent(content);
}

function matchesQuery(
  recipe: RecipeRecord,
  content: RecipeContent,
  normalizedQuery: string,
): boolean {
  if (!normalizedQuery) return true;
  const name = (recipe.name || recipeDisplayName(content)).toLowerCase();
  const id = recipe.recipe_id.toLowerCase();
  const kind = String(recipe.kind || "").toLowerCase();
  const note =
    isCoffeeContent(content) && content.note
      ? String(content.note).toLowerCase()
      : "";
  return (
    name.includes(normalizedQuery) ||
    id.includes(normalizedQuery) ||
    kind.includes(normalizedQuery) ||
    note.includes(normalizedQuery)
  );
}

export function filterRandomCandidates(
  recipes: RecipeRecord[],
  options: RandomPoolOptions,
): RecipeRecord[] {
  const normalizedQuery = (options.query ?? "").trim().toLowerCase();
  const effectiveInStock = Boolean(
    options.inStockOnly && options.mode !== "tea",
  );
  return recipes.filter((r) => {
    const c = r.latest_revision?.content;
    if (c == null || (!isCoffeeContent(c) && !isTeaContent(c))) {
      return false;
    }
    if (options.excludeOfficial && r.source === "official") {
      return false;
    }
    if (
      effectiveInStock &&
      (options.inStockRecipeIds == null ||
        !options.inStockRecipeIds.has(r.recipe_id))
    ) {
      return false;
    }
    if (!matchesMode(c, options.mode)) {
      return false;
    }
    return matchesQuery(r, c, normalizedQuery);
  });
}

function pickIndex(length: number, rng: () => number): number {
  const raw = rng();
  const norm = Number.isFinite(raw)
    ? Math.min(Math.max(raw, 0), 0.999999999999)
    : 0;
  return Math.floor(norm * length);
}

export function pickRandomRecipe(
  candidates: RecipeRecord[],
  opts?: {
    seenIds?: ReadonlySet<string> | readonly string[];
    lastId?: string | null;
    rng?: () => number;
  },
): RandomPickResult | null {
  if (candidates.length === 0) return null;
  if (candidates.length === 1) {
    return { recipe: candidates[0], resetCycle: false };
  }
  const rng = opts?.rng ?? Math.random;
  const seen =
    opts?.seenIds instanceof Set
      ? opts.seenIds
      : new Set<string>(opts?.seenIds ?? []);
  const unseen = candidates.filter((r) => !seen.has(r.recipe_id));
  if (unseen.length > 0) {
    const idx = pickIndex(unseen.length, rng);
    return { recipe: unseen[idx], resetCycle: false };
  }
  const lastId = opts?.lastId ?? null;
  const filtered = lastId
    ? candidates.filter((r) => r.recipe_id !== lastId)
    : candidates;
  const pool = filtered.length > 0 ? filtered : candidates;
  const idx = pickIndex(pool.length, rng);
  return { recipe: pool[idx], resetCycle: true };
}

export function defaultExcludeOfficial(
  recipes: RecipeRecord[],
  mode: RandomPoolMode,
  query?: string,
): boolean {
  return (
    filterRandomCandidates(recipes, { mode, excludeOfficial: true, query })
      .length > 0
  );
}

export function defaultInStockOnly(
  recipes: RecipeRecord[],
  mode: RandomPoolMode,
  excludeOfficial: boolean,
  inStockRecipeIds: ReadonlySet<string>,
  query?: string,
): boolean {
  return (
    mode !== "tea" &&
    inStockRecipeIds.size > 0 &&
    filterRandomCandidates(recipes, {
      mode,
      excludeOfficial,
      inStockOnly: true,
      inStockRecipeIds,
      query,
    }).length > 0
  );
}
