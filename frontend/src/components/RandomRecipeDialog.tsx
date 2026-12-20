import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { Dices, Eye, Play, X } from "lucide-react";
import type { RecipeContent, RecipeRecord } from "../api";
import { useI18n } from "../i18n/I18nContext";
import {
  defaultExcludeOfficial,
  defaultInStockOnly,
  filterRandomCandidates,
  pickRandomRecipe,
  type RandomPickResult,
  type RandomPoolMode,
} from "../lib/randomRecipe";
import {
  isCoffeeContent,
  isTeaContent,
  recipeDisplayName,
} from "../lib/recipeDomain";
import { RecipeCard } from "./RecipeCard";
import {
  Button,
  Dialog,
  EmptyState,
  Segmented,
  StatusPill,
  cx,
} from "./ui";

const ROLL_TICKS = 4;
const ROLL_STEP_MS = 70;

function candidateDisplayName(recipe: RecipeRecord): string {
  const c = recipe.latest_revision?.content;
  if (recipe.name && recipe.name.trim()) return recipe.name.trim();
  if (c && (isCoffeeContent(c) || isTeaContent(c))) {
    return recipeDisplayName(c);
  }
  return recipe.recipe_id;
}

function prefersReducedMotion(): boolean {
  return (
    typeof window !== "undefined" &&
    Boolean(window.matchMedia?.("(prefers-reduced-motion: reduce)").matches)
  );
}

