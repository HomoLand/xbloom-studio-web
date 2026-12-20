/**
 * Drives shipped shouldEnterTerminalPhase + parseNotification (real entry points).
 * Run: node --experimental-strip-types --test src/ble/session.terminal.test.ts
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { shouldEnterTerminalPhase, WebBleSession } from "./session.ts";
import { parseNotification } from "./telemetry.ts";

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
