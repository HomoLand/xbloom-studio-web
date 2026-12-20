import type { BeanRecord, RecipeRecord } from "../api.ts";
import { isCoffeeContent } from "./recipeDomain.ts";

export type BeanIndex = {
  byId: Map<string, BeanRecord>;
  recipesByBeanId: Map<string, RecipeRecord[]>;
  inStockRecipeIds: Set<string>;
  unlinkedHostCoffeeRecipes: RecipeRecord[];
};

export function isBeanAvailable(
  bean: Pick<BeanRecord, "status" | "remaining_g">,
): boolean {
  return (
    (bean.status === "in_stock" || bean.status === "frozen") &&
    (bean.remaining_g == null || bean.remaining_g > 0)
  );
}

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

export function daysSinceRoast(
  roastDate: string | null | undefined,
  now: Date = new Date(),
): number | null {
  if (!roastDate) return null;
  const trimmed = roastDate.trim();
  const match = DATE_RE.exec(trimmed);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (
    !Number.isInteger(year) ||
    !Number.isInteger(month) ||
    !Number.isInteger(day) ||
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > 31
  ) {
    return null;
  }
  const roastUtc = Date.UTC(year, month - 1, day);
  const check = new Date(roastUtc);
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() !== month - 1 ||
    check.getUTCDate() !== day
  ) {
    return null;
  }
  const todayUtc = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate());
  const diffDays = Math.floor((todayUtc - roastUtc) / 86_400_000);
  if (!Number.isFinite(diffDays) || diffDays < 0) return null;
  return diffDays;
}

export type FreshnessStage = "resting" | "peak" | "late" | "past" | "frozen";

export type FreshnessWindow = {
  /** First day of optimal peak flavor (inclusive, e.g. D+7). */
  peakStartDay: number;
  /** Last day of optimal peak flavor (inclusive, e.g. D+45). */
  peakEndDay: number;
  /** Last day of acceptable late flavor before staling (inclusive, e.g. D+75). */
  tailEndDay: number;
  /** True for nitrogen-flushed single-serve xPod capsules. */
  isSealedPod: boolean;
};

export type BeanFreshness = {
  ageDays: number;
  stage: FreshnessStage;
  window: FreshnessWindow;
  daysUntilPeak: number | null;
  daysLeftInPeak: number | null;
  /** 0..100 progress inside resting or peak window. */
  progressPct: number;
};

const HIGH_EXPANSION_ROAST_RE = /steamkissed|高膨胀|蒸汽烘焙/i;
const HOT_AIR_ROASTER_RE = /\bloring\b|热风烘/i;
const DARK_ROAST_RE = /深烘|重烘|deep|dark|espresso/i;
const MEDIUM_DARK_RE = /中深|medium[-\s]?dark/i;
const MEDIUM_ROAST_RE = /中烘|medium/i;
const LIGHT_ROAST_RE = /中浅|浅烘|极浅|light/i;
const EXTENDED_REST_PROCESS_RE =
  /厌氧|冷发酵|热冲击|双重|酒香|蜜处理|特殊处理|anaerobic|carbonic|ferment|thermal|honey/i;

/**
 * Resolve resting & peak-flavor day bounds from roast level, process, and capsule sealing.
 */
export function resolveFreshnessWindow(
  bean: Pick<BeanRecord, "roast_level" | "process" | "xpod_xid" | "xpod_recipe"> & {
    notes?: string | null;
  },
): FreshnessWindow {
  if (Boolean(bean.xpod_xid?.trim()) || bean.xpod_recipe != null) {
    return {
      peakStartDay: 7,
      peakEndDay: 180,
      tailEndDay: 270,
      isSealedPod: true,
    };
  }
  const rl = (bean.roast_level ?? "").trim();
  const proc = (bean.process ?? "").trim();
  const roastMeta = `${rl} ${(bean.notes ?? "").trim()}`.trim();
  if (roastMeta && HIGH_EXPANSION_ROAST_RE.test(roastMeta)) {
    return {
      peakStartDay: 4,
      peakEndDay: 120,
      tailEndDay: 180,
      isSealedPod: false,
    };
  }
  if (rl) {
    if (DARK_ROAST_RE.test(rl) && !MEDIUM_DARK_RE.test(rl)) {
      return {
        peakStartDay: 4,
        peakEndDay: 25,
        tailEndDay: 45,
        isSealedPod: false,
      };
    }
    if (
      MEDIUM_DARK_RE.test(rl) ||
      (MEDIUM_ROAST_RE.test(rl) && !LIGHT_ROAST_RE.test(rl))
    ) {
      return {
        peakStartDay: 5,
        peakEndDay: 35,
        tailEndDay: 60,
        isSealedPod: false,
      };
    }
  }
  if (proc && EXTENDED_REST_PROCESS_RE.test(proc)) {
    return {
      peakStartDay: 10,
      peakEndDay: 55,
      tailEndDay: 85,
      isSealedPod: false,
    };
  }
  if (roastMeta && HOT_AIR_ROASTER_RE.test(roastMeta)) {
    return {
      peakStartDay: 5,
      peakEndDay: 45,
      tailEndDay: 75,
      isSealedPod: false,
    };
  }
  return {
    peakStartDay: 7,
    peakEndDay: 45,
    tailEndDay: 75,
    isSealedPod: false,
  };
}

/**
 * Evaluate resting / peak-flavor status for an active bean with a valid roast_date.
 * Returns null for finished beans or beans without a valid past/present roast_date.
 */
