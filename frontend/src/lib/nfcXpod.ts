/**
 * Pure NFC xPod helpers and passive bridge event reducer.
 *
 * Implements B3/B4/S3 settlement safety rules without React or I/O side effects.
 */

import type {
  BeanRecord,
  BridgeEvent,
  CoffeePour,
  CoffeeRecipeContent,
  LiveBridgeEvent,
  PourPattern,
  RecipeRecord,
  TempValue,
  Vibration,
  XpodPourMeta,
  XpodRecipeMeta,
} from "../api.ts";
import { isCoffeeContent, isNonExecutableXpodRecipe } from "./recipeDomain.ts";

const WIRE_XPOD_XID_RE = /^[A-Za-z0-9]{1,6}$/;
const ROOM_TEMP_C = 20;
const BOILING_POINT_C = 98;
const XPOD_DETECTED_COMMAND = 40501;

const VALID_PATTERNS: ReadonlySet<PourPattern> = new Set([
  "spiral",
  "circular",
  "center",
  "ring",
]);
const VALID_VIBRATIONS: ReadonlySet<Vibration> = new Set([
  "none",
  "before",
  "after",
  "both",
]);

/**
 * Normalize a wire NFC XID (BLE 40501 payload[:6]).
 * Trims NUL and whitespace, uppercases, and returns iff matching /^[A-Z0-9]{1,6}$/.
 */
export function normalizeWireXpodXid(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.replace(/^[\0\s]+|[\0\s]+$/g, "");
  if (!WIRE_XPOD_XID_RE.test(trimmed)) return null;
  return trimmed.toUpperCase();
}

function asFiniteNumber(value: unknown): number | null {
  if (value == null || value === "") return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function resolveTempC(value: unknown): number {
  if (value === "RT") return ROOM_TEMP_C;
  if (value === "BP") return BOILING_POINT_C;
  const n = asFiniteNumber(value);
  if (n == null) return 92;
  return Math.min(100, Math.max(0, n));
}

function trimOptionalString(value: unknown, maxLen: number): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed.slice(0, maxLen) : null;
}

