import { useEffect, useMemo, useRef, useState } from "react";
import { Coffee, Eye, Pencil, Play, Plus, Radio, Snowflake } from "lucide-react";
import type { BeanRecord, BeanStatus, RecipeRecord } from "../api";
import { useI18n } from "../i18n/I18nContext";
import {
  beanPackCounts,
  buildBeanIndex,
  daysSinceRoast,
  defaultBeanQuickDose,
  estimatedCups,
  evaluateBeanFreshness,
  formatPackNumber,
  type BeanFreshness,
} from "../lib/beanDomain";
import { xpodRecipeToCoffeeContent } from "../lib/nfcXpod";
import {
  isCoffeeContent,
  isNonExecutableXpodRecipe,
  recipeDisplayName,
} from "../lib/recipeDomain";
import { RecipeCard } from "./RecipeCard";
import {
  Alert,
  Button,
  Dialog,
  EmptyState,
  Select,
  Spinner,
  StatusPill,
  cx,
} from "./ui";

type FilterStatus = BeanStatus | "all";

type Props = {
  beans: BeanRecord[];
  activeHostRecipes: RecipeRecord[];
  loading: boolean;
  isStatic: boolean;
  onCreateBean: () => void;
  onEditBean: (bean: BeanRecord) => void;
  onQuickStatus: (bean: BeanRecord, status: BeanStatus) => Promise<void>;
  onQuickConsume: (bean: BeanRecord, grams: number) => Promise<void>;
  onLinkRecipe: (recipeId: string, beanId: string | null) => Promise<void>;
  onBrewRecipe: (recipe: RecipeRecord) => void;
  onBrewXpodBean?: (bean: BeanRecord) => void;
  onOpenRecipeDetail: (recipeId: string) => void;
};

function statusTone(status: BeanStatus): "green" | "blue" | "neutral" {
  if (status === "in_stock") return "green";
  if (status === "frozen") return "blue";
  return "neutral";
}

function formatGrams(n: number): string {
  return Number.isInteger(n) ? String(n) : n.toFixed(1);
}

