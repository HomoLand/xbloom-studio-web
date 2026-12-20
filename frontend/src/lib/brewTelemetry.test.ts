import assert from "node:assert/strict";
import { test } from "node:test";
import type { BridgeEvent } from "../api.ts";
import {
  analyzeBrewTelemetry,
  appendBridgeTelemetrySamples,
  extractBridgeTelemetrySamples,
  initialTelemetryCarry,
  type TelemetrySample,
} from "./brewTelemetry.ts";

function buildCurve(opts: {
  totalWater: number;
  maxCup: number;
  pourEndS: number;
  endS: number;
  slowAfterPour?: boolean;
}): TelemetrySample[] {
  const baseT = Date.parse("2026-12-20T08:00:00Z");
  const samples: TelemetrySample[] = [
    { t: baseT, dispensedWaterMl: 0, cupWeightG: 0 },
  ];
  // First water at t = 1s
  for (let s = 1; s <= opts.endS; s += 2) {
    const waterProgress = Math.min(1, s / Math.max(1, opts.pourEndS));
    const water = waterProgress * opts.totalWater;

    let cup: number;
    if (opts.slowAfterPour && s > opts.pourEndS) {
      const tailDur = opts.endS - opts.pourEndS;
      const tailFrac = Math.min(1, (s - opts.pourEndS) / Math.max(1, tailDur));
      const baseCup = opts.maxCup * 0.92;
      cup = baseCup + (opts.maxCup - baseCup) * tailFrac;
    } else {
      const cupFrac = Math.min(1, s / Math.max(1, opts.endS));
      cup = opts.maxCup * (opts.slowAfterPour ? cupFrac * 0.92 : cupFrac);
    }

    samples.push({
      t: baseT + s * 1000,
      dispensedWaterMl: Math.round(water * 10) / 10,
      cupWeightG: Math.round(cup * 10) / 10,
    });
  }
  return samples;
}

test("extractBridgeTelemetrySamples sorts by seq, carries forward sparse frames, supports alternate keys, and downsamples", () => {
  const baseMs = Date.parse("2026-12-20T08:00:00Z");
  const events: BridgeEvent[] = [
    {
      seq: 3,
      created_at: new Date(baseMs + 2000).toISOString(),
      payload: { scale_g: 12.5 },
    },
    {
      seq: 1,
      created_at: new Date(baseMs).toISOString(),
      payload: { telemetry: { dispensed_water_ml: 20, cup_weight_g: 0 } },
    },
    {
      seq: 2,
      created_at: new Date(baseMs + 1000).toISOString(),
      payload: { water_ml: 45 },
    },
    {
      seq: 4,
      created_at: new Date(baseMs + 3000).toISOString(),
      payload: { unrelated: true },
    },
  ];

  const samples = extractBridgeTelemetrySamples(events);
  assert.equal(samples.length, 3);
  assert.deepEqual(samples[0], {
    t: baseMs,
    dispensedWaterMl: 20,
    cupWeightG: 0,
  });
  assert.deepEqual(samples[1], {
    t: baseMs + 1000,
    dispensedWaterMl: 45,
    cupWeightG: 0,
  });
  assert.deepEqual(samples[2], {
    t: baseMs + 2000,
    dispensedWaterMl: 45,
    cupWeightG: 12.5,
  });

  // Downsampling cap on 2500 high-frequency events
  const dense: BridgeEvent[] = [];
  for (let i = 0; i < 2500; i += 1) {
    dense.push({
      seq: i + 1,
      created_at: new Date(baseMs + i * 100).toISOString(),
      payload: {
        telemetry: {
          dispensed_water_ml: Math.min(240, i * 0.15),
          cup_weight_g: Math.min(210, i * 0.12),
        },
      },
    });
  }
  const capped = extractBridgeTelemetrySamples(dense);
  assert.ok(capped.length <= 360, `expected <= 360, got ${capped.length}`);
  assert.equal(capped[0]?.t, baseMs);
  assert.equal(capped[capped.length - 1]?.t, baseMs + 2499 * 100);
});

