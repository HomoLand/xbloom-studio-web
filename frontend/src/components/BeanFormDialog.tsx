import { useEffect, useRef, useState, type FormEvent } from "react";
import { Radio, Trash2, Unlink } from "lucide-react";
import {
  api,
  type BeanCreateInput,
  type BeanRecord,
  type BeanStatus,
  type BeanUpdateInput,
  type XpodRecipeMeta,
} from "../api";
import { useI18n } from "../i18n/I18nContext";
import {
  beanPackCounts,
  evaluateBeanFreshness,
  formatPackNumber,
  resolveFreshnessWindow,
} from "../lib/beanDomain";
import { normalizeWireXpodXid } from "../lib/nfcXpod";
import {
  Alert,
  Button,
  Dialog,
  Field,
  Segmented,
  TextArea,
  TextInput,
  cx,
} from "./ui";

export type BeanCreatePreset = {
  name?: string;
  pack_unit?: string | null;
  pack_size_g?: number | null;
  xpod_xid?: string | null;
  xpod_recipe?: XpodRecipeMeta | null;
  notes?: string | null;
};

type Props = {
  open: boolean;
  bean: BeanRecord | null;
  preset?: BeanCreatePreset | null;
  onClose: () => void;
  onSaved: (bean: BeanRecord) => void;
  onDeleted?: (beanId: string) => void;
};

type TrackMode = "grams" | "packs";

const ZH_UNIT_PRESETS = ["条", "发", "根", "包"] as const;
const EN_UNIT_PRESETS = ["stick", "pod", "tube", "pack"] as const;

type FormState = {
  name: string;
  roaster: string;
  status: BeanStatus;
  origin: string;
  process: string;
  roast_level: string;
  altitude: string;
  flavor_notes: string;
  roast_date: string;
  track_mode: TrackMode;
  weight_g: string;
  remaining_g: string;
  pack_unit: string;
  pack_size_g: string;
  total_packs: string;
  remaining_packs: string;
  xpod_xid: string;
  notes: string;
};

function initialForm(
  bean: BeanRecord | null,
  defaultUnit: string,
  preset?: BeanCreatePreset | null,
): FormState {
  if (!bean && preset) {
    const rawXid = preset.xpod_xid ?? "";
    const normalizedXid = normalizeWireXpodXid(rawXid);
    return {
      name: preset.name ?? "",
      roaster: "",
      status: "in_stock",
      origin: "",
      process: "",
      roast_level: "",
      altitude: "",
      flavor_notes: "",
      roast_date: "",
      track_mode: "packs",
      weight_g: "",
      remaining_g: "",
      pack_unit: preset.pack_unit?.trim() || defaultUnit,
      pack_size_g:
        preset.pack_size_g != null && Number.isFinite(preset.pack_size_g)
          ? String(preset.pack_size_g)
          : "15",
      total_packs: "",
      remaining_packs: "",
      xpod_xid: normalizedXid ?? rawXid.trim().toUpperCase().slice(0, 6),
      notes: preset.notes ?? "",
    };
  }
  const packCounts = bean ? beanPackCounts(bean) : null;
  return {
    name: bean?.name ?? "",
    roaster: bean?.roaster ?? "",
    status: bean?.status ?? "in_stock",
    origin: bean?.origin ?? "",
    process: bean?.process ?? "",
    roast_level: bean?.roast_level ?? "",
    altitude: bean?.altitude ?? "",
    flavor_notes: bean?.flavor_notes ?? "",
    roast_date: bean?.roast_date ?? "",
    track_mode: packCounts ? "packs" : "grams",
    weight_g: bean?.weight_g != null ? String(bean.weight_g) : "",
    remaining_g: bean?.remaining_g != null ? String(bean.remaining_g) : "",
    pack_unit: packCounts ? packCounts.unit : defaultUnit,
    pack_size_g: packCounts ? String(packCounts.sizeG) : "15",
    total_packs:
      packCounts?.total != null ? formatPackNumber(packCounts.total) : "",
    remaining_packs:
      packCounts?.remaining != null
        ? formatPackNumber(packCounts.remaining)
        : "",
    xpod_xid: bean?.xpod_xid ?? "",
    notes: bean?.notes ?? "",
  };
}

