import type { BridgeEvent } from "../api.ts";

export type TelemetrySample = {
  t: number; // epoch ms (or ms since brew start)
  cupWeightG: number | null;
  dispensedWaterMl: number | null;
};

export type DrawdownVerdict = "smooth" | "slow_clog" | "fast" | "insufficient";

export type BrewTelemetryAnalysis = {
  wetBrewS: number | null; // first water (>0.5ml) to last cup rise (or now when live)
  drawdownTailS: number | null; // last water rise (>0.5ml) to last cup rise (>0.3g)
  liveFlowGps: number | null; // rolling ~5s cup weight slope (g/s)
  maxWaterMl: number | null;
  maxCupG: number | null;
  retentionRatio: number | null; // (maxWaterMl - maxCupG) / doseG when doseG > 0
  verdict: DrawdownVerdict;
};

const MAX_DOWNSAMPLED_POINTS = 360;
const BUCKET_MS = 1000;

export type TelemetryCarry = {
  lastWater: number | null;
  lastCup: number | null;
  lastSeq: number | null;
};

export function initialTelemetryCarry(): TelemetryCarry {
  return { lastWater: null, lastCup: null, lastSeq: null };
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function readNum(
  obj: Record<string, unknown> | null | undefined,
  keys: readonly string[],
): number | null {
  if (!obj) return null;
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === "number" && Number.isFinite(val)) return val;
    if (typeof val === "string" && val.trim() !== "") {
      const parsed = Number(val);
      if (Number.isFinite(parsed)) return parsed;
    }
  }
  return null;
}