function XpodRecipeDialog({
  bean,
  onClose,
}: {
  bean: BeanRecord | null;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const recipe = bean?.xpod_recipe ?? null;
  const content = useMemo(
    () => (recipe ? xpodRecipeToCoffeeContent(recipe) : null),
    [recipe],
  );
  return (
    <Dialog
      open={Boolean(bean && recipe)}
      title={recipe?.name || t("beans.xpodOfficialBadge")}
      onClose={onClose}
      size="lg"
    >
      {bean && recipe && content ? (
        <div className="space-y-4">
          <RecipeCard
            content={content}
            name={recipe.name}
            badge={
              <div className="flex flex-wrap items-center gap-1.5">
                <StatusPill tone="amber">
                  {t("beans.xpodOfficialBadge")}
                </StatusPill>
                {bean.xpod_xid ? (
                  <StatusPill tone="neutral">
                    {t("recipes.xpodXidTag").replace("{xid}", bean.xpod_xid)}
                  </StatusPill>
                ) : null}
              </div>
            }
          />
          <Alert tone="blue">
            <div className="text-xs leading-relaxed">
              {t("beans.xpodNfcHint")}
            </div>
          </Alert>
          <div className="flex justify-end">
            <Button variant="secondary" size="sm" onClick={onClose}>
              {t("common.close")}
            </Button>
          </div>
        </div>
      ) : null}
    </Dialog>
  );
}

export function BeanStashPanel({
  beans,
  activeHostRecipes,
  loading,
  isStatic,
  onCreateBean,
  onEditBean,
  onQuickStatus,
  onQuickConsume,
  onLinkRecipe,
  onBrewRecipe,
  onBrewXpodBean,
  onOpenRecipeDetail,
}: Props) {
  const { t } = useI18n();
  const [statusFilter, setStatusFilter] = useState<FilterStatus>("in_stock");
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [viewingXpodBean, setViewingXpodBean] = useState<BeanRecord | null>(null);
  const initializedFilterRef = useRef(false);

  const counts = useMemo(() => {
    let inStock = 0;
    let frozen = 0;
    let finished = 0;
    for (const b of beans) {
      if (b.status === "in_stock") inStock += 1;
      else if (b.status === "frozen") frozen += 1;
      else finished += 1;
    }
    return { inStock, frozen, finished, all: beans.length };
  }, [beans]);

  useEffect(() => {
    if (loading || initializedFilterRef.current) return;
    initializedFilterRef.current = true;
    setStatusFilter(counts.inStock > 0 ? "in_stock" : "all");
  }, [loading, counts.inStock]);

  const beanIndex = useMemo(
    () => buildBeanIndex(beans, activeHostRecipes),
    [beans, activeHostRecipes],
  );

  const visibleBeans = useMemo(() => {
    if (statusFilter === "all") return beans;
    return beans.filter((b) => b.status === statusFilter);
  }, [beans, statusFilter]);

  const runBusy = async (key: string, fn: () => Promise<void>) => {
    setBusyKey(key);
    try {
      await fn();
    } finally {
      setBusyKey(null);
    }
  };

  if (isStatic) {
    return (
      <div className="rounded-2xl border border-line bg-surface">
        <EmptyState
          title={t("beans.staticTitle")}
          description={t("beans.staticDesc")}
          showMachine={false}
        />
      </div>
    );
  }

  const statusLabel = (s: BeanStatus) =>
    s === "in_stock"
      ? t("beans.statusInStock")
      : s === "frozen"
        ? t("beans.statusFrozen")
        : t("beans.statusFinished");

  const filterPills: Array<{ key: FilterStatus; label: string; count: number }> = [
    { key: "in_stock", label: t("beans.statusInStock"), count: counts.inStock },
    { key: "frozen", label: t("beans.statusFrozen"), count: counts.frozen },
    { key: "finished", label: t("beans.statusFinished"), count: counts.finished },
    { key: "all", label: t("recipes.filterAll"), count: counts.all },
  ];

  return (
    <div className="min-w-0 space-y-4">
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
          {filterPills.map((pill) => {
            const active = statusFilter === pill.key;
            return (
              <button
                key={pill.key}
                type="button"
                aria-pressed={active}
                onClick={() => setStatusFilter(pill.key)}
                className={cx(
                  "inline-flex h-8 items-center rounded-full border px-3 text-xs font-medium transition-colors",
                  "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand/40",
                  active
                    ? "border-transparent bg-ink text-paper"
                    : "border-line bg-surface-2 text-ink-muted hover:text-ink",
                )}
              >
                {pill.label} ({pill.count})
              </button>
            );
          })}
        </div>
        <Button
          size="sm"
          variant="brand"
          data-testid="add-bean-btn"
          onClick={onCreateBean}
        >
          <Plus className="h-3.5 w-3.5" aria-hidden />
          {t("beans.add")}
        </Button>
      </div>

      {loading && beans.length === 0 ? (
        <div className="rounded-2xl border border-line bg-surface p-6">
          <Spinner label={t("common.loading")} />
        </div>
      ) : beans.length === 0 ? (
        <div className="rounded-2xl border border-line bg-surface">
          <EmptyState
            title={t("beans.emptyTitle")}
            description={t("beans.emptyDesc")}
            showMachine={false}
            action={
              <Button size="sm" variant="brand" onClick={onCreateBean}>
                <Plus className="h-3.5 w-3.5" aria-hidden />
                {t("beans.add")}
              </Button>
            }
          />
        </div>
      ) : visibleBeans.length === 0 ? (
        <div className="rounded-2xl border border-line bg-surface">
          <EmptyState
            title={t("beans.filterEmpty")}
            showMachine={false}
            action={
              <Button
                size="sm"
                variant="secondary"
                onClick={() => setStatusFilter("all")}
              >
                {t("beans.showAll")}
              </Button>
            }
          />
        </div>
      ) : (
        <div className="grid gap-4 sm:grid-cols-2" data-testid="bean-grid">
          {visibleBeans.map((bean) => {
            const linked = beanIndex.recipesByBeanId.get(bean.bean_id) ?? [];
            const quickDose = defaultBeanQuickDose(linked);
            const ageDays = daysSinceRoast(bean.roast_date);
            const freshness = evaluateBeanFreshness(bean);
            const packCounts = beanPackCounts(bean);
            const hasRemaining = bean.remaining_g != null;
            const hasTotal = bean.weight_g != null && bean.weight_g > 0;
            const showPackMode =
              packCounts != null &&
              hasRemaining &&
              packCounts.remaining != null;
            const consumeGrams = showPackMode ? packCounts.sizeG : quickDose;
            const cups =
              !showPackMode && hasRemaining
                ? estimatedCups(bean.remaining_g, quickDose)
                : null;
            const pct =
              hasRemaining &&
              hasTotal &&
              (!showPackMode || packCounts.total != null)
                ? Math.min(
                    100,
                    Math.max(0, (bean.remaining_g! / bean.weight_g!) * 100),
                  )
                : null;
            const metaParts = [bean.origin, bean.process, bean.roast_level]
              .map((v) => v?.trim())
              .filter(Boolean) as string[];
            const consumeKey = `consume:${bean.bean_id}`;
            const statusKey = `status:${bean.bean_id}`;
            const linkKey = `link:${bean.bean_id}`;

            return (
              <article
                key={bean.bean_id}
                className="flex min-w-0 flex-col gap-3 rounded-2xl border border-line bg-surface p-4 shadow-[var(--shadow-card)] transition-shadow"
              >
                <div className="flex min-w-0 flex-wrap items-start justify-between gap-2">
                  <div className="min-w-[160px] flex-1">
                    <h3 className="truncate text-base font-semibold tracking-tight text-ink">
                      {bean.name}
                    </h3>
                    {bean.roaster?.trim() ? (
                      <p className="truncate text-xs text-ink-muted">
                        {bean.roaster.trim()}
                      </p>
                    ) : null}
                  </div>
                  <div className="flex shrink-0 flex-wrap items-center justify-end gap-1.5">
                    {bean.xpod_xid ? (
                      <StatusPill tone="amber">
                        <span className="font-mono">NFC · {bean.xpod_xid}</span>
                      </StatusPill>
                    ) : null}
                    {ageDays != null ? (
                      <StatusPill
                        tone={
                          freshness
                            ? freshnessPillTone(freshness)
                            : "neutral"
                        }
                      >
                        {t("beans.ageDays").replace("{d}", String(ageDays))}
                        {freshness
                          ? ` · ${freshnessBadgeLabel(freshness, t)}`
                          : ""}
                      </StatusPill>
                    ) : null}
                    <StatusPill tone={statusTone(bean.status)}>
                      {statusLabel(bean.status)}
                    </StatusPill>
                  </div>
                </div>

                {metaParts.length > 0 || bean.flavor_notes?.trim() ? (
                  <div className="space-y-1 text-xs">
                    {metaParts.length > 0 ? (
                      <p className="truncate text-ink-muted">
                        {metaParts.join(" · ")}
                      </p>
                    ) : null}
                    {bean.flavor_notes?.trim() ? (
                      <p className="line-clamp-2 text-ink-faint">
                        {bean.flavor_notes.trim()}
                      </p>
                    ) : null}
                  </div>
                ) : null}

                {freshness ? (
                  <div
                    className="space-y-1.5"
                    data-testid={`bean-freshness-${freshness.stage}`}
                  >
                    <p
                      className={cx(
                        "text-[11px] leading-snug",
                        freshness.stage === "peak"
                          ? "text-accent-green"
                          : freshness.stage === "resting" ||
                              freshness.stage === "frozen"
                            ? "text-accent-blue"
                            : freshness.stage === "late"
                              ? "text-accent-amber"
                              : "text-ink-faint",
                      )}
                    >
                      {freshnessHintText(freshness, t)}
                    </p>
                    {freshness.stage === "resting" ||
                    freshness.stage === "peak" ? (
                      <div className="h-1 w-full overflow-hidden rounded-full bg-surface-2">
                        <div
                          className={cx(
                            "h-full rounded-full transition-[width]",
                            freshness.stage === "peak"
                              ? "bg-accent-green"
                              : "bg-accent-blue",
                          )}
                          style={{ width: `${freshness.progressPct}%` }}
                        />
                      </div>
                    ) : null}
                  </div>
                ) : null}

                {hasRemaining ? (
                  <div className="space-y-1.5 rounded-xl border border-line bg-surface-2 px-3 py-2.5">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="min-w-0 text-xs font-medium tabular-nums text-ink">
                        {showPackMode
                          ? `${
                              packCounts.total != null
                                ? `${formatPackNumber(packCounts.remaining!)} / ${formatPackNumber(packCounts.total)} ${packCounts.unit}`
                                : `${formatPackNumber(packCounts.remaining!)} ${packCounts.unit}`
                            } · ${t("beans.perPack")
                              .replace("{unit}", packCounts.unit)
                              .replace(
                                "{g}",
                                formatPackNumber(packCounts.sizeG),
                              )}`
                          : `${
                              hasTotal
                                ? `${formatGrams(bean.remaining_g!)}g / ${formatGrams(bean.weight_g!)}g`
                                : `${formatGrams(bean.remaining_g!)}g`
                            }${
                              cups != null
                                ? ` · ${t("beans.approxCups").replace("{n}", String(cups))}`
                                : ""
                            }`}
                      </span>
                      <Button
                        size="sm"
                        variant="secondary"
                        data-testid="bean-consume-btn"
                        className="h-7 shrink-0 px-2.5 text-[11px]"
                        disabled={
                          (bean.remaining_g ?? 0) <= 0 || busyKey === consumeKey
                        }
                        onClick={() =>
                          void runBusy(consumeKey, () =>
                            onQuickConsume(bean, consumeGrams),
                          )
                        }
                      >
                        {showPackMode
                          ? `-1 ${packCounts.unit}`
                          : `-${quickDose}g`}
                      </Button>
                    </div>
                    {pct != null ? (
                      <div className="h-1.5 overflow-hidden rounded-full bg-surface-3">
                        <div
                          className={cx(
                            "h-full rounded-full transition-[width] duration-300",
                            bean.status === "frozen"
                              ? "bg-accent-blue"
                              : bean.remaining_g! <= consumeGrams
                                ? "bg-accent-amber"
                                : "bg-accent-green",
                          )}
                          style={{ width: `${pct}%` }}
                        />
                      </div>
                    ) : null}
                  </div>
                ) : null}

                <div className="min-w-0 space-y-1.5">
                  {bean.xpod_recipe ? (
                    <div className="flex min-w-0 flex-wrap items-center justify-between gap-2 rounded-xl border border-brand/25 bg-brand/8 px-2.5 py-2">
                      <div className="flex min-w-[140px] flex-1 items-center gap-2">
                        <Radio
                          className="h-3.5 w-3.5 shrink-0 text-brand"
                          aria-hidden
                        />
                        <div className="min-w-0">
                          <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                            <span className="truncate text-xs font-medium text-ink">
                              {bean.xpod_recipe.name}
                            </span>
                            <StatusPill tone="amber">
                              {t("beans.xpodOfficialBadge")}
                            </StatusPill>
                          </div>
                          <div className="truncate text-[11px] tabular-nums text-ink-faint">
                            {bean.xpod_recipe.grind != null &&
                            bean.xpod_recipe.grind > 0
                              ? t("beans.xpodRecipeMetaGrind")
                                  .replace(
                                    "{dose}",
                                    String(bean.xpod_recipe.dose_g ?? "—"),
                                  )
                                  .replace(
                                    "{grind}",
                                    String(bean.xpod_recipe.grind),
                                  )
                                  .replace(
                                    "{water}",
                                    String(bean.xpod_recipe.water_ml ?? "—"),
                                  )
                                  .replace(
                                    "{n}",
                                    String(bean.xpod_recipe.pours?.length ?? 0),
                                  )
                              : t("beans.xpodRecipeMeta")
                                  .replace(
                                    "{dose}",
                                    String(bean.xpod_recipe.dose_g ?? "—"),
                                  )
                                  .replace(
                                    "{water}",
                                    String(bean.xpod_recipe.water_ml ?? "—"),
                                  )
                                  .replace(
                                    "{n}",
                                    String(bean.xpod_recipe.pours?.length ?? 0),
                                  )}
                          </div>
                        </div>
                      </div>
                      <div className="flex shrink-0 items-center gap-1">
                        {onBrewXpodBean ? (
                          <Button
                            size="sm"
                            variant="primary"
                            data-testid="xpod-bean-brew-btn"
                            className="h-7 shrink-0 px-2.5 text-[11px]"
                            onClick={() => onBrewXpodBean(bean)}
                          >
                            <Play className="h-3 w-3" aria-hidden />
                            {t("beans.xpodBrewAction")}
                          </Button>
                        ) : null}
                        <Button
                          size="sm"
                          variant="secondary"
                          className="h-7 shrink-0 px-2 text-[11px]"
                          aria-label={t("beans.xpodViewRecipe")}
                          title={t("beans.xpodViewRecipe")}
                          onClick={() => setViewingXpodBean(bean)}
                        >
                          <Eye className="h-3 w-3" aria-hidden />
                        </Button>
                      </div>
                    </div>
                  ) : null}

                  {linked.length > 0 ? (
                    <ul className="space-y-1.5">
                      {linked.map((r) => {
                        const c = r.latest_revision?.content;
                        const coffee = c && isCoffeeContent(c) ? c : null;
                        const isXpod = isNonExecutableXpodRecipe(c, r.metadata);
                        const isIced = coffee?.kind === "flash-brew";
                        const label =
                          r.name || (c ? recipeDisplayName(c) : r.recipe_id);
                        return (
                          <li
                            key={r.recipe_id}
                            className="flex min-w-0 items-center justify-between gap-2 rounded-xl border border-line bg-surface-2 px-2.5 py-2"
                          >
                            <div className="flex min-w-0 items-center gap-2">
                              {isXpod ? (
                                <Radio
                                  className="h-3.5 w-3.5 shrink-0 text-brand"
                                  aria-hidden
                                />
                              ) : isIced ? (
                                <Snowflake
                                  className="h-3.5 w-3.5 shrink-0 text-accent-blue"
                                  aria-hidden
                                />
                              ) : (
                                <Coffee
                                  className="h-3.5 w-3.5 shrink-0 text-brand"
                                  aria-hidden
                                />
                              )}
                              <div className="min-w-0">
                                <div className="truncate text-xs font-medium text-ink">
                                  {label}
                                </div>
                                {coffee ? (
                                  <div className="truncate text-[11px] tabular-nums text-ink-faint">
                                    {t("beans.recipeMeta")
                                      .replace("{dose}", String(coffee.dose_g))
                                      .replace("{grind}", String(coffee.grind))}
                                  </div>
                                ) : null}
                              </div>
                            </div>
                            <div className="flex shrink-0 items-center gap-1">
                              {isXpod ? (
                                <StatusPill tone="amber">
                                  {t("recipes.xpodNfcBrew")}
                                </StatusPill>
                              ) : (
                                <Button
                                  size="sm"
                                  variant="primary"
                                  className="h-7 px-2.5 text-[11px]"
                                  disabled={!r.latest_revision}
                                  onClick={() => onBrewRecipe(r)}
                                >
                                  <Play className="h-3 w-3" aria-hidden />
                                  {t("recipes.brew")}
                                </Button>
                              )}
                              <Button
                                size="sm"
                                variant="secondary"
                                className="h-7 px-2 text-[11px]"
                                aria-label={t("recipeCard.details")}
                                title={t("recipeCard.details")}
                                onClick={() => onOpenRecipeDetail(r.recipe_id)}
                              >
                                <Eye className="h-3 w-3" aria-hidden />
                              </Button>
                            </div>
                          </li>
                        );
                      })}
                    </ul>
                  ) : null}

                  {beanIndex.unlinkedHostCoffeeRecipes.length > 0 ? (
                    <Select
                      aria-label={t("beans.linkRecipe")}
                      value=""
                      disabled={busyKey === linkKey}
                      className="h-8 text-xs"
                      onChange={(e) => {
                        const rid = e.target.value;
                        if (!rid) return;
                        void runBusy(linkKey, () =>
                          onLinkRecipe(rid, bean.bean_id),
                        );
                      }}
                    >
                      <option value="">+ {t("beans.linkRecipe")}</option>
                      {beanIndex.unlinkedHostCoffeeRecipes.map((r) => (
                        <option key={r.recipe_id} value={r.recipe_id}>
                          {r.name || r.recipe_id}
                        </option>
                      ))}
                    </Select>
                  ) : null}
                </div>

                <div className="mt-auto flex flex-wrap items-center justify-between gap-2 border-t border-line pt-2.5">
                  <div className="flex flex-wrap items-center gap-1">
                    {(["in_stock", "frozen", "finished"] as BeanStatus[]).map(
                      (s) => (
                        <button
                          key={s}
                          type="button"
                          disabled={busyKey === statusKey || bean.status === s}
                          onClick={() =>
                            void runBusy(statusKey, () =>
                              onQuickStatus(bean, s),
                            )
                          }
                          className={cx(
                            "rounded-full px-2 py-0.5 text-[11px] font-medium transition-colors",
                            "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand/40",
                            bean.status === s
                              ? "bg-surface-3 text-ink"
                              : "text-ink-faint hover:bg-surface-2 hover:text-ink-muted",
                          )}
                        >
                          {statusLabel(s)}
                        </button>
                      ),
                    )}
                  </div>
                  <Button
                    size="sm"
                    variant="secondary"
                    className="h-7 px-2.5 text-[11px]"
                    onClick={() => onEditBean(bean)}
                  >
                    <Pencil className="h-3 w-3" aria-hidden />
                    {t("recipes.edit")}
                  </Button>
                </div>
              </article>
            );
          })}
        </div>
      )}

      {beanIndex.unlinkedHostCoffeeRecipes.length > 0 && beans.length > 0 ? (
        <details className="rounded-2xl border border-line bg-surface">
          <summary className="cursor-pointer px-4 py-3 text-xs font-medium text-ink-muted hover:text-ink">
            {t("beans.unlinkedTitle").replace(
              "{n}",
              String(beanIndex.unlinkedHostCoffeeRecipes.length),
            )}
          </summary>
          <ul className="space-y-2 border-t border-line p-4">
            {beanIndex.unlinkedHostCoffeeRecipes.map((r) => {
              const rowKey = `assign:${r.recipe_id}`;
              return (
                <li
                  key={r.recipe_id}
                  className="flex min-w-0 flex-wrap items-center justify-between gap-2 rounded-xl border border-line bg-surface-2 px-3 py-2"
                >
                  <button
                    type="button"
                    onClick={() => onOpenRecipeDetail(r.recipe_id)}
                    className="min-w-0 flex-1 truncate text-left text-xs font-medium text-ink hover:text-brand"
                  >
                    {r.name || r.recipe_id}
                  </button>
                  <Select
                    aria-label={t("beans.assignBean")}
                    value=""
                    disabled={busyKey === rowKey}
                    className="h-8 w-44 text-xs"
                    onChange={(e) => {
                      const bid = e.target.value;
                      if (!bid) return;
                      void runBusy(rowKey, () =>
                        onLinkRecipe(r.recipe_id, bid),
                      );
                    }}
                  >
                    <option value="">{t("beans.assignBean")}</option>
                    {beans.map((b) => (
                      <option key={b.bean_id} value={b.bean_id}>
                        {b.name}
                      </option>
                    ))}
                  </Select>
                </li>
              );
            })}
          </ul>
        </details>
      ) : null}

      <XpodRecipeDialog
        bean={viewingXpodBean}
        onClose={() => setViewingXpodBean(null)}
      />
    </div>
  );
}

type TFunc = ReturnType<typeof useI18n>["t"];

function freshnessPillTone(
  f: BeanFreshness,
): "green" | "blue" | "amber" | "neutral" {
  switch (f.stage) {
    case "peak":
      return "green";
    case "resting":
    case "frozen":
      return "blue";
    case "late":
      return "amber";
    case "past":
      return "neutral";
  }
}

function freshnessBadgeLabel(f: BeanFreshness, t: TFunc): string {
  switch (f.stage) {
    case "resting":
      return t("beans.freshRestingBadge");
    case "peak":
      return t("beans.freshPeakBadge");
    case "late":
      return f.window.isSealedPod
        ? t("beans.freshLatePodBadge")
        : t("beans.freshLateBadge");
    case "past":
      return t("beans.freshPastBadge");
    case "frozen":
      return t("beans.freshFrozenBadge");
  }
}

function freshnessHintText(f: BeanFreshness, t: TFunc): string {
  const start = String(f.window.peakStartDay);
  const end = String(f.window.peakEndDay);
  switch (f.stage) {
    case "resting":
      return t("beans.freshRestingHint")
        .replace("{d}", String(f.daysUntilPeak ?? 1))
        .replace("{start}", start)
        .replace("{end}", end);
    case "peak":
      if (f.daysLeftInPeak === 0) {
        return t("beans.freshPeakLastDay")
          .replace("{start}", start)
          .replace("{end}", end);
      }
      return (
        f.window.isSealedPod
          ? t("beans.freshPeakPodHint")
          : t("beans.freshPeakHint")
      )
        .replace("{start}", start)
        .replace("{end}", end)
        .replace("{left}", String(f.daysLeftInPeak ?? 1));
    case "late":
      return (
        f.window.isSealedPod
          ? t("beans.freshLatePodHint")
          : t("beans.freshLateHint")
      )
        .replace("{start}", start)
        .replace("{end}", end);
    case "past":
      return t("beans.freshPastHint")
        .replace("{start}", start)
        .replace("{end}", end);
    case "frozen":
      return t("beans.freshFrozenHint");
  }
}