test("appendBridgeTelemetrySamples preserves full 1800-event brew span across incremental batches", () => {
  const baseMs = Date.parse("2026-12-20T08:00:00Z");
  const totalEvents = 1800; // 180s at 10Hz
  const pourEndS = 100;
  const endS = 160;
  const allEvents: BridgeEvent[] = [];
  for (let i = 0; i < totalEvents; i += 1) {
    const s = i * 0.1;
    const water =
      s < 1 ? 0 : Math.min(240, ((s - 1) / Math.max(1, pourEndS - 1)) * 240);
    const cup =
      s < 1 ? 0 : Math.min(208, ((s - 1) / Math.max(1, endS - 1)) * 208);
    allEvents.push({
      seq: i + 1,
      created_at: new Date(baseMs + i * 100).toISOString(),
      payload: {
        telemetry: {
          dispensed_water_ml: Math.round(water * 10) / 10,
          cup_weight_g: Math.round(cup * 10) / 10,
        },
      },
    });
  }

  let samples: TelemetrySample[] = [];
  let carry = initialTelemetryCarry();
  for (let offset = 0; offset < allEvents.length; offset += 50) {
    const batch = allEvents.slice(offset, offset + 50);
    const next = appendBridgeTelemetrySamples(samples, batch, carry);
    samples = next.samples;
    carry = next.carry;
    // Duplicate replay of same batch must be idempotent
    const dup = appendBridgeTelemetrySamples(samples, batch, carry);
    assert.equal(dup.samples.length, samples.length);
  }

  assert.ok(samples.length > 100 && samples.length <= 360);
  assert.equal(samples[0]?.t, baseMs);
  assert.equal(samples[samples.length - 1]?.t, baseMs + 1799 * 100);

  const analysis = analyzeBrewTelemetry(samples, { doseG: 15, isLive: false });
  assert.equal(analysis.verdict, "smooth");
  assert.ok(
    analysis.wetBrewS != null && analysis.wetBrewS >= 155 && analysis.wetBrewS <= 163,
    `expected wetBrewS ~159, got ${analysis.wetBrewS}`,
  );
  assert.ok(
    analysis.drawdownTailS != null &&
      analysis.drawdownTailS >= 55 &&
      analysis.drawdownTailS <= 64,
    `expected drawdownTailS ~60, got ${analysis.drawdownTailS}`,
  );
});

test("analyzeBrewTelemetry classifies realistic curves accurately", () => {
  // 8bit realistic curve: ~159s wet brew, ~60s tail -> smooth
  const eightBit = buildCurve({
    totalWater: 240,
    maxCup: 208,
    pourEndS: 99,
    endS: 159,
  });
  const eightRes = analyzeBrewTelemetry(eightBit, { doseG: 15, isLive: false });
  assert.equal(eightRes.verdict, "smooth");
  assert.ok(eightRes.wetBrewS != null && eightRes.wetBrewS >= 155 && eightRes.wetBrewS <= 162);
  assert.ok(eightRes.drawdownTailS != null && eightRes.drawdownTailS >= 56 && eightRes.drawdownTailS <= 64);
  assert.equal(eightRes.retentionRatio, 2.13);

  // GRID realistic curve: ~132s wet brew, ~36s tail -> smooth
  const grid = buildCurve({
    totalWater: 225,
    maxCup: 195,
    pourEndS: 96,
    endS: 132,
  });
  const gridRes = analyzeBrewTelemetry(grid, { doseG: 15, isLive: false });
  assert.equal(gridRes.verdict, "smooth");
  assert.ok(gridRes.drawdownTailS != null && gridRes.drawdownTailS >= 32 && gridRes.drawdownTailS <= 40);

  // Choked curve: 210s wet brew, 85s tail -> slow_clog
  const choked = buildCurve({
    totalWater: 240,
    maxCup: 205,
    pourEndS: 125,
    endS: 210,
  });
  const chokedRes = analyzeBrewTelemetry(choked, { doseG: 15, isLive: false });
  assert.equal(chokedRes.verdict, "slow_clog");

  // Tail > 55s with flat post-pour 15s slope (< 0.35 g/s) -> slow_clog
  const sluggish = buildCurve({
    totalWater: 240,
    maxCup: 200,
    pourEndS: 100,
    endS: 162,
    slowAfterPour: true,
  });
  const sluggishRes = analyzeBrewTelemetry(sluggish, { doseG: 15, isLive: false });
  assert.equal(sluggishRes.verdict, "slow_clog");

  // Channeling fast curve: 95s wet brew, 14s tail -> fast
  const fast = buildCurve({
    totalWater: 240,
    maxCup: 212,
    pourEndS: 81,
    endS: 95,
  });
  const fastRes = analyzeBrewTelemetry(fast, { doseG: 15, isLive: false });
  assert.equal(fastRes.verdict, "fast");
});

test("analyzeBrewTelemetry returns insufficient for sparse, low-water, or live telemetry", () => {
  assert.equal(analyzeBrewTelemetry([]).verdict, "insufficient");

  const lowWater: TelemetrySample[] = [
    { t: 0, dispensedWaterMl: 0, cupWeightG: 0 },
    { t: 1000, dispensedWaterMl: 30, cupWeightG: 0 },
    { t: 25000, dispensedWaterMl: 30, cupWeightG: 10 },
  ];
  assert.equal(
    analyzeBrewTelemetry(lowWater, { isLive: false }).verdict,
    "insufficient",
  );

  const liveCurve = buildCurve({
    totalWater: 150,
    maxCup: 120,
    pourEndS: 60,
    endS: 60,
  });
  const liveRes = analyzeBrewTelemetry(liveCurve, { doseG: 15, isLive: true });
  assert.equal(liveRes.verdict, "insufficient");
  assert.ok(liveRes.liveFlowGps != null && liveRes.liveFlowGps > 0);
});