function parseEventTimeMs(createdAt: unknown): number | null {
  if (typeof createdAt === "number" && Number.isFinite(createdAt)) {
    // Handle Unix epoch seconds vs milliseconds.
    return createdAt > 1e11 ? createdAt : createdAt * 1000;
  }
  if (typeof createdAt === "string" && createdAt.trim() !== "") {
    const parsed = Date.parse(createdAt);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function capSamplesPreservingEnds(samples: TelemetrySample[]): TelemetrySample[] {
  if (samples.length <= MAX_DOWNSAMPLED_POINTS) {
    return samples;
  }
  const result: TelemetrySample[] = [samples[0]!];
  const innerTarget = MAX_DOWNSAMPLED_POINTS - 2;
  const span = samples.length - 2;
  for (let i = 0; i < innerTarget; i += 1) {
    const idx = 1 + Math.floor((i * span) / innerTarget);
    result.push(samples[idx]!);
  }
  result.push(samples[samples.length - 1]!);
  return result;
}

export function appendBridgeTelemetrySamples(
  prev: TelemetrySample[],
  incomingEvents: BridgeEvent[],
  carry: TelemetryCarry,
): { samples: TelemetrySample[]; carry: TelemetryCarry } {
  if (!incomingEvents.length) {
    return { samples: prev, carry };
  }

  const ordered = [...incomingEvents].sort(
    (a, b) => Number(a.seq) - Number(b.seq),
  );
  let lastWater = carry.lastWater;
  let lastCup = carry.lastCup;
  let lastSeq = carry.lastSeq;
  const next: TelemetrySample[] = prev.slice();
  let lastBucket =
    next.length > 0 ? Math.floor(next[next.length - 1]!.t / BUCKET_MS) : null;
  let changed = false;

  for (const ev of ordered) {
    const seq = Number(ev.seq);
    if (Number.isFinite(seq)) {
      if (lastSeq != null && seq <= lastSeq) continue;
      lastSeq = seq;
    }

    const payload =
      ev.payload && typeof ev.payload === "object" && !Array.isArray(ev.payload)
        ? (ev.payload as Record<string, unknown>)
        : null;
    if (!payload) continue;

    const nested =
      payload.telemetry &&
      typeof payload.telemetry === "object" &&
      !Array.isArray(payload.telemetry)
        ? (payload.telemetry as Record<string, unknown>)
        : payload;

    const water = readNum(nested, [
      "dispensed_water_ml",
      "water_ml",
      "dispensed_water_peak_ml",
    ]);
    const cup = readNum(nested, ["cup_weight_g", "scale_g", "cup_delta_g"]);

    if (water == null && cup == null) continue;
    const t = parseEventTimeMs(ev.created_at);
    if (t == null) continue;

    if (water != null) lastWater = water;
    if (cup != null) lastCup = cup;

    const sample: TelemetrySample = {
      t,
      dispensedWaterMl: lastWater,
      cupWeightG: lastCup,
    };

    const bucket = Math.floor(t / BUCKET_MS);
    if (next.length === 0) {
      next.push(sample);
      lastBucket = bucket;
      changed = true;
    } else if (lastBucket != null && bucket > lastBucket) {
      next.push(sample);
      lastBucket = bucket;
      changed = true;
    } else if (next.length > 1) {
      next[next.length - 1] = sample;
      changed = true;
    } else {
      // Preserve sample[0] when a second sample shares the first bucket.
      next.push(sample);
      lastBucket = bucket;
      changed = true;
    }
  }

  return {
    samples: changed ? capSamplesPreservingEnds(next) : prev,
    carry: { lastWater, lastCup, lastSeq },
  };
}

export function extractBridgeTelemetrySamples(
  events: BridgeEvent[],
): TelemetrySample[] {
  if (!events.length) return [];
  return appendBridgeTelemetrySamples([], events, initialTelemetryCarry())
    .samples;
}

function computeLiveFlowGps(samples: TelemetrySample[]): number | null {
  const withCup = samples.filter(
    (s): s is TelemetrySample & { cupWeightG: number } =>
      s.cupWeightG != null && Number.isFinite(s.cupWeightG),
  );
  if (withCup.length < 2) return null;
  const latest = withCup[withCup.length - 1]!;

  // Prefer a reference point closest to 5s ago within a 3–8s window (accept 2–10s).
  let ref: (TelemetrySample & { cupWeightG: number }) | null = null;
  let bestDist = Infinity;
  for (let i = withCup.length - 2; i >= 0; i -= 1) {
    const cand = withCup[i]!;
    const dt = latest.t - cand.t;
    if (dt < 2000) continue;
    if (dt > 10000) {
      if (ref == null) ref = cand;
      break;
    }
    const dist = Math.abs(dt - 5000);
    if (dist < bestDist) {
      bestDist = dist;
      ref = cand;
    }
  }
  if (!ref) return null;
  const dtS = (latest.t - ref.t) / 1000;
  if (dtS <= 0 || dtS > 12) return null;
  const slope = (latest.cupWeightG - ref.cupWeightG) / dtS;
  return round2(Math.max(0, slope));
}

function computePostPour15sSlope(
  samples: TelemetrySample[],
  lastWaterRiseT: number,
): number | null {
  const afterWater = samples.filter(
    (s): s is TelemetrySample & { cupWeightG: number } =>
      s.t >= lastWaterRiseT - 1000 &&
      s.cupWeightG != null &&
      Number.isFinite(s.cupWeightG),
  );
  if (afterWater.length < 2) return null;

  let start = afterWater[0]!;
  for (const s of afterWater) {
    if (s.t >= lastWaterRiseT) {
      start = s;
      break;
    }
  }

  const targetT = lastWaterRiseT + 15_000;
  let end: (TelemetrySample & { cupWeightG: number }) | null = null;
  for (const s of afterWater) {
    if (s.t <= start.t) continue;
    if (s.t <= targetT) {
      end = s;
    } else {
      if (!end || targetT - end.t > s.t - targetT) {
        end = s;
      }
      break;
    }
  }
  if (!end) return null;
  const dtS = (end.t - start.t) / 1000;
  if (dtS < 8) return null;
  return (end.cupWeightG - start.cupWeightG) / dtS;
}

export function analyzeBrewTelemetry(
  samples: TelemetrySample[],
  opts?: { doseG?: number | null; isLive?: boolean },
): BrewTelemetryAnalysis {
  const isLive = Boolean(opts?.isLive);
  const doseG =
    opts?.doseG != null && Number.isFinite(opts.doseG) && opts.doseG > 0
      ? opts.doseG
      : null;

  if (!samples.length) {
    return {
      wetBrewS: null,
      drawdownTailS: null,
      liveFlowGps: null,
      maxWaterMl: null,
      maxCupG: null,
      retentionRatio: null,
      verdict: "insufficient",
    };
  }

  let firstWaterT: number | null = null;
  let lastWaterRiseT: number | null = null;
  let lastCupRiseT: number | null = null;
  let maxWaterMl: number | null = null;
  let maxCupG: number | null = null;

  for (const s of samples) {
    if (s.dispensedWaterMl != null && Number.isFinite(s.dispensedWaterMl)) {
      const w = s.dispensedWaterMl;
      if (firstWaterT == null && w > 0.5) {
        firstWaterT = s.t;
      }
      if (maxWaterMl == null) {
        if (w > 0.5) lastWaterRiseT = s.t;
        maxWaterMl = w;
      } else if (w > maxWaterMl) {
        if (w - maxWaterMl > 0.5) {
          lastWaterRiseT = s.t;
        }
        maxWaterMl = w;
      }
    }

    if (s.cupWeightG != null && Number.isFinite(s.cupWeightG)) {
      const c = s.cupWeightG;
      if (maxCupG == null) {
        maxCupG = c;
      } else if (c > maxCupG) {
        if (firstWaterT != null && c - maxCupG > 0.3) {
          lastCupRiseT = s.t;
        }
        maxCupG = c;
      }
    }
  }

  const lastSampleT = samples[samples.length - 1]!.t;
  const wetBrewS =
    firstWaterT != null
      ? Math.max(
          0,
          Math.round(
            ((isLive ? lastSampleT : (lastCupRiseT ?? lastSampleT)) -
              firstWaterT) /
              1000,
          ),
        )
      : null;

  const waterStoppedFor3s =
    lastWaterRiseT != null && lastSampleT - lastWaterRiseT > 3000;
  const drawdownTailS =
    (!isLive || waterStoppedFor3s) &&
    lastWaterRiseT != null &&
    lastCupRiseT != null
      ? Math.max(0, Math.round((lastCupRiseT - lastWaterRiseT) / 1000))
      : null;

  const liveFlowGps = computeLiveFlowGps(samples);

  const retentionRatio =
    doseG != null &&
    maxWaterMl != null &&
    maxCupG != null &&
    maxWaterMl >= maxCupG
      ? round2((maxWaterMl - maxCupG) / doseG)
      : null;

  let verdict: DrawdownVerdict = "insufficient";
  if (
    !isLive &&
    maxWaterMl != null &&
    maxWaterMl >= 60 &&
    drawdownTailS != null &&
    wetBrewS != null
  ) {
    const postPourSlope =
      lastWaterRiseT != null
        ? computePostPour15sSlope(samples, lastWaterRiseT)
        : null;
    if (
      drawdownTailS > 70 ||
      (drawdownTailS > 55 && postPourSlope != null && postPourSlope < 0.35)
    ) {
      verdict = "slow_clog";
    } else if (drawdownTailS < 20 && wetBrewS < 115) {
      verdict = "fast";
    } else {
      verdict = "smooth";
    }
  }

  return {
    wetBrewS,
    drawdownTailS,
    liveFlowGps,
    maxWaterMl: maxWaterMl != null ? round2(maxWaterMl) : null,
    maxCupG: maxCupG != null ? round2(maxCupG) : null,
    retentionRatio,
    verdict,
  };
}
