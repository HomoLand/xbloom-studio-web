/**
 * Machine connection preferences (localStorage).
 */

const AUTO_CONNECT_KEY = "xbloom.autoConnect.v1";

/**
 * Whether opening the web app should automatically connect to Studio via host Bridge.
 * Defaults to true when unset; returns false only when explicitly stored as "0".
 */
export function readAutoConnectPref(): boolean {
  if (typeof localStorage === "undefined") return true;
  try {
    return localStorage.getItem(AUTO_CONNECT_KEY) !== "0";
  } catch {
    return true;
  }
}

export function writeAutoConnectPref(enabled: boolean): void {
  if (typeof localStorage === "undefined") return;
  try {
    localStorage.setItem(AUTO_CONNECT_KEY, enabled ? "1" : "0");
  } catch {
    /* private mode */
  }
}

let bridgeAutoConnectDecided = false;
let bleAutoConnectDecided = false;

export function hasBridgeAutoConnectDecided(): boolean {
  return bridgeAutoConnectDecided;
}

export function markBridgeAutoConnectDecided(): void {
  bridgeAutoConnectDecided = true;
}

export function hasBleAutoConnectDecided(): boolean {
  return bleAutoConnectDecided;
}

export function markBleAutoConnectDecided(): void {
  bleAutoConnectDecided = true;
}

export function resetAutoConnectDecisionsForTests(): void {
  bridgeAutoConnectDecided = false;
  bleAutoConnectDecided = false;
}