function normStr(val: string): string | null {
  const trimmed = val.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function normNum(val: string): number | null {
  const trimmed = val.trim();
  if (!trimmed) return null;
  const n = Number(trimmed);
  return Number.isFinite(n) ? n : Number.NaN;
}

function roundWeight(n: number): number {
  return Math.round(n * 100) / 100;
}

export function BeanFormDialog({
  open,
  bean,
  preset,
  onClose,
  onSaved,
  onDeleted,
}: Props) {
  const { t, locale } = useI18n();
  const defaultUnit = locale === "en" ? "pack" : "条";
  const unitPresets = locale === "en" ? EN_UNIT_PRESETS : ZH_UNIT_PRESETS;
  const [form, setForm] = useState<FormState>(() =>
    initialForm(bean, defaultUnit, preset),
  );
  const [xpodRecipe, setXpodRecipe] = useState<XpodRecipeMeta | null>(() =>
    bean ? (bean.xpod_recipe ?? null) : (preset?.xpod_recipe ?? null),
  );
  const initialPackRef = useRef<{
    total_packs: string;
    remaining_packs: string;
  }>({
    total_packs: form.total_packs,
    remaining_packs: form.remaining_packs,
  });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);

  const isEdit = bean != null;

  useEffect(() => {
    if (!open) return;
    const unit = locale === "en" ? "pack" : "条";
    const init = initialForm(bean, unit, preset);
    setForm(init);
    setXpodRecipe(
      bean ? (bean.xpod_recipe ?? null) : (preset?.xpod_recipe ?? null),
    );
    initialPackRef.current = {
      total_packs: init.total_packs,
      remaining_packs: init.remaining_packs,
    };
    setError(null);
    setConfirmDelete(false);
    setBusy(false);
  }, [open, bean, preset, locale]);

  const setField = <K extends keyof FormState>(key: K, value: FormState[K]) => {
    setForm((prev) => ({ ...prev, [key]: value }));
  };

  const handleClose = () => {
    if (busy) return;
    onClose();
  };

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;
    setError(null);

    const name = form.name.trim();
    if (!name) {
      setError(t("beans.nameRequired"));
      return;
    }

    const rawXid = form.xpod_xid.trim();
    const normalizedXid = rawXid ? normalizeWireXpodXid(rawXid) : null;
    if (rawXid && !normalizedXid) {
      setError(t("beans.invalidXpodXid"));
      return;
    }

    let targetPackUnit: string | null = null;
    let targetPackSizeG: number | null = null;
    let targetWeightG: number | null = null;
    let targetRemainingG: number | null = null;

    if (form.track_mode === "packs") {
      const packUnit = form.pack_unit.trim();
      if (!packUnit || packUnit.length > 16) {
        setError(t("beans.invalidPackUnit"));
        return;
      }
      const packSizeG = normNum(form.pack_size_g);
      if (
        packSizeG == null ||
        Number.isNaN(packSizeG) ||
        packSizeG <= 0 ||
        packSizeG > 500
      ) {
        setError(t("beans.invalidPackSize"));
        return;
      }
      const totalPacks = normNum(form.total_packs);
      if (
        Number.isNaN(totalPacks) ||
        (totalPacks != null &&
          (totalPacks <= 0 || totalPacks * packSizeG > 50000))
      ) {
        setError(t("beans.invalidPackCount"));
        return;
      }
      const remainingPacks = normNum(form.remaining_packs);
      if (
        Number.isNaN(remainingPacks) ||
        (remainingPacks != null &&
          (remainingPacks < 0 || remainingPacks * packSizeG > 50000))
      ) {
        setError(t("beans.invalidPackCount"));
        return;
      }

      targetPackUnit = packUnit;
      targetPackSizeG = packSizeG;
      if (isEdit) {
        const sizeUnchanged =
          bean.pack_size_g != null && packSizeG === bean.pack_size_g;
        targetWeightG =
          sizeUnchanged &&
          form.total_packs.trim() === initialPackRef.current.total_packs
            ? (bean.weight_g ?? null)
            : totalPacks != null
              ? roundWeight(totalPacks * packSizeG)
              : null;
        targetRemainingG =
          sizeUnchanged &&
          form.remaining_packs.trim() === initialPackRef.current.remaining_packs
            ? (bean.remaining_g ?? null)
            : remainingPacks != null
              ? roundWeight(remainingPacks * packSizeG)
              : null;
      } else {
        targetWeightG =
          totalPacks != null ? roundWeight(totalPacks * packSizeG) : null;
        targetRemainingG =
          remainingPacks != null
            ? roundWeight(remainingPacks * packSizeG)
            : targetWeightG;
      }
    } else {
      const weightG = normNum(form.weight_g);
      const remainingG = normNum(form.remaining_g);
      if (
        Number.isNaN(weightG) ||
        (weightG != null && (weightG <= 0 || weightG > 50000))
      ) {
        setError(t("beans.invalidWeight"));
        return;
      }
      if (
        Number.isNaN(remainingG) ||
        (remainingG != null && (remainingG < 0 || remainingG > 50000))
      ) {
        setError(t("beans.invalidWeight"));
        return;
      }
      targetPackUnit = null;
      targetPackSizeG = null;
      targetWeightG = weightG;
      targetRemainingG = isEdit
        ? remainingG
        : (remainingG ?? (weightG != null ? weightG : null));
    }

    setBusy(true);
    try {
      if (!isEdit) {
        const body: BeanCreateInput = {
          name,
          roaster: normStr(form.roaster),
          origin: normStr(form.origin),
          process: normStr(form.process),
          roast_level: normStr(form.roast_level),
          altitude: normStr(form.altitude),
          flavor_notes: normStr(form.flavor_notes),
          roast_date: normStr(form.roast_date),
          status: form.status,
          weight_g: targetWeightG,
          remaining_g: targetRemainingG,
          pack_unit: targetPackUnit,
          pack_size_g: targetPackSizeG,
          notes: normStr(form.notes),
          ...(normalizedXid ? { xpod_xid: normalizedXid } : {}),
          ...(xpodRecipe ? { xpod_recipe: xpodRecipe } : {}),
        };
        const res = await api.createBean(body);
        onSaved(res.bean);
        return;
      }

      // CRITICAL PATCH RULE (B4): Only send fields that actually changed so
      // editing name/notes never resets weight_baseline_at / sync cursor.
      const patch: BeanUpdateInput = {};
      if (name !== (bean.name ?? "").trim()) {
        patch.name = name;
      }
      const strKeys = [
        "roaster",
        "origin",
        "process",
        "roast_level",
        "altitude",
        "flavor_notes",
        "roast_date",
        "notes",
      ] as const;
      for (const key of strKeys) {
        const nextVal = normStr(form[key]);
        const prevVal = normStr(bean[key] ?? "");
        if (nextVal !== prevVal) {
          patch[key] = nextVal;
        }
      }
      if (form.status !== bean.status) {
        patch.status = form.status;
      }
      const prevPackUnit = normStr(bean.pack_unit ?? "");
      if (targetPackUnit !== prevPackUnit) {
        patch.pack_unit = targetPackUnit;
      }
      const prevPackSizeG = bean.pack_size_g ?? null;
      if (targetPackSizeG !== prevPackSizeG) {
        patch.pack_size_g = targetPackSizeG;
      }
      const prevWeight = bean.weight_g ?? null;
      if (targetWeightG !== prevWeight) {
        patch.weight_g = targetWeightG;
      }
      const prevRemaining = bean.remaining_g ?? null;
      if (targetRemainingG !== prevRemaining) {
        patch.remaining_g = targetRemainingG;
      }
      const prevXid =
        normalizeWireXpodXid(bean.xpod_xid ?? null) ??
        normStr(bean.xpod_xid ?? "");
      if (normalizedXid !== prevXid) {
        patch.xpod_xid = normalizedXid;
      }
      const prevXpodRecipe = bean.xpod_recipe ?? null;
      if (xpodRecipe === null && prevXpodRecipe != null) {
        patch.xpod_recipe = null;
      } else if (
        xpodRecipe !== null &&
        JSON.stringify(xpodRecipe) !== JSON.stringify(prevXpodRecipe)
      ) {
        patch.xpod_recipe = xpodRecipe;
      }

      if (Object.keys(patch).length === 0) {
        onSaved(bean);
        return;
      }
      const res = await api.updateBean(bean.bean_id, patch);
      onSaved(res.bean);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleDelete = async () => {
    if (!bean || busy) return;
    setError(null);
    setBusy(true);
    try {
      await api.deleteBean(bean.bean_id);
      onDeleted?.(bean.bean_id);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setBusy(false);
    }
  };

  const statusOptions: Array<{ value: BeanStatus; label: string }> = [
    { value: "in_stock", label: t("beans.statusInStock") },
    { value: "frozen", label: t("beans.statusFrozen") },
    { value: "finished", label: t("beans.statusFinished") },
  ];

  const trackModeOptions: Array<{ value: TrackMode; label: string }> = [
    { value: "grams", label: t("beans.trackModeGrams") },
    { value: "packs", label: t("beans.trackModePacks") },
  ];

  const previewPackUnit = form.pack_unit.trim() || defaultUnit;
  const previewPackSize = normNum(form.pack_size_g);
  const previewTotalPacks = normNum(form.total_packs);
  const previewRemainingPacks = normNum(form.remaining_packs);
  const canPreviewPack =
    previewPackSize != null &&
    !Number.isNaN(previewPackSize) &&
    previewPackSize > 0 &&
    previewPackSize <= 500;
  const packPreviewText = (() => {
    if (!canPreviewPack) return t("beans.packHint");
    const hasTot =
      previewTotalPacks != null &&
      !Number.isNaN(previewTotalPacks) &&
      previewTotalPacks > 0;
    const hasRem =
      previewRemainingPacks != null &&
      !Number.isNaN(previewRemainingPacks) &&
      previewRemainingPacks >= 0;
    const sizeLabel = formatPackNumber(previewPackSize);
    if (hasRem && hasTot) {
      const remG = formatPackNumber(
        roundWeight(previewRemainingPacks * previewPackSize),
      );
      const totG = formatPackNumber(
        roundWeight(previewTotalPacks * previewPackSize),
      );
      return t("beans.packPreviewPair")
        .replace("{rem}", remG)
        .replace("{total}", totG)
        .replace("{unit}", previewPackUnit)
        .replace("{size}", sizeLabel);
    }
    if (hasRem) {
      const remG = formatPackNumber(
        roundWeight(previewRemainingPacks * previewPackSize),
      );
      return t("beans.packPreview")
        .replace("{g}", remG)
        .replace("{unit}", previewPackUnit)
        .replace("{size}", sizeLabel);
    }
    if (hasTot) {
      const totG = formatPackNumber(
        roundWeight(previewTotalPacks * previewPackSize),
      );
      return t("beans.packPreview")
        .replace("{g}", totG)
        .replace("{unit}", previewPackUnit)
        .replace("{size}", sizeLabel);
    }
    return t("beans.packHint");
  })();

  return (
    <Dialog
      open={open}
      title={isEdit ? t("beans.editTitle") : t("beans.createTitle")}
      onClose={handleClose}
      busy={busy}
      size="md"
    >
      <form className="space-y-4" onSubmit={(e) => void handleSubmit(e)}>
        {error ? <Alert tone="red">{error}</Alert> : null}

        <div className="grid gap-3 sm:grid-cols-2">
          <Field label={`${t("beans.fieldName")} *`} htmlFor="bean-name">
            <TextInput
              id="bean-name"
              data-testid="bean-name-input"
              value={form.name}
              onChange={(e) => setField("name", e.target.value)}
              placeholder={t("beans.fieldNamePlaceholder")}
              required
              disabled={busy}
            />
          </Field>
          <Field label={t("beans.fieldRoaster")} htmlFor="bean-roaster">
            <TextInput
              id="bean-roaster"
              value={form.roaster}
              onChange={(e) => setField("roaster", e.target.value)}
              placeholder={t("beans.fieldRoasterPlaceholder")}
              disabled={busy}
            />
          </Field>
        </div>

        <Field label={t("beans.fieldStatus")}>
          <Segmented
            ariaLabel={t("beans.fieldStatus")}
            value={form.status}
            onChange={(v) => setField("status", v)}
            options={statusOptions}
          />
        </Field>

        <div className="grid gap-3 sm:grid-cols-2">
          <Field label={t("beans.fieldOrigin")} htmlFor="bean-origin">
            <TextInput
              id="bean-origin"
              value={form.origin}
              onChange={(e) => setField("origin", e.target.value)}
              placeholder={t("beans.fieldOriginPlaceholder")}
              disabled={busy}
            />
          </Field>
          <Field label={t("beans.fieldProcess")} htmlFor="bean-process">
            <TextInput
              id="bean-process"
              value={form.process}
              onChange={(e) => setField("process", e.target.value)}
              placeholder={t("beans.fieldProcessPlaceholder")}
              disabled={busy}
            />
          </Field>
          <Field label={t("beans.fieldRoastLevel")} htmlFor="bean-roast-level">
            <TextInput
              id="bean-roast-level"
              value={form.roast_level}
              onChange={(e) => setField("roast_level", e.target.value)}
              placeholder={t("beans.fieldRoastLevelPlaceholder")}
              disabled={busy}
            />
          </Field>
          <Field label={t("beans.fieldAltitude")} htmlFor="bean-altitude">
            <TextInput
              id="bean-altitude"
              value={form.altitude}
              onChange={(e) => setField("altitude", e.target.value)}
              placeholder={t("beans.fieldAltitudePlaceholder")}
              disabled={busy}
            />
          </Field>
        </div>

        <div className="grid gap-3 sm:grid-cols-2">
          <Field label={t("beans.fieldFlavor")} htmlFor="bean-flavor">
            <TextInput
              id="bean-flavor"
              value={form.flavor_notes}
              onChange={(e) => setField("flavor_notes", e.target.value)}
              placeholder={t("beans.fieldFlavorPlaceholder")}
              disabled={busy}
            />
          </Field>
          <Field label={t("beans.fieldRoastDate")} htmlFor="bean-roast-date">
            <TextInput
              id="bean-roast-date"
              type="date"
              value={form.roast_date}
              onChange={(e) => setField("roast_date", e.target.value)}
              disabled={busy}
            />
            {form.roast_date ? (() => {
              const draftBean = {
                roast_date: form.roast_date,
                roast_level: form.roast_level || null,
                process: form.process || null,
                notes: form.notes || null,
                status: form.status,
                xpod_xid: bean?.xpod_xid ?? preset?.xpod_xid ?? null,
                xpod_recipe: bean?.xpod_recipe ?? preset?.xpod_recipe ?? null,
              };
              const f = evaluateBeanFreshness(draftBean);
              const w = f?.window ?? resolveFreshnessWindow(draftBean);
              const stageLabel = f
                ? f.stage === "resting"
                  ? t("beans.freshRestingBadge")
                  : f.stage === "peak"
                    ? t("beans.freshPeakBadge")
                    : f.stage === "frozen"
                      ? t("beans.freshFrozenBadge")
                      : f.stage === "late"
                        ? w.isSealedPod
                          ? t("beans.freshLatePodBadge")
                          : t("beans.freshLateBadge")
                        : t("beans.freshPastBadge")
                : null;
              return stageLabel ? (
                <p className="mt-1 text-[11px] text-ink-muted">
                  {t("beans.freshFormPreview")
                    .replace("{start}", String(w.peakStartDay))
                    .replace("{end}", String(w.peakEndDay))
                    .replace("{status}", stageLabel)}
                </p>
              ) : null;
            })() : null}
          </Field>
        </div>

        <div className="space-y-3">
          <Field label={t("beans.trackModeLabel")}>
            <Segmented
              ariaLabel={t("beans.trackModeLabel")}
              value={form.track_mode}
              onChange={(v) => setField("track_mode", v)}
              options={trackModeOptions}
            />
          </Field>

          {form.track_mode === "grams" ? (
            <div className="space-y-1.5">
              <div className="grid gap-3 sm:grid-cols-2">
                <Field label={t("beans.fieldWeightG")} htmlFor="bean-weight">
                  <TextInput
                    id="bean-weight"
                    type="number"
                    inputMode="decimal"
                    min="0"
                    step="0.1"
                    value={form.weight_g}
                    onChange={(e) => setField("weight_g", e.target.value)}
                    placeholder="200"
                    disabled={busy}
                  />
                </Field>
                <Field
                  label={t("beans.fieldRemainingG")}
                  htmlFor="bean-remaining"
                >
                  <TextInput
                    id="bean-remaining"
                    type="number"
                    inputMode="decimal"
                    min="0"
                    step="0.1"
                    value={form.remaining_g}
                    onChange={(e) => setField("remaining_g", e.target.value)}
                    placeholder={isEdit ? "" : form.weight_g || "200"}
                    disabled={busy}
                  />
                </Field>
              </div>
              <p className="text-xs text-ink-faint">{t("beans.weightHint")}</p>
            </div>
          ) : (
            <div className="space-y-3 rounded-xl border border-line bg-surface-2/60 p-3">
              <div className="flex flex-wrap items-center gap-1.5">
                {unitPresets.map((preset) => {
                  const active = form.pack_unit.trim() === preset;
                  return (
                    <button
                      key={preset}
                      type="button"
                      disabled={busy}
                      aria-pressed={active}
                      onClick={() => setField("pack_unit", preset)}
                      className={cx(
                        "inline-flex h-7 items-center rounded-full border px-2.5 text-xs font-medium transition-colors",
                        "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand/40",
                        active
                          ? "border-transparent bg-ink text-paper"
                          : "border-line bg-surface text-ink-muted hover:text-ink",
                      )}
                    >
                      {preset}
                    </button>
                  );
                })}
              </div>

              <div className="grid gap-3 sm:grid-cols-2">
                <Field
                  label={t("beans.fieldPackUnit")}
                  htmlFor="bean-pack-unit"
                >
                  <TextInput
                    id="bean-pack-unit"
                    data-testid="bean-pack-unit-input"
                    maxLength={16}
                    value={form.pack_unit}
                    onChange={(e) => setField("pack_unit", e.target.value)}
                    placeholder={t("beans.fieldPackUnitPlaceholder")}
                    disabled={busy}
                  />
                </Field>
                <Field
                  label={t("beans.fieldPackSizeG")}
                  htmlFor="bean-pack-size"
                >
                  <TextInput
                    id="bean-pack-size"
                    data-testid="bean-pack-size-input"
                    type="number"
                    inputMode="decimal"
                    min="0.1"
                    max="500"
                    step="0.1"
                    value={form.pack_size_g}
                    onChange={(e) => setField("pack_size_g", e.target.value)}
                    placeholder="15"
                    disabled={busy}
                  />
                </Field>
                <Field
                  label={t("beans.fieldTotalPacks")}
                  htmlFor="bean-total-packs"
                >
                  <TextInput
                    id="bean-total-packs"
                    data-testid="bean-total-packs-input"
                    type="number"
                    inputMode="decimal"
                    min="0"
                    step="0.1"
                    value={form.total_packs}
                    onChange={(e) => setField("total_packs", e.target.value)}
                    placeholder="10"
                    disabled={busy}
                  />
                </Field>
                <Field
                  label={t("beans.fieldRemainingPacks")}
                  htmlFor="bean-remaining-packs"
                >
                  <TextInput
                    id="bean-remaining-packs"
                    data-testid="bean-remaining-packs-input"
                    type="number"
                    inputMode="decimal"
                    min="0"
                    step="0.1"
                    value={form.remaining_packs}
                    onChange={(e) =>
                      setField("remaining_packs", e.target.value)
                    }
                    placeholder={isEdit ? "" : form.total_packs || "10"}
                    disabled={busy}
                  />
                </Field>
              </div>
              <p className="text-xs tabular-nums text-ink-faint">
                {packPreviewText}
              </p>
            </div>
          )}
        </div>

        <div className="space-y-2.5 rounded-xl border border-line bg-surface-2/60 p-3">
          <Field label={t("beans.fieldXpodXid")} htmlFor="bean-xpod-xid">
            <TextInput
              id="bean-xpod-xid"
              data-testid="bean-xpod-xid-input"
              maxLength={6}
              value={form.xpod_xid}
              onChange={(e) =>
                setField(
                  "xpod_xid",
                  e.target.value.replace(/[a-z]/g, (c) => c.toUpperCase()),
                )
              }
              placeholder={t("beans.fieldXpodXidPlaceholder")}
              className="font-mono uppercase tracking-wider"
              disabled={busy}
            />
          </Field>
          <p className="text-xs text-ink-faint">{t("beans.fieldXpodXidHint")}</p>

          {xpodRecipe ? (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-brand/30 bg-brand/8 px-3 py-2">
              <div className="flex min-w-0 items-center gap-2">
                <Radio className="h-3.5 w-3.5 shrink-0 text-brand" aria-hidden />
                <div className="min-w-0">
                  <div className="truncate text-xs font-medium text-ink">
                    {xpodRecipe.name}
                  </div>
                  <div className="truncate text-[11px] tabular-nums text-ink-muted">
                    {xpodRecipe.grind != null && xpodRecipe.grind > 0
                      ? t("beans.xpodRecipeMetaGrind")
                          .replace("{dose}", String(xpodRecipe.dose_g ?? "—"))
                          .replace("{grind}", String(xpodRecipe.grind))
                          .replace("{water}", String(xpodRecipe.water_ml ?? "—"))
                          .replace("{n}", String(xpodRecipe.pours?.length ?? 0))
                      : t("beans.xpodRecipeMeta")
                          .replace("{dose}", String(xpodRecipe.dose_g ?? "—"))
                          .replace("{water}", String(xpodRecipe.water_ml ?? "—"))
                          .replace("{n}", String(xpodRecipe.pours?.length ?? 0))}
                  </div>
                </div>
              </div>
              <Button
                size="sm"
                variant="secondary"
                className="h-7 shrink-0 px-2.5 text-[11px]"
                disabled={busy}
                onClick={() => setXpodRecipe(null)}
              >
                <Unlink className="h-3 w-3" aria-hidden />
                {t("beans.xpodRecipeUnlink")}
              </Button>
            </div>
          ) : null}
        </div>

        <Field label={t("beans.fieldNotes")} htmlFor="bean-notes">
          <TextArea
            id="bean-notes"
            value={form.notes}
            onChange={(e) => setField("notes", e.target.value)}
            placeholder={t("beans.fieldNotesPlaceholder")}
            className="min-h-[72px]"
            disabled={busy}
          />
        </Field>

        {isEdit && confirmDelete ? (
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-accent-red/30 bg-accent-red/8 px-3 py-2.5 text-xs text-accent-red">
            <span>{t("beans.deleteConfirmInline")}</span>
            <div className="flex items-center gap-2">
              <Button
                size="sm"
                variant="secondary"
                disabled={busy}
                onClick={() => setConfirmDelete(false)}
              >
                {t("common.cancel")}
              </Button>
              <Button
                size="sm"
                variant="danger"
                data-testid="bean-delete-confirm-btn"
                disabled={busy}
                onClick={() => void handleDelete()}
              >
                {t("beans.deleteConfirmAction")}
              </Button>
            </div>
          </div>
        ) : null}

        <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
          <div>
            {isEdit && !confirmDelete ? (
              <Button
                size="sm"
                variant="danger"
                data-testid="bean-delete-btn"
                disabled={busy}
                onClick={() => setConfirmDelete(true)}
              >
                <Trash2 className="h-3.5 w-3.5" aria-hidden />
                {t("beans.delete")}
              </Button>
            ) : null}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button
              size="sm"
              variant="secondary"
              disabled={busy}
              onClick={handleClose}
            >
              {t("common.cancel")}
            </Button>
            <Button
              type="submit"
              size="sm"
              variant="primary"
              data-testid="bean-save-btn"
              disabled={busy || !form.name.trim()}
            >
              {busy ? t("common.loading") : t("beans.save")}
            </Button>
          </div>
        </div>
      </form>
    </Dialog>
  );
}
