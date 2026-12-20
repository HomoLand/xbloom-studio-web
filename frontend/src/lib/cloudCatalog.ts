/**
 * Import xBloom cloud recipe payloads into the local browser recipe store.
 * Lightweight port of xbloom_catalog normalise for coffee/tea display + brew.
 */

import type {
  CoffeePour,
  CoffeeRecipeContent,
  PourPattern,
  RecipeContent,
  TeaPour,
  TeaRecipeContent,
  Vibration,
} from "../api.ts";
import {
  collectRecipeRecords,
  fetchShareRecipeDetail,
  type CloudRegion,
  type CloudSyncTargetResult,
} from "./xbloomCloud.ts";
import {
  classifyCloudRecipeSource,
  pruneRedundantShareCopies,
  saveUserRecipe,
  type LocalRecipeEntry,
} from "./localRecipes.ts";

const APP_PATTERN_LABELS: Record<number, PourPattern> = {
  1: "center",
  2: "spiral",
  3: "circular",
};
const CODE_PATTERN_LABELS: Record<number, PourPattern> = {
  0: "center",
  1: "circular",
  2: "spiral",
};

export type CloudImportStats = {
  target: string;
  candidates: number;
  imported: number;
  skipped: number;
  errors: string[];
};

function first(
  raw: Record<string, unknown>,
  ...keys: string[]
): unknown {
  for (const k of keys) {
    if (raw[k] !== undefined && raw[k] !== null && raw[k] !== "") {
      return raw[k];
    }
  }
  return undefined;
}