function asRegion(value: unknown): "china" | "international" | null {
  return value === "china" || value === "international" ? value : null;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/**
 * Build a validated Bean xPod recipe snapshot from a coffee xPod/product RecipeRecord.
 * Returns null for non-coffee or executable (Omni) recipes.
 */
export function extractXpodRecipeFromRecord(record: RecipeRecord): {
  xpod_recipe: XpodRecipeMeta;
  xpod_xid: string | null;
  defaultPackSizeG: number;
} | null {
  const content = record?.latest_revision?.content;
  if (!content || !isCoffeeContent(content)) return null;
  const meta = asRecord(record.metadata) ?? {};
  if (!isNonExecutableXpodRecipe(content, meta)) return null;

  const name = trimOptionalString(record.name || content.name, 160);
  if (!name) return null;

  const cloudSync = asRecord(meta.cloud_sync);
  const env = asRecord(meta.catalog_envelope);
  const envXpod = env ? asRecord(env.xpod) : null;

  const rawTableId = asFiniteNumber(meta.source_table_id ?? cloudSync?.table_id);
  const table_id =
    rawTableId != null && rawTableId >= 1 ? Math.trunc(rawTableId) : null;
  const region = asRegion(meta.source_region ?? cloudSync?.region);

  const pods_xid = trimOptionalString(
    meta.xpod_xid ?? meta.pods_xid ?? envXpod?.xid ?? envXpod?.podsXid ?? envXpod?.pods_xid,
    32,
  );
  const pods_name = trimOptionalString(
    meta.xpod_name ?? meta.pods_name ?? envXpod?.name ?? envXpod?.podsName ?? envXpod?.pods_name,
    160,
  );

  const pours: XpodPourMeta[] = [];
  for (const p of (content.pours ?? []).slice(0, 12)) {
    const ml = asFiniteNumber(p.ml);
    if (ml == null || ml <= 0 || ml > 500) continue;
    const rawPause = asFiniteNumber(p.pause_s);
    const pause_s =
      rawPause != null && rawPause >= 0 ? Math.min(600, rawPause) : 0;
    const rawFlow = asFiniteNumber(p.flow_ml_s);
    const flow_ml_s =
      rawFlow != null && rawFlow > 0 && rawFlow <= 10 ? rawFlow : null;
    const rawRpm = asFiniteNumber(p.rpm);
    const rpm =
      rawRpm != null && rawRpm >= 0 && rawRpm <= 300 ? Math.round(rawRpm) : null;
    const pattern = trimOptionalString(p.pattern, 32) ?? "spiral";
    const vibration = trimOptionalString(p.vibration, 32);
    const label = trimOptionalString(p.label, 80);
    pours.push({
      ml,
      temp_c: resolveTempC(p.temp_c),
      pattern,
      pause_s,
      flow_ml_s,
      rpm,
      vibration,
      label,
    });
  }

  const rawDose = asFiniteNumber(content.dose_g);
  const dose_g =
    rawDose != null && rawDose > 0 && rawDose <= 100 ? rawDose : null;
  const rawGrind = asFiniteNumber(content.grind);
  const grind =
    rawGrind != null && rawGrind >= 0 && rawGrind <= 100
      ? Math.round(rawGrind)
      : null;

  const poursTotal = pours.reduce((sum, p) => sum + p.ml, 0);
  const rawWater = asFiniteNumber(content.water_ml);
  const water_ml =
    rawWater != null && rawWater > 0 && rawWater <= 1000
      ? rawWater
      : poursTotal > 0 && poursTotal <= 1000
        ? poursTotal
        : null;

  const rawRatio = asFiniteNumber(content.ratio);
  const ratio =
    rawRatio != null && rawRatio > 0 && rawRatio <= 50
      ? rawRatio
      : dose_g != null && water_ml != null
        ? Math.round((water_ml / dose_g) * 10) / 10
        : null;

  const note = trimOptionalString(content.note, 500);
  const xpod_xid = normalizeWireXpodXid(pods_xid);

  return {
    xpod_recipe: {
      name,
      dose_g,
      grind,
      water_ml,
      ratio,
      table_id,
      region,
      pods_xid,
      pods_name,
      note,
      pours,
    },
    xpod_xid,
    defaultPackSizeG: dose_g ?? 15,
  };
}

/**
 * Convert stored XpodRecipeMeta into display-only CoffeeRecipeContent so
 * RecipeCard can render it directly (dripper="xPod" keeps it non-executable).
 */
export function xpodRecipeToCoffeeContent(
  recipe: XpodRecipeMeta,
): CoffeeRecipeContent {
  const pours: CoffeePour[] = (recipe.pours ?? []).map((p) => {
    const rawPattern = (p.pattern ?? "spiral").toLowerCase() as PourPattern;
    const pattern: PourPattern = VALID_PATTERNS.has(rawPattern)
      ? rawPattern
      : "spiral";
    const rawVib = (p.vibration ?? "none").toLowerCase() as Vibration;
    const vibration: Vibration = VALID_VIBRATIONS.has(rawVib) ? rawVib : "none";
    const pour: CoffeePour = {
      ml: p.ml,
      temp_c: p.temp_c,
      pattern,
      vibration,
      pause_s: p.pause_s ?? 0,
      rpm: p.rpm ?? 0,
      flow_ml_s: p.flow_ml_s ?? 3.0,
    };
    if (p.label) pour.label = p.label;
    return pour;
  });

  const dose_g =
    recipe.dose_g != null && recipe.dose_g > 0 ? recipe.dose_g : 15;
  const poursTotal = pours.reduce((sum, p) => sum + p.ml, 0);
  const water_ml =
    recipe.water_ml != null && recipe.water_ml > 0
      ? recipe.water_ml
      : poursTotal;
  const ratio =
    recipe.ratio != null && recipe.ratio > 0
      ? recipe.ratio
      : dose_g > 0 && water_ml > 0
        ? Math.round((water_ml / dose_g) * 10) / 10
        : 16;

  return {
    name: recipe.name,
    kind: "hot",
    dripper: "xPod",
    dose_g,
    grind:
      recipe.grind != null && Number.isFinite(recipe.grind) ? recipe.grind : 0,
    ratio,
    water_ml,
    hot_water_ml: water_ml,
    note: recipe.note ?? "",
    pours,
  };
}

function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  const n = asFiniteNumber(value);
  if (n == null) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

function normalizeExecTemp(value: unknown, fallback: TempValue = 92): TempValue {
  if (value === "RT" || value === "BP") return value;
  const n = asFiniteNumber(value);
  if (n == null) return fallback;
  const rounded = Math.round(n);
  if (rounded === ROOM_TEMP_C || rounded === BOILING_POINT_C) return rounded;
  return Math.min(95, Math.max(40, rounded));
}

function normalizeExecFlow(value: unknown): number {
  const n = asFiniteNumber(value);
  if (n == null) return 3.0;
  const clamped = Math.min(3.5, Math.max(3.0, Math.round(n * 10) / 10));
  return Math.round(clamped * 10) / 10;
}

function normalizeExecPattern(
  raw: unknown,
  isFirstPour: boolean,
): "spiral" | "circular" | "center" {
  const s = typeof raw === "string" ? raw.trim().toLowerCase() : "spiral";
  const mapped = s === "ring" ? "circular" : s;
  const pattern: "spiral" | "circular" | "center" =
    mapped === "circular" || mapped === "center" || mapped === "spiral"
      ? mapped
      : "spiral";
  if (isFirstPour && pattern === "center") return "spiral";
  return pattern;
}

function normalizeExecVibration(raw: unknown): Vibration {
  const s = typeof raw === "string" ? raw.trim().toLowerCase() : "none";
  return VALID_VIBRATIONS.has(s as Vibration) ? (s as Vibration) : "none";
}

function normalizeSharedRpm(
  pours: Array<{ pattern: "spiral" | "circular" | "center"; rawRpm: unknown }>,
): number {
  const firstNonCenter = pours.find(
    (p) => p.pattern !== "center" && (asFiniteNumber(p.rawRpm) ?? 0) > 0,
  );
  const candidate =
    firstNonCenter ?? pours.find((p) => (asFiniteNumber(p.rawRpm) ?? 0) > 0);
  const n = asFiniteNumber(candidate?.rawRpm);
  if (n == null || n <= 0) return 90;
  const snapped = Math.round(n / 10) * 10;
  return Math.min(120, Math.max(60, snapped));
}

function splitSinglePour(single: CoffeePour): CoffeePour[] {
  const rawTotal = asFiniteNumber(single.ml) ?? 225;
  const targetTotal = Math.min(360, Math.max(20, Math.round(rawTotal)));
  if (targetTotal <= 254) {
    let p1 = Math.max(10, Math.round(targetTotal * 0.3));
    let p2 = targetTotal - p1;
    if (p2 > 127) {
      p2 = 127;
      p1 = Math.min(127, Math.max(10, targetTotal - p2));
    } else if (p2 < 10) {
      p2 = 10;
      p1 = Math.max(10, targetTotal - p2);
    }
    return [
      { ...single, ml: p1 },
      { ...single, ml: p2 },
    ];
  }
  const count = Math.min(5, Math.ceil(targetTotal / 127));
  const maxTail = (count - 1) * 127;
  const firstCandidate = Math.min(127, Math.max(10, Math.round(targetTotal * 0.3)));
  const useBloomSplit = targetTotal - firstCandidate <= maxTail;
  const out: CoffeePour[] = [];
  if (useBloomSplit) {
    out.push({ ...single, ml: firstCandidate });
    let rem = targetTotal - firstCandidate;
    for (let i = 1; i < count; i++) {
      const left = count - i;
      const chunk = i === count - 1 ? rem : Math.round(rem / left);
      const ml = Math.min(127, Math.max(10, chunk));
      out.push({ ...single, ml });
      rem -= ml;
    }
  } else {
    let rem = targetTotal;
    for (let i = 0; i < count; i++) {
      const left = count - i;
      const chunk = i === count - 1 ? rem : Math.round(rem / left);
      const ml = Math.min(127, Math.max(10, chunk));
      out.push({ ...single, ml });
      rem -= ml;
    }
  }
  return out;
}

/**
 * Convert any coffee recipe (official xPod or custom hot/iced) into
 * strict_validate-compatible Studio executable content for brewing with an
 * empty xPod cup in the holder after pouring beans into the top grinder hopper.
 */
export function prepareXpodCupBrewContent(
  content: CoffeeRecipeContent,
): CoffeeRecipeContent {
  const kind = content.kind === "flash-brew" ? "flash-brew" : "hot";
  const name =
    typeof content.name === "string" && content.name.trim()
      ? content.name.trim()
      : "xPod Brew";
  const dose_g = clampInt(content.dose_g, 5, 18, 15);
  const rawGrind = asFiniteNumber(content.grind);
  const grind =
    rawGrind === 0 ? 0 : clampInt(rawGrind, 35, 75, 60);

  const rawBypass = asFiniteNumber(content.bypass_ml);
  const bypassMl =
    rawBypass != null && rawBypass > 0
      ? Math.min(100, Math.max(5, Math.round(rawBypass)))
      : 0;

  const validSourcePours = (content.pours ?? []).filter(
    (p) => (asFiniteNumber(p?.ml) ?? 0) > 0,
  );

  let rawList: CoffeePour[];
  if (validSourcePours.length === 0) {
    rawList = [
      {
        label: "Bloom",
        ml: 45,
        temp_c: 92,
        pattern: "spiral",
        vibration: "after",
        pause_s: 30,
        rpm: 90,
        flow_ml_s: 3.0,
      },
      {
        label: "Pour 2",
        ml: 90,
        temp_c: 92,
        pattern: "spiral",
        vibration: "none",
        pause_s: 10,
        rpm: 90,
        flow_ml_s: 3.0,
      },
      {
        label: "Pour 3",
        ml: 90,
        temp_c: 92,
        pattern: "spiral",
        vibration: "none",
        pause_s: 0,
        rpm: 90,
        flow_ml_s: 3.0,
      },
    ];
  } else if (validSourcePours.length === 1) {
    rawList = splitSinglePour(validSourcePours[0]!);
  } else {
    // Expand any pour >127ml into <=127ml chunks (up to 5 total pours) so water isn't truncated.
    const expanded: CoffeePour[] = [];
    for (const p of validSourcePours) {
      const ml = Math.round(asFiniteNumber(p.ml) ?? 45);
      if (ml > 127 && expanded.length < 4) {
        const chunks = Math.min(5 - expanded.length, Math.ceil(ml / 127));
        let rem = ml;
        for (let k = 0; k < chunks; k++) {
          const left = chunks - k;
          const part = k === chunks - 1 ? rem : Math.round(rem / left);
          const chunkMl = Math.min(127, Math.max(10, part));
          expanded.push({
            ...p,
            ml: chunkMl,
            pause_s: k === chunks - 1 ? p.pause_s : 0,
          });
          rem -= chunkMl;
        }
      } else {
        expanded.push(p);
      }
    }
    if (expanded.length > 5) {
      const head = expanded.slice(0, 4);
      const tail = expanded.slice(4);
      const tailSum = tail.reduce(
        (sum, p) => sum + (asFiniteNumber(p.ml) ?? 0),
        0,
      );
      const mergedTail: CoffeePour = {
        ...tail[0]!,
        ml: Math.min(127, Math.max(10, Math.round(tailSum))),
      };
      rawList = [...head, mergedTail];
    } else {
      rawList = expanded;
    }
  }

  const prelim = rawList.map((p, idx) => {
    const pattern = normalizeExecPattern(p.pattern, idx === 0);
    return {
      label: typeof p.label === "string" && p.label.trim() ? p.label.trim().slice(0, 80) : undefined,
      ml: clampInt(p.ml, 10, 127, 45),
      temp_c: normalizeExecTemp(p.temp_c, 92),
      pattern,
      vibration: normalizeExecVibration(p.vibration),
      pause_s: clampInt(p.pause_s, 0, 60, 0),
      flow_ml_s: normalizeExecFlow(p.flow_ml_s),
      rawRpm: p.rpm,
    };
  });

  const sharedRpm = normalizeSharedRpm(prelim);
  const pours: CoffeePour[] = prelim.map((p) => {
    const out: CoffeePour = {
      ml: p.ml,
      temp_c: p.temp_c,
      pattern: p.pattern,
      vibration: p.vibration,
      pause_s: p.pause_s,
      rpm: p.pattern === "center" ? 0 : sharedRpm,
      flow_ml_s: p.flow_ml_s,
    };
    if (p.label) out.label = p.label;
    return out;
  });

  // Align bypass, poursTotal, ice_g, water_ml, and ratio with core Recipe.validate() + strict_validate().
  let effectiveBypass = bypassMl;
  if (effectiveBypass > 0) {
    const maxMachineCap =
      kind === "flash-brew"
        ? Math.min(360, 20 * dose_g - 40)
        : Math.min(360, 20 * dose_g);
    const minHotForBypass = Math.max(20, 8 * dose_g);
    const maxAllowedBypass = Math.max(0, maxMachineCap - minHotForBypass);
    effectiveBypass = Math.min(effectiveBypass, maxAllowedBypass);
    if (effectiveBypass < 5) effectiveBypass = 0;
  }

  const minPoursTotal =
    kind === "flash-brew"
      ? Math.max(
          60 - effectiveBypass,
          8 * dose_g,
          12 * dose_g - 180 - effectiveBypass,
          pours.length * 10,
        )
      : Math.max(
          60 - effectiveBypass,
          effectiveBypass > 0 ? 8 * dose_g : 12 * dose_g,
          12 * dose_g - effectiveBypass,
          pours.length * 10,
        );
  const maxPoursTarget =
    kind === "flash-brew"
      ? Math.min(
          14 * dose_g,
          360 - effectiveBypass,
          20 * dose_g - 40 - effectiveBypass,
        )
      : Math.min(20 * dose_g - effectiveBypass, 360 - effectiveBypass);

  // If existing pour count cannot hold minPoursTotal at <=127ml/pour, append pours (up to 5).
  while (pours.length < 5 && pours.length * 127 < minPoursTotal) {
    const template = pours[pours.length - 1]!;
    pours.push({ ...template, ml: 10, pause_s: 0 });
  }
  const maxPoursTotal = Math.max(
    minPoursTotal,
    Math.min(maxPoursTarget, pours.length * 127),
  );

  let poursTotal = pours.reduce((sum, p) => sum + p.ml, 0);
  if (poursTotal < minPoursTotal) {
    let deficit = minPoursTotal - poursTotal;
    for (let i = pours.length - 1; i >= 0 && deficit > 0; i--) {
      const add = Math.min(deficit, 127 - pours[i]!.ml);
      if (add > 0) {
        pours[i]!.ml += add;
        deficit -= add;
      }
    }
    poursTotal = pours.reduce((sum, p) => sum + p.ml, 0);
  }
  if (poursTotal > maxPoursTotal) {
    let excess = poursTotal - maxPoursTotal;
    for (let i = pours.length - 1; i >= 0 && excess > 0; i--) {
      const cut = Math.min(excess, pours[i]!.ml - 10);
      if (cut > 0) {
        pours[i]!.ml -= cut;
        excess -= cut;
      }
    }
    poursTotal = pours.reduce((sum, p) => sum + p.ml, 0);
  }

  // Core Recipe.validate() asserts round(dose_g * ratio) === sum(pours.ml).
  // Rounding to 2 decimal places guarantees |dose_g * ratio - poursTotal| <= 0.09 < 0.5 for dose_g <= 18.
  const ratio = Math.round((poursTotal / dose_g) * 100) / 100;

  let iceG: number | undefined;
  if (kind === "flash-brew") {
    const machineTotal = poursTotal + effectiveBypass;
    const minIce = Math.max(40, 12 * dose_g - machineTotal);
    const maxIce = Math.min(180, 20 * dose_g - machineTotal);
    const rawIce = asFiniteNumber(content.ice_g);
    const desiredIce =
      rawIce != null && rawIce > 0
        ? Math.round(rawIce)
        : Math.round(dose_g * 5.5);
    iceG = Math.min(maxIce, Math.max(minIce, desiredIce));
  }

  const water_ml =
    kind === "flash-brew"
      ? poursTotal + effectiveBypass + (iceG ?? 0)
      : poursTotal + effectiveBypass;

  const result: CoffeeRecipeContent = {
    name,
    kind,
    dripper: "Omni",
    dose_g,
    grind,
    ratio,
    water_ml,
    hot_water_ml: poursTotal,
    pours,
  };

  if (effectiveBypass > 0) {
    result.bypass_ml = effectiveBypass;
    result.bypass_temp_c = normalizeExecTemp(content.bypass_temp_c, "RT");
  }
  if (kind === "flash-brew" && iceG != null) {
    result.ice_g = iceG;
  }
  if (typeof content.time === "string" && content.time.trim()) {
    result.time = content.time.trim().slice(0, 40);
  }
  if (typeof content.note === "string") {
    result.note = content.note.slice(0, 500);
  }

  return result;
}

/** Find a bean whose normalized wire xpod_xid matches the given XID. */
export function findBeanByXpodXid(
  beans: BeanRecord[],
  xid: string | null | undefined,
): BeanRecord | null {
  const target = normalizeWireXpodXid(xid);
  if (!target) return null;
  for (const bean of beans) {
    const candidate = normalizeWireXpodXid(
      bean.xpod_xid ?? (bean.metadata ? bean.metadata.xpod_xid : null),
    );
    if (candidate === target) return bean;
  }
  return null;
}

/**
 * Tiny adapter mapping a passive LiveBridgeEvent onto the BridgeEvent shape
 * consumed by brewTelemetry.ts appendBridgeTelemetrySamples.
 */
export function liveEventToBridgeEvent(ev: LiveBridgeEvent): BridgeEvent {
  const payload: Record<string, unknown> = {};
  if (ev.state != null) payload.state = ev.state;
  if (ev.dispensed_water_ml != null) {
    payload.dispensed_water_ml = ev.dispensed_water_ml;
  }
  if (ev.cup_weight_g != null) payload.cup_weight_g = ev.cup_weight_g;
  if (ev.scale_g != null) payload.scale_g = ev.scale_g;
  if (ev.report != null) payload.report = ev.report;
  if (ev.report_values != null) payload.report_values = ev.report_values;
  if (ev.xpod_xid != null) payload.xpod_xid = ev.xpod_xid;
  return {
    seq: ev.seq,
    created_at: ev.time ?? undefined,
    state_name:
      typeof ev.state_name === "string"
        ? ev.state_name
        : typeof ev.state === "string"
          ? ev.state
          : undefined,
    command_code:
      typeof ev.command_code === "number" ? ev.command_code : undefined,
    payload,
  };
}

export type AutoSettleCandidate = {
  xid: string;
  dedupeKey: string;
};

export type PassiveNfcState = {
  activeXid: string | null;
  detectSeq: number | null;
  dedupeKey: string | null;
  sawStarting: boolean;
  sawActive: boolean;
  completed: boolean;
  isHistorical: boolean;
  autoSettleCandidate: AutoSettleCandidate | null;
};

/** Fresh empty state for instance change / gap / disconnect / workflow takeover. */
export function resetPassiveNfcState(): PassiveNfcState {
  return {
    activeXid: null,
    detectSeq: null,
    dedupeKey: null,
    sawStarting: false,
    sawActive: false,
    completed: false,
    isHistorical: false,
    autoSettleCandidate: null,
  };
}

function readEventXpodXid(ev: LiveBridgeEvent): string | null {
  const rv = asRecord(ev.report_values);
  const isXpodReport =
    ev.command_code === XPOD_DETECTED_COMMAND ||
    ev.report === "xpod_detected" ||
    ev.xpod_xid != null ||
    (rv != null &&
      (rv.xpod_xid != null || rv.xid != null || rv.pods_xid != null));
  if (!isXpodReport) return null;
  const raw = ev.xpod_xid ?? rv?.xpod_xid ?? rv?.xid ?? rv?.pods_xid;
  return normalizeWireXpodXid(raw);
}

function readEventStateName(ev: LiveBridgeEvent): string {
  if (typeof ev.state === "string") return ev.state.trim().toLowerCase();
  if (typeof ev.state_name === "string") return ev.state_name.trim().toLowerCase();
  return "";
}

/**
 * Pure reducer for passive bridge live events (rules B3, B4, S3).
 *
 * - Bootstrap replays populate state with isHistorical=true for display /
 *   manual-deduct only and NEVER emit autoSettleCandidate.
 * - Live incremental polls:
 *   - Repeat same XID before sawActive preserves detectSeq & dedupeKey.
 *   - New XID before sawActive replaces activeXid, detectSeq & dedupeKey.
 *   - Any 40501 during sawActive && !completed is ignored.
 *   - sawActive becomes true ONLY on state==="brewing" or dispensed_water_ml > 0.
 *   - Terminal (ready | complete | idle-after-sawActive) emits autoSettleCandidate
 *     at most once when sawActive && !completed && !isHistorical.
 */
export function reducePassiveBridgeNfc(
  state: PassiveNfcState,
  events: LiveBridgeEvent[],
  ctx: { instanceId: string; isBootstrap: boolean },
): PassiveNfcState {
  let next: PassiveNfcState = {
    ...state,
    autoSettleCandidate: null,
  };
  if (!events.length) return next;

  const ordered = [...events].sort((a, b) => Number(a.seq) - Number(b.seq));
  const instanceId = ctx.instanceId || "default";

  for (const ev of ordered) {
    const detectedXid = readEventXpodXid(ev);
    if (detectedXid != null) {
      if (!next.activeXid || next.completed) {
        const detectSeq = Number(ev.seq);
        next = {
          activeXid: detectedXid,
          detectSeq,
          dedupeKey: `nfc-xpod:${instanceId}:${detectedXid}:${detectSeq}`,
          sawStarting: false,
          sawActive: false,
          completed: false,
          isHistorical: ctx.isBootstrap,
          autoSettleCandidate: next.autoSettleCandidate,
        };
      } else if (!next.sawActive && next.activeXid !== detectedXid) {
        const detectSeq = Number(ev.seq);
        next = {
          activeXid: detectedXid,
          detectSeq,
          dedupeKey: `nfc-xpod:${instanceId}:${detectedXid}:${detectSeq}`,
          sawStarting: false,
          sawActive: false,
          completed: false,
          isHistorical: ctx.isBootstrap,
          autoSettleCandidate: next.autoSettleCandidate,
        };
      }
      // Same XID before sawActive keeps detectSeq & dedupeKey.
      // Any 40501 while sawActive && !completed is ignored.
      continue;
    }

    if (!next.activeXid || next.completed) {
      continue;
    }

    const stateName = readEventStateName(ev);
    const waterMl = asFiniteNumber(ev.dispensed_water_ml);
    const isActive = stateName === "brewing" || (waterMl != null && waterMl > 0);
    if (isActive) {
      next.sawActive = true;
    } else if (!next.sawActive && stateName === "starting") {
      next.sawStarting = true;
    } else if (next.sawStarting && !next.sawActive && stateName === "idle") {
      next = resetPassiveNfcState();
      continue;
    }

    const isTerminal =
      stateName === "ready" ||
      stateName === "complete" ||
      (next.sawActive && stateName === "idle");

    if (isTerminal && next.sawActive && !next.completed) {
      next.completed = true;
      if (ctx.isBootstrap) {
        next.isHistorical = true;
      } else if (!next.isHistorical && next.dedupeKey != null) {
        next.autoSettleCandidate = {
          xid: next.activeXid,
          dedupeKey: next.dedupeKey,
        };
      }
    }
  }

  return next;
}
