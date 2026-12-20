/**
 * Drives shipped shouldEnterTerminalPhase + parseNotification (real entry points).
 * Run: node --experimental-strip-types --test src/ble/session.terminal.test.ts
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { shouldEnterTerminalPhase, WebBleSession } from "./session.ts";
import { crc16Kermit } from "./framing.ts";
import { parseNotification, XPOD_DETECTED_COMMAND } from "./telemetry.ts";

const IDLE = "580207571f0d000000c101d848";
const READY = "580207571f0d000000c124773e";
const COMPLETE = "580207571f0d000000c141dc0a";
const ARMED = "580207571f0d000000c11f27b1";

describe("shouldEnterTerminalPhase (shipped session rule)", () => {
  it("does not terminal on idle while only connected", () => {
    const state = parseNotification(IDLE)!.state!;
    assert.equal(shouldEnterTerminalPhase("connected", state), false);
    assert.equal(shouldEnterTerminalPhase("idle", state), false);
    assert.equal(shouldEnterTerminalPhase("connecting", state), false);
  });

  it("terminals on idle after active brew phases", () => {
    const state = parseNotification(IDLE)!.state!;
    assert.equal(shouldEnterTerminalPhase("loading", state), true);
    assert.equal(shouldEnterTerminalPhase("armed", state), true);
    assert.equal(shouldEnterTerminalPhase("starting", state), true);
    assert.equal(shouldEnterTerminalPhase("brewing", state), true);
  });

  it("terminals on ready/complete only during active brew phases", () => {
    const ready = parseNotification(READY)!.state!;
    const complete = parseNotification(COMPLETE)!.state!;
    assert.equal(shouldEnterTerminalPhase("brewing", ready), true);
    assert.equal(shouldEnterTerminalPhase("starting", complete), true);
    assert.equal(shouldEnterTerminalPhase("connected", ready), false);
    assert.equal(shouldEnterTerminalPhase("connected", complete), false);
  });

  it("armed state itself is not terminal", () => {
    const state = parseNotification(ARMED)!.state!;
    assert.equal(shouldEnterTerminalPhase("loading", state), false);
    assert.equal(shouldEnterTerminalPhase("connected", state), false);
  });
});

describe("WebBleSession cancel intent classification", () => {
  it("cancelRequested overrides racing 0x01 idle notification to cancelled and preserves bean metadata", async () => {
    const session = new WebBleSession();
    const internal = session as unknown as {
      phase: string;
      brewActed: boolean;
      requireWrite: () => Promise<void>;
      applyEvent: (ev: NonNullable<ReturnType<typeof parseNotification>>) => void;
    };
    internal.requireWrite = async () => {
      // Simulate racing 0x01 notification arriving before cancelBrew finishes awaiting idle.
      internal.applyEvent(parseNotification(IDLE)!);
    };

    session.beginBrewJournal({
      recipe_name: "Kenya SL28",
      recipe_revision_id: "rev_1",
      workflow_id: "webble_cancel_1",
      bean_id: "bean_kenya",
      dose_g: 15,
      kind: "hot",
    });
    internal.phase = "brewing";
    internal.brewActed = true;

    await session.cancelBrew();
    const last = session.snapshot().lastCompletedBrew;
    assert.ok(last);
    assert.equal(last.outcome, "cancelled");
    assert.equal(last.workflowId, "webble_cancel_1");
    assert.equal(last.beanId, "bean_kenya");
    assert.equal(last.doseG, 15);
  });

  it("refuses loadCoffee during active brewing/starting without overwriting brewMeta", async () => {
    const session = new WebBleSession();
    const internal = session as unknown as {
      phase: string;
      brewActed: boolean;
      handles: object | null;
      applyEvent: (ev: NonNullable<ReturnType<typeof parseNotification>>) => void;
    };
    internal.handles = { device: { id: "dev_1", name: "xBloom Studio" } };
    session.beginBrewJournal({
      recipe_name: "Original Kenya",
      recipe_revision_id: "rev_orig",
      workflow_id: "webble_orig",
      bean_id: "bean_orig",
      dose_g: 15,
      kind: "hot",
    });

    for (const activePhase of ["starting", "brewing"] as const) {
      internal.phase = activePhase;
      await assert.rejects(
        () =>
          session.loadCoffee(
            {
              name: "Intruder Peru",
              kind: "hot",
              dose_g: 18,
              grind: 52,
              ratio: 16,
              water_ml: 288,
              pours: [
                {
                  ml: 60,
                  temp_c: 93,
                  pattern: "spiral",
                  pause_s: 30,
                  rpm: 100,
                  flow_ml_s: 3.2,
                },
                {
                  ml: 228,
                  temp_c: 92,
                  pattern: "spiral",
                  pause_s: 0,
                  rpm: 100,
                  flow_ml_s: 3.2,
                },
              ],
            },
            {
              journal: {
                recipe_name: "Intruder Peru",
                workflow_id: "webble_intruder",
                bean_id: "bean_intruder",
                dose_g: 18,
              },
            },
          ),
        /active/i,
      );
      assert.equal(session.snapshot().recipeName, "Original Kenya");
    }

    internal.brewActed = true;
    internal.applyEvent(parseNotification(COMPLETE)!);
    const done = session.snapshot().lastCompletedBrew;
    assert.ok(done);
    assert.equal(done.outcome, "completed");
    assert.equal(done.workflowId, "webble_orig");
    assert.equal(done.beanId, "bean_orig");
    assert.equal(done.doseG, 15);
  });
});

describe("WebBleSession passive xPod 40501 lifecycle", () => {
  function build40501(xidAscii: string): NonNullable<ReturnType<typeof parseNotification>> {
    const payload = new Uint8Array(6);
    for (let i = 0; i < 6; i++) {
      payload[i] = i < xidAscii.length ? xidAscii.charCodeAt(i) : 0;
    }
    const total = 9 + 1 + payload.length + 2;
    const frame = new Uint8Array(total);
    frame[0] = 0x58;
    frame[1] = 0x02;
    frame[2] = 0x07;
    frame[3] = XPOD_DETECTED_COMMAND & 0xff;
    frame[4] = (XPOD_DETECTED_COMMAND >> 8) & 0xff;
    frame[5] = total & 0xff;
    frame[6] = (total >> 8) & 0xff;
    frame[7] = (total >> 16) & 0xff;
    frame[8] = (total >> 24) & 0xff;
    frame[9] = 0xc1;
    frame.set(payload, 10);
    const crc = crc16Kermit(frame.subarray(0, total - 2));
    frame[total - 2] = crc & 0xff;
    frame[total - 1] = (crc >> 8) & 0xff;
    return parseNotification(frame)!;
  }

  const BREWING = "580207571f0d000000c110d049";
  const STARTING = "580207571f0d000000c122415b";
  const WATER = "5802074b9e10000000c100504347abeb";

  it("tracks passive xPod even when loaded=true (ownership is brewMeta, not loaded)", () => {
    const session = new WebBleSession();
    const internal = session as unknown as {
      loaded: boolean;
      applyEvent: (ev: NonNullable<ReturnType<typeof parseNotification>>) => void;
    };
    internal.loaded = true;

    internal.applyEvent(build40501("ab12"));
    const first = session.snapshot().passiveXpod;
    assert.ok(first);
    assert.equal(first.xid, "AB12");
    assert.equal(first.sawActive, false);
    assert.equal(first.completed, false);
    assert.ok(first.dedupeKey.startsWith("nfc-xpod:ble:AB12:"));

    // Same XID before sawActive preserves dedupeKey.
    internal.applyEvent(build40501("AB12"));
    assert.equal(session.snapshot().passiveXpod?.dedupeKey, first.dedupeKey);

    // Different XID before sawActive replaces session.
    internal.applyEvent(build40501("cd34"));
    const replaced = session.snapshot().passiveXpod;
    assert.ok(replaced);
    assert.equal(replaced.xid, "CD34");

    // Re-tap during sawActive is ignored so settlement identity stays stable.
    internal.applyEvent(parseNotification(BREWING)!);
    internal.applyEvent(build40501("ef56"));
    const mid = session.snapshot().passiveXpod;
    assert.ok(mid);
    assert.equal(mid.xid, "CD34");
    assert.equal(mid.sawActive, true);
    assert.equal(mid.dedupeKey, replaced.dedupeKey);

    // Terminal ready marks completed once; subsequent complete keeps completedAt.
    internal.applyEvent(parseNotification(READY)!);
    const done = session.snapshot().passiveXpod;
    assert.ok(done);
    assert.equal(done.completed, true);
    assert.ok(done.completedAt != null);

    const firstCompletedAt = done.completedAt;
    internal.applyEvent(parseNotification(COMPLETE)!);
    assert.equal(session.snapshot().passiveXpod?.completedAt, firstCompletedAt);

    session.clearPassiveXpod();
    assert.equal(session.snapshot().passiveXpod, null);
  });

  it("starting -> idle clears passive xPod so a later FreeSolo water pour cannot complete it", () => {
    const session = new WebBleSession();
    const internal = session as unknown as {
      applyEvent: (ev: NonNullable<ReturnType<typeof parseNotification>>) => void;
    };
    internal.applyEvent(build40501("pod9"));
    internal.applyEvent(parseNotification(STARTING)!);
    internal.applyEvent(parseNotification(IDLE)!);
    assert.equal(session.snapshot().passiveXpod, null);

    // Subsequent FreeSolo water pour -> idle must NOT recreate or settle the cancelled pod.
    internal.applyEvent(parseNotification(WATER)!);
    internal.applyEvent(parseNotification(IDLE)!);
    assert.equal(session.snapshot().passiveXpod, null);
  });

  it("markPassiveXpodSettled persists settled=true on matching dedupeKey", () => {
    const session = new WebBleSession();
    const internal = session as unknown as {
      applyEvent: (ev: NonNullable<ReturnType<typeof parseNotification>>) => void;
    };
    internal.applyEvent(build40501("ab12"));
    internal.applyEvent(parseNotification(BREWING)!);
    internal.applyEvent(parseNotification(READY)!);
    const px = session.snapshot().passiveXpod;
    assert.ok(px);
    assert.equal(px.completed, true);
    assert.equal(px.settled, false);

    // Mismatched key does nothing.
    session.markPassiveXpodSettled("nfc-xpod:ble:WRONG:0");
    assert.equal(session.snapshot().passiveXpod?.settled, false);

    // Matching key marks settled persistently.
    session.markPassiveXpodSettled(px.dedupeKey);
    assert.equal(session.snapshot().passiveXpod?.settled, true);
  });

  it("failed loadCoffee and disconnect clear stale brewMeta so passive 40501 tracks normally", async () => {
    const session = new WebBleSession();
    const internal = session as unknown as {
      phase: string;
      handles: object | null;
      requireWrite: () => Promise<void>;
      cleanupHandles: (disconnect: boolean) => void;
      applyEvent: (ev: NonNullable<ReturnType<typeof parseNotification>>) => void;
    };
    const validCoffee = {
      name: "Test Ethiopia",
      kind: "hot" as const,
      dripper: "Omni" as const,
      dose_g: 15,
      grind: 52,
      ratio: 16,
      water_ml: 240,
      pours: [
        { ml: 60, temp_c: 93, pattern: "spiral" as const, pause_s: 30, rpm: 100, flow_ml_s: 3.0 },
        { ml: 180, temp_c: 92, pattern: "spiral" as const, pause_s: 0, rpm: 100, flow_ml_s: 3.0 },
      ],
    };

    // 1) Write failure during loadCoffee clears brewMeta.
    internal.handles = { device: { id: "dev_1", name: "xBloom Studio" } };
    internal.phase = "connected";
    internal.requireWrite = async () => {
      throw new Error("write boom");
    };
    await assert.rejects(
      () =>
        session.loadCoffee(validCoffee, {
          journal: { recipe_name: "Failed Write", workflow_id: "wf_fail" },
        }),
      /write boom/,
    );
    assert.equal(session.snapshot().recipeName, null);
    assert.equal(session.snapshot().loaded, false);

    // Passive 40501 must now track normally.
    internal.applyEvent(build40501("pod1"));
    assert.equal(session.snapshot().passiveXpod?.xid, "POD1");

    // 2) Validation/xPod error before frames leaves existing state clean.
    session.clearPassiveXpod();
    internal.phase = "connected";
    await assert.rejects(
      () =>
        session.loadCoffee(
          { ...validCoffee, dripper: "xPod" },
          { journal: { recipe_name: "Bad xPod", workflow_id: "wf_xpod" } },
        ),
    );
    assert.equal(session.snapshot().recipeName, null);
    internal.applyEvent(build40501("pod2"));
    assert.equal(session.snapshot().passiveXpod?.xid, "POD2");

    // 3) Unexpected disconnect (cleanupHandles) clears stale brewMeta.
    session.clearPassiveXpod();
    session.beginBrewJournal({ recipe_name: "Stale Brew", workflow_id: "wf_stale" });
    internal.cleanupHandles(false);
    assert.equal(session.snapshot().recipeName, null);
    internal.applyEvent(build40501("pod3"));
    assert.equal(session.snapshot().passiveXpod?.xid, "POD3");
  });

  it("dispensedWaterMl > 0 sets sawActive and idle afterward completes passive xPod", () => {
    const session = new WebBleSession();
    const internal = session as unknown as {
      applyEvent: (ev: NonNullable<ReturnType<typeof parseNotification>>) => void;
    };
    internal.applyEvent(build40501("wtr1"));
    internal.applyEvent(parseNotification(WATER)!);
    assert.equal(session.snapshot().passiveXpod?.sawActive, true);
    internal.applyEvent(parseNotification(IDLE)!);
    assert.equal(session.snapshot().passiveXpod?.completed, true);
  });

  it("ignores passive 40501 while Web BLE owns a brew via brewMeta", () => {
    const session = new WebBleSession();
    const internal = session as unknown as {
      applyEvent: (ev: NonNullable<ReturnType<typeof parseNotification>>) => void;
    };
    session.beginBrewJournal({
      recipe_name: "Web BLE Kenya",
      workflow_id: "wf_1",
      kind: "hot",
    });
    internal.applyEvent(build40501("ab12"));
    assert.equal(session.snapshot().passiveXpod, null);
  });
});
