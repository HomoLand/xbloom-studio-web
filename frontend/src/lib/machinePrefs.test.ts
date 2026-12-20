/**
 * Machine connection preferences unit tests.
 * Run: node --experimental-strip-types --test src/lib/machinePrefs.test.ts
 */

import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";

const store = new Map<string, string>();
let throwOnAccess = false;

(globalThis as { localStorage?: Storage }).localStorage = {
  getItem: (k: string) => {
    if (throwOnAccess) throw new Error("storage blocked");
    return store.get(k) ?? null;
  },
  setItem: (k: string, v: string) => {
    if (throwOnAccess) throw new Error("storage blocked");
    store.set(k, v);
  },
  removeItem: (k: string) => {
    store.delete(k);
  },
  clear: () => store.clear(),
  key: () => null,
  get length() {
    return store.size;
  },
};

const { readAutoConnectPref, writeAutoConnectPref } = await import(
  "./machinePrefs.ts"
);

describe("machinePrefs auto-connect", () => {
  beforeEach(() => {
    store.clear();
    throwOnAccess = false;
  });

  it("defaults to true when unset", () => {
    assert.equal(readAutoConnectPref(), true);
  });

  it("persists false as '0' and reads back false", () => {
    writeAutoConnectPref(false);
    assert.equal(store.get("xbloom.autoConnect.v1"), "0");
    assert.equal(readAutoConnectPref(), false);
  });

  it("persists true as '1' and reads back true", () => {
    writeAutoConnectPref(false);
    writeAutoConnectPref(true);
    assert.equal(store.get("xbloom.autoConnect.v1"), "1");
    assert.equal(readAutoConnectPref(), true);
  });

  it("treats unexpected values as true", () => {
    store.set("xbloom.autoConnect.v1", "yes");
    assert.equal(readAutoConnectPref(), true);
  });

  it("fails open to true when localStorage throws", () => {
    throwOnAccess = true;
    assert.equal(readAutoConnectPref(), true);
    assert.doesNotThrow(() => writeAutoConnectPref(false));
  });
});