export function evaluateBeanFreshness(
  bean: Pick<
    BeanRecord,
    "roast_date" | "roast_level" | "process" | "status" | "xpod_xid" | "xpod_recipe"
  > & { notes?: string | null },
  now: Date = new Date(),
): BeanFreshness | null {
  if (bean.status === "finished") return null;
  const ageDays = daysSinceRoast(bean.roast_date, now);
  if (ageDays == null) return null;
  const window = resolveFreshnessWindow(bean);

  if (bean.status === "frozen") {
    return {
      ageDays,
      stage: "frozen",
      window,
      daysUntilPeak: null,
      daysLeftInPeak: null,
      progressPct: 100,
    };
  }
  if (ageDays < window.peakStartDay) {
    return {
      ageDays,
      stage: "resting",
      window,
      daysUntilPeak: window.peakStartDay - ageDays,
      daysLeftInPeak: null,
      progressPct: Math.min(
        96,
        Math.max(4, Math.round((ageDays / Math.max(1, window.peakStartDay)) * 100)),
      ),
    };
  }
  if (ageDays <= window.peakEndDay) {
    const span = Math.max(1, window.peakEndDay - window.peakStartDay);
    return {
      ageDays,
      stage: "peak",
      window,
      daysUntilPeak: null,
      daysLeftInPeak: window.peakEndDay - ageDays,
      progressPct: Math.min(
        100,
        Math.max(4, Math.round(((ageDays - window.peakStartDay) / span) * 100)),
      ),
    };
  }
  if (ageDays <= window.tailEndDay) {
    return {
      ageDays,
      stage: "late",
      window,
      daysUntilPeak: null,
      daysLeftInPeak: null,
      progressPct: 100,
    };
  }
  return {
    ageDays,
    stage: "past",
    window,
    daysUntilPeak: null,
    daysLeftInPeak: null,
    progressPct: 100,
  };
}

export function formatPackNumber(n: number): string {
  const rounded = Math.round(n * 10) / 10;
  const normalized = rounded === 0 ? 0 : rounded;
  return Number.isInteger(normalized)
    ? String(normalized)
    : normalized.toFixed(1);
}

export function isPackTrackedBean(
  bean: Pick<BeanRecord, "pack_unit" | "pack_size_g">,
): boolean {
  return (
    Boolean(bean.pack_unit?.trim()) &&
    bean.pack_size_g != null &&
    Number.isFinite(bean.pack_size_g) &&
    bean.pack_size_g > 0
  );
}

export type BeanPackCounts = {
  unit: string;
  sizeG: number;
  remaining: number | null;
  total: number | null;
};

function roundPackCount(grams: number, sizeG: number): number {
  const val = Math.round((grams / sizeG) * 10) / 10;
  return val === 0 ? 0 : val;
}

export function beanPackCounts(
  bean: Pick<BeanRecord, "pack_unit" | "pack_size_g" | "remaining_g" | "weight_g">,
): BeanPackCounts | null {
  if (!isPackTrackedBean(bean)) return null;
  const unit = bean.pack_unit!.trim();
  const sizeG = bean.pack_size_g!;
  const remaining =
    bean.remaining_g != null && Number.isFinite(bean.remaining_g)
      ? roundPackCount(bean.remaining_g, sizeG)
      : null;
  const total =
    bean.weight_g != null && Number.isFinite(bean.weight_g) && bean.weight_g > 0
      ? roundPackCount(bean.weight_g, sizeG)
      : null;
  return { unit, sizeG, remaining, total };
}

export function estimatedCups(
  remainingG: number | null | undefined,
  doseG = 15,
): number | null {
  if (
    remainingG == null ||
    !Number.isFinite(remainingG) ||
    !Number.isFinite(doseG) ||
    doseG <= 0
  ) {
    return null;
  }
  return Math.max(0, Math.floor(remainingG / doseG));
}

export function recipeBeanId(
  recipe: RecipeRecord | null | undefined,
): string | null {
  const raw = recipe?.metadata?.bean_id;
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function defaultBeanQuickDose(linkedRecipes: RecipeRecord[]): number {
  for (const recipe of linkedRecipes) {
    const content = recipe.latest_revision?.content;
    if (content && isCoffeeContent(content)) {
      const dose = Number(content.dose_g);
      if (Number.isFinite(dose) && dose > 0) {
        return Math.round(dose);
      }
    }
  }
  return 15;
}

/**
 * Index beans against active host recipes ONLY (localStorage recipes cannot
 * bind via the host API).
 */
export function buildBeanIndex(
  beans: BeanRecord[],
  activeHostRecipes: RecipeRecord[],
): BeanIndex {
  const byId = new Map<string, BeanRecord>();
  const recipesByBeanId = new Map<string, RecipeRecord[]>();
  const inStockRecipeIds = new Set<string>();
  const unlinkedHostCoffeeRecipes: RecipeRecord[] = [];

  for (const bean of beans) {
    byId.set(bean.bean_id, bean);
    recipesByBeanId.set(bean.bean_id, []);
  }

  for (const recipe of activeHostRecipes) {
    if (recipe.archived_at) continue;
    const bid = recipeBeanId(recipe);
    const bean = bid ? byId.get(bid) : undefined;
    if (bean) {
      recipesByBeanId.get(bean.bean_id)!.push(recipe);
      if (isBeanAvailable(bean)) {
        inStockRecipeIds.add(recipe.recipe_id);
      }
      continue;
    }
    const content = recipe.latest_revision?.content;
    if (
      recipe.source !== "official" &&
      content &&
      isCoffeeContent(content)
    ) {
      unlinkedHostCoffeeRecipes.push(recipe);
    }
  }

  return {
    byId,
    recipesByBeanId,
    inStockRecipeIds,
    unlinkedHostCoffeeRecipes,
  };
}