function asNumber(v: unknown): number | null {
  if (v == null || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function parseJsonish(v: unknown): unknown {
  if (typeof v === "string") {
    try {
      return JSON.parse(v);
    } catch {
      return v;
    }
  }
  return v;
}

function normalisePattern(stage: Record<string, unknown>): PourPattern {
  const raw = first(stage, "pattern", "pourPattern");
  if (typeof raw === "string") {
    const s = raw.toLowerCase();
    if (s === "ring") return "circular";
    if (s === "center" || s === "spiral" || s === "circular") return s;
  }
  const n = asNumber(raw);
  if (n != null) {
    return APP_PATTERN_LABELS[n] ?? CODE_PATTERN_LABELS[n] ?? "center";
  }
  return "center";
}

function normaliseVibration(stage: Record<string, unknown>): Vibration {
  const before =
    asNumber(first(stage, "isEnableVibrationBefore")) === 1 ||
    stage.isEnableVibrationBefore === true;
  const after =
    asNumber(first(stage, "isEnableVibrationAfter")) === 1 ||
    stage.isEnableVibrationAfter === true;
  if (before && after) return "both";
  if (before) return "before";
  if (after) return "after";
  return "none";
}

export function extractXpodMeta(raw: Record<string, unknown>): {
  xpodXid?: string;
  xpodName?: string;
} {
  const podsVo =
    raw.podsVo && typeof raw.podsVo === "object" && !Array.isArray(raw.podsVo)
      ? (raw.podsVo as Record<string, unknown>)
      : undefined;
  const pickTrimmed = (
    obj: Record<string, unknown> | undefined,
    ...keys: string[]
  ): string | undefined => {
    if (!obj) return undefined;
    for (const k of keys) {
      const v = obj[k];
      if (typeof v === "string" && v.trim()) return v.trim();
    }
    return undefined;
  };
  const xpodXid =
    pickTrimmed(raw, "podsXid", "pods_xid") ??
    pickTrimmed(podsVo, "id", "podsXid", "pods_xid");
  const xpodName =
    pickTrimmed(raw, "podsName", "pods_name") ??
    pickTrimmed(podsVo, "theName", "name", "podsName", "pods_name");
  return { xpodXid, xpodName };
}

function normalisePours(
  rawPours: unknown,
  opts: { tea: boolean; topRpm: number | null },
): Array<CoffeePour | TeaPour> {
  const list = parseJsonish(rawPours);
  if (!Array.isArray(list) || list.length === 0) {
    throw new Error("recipe has no pour list");
  }
  return list.map((item) => {
    const obj =
      item && typeof item === "object"
        ? (item as Record<string, unknown>)
        : {};
    let stage = obj;
    const sub = parseJsonish(obj.subStep);
    if (Array.isArray(sub) && sub[0] && typeof sub[0] === "object") {
      stage = { ...obj, ...(sub[0] as Record<string, unknown>) };
    }
    const pattern = normalisePattern(stage);
    let volume = first(stage, "volume", "ml");
    if (volume == null && "setting_pour_over_array" in stage) {
      volume = stage.setting_pour_over_array;
    }
    const pause = first(obj, "pausing", "pause_s", "pause");
    const pauseNum = asNumber(pause) ?? (opts.tea ? 20 : 5);
    const temperature = first(
      obj,
      "temperature",
      "temp_c",
      "temp",
      "setting_bloom_temp",
    );
    const tempNum = asNumber(temperature) ?? (opts.tea ? 90 : 92);
    let flow =
      asNumber(first(obj, "flowRate", "flow_ml_s", "flow")) ??
      (opts.tea ? 3.5 : 3.0);
    if (flow > 10) flow /= 10;
    const label = first(obj, "theName", "label");
    if (opts.tea) {
      const pour: TeaPour = {
        ml: Math.round(asNumber(volume) ?? 0),
        temp_c: Math.round(tempNum),
        pattern,
        pause_s: Math.round(pauseNum),
        flow_ml_s: flow,
      };
      if (label) pour.label = String(label);
      return pour;
    }
    const pour: CoffeePour = {
      ml: Math.round(asNumber(volume) ?? 0),
      temp_c: Math.round(tempNum),
      pattern,
      vibration: normaliseVibration(stage),
      pause_s: Math.round(pauseNum),
      flow_ml_s: flow,
      rpm:
        pattern === "center"
          ? 0
          : asNumber(first(obj, "rpm")) ?? opts.topRpm ?? 120,
    };
    if (label) pour.label = String(label);
    return pour;
  });
}

export function normaliseCloudRecipe(
  raw: Record<string, unknown>,
  kindHint: "auto" | "tea" | "coffee" = "auto",
): {
  content: RecipeContent;
  table_id: number | null;
  name: string;
  kind: string;
} {
  const cupType = asNumber(first(raw, "cupType", "cup_type"));
  const isTea =
    kindHint === "tea" ||
    String(raw.kind || "").toLowerCase() === "tea" ||
    cupType === 4;

  if (isTea) {
    const leaf = asNumber(first(raw, "dose", "leaf_g")) ?? 4;
    const pours = normalisePours(
      first(raw, "pourList", "pours", "pourDataJSONStr"),
      { tea: true, topRpm: null },
    ) as TeaPour[];
    const content: TeaRecipeContent = {
      name: String(first(raw, "theName", "name") ?? "Unnamed tea"),
      kind: "tea",
      leaf_g: leaf,
      output_ml_per_steep:
        asNumber(first(raw, "outputMlPerSteep", "output_ml_per_steep")) ?? 120,
      pours,
    };
    return {
      content,
      table_id: asNumber(first(raw, "tableId", "table_id", "recipeId")),
      name: content.name,
      kind: "tea",
    };
  }

  const dose = asNumber(first(raw, "dose", "dose_g"));
  if (dose == null) throw new Error("missing coffee dose");
  const setGrinder = asNumber(first(raw, "isSetGrinderSize")) ?? 1;
  const grind =
    setGrinder !== 1
      ? 0
      : (asNumber(first(raw, "grinderSize", "grind")) ?? 0);
  const topRpm = asNumber(first(raw, "rpm"));
  const pours = normalisePours(
    first(raw, "pourList", "pours", "pourDataJSONStr"),
    { tea: false, topRpm },
  ) as CoffeePour[];
  const ratio = asNumber(first(raw, "grandWater", "ratio"));
  const waterMl =
    pours.reduce((s, p) => s + Number(p.ml), 0) +
    (asNumber(first(raw, "bypassVolume", "bypass_ml")) &&
    asNumber(raw.isEnableBypassWater) === 1
      ? asNumber(first(raw, "bypassVolume", "bypass_ml"))!
      : 0);
  const podsVo =
    raw.podsVo && typeof raw.podsVo === "object" && !Array.isArray(raw.podsVo)
      ? (raw.podsVo as Record<string, unknown>)
      : undefined;
  const pickNote = (
    obj: Record<string, unknown> | undefined,
    ...keys: string[]
  ): string => {
    if (!obj) return "";
    for (const k of keys) {
      const v = obj[k];
      if (typeof v === "string" && v.trim()) return v.trim();
    }
    return "";
  };
  const note =
    pickNote(raw, "note", "notes", "describe", "description") ||
    pickNote(podsVo, "introduce", "flavor");
  const content: CoffeeRecipeContent = {
    name: String(first(raw, "theName", "name") ?? "Unnamed coffee"),
    kind: "hot",
    dripper: cupType === 1 ? "xPod" : "Omni",
    dose_g: dose,
    grind,
    ratio: ratio ?? (dose > 0 ? waterMl / dose : 16),
    water_ml: waterMl,
    hot_water_ml: waterMl,
    note,
    pours,
  };
  return {
    content,
    table_id: asNumber(first(raw, "tableId", "table_id", "recipeId")),
    name: content.name,
    kind: "hot",
  };
}

export function importCloudSyncTargets(
  targets: CloudSyncTargetResult[],
  region: CloudRegion,
): { stats: CloudImportStats[]; entries: LocalRecipeEntry[] } {
  const stats: CloudImportStats[] = [];
  const entries: LocalRecipeEntry[] = [];
  for (const t of targets) {
    const records = collectRecipeRecords(t.payload);
    const st: CloudImportStats = {
      target: t.target,
      candidates: records.length,
      imported: 0,
      skipped: 0,
      errors: [],
    };
    const kindHint = t.target === "tea" ? "tea" : "auto";
    for (const raw of records) {
      try {
        const norm = normaliseCloudRecipe(raw, kindHint);
        const recipeId =
          norm.table_id != null
            ? `cloud:${region}:${norm.table_id}`
            : `cloud:${region}:${hashName(norm.name)}`;
        // coffee/tea host → 官方; created → 我的; shared list → 分享.
        const source = classifyCloudRecipeSource(t.target, raw);
        const shareLink = first(raw, "shareRecipeLink", "share_link");
        const shareAuthor = first(
          raw,
          "resourceMemberName",
          "shareMemberName",
          "author",
        );
        const xpodMeta = extractXpodMeta(raw);
        const entry = saveUserRecipe(norm.content, {
          recipeId,
          source,
          tableId: norm.table_id ?? undefined,
          region,
          origin: t.target,
          shareLink:
            typeof shareLink === "string" && shareLink.startsWith("http")
              ? shareLink
              : undefined,
          shareAuthor:
            typeof shareAuthor === "string" && shareAuthor.trim()
              ? shareAuthor.trim()
              : undefined,
          xpodXid: xpodMeta.xpodXid,
          xpodName: xpodMeta.xpodName,
        });
        entries.push(entry);
        st.imported += 1;
      } catch (e) {
        st.skipped += 1;
        st.errors.push(e instanceof Error ? e.message : String(e));
      }
    }
    stats.push(st);
  }
  // Drop share-import clones that now have a cloud-owned twin from this sync.
  pruneRedundantShareCopies();
  return { stats, entries };
}

function hashName(name: string): string {
  let h = 0;
  for (let i = 0; i < name.length; i++) {
    h = (Math.imul(31, h) + name.charCodeAt(i)) | 0;
  }
  return `n${(h >>> 0).toString(16)}`;
}

/**
 * Import a public App share H5 link (or bare id) into the local catalog as 分享.
 */
export async function importShareLink(
  shareUrlOrId: string,
  opts?: { region?: CloudRegion },
): Promise<LocalRecipeEntry> {
  const detail = await fetchShareRecipeDetail(shareUrlOrId, {
    region: opts?.region,
  });
  const vo = { ...detail.recipeVo };
  // H5 sometimes keeps pours only as pourList; normaliser accepts that.
  if (
    (!vo.pourDataJSONStr || vo.pourDataJSONStr === "[]") &&
    Array.isArray(vo.pourList) &&
    vo.pourList.length
  ) {
    // already fine
  }
  // Attach tea output hint from detail envelope if present.
  const teaOut = (detail.raw as { teaRecipePerVolumn?: unknown })
    .teaRecipePerVolumn;
  if (teaOut != null && vo.outputMlPerSteep == null) {
    vo.outputMlPerSteep = teaOut;
  }
  const kindHint =
    Number(vo.cupType) === 4 || String(vo.cupTypeName || "").toUpperCase() === "TEA"
      ? "tea"
      : "auto";
  const norm = normaliseCloudRecipe(vo, kindHint);
  if (
    Array.isArray(vo.pourList) &&
    vo.pourList.length === 0 &&
    Number(vo.pourCount) > 0
  ) {
    throw new Error(
      "Share detail returned no pour stages (empty pourList). Try the China/International region, or open the link in the official App once.",
    );
  }
  // Stable local id may embed the *author's* table id for dedupe only.
  // Never set table_id: that field means "owned on THIS account" and only
  // gets filled after the user uploads / syncs their own cloud row.
  const remoteHint = norm.table_id ?? detail.table_id;
  const recipeId =
    remoteHint != null
      ? `share:${detail.region}:${remoteHint}`
      : `share:${detail.region}:${hashName(norm.name)}`;
  const voXpod = extractXpodMeta(vo);
  const rawXpod =
    detail.raw && typeof detail.raw === "object"
      ? extractXpodMeta(detail.raw as Record<string, unknown>)
      : {};
  return saveUserRecipe(norm.content, {
    recipeId,
    source: "shared",
    tableId: null,
    region: detail.region,
    origin: "shared",
    shareLink: detail.share_link,
    shareAuthor: detail.share_author,
    xpodXid: voXpod.xpodXid ?? rawXpod.xpodXid,
    xpodName: voXpod.xpodName ?? rawXpod.xpodName,
  });
}