export function RandomRecipeDialog({
  open,
  recipes,
  inStockRecipeIds,
  initialMode,
  initialQuery,
  renderBadge,
  onClose,
  onBrew,
  onViewDetails,
}: {
  open: boolean;
  recipes: RecipeRecord[];
  inStockRecipeIds: ReadonlySet<string>;
  initialMode: RandomPoolMode;
  initialQuery: string;
  renderBadge: (recipe: RecipeRecord) => ReactNode;
  onClose: () => void;
  onBrew: (recipe: RecipeRecord, content: RecipeContent) => void;
  onViewDetails: (recipeId: string) => void;
}) {
  const { t } = useI18n();
  const [mode, setMode] = useState<RandomPoolMode>(initialMode);
  const [activeQuery, setActiveQuery] = useState(() => initialQuery.trim());
  const [excludeOfficial, setExcludeOfficial] = useState(() =>
    defaultExcludeOfficial(recipes, initialMode, initialQuery.trim()),
  );
  const [inStockOnly, setInStockOnly] = useState(() =>
    defaultInStockOnly(
      recipes,
      initialMode,
      defaultExcludeOfficial(recipes, initialMode, initialQuery.trim()),
      inStockRecipeIds,
      initialQuery.trim(),
    ),
  );
  const [picked, setPicked] = useState<RecipeRecord | null>(null);
  const [seenIds, setSeenIds] = useState<Set<string>>(() => new Set());
  const [rolling, setRolling] = useState(false);
  const [previewName, setPreviewName] = useState("");

  const timersRef = useRef<number[]>([]);
  const rollGenRef = useRef(0);
  const seenIdsRef = useRef<Set<string>>(new Set());
  const lastIdRef = useRef<string | null>(null);
  const prevRecipesRef = useRef<RecipeRecord[]>(recipes);
  const prevInStockRef = useRef<ReadonlySet<string>>(inStockRecipeIds);
  const recipesRef = useRef<RecipeRecord[]>(recipes);
  const inStockRecipeIdsRef = useRef<ReadonlySet<string>>(inStockRecipeIds);
  const initialModeRef = useRef<RandomPoolMode>(initialMode);
  const initialQueryRef = useRef<string>(initialQuery);
  const filtersRef = useRef({
    mode,
    excludeOfficial,
    inStockOnly,
    activeQuery,
  });

  recipesRef.current = recipes;
  inStockRecipeIdsRef.current = inStockRecipeIds;
  initialModeRef.current = initialMode;
  initialQueryRef.current = initialQuery;
  filtersRef.current = { mode, excludeOfficial, inStockOnly, activeQuery };

  const clearTimers = useCallback(() => {
    rollGenRef.current += 1;
    for (const id of timersRef.current) {
      window.clearTimeout(id);
    }
    timersRef.current = [];
  }, []);

  const resetCycleState = useCallback(() => {
    seenIdsRef.current = new Set();
    lastIdRef.current = null;
    setSeenIds(new Set());
  }, []);

  const startRoll = useCallback(
    (pool: RecipeRecord[], opts?: { resetCycle?: boolean }) => {
      clearTimers();
      const gen = rollGenRef.current;

      if (opts?.resetCycle) {
        seenIdsRef.current = new Set();
        lastIdRef.current = null;
        setSeenIds(new Set());
      }

      if (pool.length === 0) {
        setPicked(null);
        setPreviewName("");
        setRolling(false);
        return;
      }

      const result = pickRandomRecipe(pool, {
        seenIds: opts?.resetCycle ? undefined : seenIdsRef.current,
        lastId: opts?.resetCycle ? null : lastIdRef.current,
      });
      if (!result) {
        setPicked(null);
        setPreviewName("");
        setRolling(false);
        return;
      }

      const commit = (pick: RandomPickResult) => {
        const nextSeen = pick.resetCycle
          ? new Set([pick.recipe.recipe_id])
          : new Set(seenIdsRef.current);
        nextSeen.add(pick.recipe.recipe_id);
        seenIdsRef.current = nextSeen;
        lastIdRef.current = pick.recipe.recipe_id;
        setSeenIds(nextSeen);
        setPicked(pick.recipe);
        setPreviewName("");
        setRolling(false);
      };

      if (pool.length === 1 || prefersReducedMotion()) {
        commit(result);
        return;
      }

      setRolling(true);
      setPicked(null);

      const pickPreview = (excludeName?: string) => {
        if (pool.length === 0) return "";
        const idx = Math.floor(Math.random() * pool.length);
        let name = candidateDisplayName(pool[idx]);
        if (excludeName && name === excludeName && pool.length > 1) {
          name = candidateDisplayName(pool[(idx + 1) % pool.length]);
        }
        return name;
      };

      let lastPreview = pickPreview();
      setPreviewName(lastPreview);

      for (let i = 1; i < ROLL_TICKS; i += 1) {
        const timerId = window.setTimeout(() => {
          if (rollGenRef.current !== gen) return;
          lastPreview = pickPreview(lastPreview);
          setPreviewName(lastPreview);
        }, i * ROLL_STEP_MS);
        timersRef.current.push(timerId);
      }

      const finalTimerId = window.setTimeout(() => {
        if (rollGenRef.current !== gen) return;
        commit(result);
      }, ROLL_TICKS * ROLL_STEP_MS);
      timersRef.current.push(finalTimerId);
    },
    [clearTimers],
  );

  // Lifecycle: initialize only on open transition, discard & clear timers on close/unmount.
  useEffect(() => {
    if (!open) {
      clearTimers();
      setPicked(null);
      setRolling(false);
      setPreviewName("");
      resetCycleState();
      return;
    }

    const nextMode = initialModeRef.current;
    const nextQuery = initialQueryRef.current.trim();
    const currentRecipes = recipesRef.current;
    const currentInStock = inStockRecipeIdsRef.current;
    const nextExclude = defaultExcludeOfficial(
      currentRecipes,
      nextMode,
      nextQuery,
    );
    const nextInStock = defaultInStockOnly(
      currentRecipes,
      nextMode,
      nextExclude,
      currentInStock,
      nextQuery,
    );

    prevRecipesRef.current = currentRecipes;
    prevInStockRef.current = currentInStock;
    filtersRef.current = {
      mode: nextMode,
      excludeOfficial: nextExclude,
      inStockOnly: nextInStock,
      activeQuery: nextQuery,
    };
    setMode(nextMode);
    setActiveQuery(nextQuery);
    setExcludeOfficial(nextExclude);
    setInStockOnly(nextInStock);

    const pool = filterRandomCandidates(currentRecipes, {
      mode: nextMode,
      excludeOfficial: nextExclude,
      inStockOnly: nextInStock,
      inStockRecipeIds: currentInStock,
      query: nextQuery,
    });
    startRoll(pool, { resetCycle: true });

    return () => {
      clearTimers();
    };
  }, [open, clearTimers, resetCycleState, startRoll]);

  // If recipes or inStockRecipeIds update while open, cancel timers and roll fresh.
  useEffect(() => {
    if (!open) return;
    if (
      prevRecipesRef.current === recipes &&
      prevInStockRef.current === inStockRecipeIds
    ) {
      return;
    }
    prevRecipesRef.current = recipes;
    prevInStockRef.current = inStockRecipeIds;

    const {
      mode: curMode,
      excludeOfficial: curExclude,
      inStockOnly: curInStockOnly,
      activeQuery: curQuery,
    } = filtersRef.current;
    const pool = filterRandomCandidates(recipes, {
      mode: curMode,
      excludeOfficial: curExclude,
      inStockOnly: curInStockOnly,
      inStockRecipeIds,
      query: curQuery,
    });
    startRoll(pool, { resetCycle: true });
  }, [open, recipes, inStockRecipeIds, startRoll]);

  const candidates = useMemo(
    () =>
      filterRandomCandidates(recipes, {
        mode,
        excludeOfficial,
        inStockOnly,
        inStockRecipeIds,
        query: activeQuery,
      }),
    [recipes, mode, excludeOfficial, inStockOnly, inStockRecipeIds, activeQuery],
  );

  const canIncludeOfficialForPool = useMemo(() => {
    if (!excludeOfficial || candidates.length > 0) return false;
    return (
      filterRandomCandidates(recipes, {
        mode,
        excludeOfficial: false,
        inStockOnly,
        inStockRecipeIds,
        query: activeQuery,
      }).length > 0
    );
  }, [
    excludeOfficial,
    candidates.length,
    recipes,
    mode,
    inStockOnly,
    inStockRecipeIds,
    activeQuery,
  ]);

  const canRelaxInStockForPool = useMemo(() => {
    if (!inStockOnly || mode === "tea" || candidates.length > 0) return false;
    return (
      filterRandomCandidates(recipes, {
        mode,
        excludeOfficial,
        inStockOnly: false,
        inStockRecipeIds,
        query: activeQuery,
      }).length > 0
    );
  }, [
    inStockOnly,
    mode,
    candidates.length,
    recipes,
    excludeOfficial,
    inStockRecipeIds,
    activeQuery,
  ]);

  const applyFiltersAndRoll = useCallback(
    (next: {
      mode: RandomPoolMode;
      excludeOfficial: boolean;
      inStockOnly: boolean;
      activeQuery: string;
    }) => {
      filtersRef.current = next;
      setMode(next.mode);
      setExcludeOfficial(next.excludeOfficial);
      setInStockOnly(next.inStockOnly);
      setActiveQuery(next.activeQuery);
      const pool = filterRandomCandidates(recipesRef.current, {
        mode: next.mode,
        excludeOfficial: next.excludeOfficial,
        inStockOnly: next.inStockOnly,
        inStockRecipeIds: inStockRecipeIdsRef.current,
        query: next.activeQuery,
      });
      startRoll(pool, { resetCycle: true });
    },
    [startRoll],
  );

  const handleModeChange = (nextMode: RandomPoolMode) => {
    if (nextMode === mode) return;
    applyFiltersAndRoll({
      mode: nextMode,
      excludeOfficial,
      inStockOnly,
      activeQuery,
    });
  };

  const handleToggleExcludeOfficial = () => {
    applyFiltersAndRoll({
      mode,
      excludeOfficial: !excludeOfficial,
      inStockOnly,
      activeQuery,
    });
  };

  const handleToggleInStockOnly = () => {
    if (mode === "tea" || inStockRecipeIds.size === 0) return;
    applyFiltersAndRoll({
      mode,
      excludeOfficial,
      inStockOnly: !inStockOnly,
      activeQuery,
    });
  };

  const handleClearQuery = () => {
    applyFiltersAndRoll({
      mode,
      excludeOfficial,
      inStockOnly,
      activeQuery: "",
    });
  };

  const handleIncludeOfficial = () => {
    applyFiltersAndRoll({
      mode,
      excludeOfficial: false,
      inStockOnly,
      activeQuery,
    });
  };

  const handleRelaxInStock = () => {
    applyFiltersAndRoll({
      mode,
      excludeOfficial,
      inStockOnly: false,
      activeQuery,
    });
  };

  const handleResetFilters = () => {
    const nextExclude = defaultExcludeOfficial(recipesRef.current, "all", "");
    const nextInStock = defaultInStockOnly(
      recipesRef.current,
      "all",
      nextExclude,
      inStockRecipeIdsRef.current,
      "",
    );
    applyFiltersAndRoll({
      mode: "all",
      excludeOfficial: nextExclude,
      inStockOnly: nextInStock,
      activeQuery: "",
    });
  };

  const handleReroll = () => {
    if (rolling || candidates.length <= 1) return;
    startRoll(candidates, { resetCycle: false });
  };

  const pickedContent = picked?.latest_revision?.content ?? null;
  const seenCount = useMemo(() => {
    let count = 0;
    for (const r of candidates) {
      if (seenIds.has(r.recipe_id)) count += 1;
    }
    return count;
  }, [candidates, seenIds]);

  const statusText =
    picked && !rolling && candidates.length > 0
      ? t("recipes.randomProgress")
          .replace("{seen}", String(seenCount))
          .replace("{total}", String(candidates.length))
      : t("recipes.randomCount").replace("{n}", String(candidates.length));

  const modeOptions: Array<{ value: RandomPoolMode; label: string }> = [
    { value: "all", label: t("recipes.filterAll") },
    { value: "coffee", label: t("recipes.filterCoffee") },
    { value: "flash-brew", label: t("recipes.randomModeIced") },
    { value: "hot", label: t("recipes.randomModeHot") },
    { value: "tea", label: t("recipes.filterTea") },
  ];

  const canResetFilters = mode !== "all" || activeQuery.length > 0;

  return (
    <Dialog
      open={open}
      title={t("recipes.randomTitle")}
      onClose={onClose}
      size="lg"
    >
      <div className="min-w-0 space-y-4" data-testid="random-dialog">
        <div className="min-w-0 space-y-3">
          <div className="min-w-0">
            <Segmented
              ariaLabel={t("recipes.randomModeLabel")}
              value={mode}
              onChange={handleModeChange}
              options={modeOptions}
            />
          </div>

          <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
            <div className="flex min-w-0 max-w-full flex-wrap items-center gap-2">
              <button
                type="button"
                aria-pressed={excludeOfficial}
                data-testid="random-exclude-official"
                onClick={handleToggleExcludeOfficial}
                className={cx(
                  "inline-flex h-7 items-center rounded-full border px-3 text-xs font-medium transition-colors",
                  "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand/40",
                  excludeOfficial
                    ? "border-brand/50 bg-brand/15 text-brand-soft"
                    : "border-line bg-surface-2 text-ink-muted hover:text-ink",
                )}
              >
                {t("recipes.randomExcludeOfficial")}
              </button>

              {inStockRecipeIds.size > 0 ? (
                <button
                  type="button"
                  aria-pressed={mode !== "tea" && inStockOnly}
                  disabled={mode === "tea"}
                  data-testid="random-in-stock-only"
                  onClick={handleToggleInStockOnly}
                  className={cx(
                    "inline-flex h-7 items-center rounded-full border px-3 text-xs font-medium transition-colors",
                    "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand/40",
                    "disabled:pointer-events-none disabled:opacity-40",
                    mode !== "tea" && inStockOnly
                      ? "border-accent-green/50 bg-accent-green/15 text-accent-green"
                      : "border-line bg-surface-2 text-ink-muted hover:text-ink",
                  )}
                >
                  {t("recipes.randomInStockOnly")}
                </button>
              ) : null}

              {activeQuery ? (
                <span className="inline-flex max-w-full min-w-0 items-center gap-1 rounded-full border border-line bg-surface-2 py-1 pl-2.5 pr-1 text-xs text-ink-muted">
                  <span className="truncate">
                    {t("recipes.randomSearchTag").replace("{q}", activeQuery)}
                  </span>
                  <button
                    type="button"
                    onClick={handleClearQuery}
                    aria-label={t("recipes.randomClearSearch")}
                    title={t("recipes.randomClearSearch")}
                    className="inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-full text-ink-faint transition-colors hover:bg-surface-3 hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand/40"
                  >
                    <X className="h-3 w-3" aria-hidden />
                  </button>
                </span>
              ) : null}
            </div>

            <StatusPill tone={candidates.length > 0 ? "amber" : "neutral"}>
              {statusText}
            </StatusPill>
          </div>
        </div>

        {candidates.length === 0 ? (
          <div className="rounded-2xl border border-line bg-surface-2/50">
            <EmptyState
              title={t("recipes.randomEmptyTitle")}
              description={t("recipes.randomEmptyHint")}
              showMachine={false}
              action={
                canRelaxInStockForPool ||
                canIncludeOfficialForPool ||
                canResetFilters ? (
                  <div className="flex flex-wrap items-center justify-center gap-2">
                    {canRelaxInStockForPool ? (
                      <Button
                        size="sm"
                        variant="brand"
                        data-testid="random-relax-instock-btn"
                        onClick={handleRelaxInStock}
                      >
                        {t("recipes.randomRelaxInStock")}
                      </Button>
                    ) : null}
                    {canIncludeOfficialForPool ? (
                      <Button
                        size="sm"
                        variant="brand"
                        onClick={handleIncludeOfficial}
                      >
                        {t("recipes.randomIncludeOfficial")}
                      </Button>
                    ) : null}
                    {canResetFilters ? (
                      <Button
                        size="sm"
                        variant="secondary"
                        onClick={handleResetFilters}
                      >
                        {t("recipes.randomResetFilters")}
                      </Button>
                    ) : null}
                  </div>
                ) : undefined
              }
            />
          </div>
        ) : rolling ? (
          <div
            className="flex min-h-[148px] flex-col items-center justify-center gap-3 rounded-2xl border border-brand/40 bg-surface-2 px-5 py-8 text-center"
            role="status"
            aria-live="polite"
          >
            <Dices
              className="h-7 w-7 text-brand motion-safe:animate-spin"
              aria-hidden
            />
            <p className="max-w-full break-words text-lg font-semibold text-ink">
              {previewName}
            </p>
            <p className="text-xs text-ink-muted">
              {t("recipes.randomRolling")}
            </p>
          </div>
        ) : picked && pickedContent ? (
          <div className="min-w-0 rounded-2xl ring-1 ring-brand/35">
            <RecipeCard
              content={pickedContent}
              name={picked.name}
              compact
              badge={renderBadge(picked)}
            />
          </div>
        ) : null}

        <div className="flex flex-wrap items-center gap-2 pt-1">
          <Button
            variant="primary"
            size="sm"
            data-testid="random-brew-btn"
            disabled={!picked || !picked.latest_revision || !pickedContent || rolling}
            onClick={() => {
              if (!picked || !pickedContent) return;
              onBrew(picked, pickedContent);
            }}
          >
            <Play className="h-3.5 w-3.5" aria-hidden />
            {t("design.use")}
          </Button>
          <Button
            variant="brand"
            size="sm"
            data-testid="random-reroll-btn"
            disabled={candidates.length <= 1 || rolling}
            onClick={handleReroll}
          >
            <Dices className="h-3.5 w-3.5" aria-hidden />
            {t("recipes.randomReroll")}
          </Button>
          <Button
            variant="secondary"
            size="sm"
            data-testid="random-details-btn"
            disabled={!picked || rolling}
            onClick={() => {
              if (!picked) return;
              onViewDetails(picked.recipe_id);
            }}
          >
            <Eye className="h-3.5 w-3.5" aria-hidden />
            {t("recipeCard.details")}
          </Button>
        </div>
      </div>
    </Dialog>
  );
}
