/**
 * Dashboard / Monitor (Phase C5-C8).
 *
 * - Tracks exact workflow via active_workflow_id, then summary, then local ID.
 * - Passive status/events polls only (no ensure daemon / BLE side effects).
 * - Controls mint a fresh request_id per click; never invent workflow_id.
 * - Closing/unmounting never stop/cancel/disconnect.
 * - No manual disconnect in workflow UI.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link } from "react-router-dom";
import {
  Beaker,
  ChevronDown,
  Dices,
  Pause,
  Play,
  Radio,
  RefreshCw,
  Sparkles,
  Square,
  X,
  XCircle,
} from "lucide-react";
import {
  api,
  ApiError,
  newRequestId,
  type BeanRecord,
  type BridgeEvent,
  type BridgeState,
} from "../api";
import {
  BrewConfirmDialog,
  type BrewTarget,
} from "../components/BrewConfirmDialog";
import { RecipeCard } from "../components/RecipeCard";
import {
  Alert,
  Button,
  IconButton,
  MatrixReadout,
  PageHeader,
  Panel,
  Select,
  Spinner,
  StatusPill,
} from "../components/ui";
import { beanPackCounts, formatPackNumber, isPackTrackedBean } from "../lib/beanDomain";
import {
  findBeanByXpodXid,
  liveEventToBridgeEvent,
  reducePassiveBridgeNfc,
  resetPassiveNfcState,
  xpodRecipeToCoffeeContent,
  type AutoSettleCandidate,
  type PassiveNfcState,
} from "../lib/nfcXpod";
import {
  analyzeBrewTelemetry,
  appendBridgeTelemetrySamples,
  initialTelemetryCarry,
  type BrewTelemetryAnalysis,
  type TelemetryCarry,
  type TelemetrySample,
} from "../lib/brewTelemetry";
import { classifyOperationalError } from "../lib/apiErrors";
import { useI18n } from "../i18n/I18nContext";
import {
  hasBleAutoConnectDecided,
  hasBridgeAutoConnectDecided,
  markBleAutoConnectDecided,
  markBridgeAutoConnectDecided,
  readAutoConnectPref,
} from "../lib/machinePrefs";
import {
  findLocalRecipeForRebrew,
  toLatestRevision,
  toRecipeRecord,
} from "../lib/localRecipes";
import { isStaticDeploy } from "../lib/deploy";
import { useMachine } from "../machine/MachineContext";
import {
  applyExplicitEventRearm,
  applyGapDetected,
  applyInstanceChange,
  applyResyncPageResult,
  asTrimmedString,
  bleReleaseLabel,
  buildFinalSummary,
  captureEventObservation,
  EVENTS_POLL_MS,
  findLatestTerminalEvent,
  formatEventSyncWarning,
  formatMaybeNumber,
  hasDurableTerminal,
  initialEventCursor,
  isEventObservationCurrent,
  mergeDurableEvents,
  normalizePhase,
  pickNumber,
  readRecoveryState,
  readWorkflowSummary,
  resolveControlWorkflowId,
  selectTrackedWorkflowId,
  statusPollIntervalMs,
  validControlsForPhase,
  type ControlAction,
  type EventCursorState,
} from "../lib/monitorLogic";
import { formatEpochSeconds, shortId } from "../lib/recipeDomain";
import {
  isWorkflowStorageKey,
  readStoredWorkflow,
  type StoredWorkflow,
} from "../lib/workflowStore";

type ActionBusy = ControlAction | null;
type ObserveHealth = "ok" | "stale" | "offline";

type StatusPollOpts = {
  /** Clear sticky external-busy only on explicit user refresh / successful control. */
  clearStickyBusy?: boolean;
};

type EventsPollOpts = {
  /** Explicit refresh may rearm the one-gap resync guard. */
  rearmGap?: boolean;
};

let autoConnectCooldownUntil = 0;
const AUTO_CONNECT_COOLDOWN_MS = 60_000;

export default function Dashboard() {
  const { t, tPhase, tStatus, tMachineOrPhase } = useI18n();
  const {
    driver,
    setDriver,
    webBluetooth,
    bleSnapshot,
    bleSession,
    connectBle,
    disconnectBle,
  } = useMachine();
  const webBle = driver === "web-bluetooth";
  const staticDeploy = isStaticDeploy();
  const [bridge, setBridge] = useState<BridgeState | null>(null);
  const [stored, setStored] = useState<StoredWorkflow | null>(() =>
    readStoredWorkflow(),
  );
  const [events, setEvents] = useState<BridgeEvent[]>([]);
  const [bridgeTelemetrySamples, setBridgeTelemetrySamples] = useState<
    TelemetrySample[]
  >([]);
  const [loading, setLoading] = useState(true);
  const [observeHealth, setObserveHealth] = useState<ObserveHealth>("ok");
  const [statusError, setStatusError] = useState<string | null>(null);
  const [statusGuidance, setStatusGuidance] = useState<string | null>(null);
  /** Sticky device_busy_external banner until explicit refresh/control clears it. */
  const [busyExternalBanner, setBusyExternalBanner] = useState<string | null>(
    null,
  );
  const [actionError, setActionError] = useState<string | null>(null);
  const [actionGuidance, setActionGuidance] = useState<string | null>(null);
  const [actionBusy, setActionBusy] = useState<ActionBusy>(null);
  const [staleMismatch, setStaleMismatch] = useState(false);
  const [eventSyncWarning, setEventSyncWarning] = useState<string | null>(null);
  const [brewTarget, setBrewTarget] = useState<BrewTarget | null>(null);
  /** Event observation failures are separate from status health/errors. */
  const [eventError, setEventError] = useState<string | null>(null);
  const [eventGuidance, setEventGuidance] = useState<string | null>(null);
  /**
   * UI-only acknowledgement of the active workflow when page storage is stale.
   * Storage is never rewritten; no hardware mutation on acknowledgement.
   */
  const [ackedActiveId, setAckedActiveId] = useState<string | null>(null);
  const [beans, setBeans] = useState<BeanRecord[]>([]);
  const [nfcListenBusy, setNfcListenBusy] = useState<"connect" | null>(null);
  const [autoConnectState, setAutoConnectState] = useState<
    "idle" | "connecting" | "sleeping"
  >("idle");
  const [dismissedSummaryWorkflowId, setDismissedSummaryWorkflowId] = useState<
    string | null
  >(null);
  const [passiveNfc, setPassiveNfc] = useState<PassiveNfcState>(() =>
    resetPassiveNfcState(),
  );
  // Latch autoSettleCandidate because reducePassiveBridgeNfc resets it on the next poll.
  const [pendingAutoSettle, setPendingAutoSettle] =
    useState<AutoSettleCandidate | null>(null);
  const [passiveTelemetrySamples, setPassiveTelemetrySamples] = useState<
    TelemetrySample[]
  >([]);
  const [nfcBindBeanId, setNfcBindBeanId] = useState("");
  const [nfcBindBusy, setNfcBindBusy] = useState(false);
  const [nfcRecipeExpanded, setNfcRecipeExpanded] = useState(false);
  const [nfcToast, setNfcToast] = useState<string | null>(null);
  const [nfcDeductError, setNfcDeductError] = useState<{
    dedupeKey: string;
    message: string;
    isMismatch: boolean;
  } | null>(null);

  const statusInFlight = useRef(false);
  const eventsInFlight = useRef(false);
  const liveInFlightRef = useRef(false);
  const liveCursorRef = useRef<{
    since: number;
    instanceId: string | null;
    generation: number;
    initialized: boolean;
  }>({ since: 0, instanceId: null, generation: 0, initialized: false });
  const passiveNfcRef = useRef<PassiveNfcState>(resetPassiveNfcState());
  const passiveTelemetryRef = useRef<TelemetrySample[]>([]);
  const passiveTelemetryCarryRef = useRef<TelemetryCarry>(
    initialTelemetryCarry(),
  );
  const settledDedupeKeysRef = useRef(new Set<string>());
  const settlingDedupeKeysRef = useRef(new Set<string>());
  const cursorRef = useRef<EventCursorState>(initialEventCursor());
  const bridgeRef = useRef<BridgeState | null>(null);
  const trackedRef = useRef<string | null>(null);
  /** Bumps on tracked workflow identity change and daemon instance change. */
  const eventGenerationRef = useRef(0);
  const stopPollsRef = useRef(false);
  /** Auth expired: stop polls so we do not loop 401s. */
  const authStoppedRef = useRef(false);
  /**
   * Explicit clearStickyBusy intent queued across in-flight status polls.
   * Consumed only after a successful status response.
   */
  const clearStickyBusyPendingRef = useRef(false);
  const syncedTerminalWorkflows = useRef(new Set<string>());
  const bridgeTelemetryRef = useRef<TelemetrySample[]>([]);
  const telemetryCarryRef = useRef<TelemetryCarry>(initialTelemetryCarry());

  const summary = useMemo(() => readWorkflowSummary(bridge), [bridge]);
  const recovery = useMemo(() => readRecoveryState(bridge), [bridge]);
  const storedBridgeWorkflowId =
    stored?.workflowId &&
    !stored.workflowId.startsWith("webble_") &&
    !stored.workflowId.startsWith("webble:")
      ? stored.workflowId
      : null;
  const trackedId = useMemo(
    () => selectTrackedWorkflowId(bridge, storedBridgeWorkflowId),
    [bridge, storedBridgeWorkflowId],
  );
  const phase = useMemo(
    () => normalizePhase(bridge, summary),
    [bridge, summary],
  );
  const recoveryRequired = Boolean(recovery?.required);

  // Stale page mismatch: storage stays old until user acknowledges active ID.
  const controlResolution = useMemo(
    () =>
      resolveControlWorkflowId(
        bridge,
        storedBridgeWorkflowId ?? trackedId ?? null,
        ackedActiveId,
      ),
    [bridge, storedBridgeWorkflowId, trackedId, ackedActiveId],
  );

  const terminalEvent = useMemo(
    () => findLatestTerminalEvent(events, trackedId),
    [events, trackedId],
  );
  const terminalEventProof = Boolean(terminalEvent);

  const controls = useMemo(
    () => validControlsForPhase(phase, { recoveryRequired }),
    [phase, recoveryRequired],
  );
  const durableTerminal = useMemo(
    () =>
      hasDurableTerminal(bridge, summary, {
        terminalEventProof,
      }),
    [bridge, summary, terminalEventProof],
  );
  const bridgeHasActiveWorkflow =
    Boolean(asTrimmedString(bridge?.active_workflow_id)) ||
    (Boolean(trackedId) && !durableTerminal);

  const finalSummary = useMemo(() => {
    const lastOp =
      bridge?.last_operation && typeof bridge.last_operation === "object"
        ? (bridge.last_operation as Record<string, unknown>)
        : null;
    const opWf =
      lastOp &&
      (asTrimmedString(lastOp.workflow_id) ||
        asTrimmedString(lastOp.workflowId));
    // Allow last_operation without workflow field only when no active workflow
    // (same-workflow fallback after terminal).
    const allowLastOpWithoutWorkflowField =
      !asTrimmedString(bridge?.active_workflow_id) && !opWf;
    return buildFinalSummary(events, trackedId, lastOp, {
      allowLastOpWithoutWorkflowField,
    });
  }, [bridge, events, trackedId]);

  const release = useMemo(
    () =>
      bleReleaseLabel(bridge, summary, {
        terminalEventProof,
        // Correlate last_disconnect_* with this workflow's terminal time.
        terminalFinishedAt: finalSummary.finishedAt,
      }),
    [bridge, summary, terminalEventProof, finalSummary.finishedAt],
  );

  useEffect(() => {
    bridgeRef.current = bridge;
  }, [bridge]);

  useEffect(() => {
    trackedRef.current = trackedId;
  }, [trackedId]);

  useEffect(() => {
    setStaleMismatch(controlResolution.staleMismatch);
  }, [controlResolution.staleMismatch]);

  // Cross-tab localStorage: refresh stored ID only (no hardware side effects).
  useEffect(() => {
    const onStorage = (ev: StorageEvent) => {
      if (!isWorkflowStorageKey(ev.key)) return;
      setStored(readStoredWorkflow());
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, []);

  // Unmount: stop polls only. Never cancel/stop/disconnect.
  useEffect(() => {
    stopPollsRef.current = false;
    return () => {
      stopPollsRef.current = true;
    };
  }, []);

  const applyStatusSuccess = useCallback(
    (b: BridgeState, opts?: StatusPollOpts) => {
      setBridge(b);
      setObserveHealth(b.running === false ? "offline" : "ok");
      setStatusError(null);
      setStatusGuidance(null);
      // Status success must not clear event observation errors.
      // Passive status cannot prove another BLE owner released the link.
      if (opts?.clearStickyBusy) {
        setBusyExternalBanner(null);
      }

      const inst = asTrimmedString(b.instance_id);
      const applied = applyInstanceChange(cursorRef.current, inst);
      if (applied.reset) {
        // Instance change: bump observation generation so in-flight event
        // responses for the old instance cannot overwrite the new timeline.
        eventGenerationRef.current += 1;
        cursorRef.current = applied.cursor;
        bridgeTelemetryRef.current = [];
        telemetryCarryRef.current = initialTelemetryCarry();
        setBridgeTelemetrySamples([]);
        setEvents([]);
        setEventSyncWarning(null);
      } else if (inst && !cursorRef.current.instanceId) {
        cursorRef.current = { ...cursorRef.current, instanceId: inst };
      }

      // Do not fabricate or overwrite stored workflow metadata.
      // active_workflow_id already wins selection via selectTrackedWorkflowId.
    },
    [],
  );

  const handleObserveFailure = useCallback(
    (e: unknown, surface: "status" | "events") => {
      const c = classifyOperationalError(e, {
        context: surface === "status" ? "Bridge status" : "Events",
        knownWorkflowId: trackedRef.current ?? undefined,
      });
      if (c.authExpired) {
        authStoppedRef.current = true;
        setStatusError(c.message);
        setStatusGuidance(c.action);
        setObserveHealth("offline");
        return;
      }
      if (surface === "events") {
        // Keep event failures off statusError so status success cannot clear them.
        setEventError(c.message);
        setEventGuidance(c.action);
        setObserveHealth(bridgeRef.current ? "stale" : "offline");
        return;
      }
      if (c.stickyBusy) {
        setBusyExternalBanner(c.message);
        setStatusGuidance(c.action);
      } else {
        setStatusError(c.message);
        setStatusGuidance(c.action);
      }
      // Failures show stale/offline, not endless loading.
      setObserveHealth(bridgeRef.current ? "stale" : "offline");
    },
    [],
  );

  const pollStatus = useCallback(
    async (opts?: StatusPollOpts) => {
      if (stopPollsRef.current || authStoppedRef.current) return;
      // Static Pages: no bridge HTTP — skip poll noise.
      if (isStaticDeploy()) {
        setLoading(false);
        setObserveHealth("ok");
        setBridge(null);
        return;
      }
      // Queue clear intent before the in-flight guard so it survives a busy poll.
      if (opts?.clearStickyBusy) {
        clearStickyBusyPendingRef.current = true;
      }
      if (statusInFlight.current) return;
      statusInFlight.current = true;
      try {
        const b = await api.bridge();
        if (stopPollsRef.current) return;
        // Consume queued clear only after a successful status response.
        const clearSticky = clearStickyBusyPendingRef.current;
        if (clearSticky) {
          clearStickyBusyPendingRef.current = false;
        }
        applyStatusSuccess(b, { clearStickyBusy: clearSticky });
      } catch (e) {
        if (stopPollsRef.current) return;
        // Failed response must not clear sticky busy or consume the intent.
        handleObserveFailure(e, "status");
      } finally {
        statusInFlight.current = false;
        // Do not call React setters after unmount.
        if (!stopPollsRef.current) {
          setLoading(false);
        }
      }
    },
    [applyStatusSuccess, handleObserveFailure],
  );

  const pollEvents = useCallback(
    async (opts?: EventsPollOpts) => {
      if (stopPollsRef.current || authStoppedRef.current) return;
      if (isStaticDeploy()) return;

      // Rearm/reset + generation bump before the in-flight guard so explicit
      // refresh invalidates the old response and the next poll starts from zero.
      if (opts?.rearmGap) {
        const rearmed = applyExplicitEventRearm(
          cursorRef.current,
          eventGenerationRef.current,
        );
        cursorRef.current = rearmed.cursor;
        eventGenerationRef.current = rearmed.generation;
        setEventSyncWarning(null);
      }

      if (eventsInFlight.current) return;
      const workflowId = trackedRef.current;
      if (!workflowId) return;

      // Capture observation token before the request.
      const generation = eventGenerationRef.current;
      const token = captureEventObservation(workflowId, generation);

      eventsInFlight.current = true;
      try {
        const since = cursorRef.current.since;
        const page = await api.bridgeEvents(workflowId, since);
        if (stopPollsRef.current) return;
        if (
          !isEventObservationCurrent(token, {
            workflowId: trackedRef.current,
            generation: eventGenerationRef.current,
          })
        ) {
          return;
        }

        // Guard: ignore pages for a different workflow after switch.
        if (
          page.workflow_id &&
          asTrimmedString(page.workflow_id) !== workflowId
        ) {
          return;
        }

        const gap = applyGapDetected(
          cursorRef.current,
          Boolean(page.gap_detected),
        );
        if (gap.clearEvents) {
          bridgeTelemetryRef.current = [];
          telemetryCarryRef.current = initialTelemetryCarry();
          setBridgeTelemetrySamples([]);
          setEvents([]);
        }
        cursorRef.current = gap.cursor;

        if (gap.resyncFromZero) {
          // One guarded resync from zero (still observation-only).
          const full = await api.bridgeEvents(workflowId, 0);
          if (stopPollsRef.current) return;
          if (
            !isEventObservationCurrent(token, {
              workflowId: trackedRef.current,
              generation: eventGenerationRef.current,
            })
          ) {
            return;
          }
          // Verify workflow_id on the full page as well.
          if (
            full.workflow_id &&
            asTrimmedString(full.workflow_id) !== workflowId
          ) {
            return;
          }

          const resync = applyResyncPageResult(cursorRef.current, {
            gapDetected: Boolean(full.gap_detected),
            gapReason: full.gap_reason ?? page.gap_reason ?? null,
            nextSince:
              typeof full.next_since === "number" ? full.next_since : null,
          });
          cursorRef.current = resync.cursor;

          if (resync.persistentGap) {
            if (resync.clearEvents) {
              bridgeTelemetryRef.current = [];
              telemetryCarryRef.current = initialTelemetryCarry();
              setBridgeTelemetrySamples([]);
              setEvents([]);
            }
            setEventSyncWarning(formatEventSyncWarning(resync.gapReason));
            return;
          }

          setEventSyncWarning(null);
          setEventError(null);
          setEventGuidance(null);
          if (resync.acceptEvents) {
            const fullEvents = full.events ?? [];
            const rebuilt = appendBridgeTelemetrySamples(
              [],
              fullEvents,
              initialTelemetryCarry(),
            );
            bridgeTelemetryRef.current = rebuilt.samples;
            telemetryCarryRef.current = rebuilt.carry;
            setBridgeTelemetrySamples(rebuilt.samples);
            const merged = mergeDurableEvents([], fullEvents);
            setEvents(merged);
          }
          return;
        }

        // Non-gap (or disarmed gap with no resync): accept incremental page.
        if (page.gap_detected && !gap.resyncFromZero) {
          // Guard already used; surface warning once, no resync loop.
          const reason =
            asTrimmedString(page.gap_reason) || "gap_detected";
          setEventSyncWarning((prev) =>
            prev ?? formatEventSyncWarning(reason),
          );
          return;
        }

        setEventSyncWarning(null);
        setEventError(null);
        setEventGuidance(null);
        const incoming = page.events ?? [];
        if (incoming.length > 0) {
          const updated = appendBridgeTelemetrySamples(
            bridgeTelemetryRef.current,
            incoming,
            telemetryCarryRef.current,
          );
          telemetryCarryRef.current = updated.carry;
          if (updated.samples !== bridgeTelemetryRef.current) {
            bridgeTelemetryRef.current = updated.samples;
            setBridgeTelemetrySamples(updated.samples);
          }
        }
        setEvents((prev) => mergeDurableEvents(prev, incoming));
        if (typeof page.next_since === "number") {
          cursorRef.current = {
            ...cursorRef.current,
            since: page.next_since,
          };
        }
      } catch (e) {
        if (stopPollsRef.current) return;
        if (
          !isEventObservationCurrent(token, {
            workflowId: trackedRef.current,
            generation: eventGenerationRef.current,
          })
        ) {
          return;
        }
        // Events failures mark stale; do not wipe timeline or statusError.
        handleObserveFailure(e, "events");
      } finally {
        eventsInFlight.current = false;
      }
    },
    [handleObserveFailure],
  );

  // Status poll loop (non-overlapping, adaptive interval).
  useEffect(() => {
    void pollStatus();
    let timer: ReturnType<typeof setTimeout> | null = null;
    let cancelled = false;

    const schedule = () => {
      if (cancelled || stopPollsRef.current || authStoppedRef.current) return;
      const ms = statusPollIntervalMs(bridgeRef.current, trackedRef.current);
      timer = setTimeout(async () => {
        await pollStatus();
        schedule();
      }, ms);
    };
    schedule();

    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [pollStatus]);

  // Event poll loop - only when exact tracked ID exists.
  useEffect(() => {
    if (!trackedId) return;
    // Reset cursor and bump observation generation on workflow identity change.
    eventGenerationRef.current += 1;
    cursorRef.current = {
      ...initialEventCursor(cursorRef.current.instanceId),
    };
    bridgeTelemetryRef.current = [];
    telemetryCarryRef.current = initialTelemetryCarry();
    setBridgeTelemetrySamples([]);
    setEvents([]);
    setEventSyncWarning(null);
    setEventError(null);
    setEventGuidance(null);
    void pollEvents();

    let timer: ReturnType<typeof setTimeout> | null = null;
    let cancelled = false;
    const schedule = () => {
      if (cancelled || stopPollsRef.current || authStoppedRef.current) return;
      timer = setTimeout(async () => {
        await pollEvents();
        schedule();
      }, EVENTS_POLL_MS);
    };
    schedule();
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [trackedId, pollEvents]);

  const runControl = useCallback(
    async (action: ControlAction) => {
      if (actionBusy) return;
      setActionError(null);
      setActionGuidance(null);

      // Web Bluetooth path: cancel must hit the GATT session, not bridge HTTP.
      // After a successful web-ble start the dialog navigates here; cancel must
      // remain available while loaded/running without a bridge workflow.
      if (webBle && action === "cancel") {
        setActionBusy(action);
        try {
          await bleSession.cancelBrew();
          setStored(readStoredWorkflow());
        } catch (e) {
          setActionError(e instanceof Error ? e.message : String(e));
          setActionGuidance(
            "Cancel over Web Bluetooth failed. Retry or disconnect from Settings.",
          );
        } finally {
          if (!stopPollsRef.current) setActionBusy(null);
        }
        return;
      }

      if (webBle && action === "pause") {
        setActionBusy(action);
        try {
          await bleSession.pauseBrew();
        } catch (e) {
          const msg = e instanceof Error ? e.message : String(e);
          setActionError(msg);
          setActionGuidance(t("dashboard.pauseHint"));
        } finally {
          if (!stopPollsRef.current) setActionBusy(null);
        }
        return;
      }
      if (webBle && action === "resume") {
        setActionBusy(action);
        try {
          await bleSession.resumeBrew();
        } catch (e) {
          const msg = e instanceof Error ? e.message : String(e);
          setActionError(msg);
          setActionGuidance(t("dashboard.resumeHint"));
        } finally {
          if (!stopPollsRef.current) setActionBusy(null);
        }
        return;
      }
      if (webBle && (action === "stop" || action === "reconcile")) {
        setActionError(`${action} is not available on Web Bluetooth yet`);
        setActionGuidance(
          action === "stop"
            ? "Use Cancel for Web Bluetooth, or switch driver to bridge."
            : "Reconcile is bridge-only.",
        );
        return;
      }

      const resolution = resolveControlWorkflowId(
        bridgeRef.current,
        stored?.workflowId ?? trackedRef.current,
        ackedActiveId,
      );
      if (resolution.staleMismatch || resolution.needsAcknowledgement) {
        setStaleMismatch(true);
        setActionError("Page workflow is stale");
        setActionGuidance(
          resolution.actualActiveId
            ? `Active workflow is ${shortId(resolution.actualActiveId, 14)}. Use active workflow before controlling.`
            : "Acknowledge the active workflow before controlling.",
        );
        // Do not synthesize kind/revision into local storage.
        // Do not silently execute against the newly active workflow.
        void pollStatus();
        return;
      }

      const workflowId = resolution.controlId;
      if (!workflowId) {
        setActionError("No workflow to control");
        setActionGuidance("Load or start a recipe first.");
        return;
      }

      setActionBusy(action);
      try {
        if (action === "reconcile") {
          // recovery/reconcile: workflow_id + optional address/scan_timeout only.
          await api.recoveryReconcile(workflowId);
        } else {
          const requestId = newRequestId(action);
          if (action === "pause") {
            await api.pause(workflowId, requestId);
          } else if (action === "resume") {
            await api.resume(workflowId, requestId);
          } else if (action === "stop") {
            await api.stop(workflowId, requestId);
          } else if (action === "cancel") {
            await api.cancel(workflowId, requestId);
          }
        }
        // Successful corrective action: clear sticky busy and refresh
        // (same queued rearm / clearSticky intent as explicit refresh).
        await pollStatus({ clearStickyBusy: true });
        await pollEvents({ rearmGap: true });
      } catch (e) {
        const c = classifyOperationalError(e, {
          context: action,
          knownWorkflowId: workflowId,
        });
        if (c.authExpired) {
          authStoppedRef.current = true;
        }
        setActionError(c.message);
        setActionGuidance(c.action);
        if (c.stickyBusy) {
          setBusyExternalBanner(c.message);
        }
        if (c.kind === "workflow_mismatch") {
          setStaleMismatch(true);
          void pollStatus();
        }
        // Uncertain: preserve exact ID; never auto-repeat.
      } finally {
        // Do not call React setters after unmount.
        if (!stopPollsRef.current) {
          setActionBusy(null);
        }
      }
    },
    [
      ackedActiveId,
      actionBusy,
      bleSession,
      pollEvents,
      pollStatus,
      stored?.workflowId,
      t,
      webBle,
    ],
  );

  const webBleCanCancel =
    webBle &&
    (bleSnapshot.phase === "loading" ||
      bleSnapshot.phase === "armed" ||
      bleSnapshot.phase === "starting" ||
      bleSnapshot.phase === "brewing" ||
      bleSnapshot.phase === "paused" ||
      bleSnapshot.loaded);
  const webBleCanPause =
    webBle &&
    (bleSnapshot.phase === "brewing" || bleSnapshot.phase === "starting");
  const webBleCanResume = webBle && bleSnapshot.phase === "paused";
  const liveBrewing =
    webBle &&
    (bleSnapshot.phase === "starting" ||
      bleSnapshot.phase === "brewing" ||
      bleSnapshot.phase === "paused" ||
      bleSnapshot.phase === "loading");

  // connection_scope null -> none; do not invent daemon/connected (own pills).
  const connectionScope =
    asTrimmedString(bridge?.connection_scope) || "none";

  // Workflow source from summary.source only; never invent bridge/local.
  const workflowSource = asTrimmedString(summary?.source) || "-";

  // Display kind/revision from server summary only; stored is exact load/start data.
  const displayKind =
    asTrimmedString(summary?.kind) ||
    (stored?.workflowId && stored.workflowId === trackedId
      ? stored.kind
      : null) ||
    "-";
  const displayRevision =
    asTrimmedString(summary?.recipe_revision_id) ||
    (stored?.workflowId &&
    stored.workflowId === trackedId &&
    stored.recipeRevisionId
      ? stored.recipeRevisionId
      : null);

  const completed = bleSnapshot.lastCompletedBrew;
  const completedAnalysis = useMemo(() => {
    if (!completed || completed.outcome !== "completed") return null;
    const src =
      completed.telemetrySamples && completed.telemetrySamples.length > 0
        ? completed.telemetrySamples
        : bleSnapshot.telemetrySamples ?? [];
    if (src.length < 2) return null;
    return analyzeBrewTelemetry(
      src.map((s) => ({
        t: s.t,
        cupWeightG: s.cupWeightG ?? null,
        dispensedWaterMl: s.dispensedWaterMl ?? null,
      })),
      {
        doseG: completed.doseG ?? null,
        isLive: false,
      },
    );
  }, [completed, bleSnapshot.telemetrySamples]);
  const handleBleReleaseClick = useCallback(() => {
    markBleAutoConnectDecided();
    void disconnectBle().catch((e) =>
      setActionError(e instanceof Error ? e.message : String(e)),
    );
  }, [disconnectBle]);

  const handleInlineBleConnect = useCallback(() => {
    markBleAutoConnectDecided();
    setActionError(null);
    setActionGuidance(null);
    setDriver("web-bluetooth");
    void bleSession.connect().catch((e) =>
      setActionError(e instanceof Error ? e.message : String(e)),
    );
  }, [bleSession, setDriver]);

  const bridgeTel =
    bridge?.telemetry && typeof bridge.telemetry === "object"
      ? (bridge.telemetry as Record<string, unknown>)
      : null;
  const bridgeTargets =
    bridge?.targets && typeof bridge.targets === "object"
      ? (bridge.targets as Record<string, unknown>)
      : null;
  const bridgeProgress =
    bridge?.liquid_progress && typeof bridge.liquid_progress === "object"
      ? (bridge.liquid_progress as Record<string, unknown>)
      : null;
  const bridgeWaterMl =
    pickNumber(bridgeProgress, ["dispensed_water_ml", "water_ml"]) ??
    pickNumber(bridgeTel, [
      "water_peak_ml",
      "water_ml",
      "dispensed_water_peak_ml",
      "dispensed_water_ml",
    ]);
  const bridgeTargetMl =
    pickNumber(bridgeProgress, ["target_dispensed_water_ml"]) ??
    pickNumber(bridgeTargets, ["target_dispensed_water_ml", "volume_ml"]);
  const bridgeCupG =
    pickNumber(bridgeProgress, ["cup_delta_g"]) ??
    pickNumber(bridgeTel, ["cup_delta_peak_g", "coffee_g", "cup_weight_g"]);
  const summaryObj =
    summary && typeof summary === "object"
      ? (summary as Record<string, unknown>)
      : null;
  const summaryMeta =
    summaryObj?.metadata && typeof summaryObj.metadata === "object"
      ? (summaryObj.metadata as Record<string, unknown>)
      : null;
  const bridgeDoseG =
    pickNumber(summaryObj, ["dose_g"]) ??
    pickNumber(bridgeTargets, ["dose_g"]) ??
    pickNumber(summaryMeta, ["dose_g"]);
  const bridgeAnalysis = useMemo(
    () =>
      analyzeBrewTelemetry(bridgeTelemetrySamples, {
        doseG: bridgeDoseG,
        isLive: !durableTerminal,
      }),
    [bridgeTelemetrySamples, bridgeDoseG, durableTerminal],
  );

  // Trigger best-effort Bean Stash deduction sync when a Bridge workflow reaches terminal (B5).
  useEffect(() => {
    if (
      isStaticDeploy() ||
      !trackedId ||
      !durableTerminal ||
      syncedTerminalWorkflows.current.has(trackedId)
    ) {
      return;
    }
    syncedTerminalWorkflows.current.add(trackedId);
    void api.syncBeanBrews().catch(() => {
      /* server decides based on history_events.outcome = 'completed' */
    });
  }, [trackedId, durableTerminal]);

  // Load host beans for NFC XID resolution & inline binding.
  useEffect(() => {
    if (isStaticDeploy()) {
      setBeans([]);
      return;
    }
    let cancelled = false;
    void api
      .listBeans()
      .then((res) => {
        if (!cancelled) setBeans(res.beans);
      })
      .catch(() => {
        /* non-fatal on Dashboard */
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const resetPassiveBridgeSession = useCallback(() => {
    liveCursorRef.current = {
      since: 0,
      instanceId: null,
      generation: liveCursorRef.current.generation + 1,
      initialized: false,
    };
    const fresh = resetPassiveNfcState();
    passiveNfcRef.current = fresh;
    passiveTelemetryRef.current = [];
    passiveTelemetryCarryRef.current = initialTelemetryCarry();
    setPassiveNfc(fresh);
    setPendingAutoSettle(null);
    setPassiveTelemetrySamples([]);
    setNfcRecipeExpanded(false);
    setNfcDeductError(null);
  }, []);

  const bridgeListening =
    !staticDeploy &&
    driver === "bridge" &&
    Boolean(bridge?.running) &&
    Boolean(bridge?.connected) &&
    !bridgeHasActiveWorkflow;

  // Bridge passive live-events polling (strictly mutually exclusive with Web BLE).
  useEffect(() => {
    if (!bridgeListening) {
      resetPassiveBridgeSession();
      return;
    }

    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const POLL_MS = 1500;

    const pollLive = async () => {
      if (cancelled || stopPollsRef.current || authStoppedRef.current) return;
      if (liveInFlightRef.current) return;

      const curInst = asTrimmedString(bridgeRef.current?.instance_id) || "default";
      if (
        liveCursorRef.current.initialized &&
        liveCursorRef.current.instanceId &&
        liveCursorRef.current.instanceId !== curInst
      ) {
        resetPassiveBridgeSession();
      }

      const gen = liveCursorRef.current.generation;
      const since = liveCursorRef.current.since;
      const isBootstrap = !liveCursorRef.current.initialized;

      liveInFlightRef.current = true;
      try {
        const page = await api.liveEvents(since);
        if (
          cancelled ||
          stopPollsRef.current ||
          liveCursorRef.current.generation !== gen
        ) {
          return;
        }
        const latestInst =
          asTrimmedString(bridgeRef.current?.instance_id) || curInst;
        const instanceChanged =
          !isBootstrap &&
          liveCursorRef.current.instanceId != null &&
          liveCursorRef.current.instanceId !== latestInst;
        const cursorRegressed =
          typeof page.next_since === "number" && page.next_since < since;
        if (
          instanceChanged ||
          page.gap_detected ||
          cursorRegressed ||
          page.workflow_id != null
        ) {
          resetPassiveBridgeSession();
          if (page.workflow_id != null) {
            void pollStatus();
          }
          return;
        }

        const incoming = page.events ?? [];
        const prev = isBootstrap ? resetPassiveNfcState() : passiveNfcRef.current;
        const next = reducePassiveBridgeNfc(prev, incoming, {
          instanceId: latestInst,
          isBootstrap,
        });

        const startedNewSession =
          next.activeXid !== prev.activeXid || next.detectSeq !== prev.detectSeq;

        if (isBootstrap || startedNewSession) {
          passiveTelemetryRef.current = [];
          passiveTelemetryCarryRef.current = initialTelemetryCarry();
          setPassiveTelemetrySamples([]);
          if (startedNewSession) {
            setPendingAutoSettle(null);
            setNfcRecipeExpanded(false);
            setNfcDeductError(null);
          }
        }

        if (
          !isBootstrap &&
          incoming.length > 0 &&
          next.sawActive &&
          (!next.completed || !prev.completed)
        ) {
          const bridgeEvs = incoming.map(liveEventToBridgeEvent);
          const updated = appendBridgeTelemetrySamples(
            passiveTelemetryRef.current,
            bridgeEvs,
            passiveTelemetryCarryRef.current,
          );
          passiveTelemetryCarryRef.current = updated.carry;
          if (updated.samples !== passiveTelemetryRef.current) {
            passiveTelemetryRef.current = updated.samples;
            setPassiveTelemetrySamples(updated.samples);
          }
        }

        passiveNfcRef.current = next;
        setPassiveNfc(next);

        if (next.autoSettleCandidate) {
          setPendingAutoSettle(next.autoSettleCandidate);
        }

        liveCursorRef.current = {
          since:
            typeof page.next_since === "number" ? page.next_since : since,
          instanceId: latestInst,
          generation: gen,
          initialized: true,
        };
      } catch {
        /* passive observer fails quietly without disturbing main status */
      } finally {
        liveInFlightRef.current = false;
      }
    };

    const schedule = () => {
      if (cancelled || stopPollsRef.current || authStoppedRef.current) return;
      timer = setTimeout(async () => {
        await pollLive();
        schedule();
      }, POLL_MS);
    };

    void pollLive().then(() => schedule());

    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [bridgeListening, pollStatus, resetPassiveBridgeSession]);

  const handleBridgeNfcConnect = useCallback(async () => {
    if (nfcListenBusy || actionBusy !== null) return;
    setActionError(null);
    setActionGuidance(null);
    setNfcListenBusy("connect");
    setAutoConnectState("connecting");
    try {
      await api.connect();
      await pollStatus({ clearStickyBusy: true });
      if (!stopPollsRef.current) setAutoConnectState("idle");
    } catch (e) {
      const c = classifyOperationalError(e, {
        context: "Bridge connect",
        knownWorkflowId: trackedRef.current ?? undefined,
      });
      if (c.authExpired) {
        authStoppedRef.current = true;
        if (!stopPollsRef.current) {
          setAutoConnectState("idle");
          setActionError(c.message);
          setActionGuidance(c.action);
        }
      } else if (c.stickyBusy) {
        if (!stopPollsRef.current) {
          setAutoConnectState("idle");
          setBusyExternalBanner(c.message);
          setActionGuidance(c.action);
        }
      } else if (bridgeRef.current?.running === false) {
        if (!stopPollsRef.current) {
          setAutoConnectState("idle");
          setActionError(c.message);
          setActionGuidance(c.action);
        }
      } else {
        autoConnectCooldownUntil = Date.now() + AUTO_CONNECT_COOLDOWN_MS;
        if (!stopPollsRef.current) setAutoConnectState("sleeping");
      }
    } finally {
      if (!stopPollsRef.current) setNfcListenBusy(null);
    }
  }, [actionBusy, nfcListenBusy, pollStatus]);

  // Clear sleeping/connecting state as soon as Bridge reports connected.
  useEffect(() => {
    if (bridge?.connected) {
      setAutoConnectState("idle");
    }
  }, [bridge?.connected]);

  // One-shot initial-load Bridge auto-connect decision.
  // Once the first bridge snapshot is observed (or manual disconnect runs in Settings),
  // mark decided unconditionally so terminal BLE release or manual disconnect NEVER re-claims BLE.
  useEffect(() => {
    if (staticDeploy || driver !== "bridge" || !bridge) {
      return;
    }
    if (hasBridgeAutoConnectDecided()) {
      return;
    }
    markBridgeAutoConnectDecided();
    if (
      !readAutoConnectPref() ||
      !bridge.running ||
      bridge.connected ||
      bridgeHasActiveWorkflow ||
      recoveryRequired ||
      busyExternalBanner ||
      actionBusy !== null ||
      nfcListenBusy !== null ||
      Date.now() < autoConnectCooldownUntil
    ) {
      return;
    }
    setAutoConnectState("connecting");
    void (async () => {
      try {
        await api.connect();
        await pollStatus({ clearStickyBusy: true });
        if (!stopPollsRef.current) {
          setAutoConnectState("idle");
        }
      } catch {
        autoConnectCooldownUntil = Date.now() + AUTO_CONNECT_COOLDOWN_MS;
        if (!stopPollsRef.current) {
          setAutoConnectState("sleeping");
        }
      }
    })();
  }, [
    staticDeploy,
    driver,
    bridge,
    bridgeHasActiveWorkflow,
    recoveryRequired,
    busyExternalBanner,
    actionBusy,
    nfcListenBusy,
    pollStatus,
  ]);

  // One-shot initial-load Web BLE auto-reconnect decision.
  // Any manual connect/disconnect/forget (via MachineContext) or non-idle phase marks decided
  // so cross-page Settings disconnect or terminal release NEVER re-connects automatically.
  useEffect(() => {
    if (driver !== "web-bluetooth") return;
    if (bleSnapshot.phase !== "idle") {
      markBleAutoConnectDecided();
      return;
    }
    if (hasBleAutoConnectDecided()) return;
    if (!bleSnapshot.pairRestored) return;
    markBleAutoConnectDecided();
    if (
      !readAutoConnectPref() ||
      bleSnapshot.needsChooserToRestore ||
      Date.now() < autoConnectCooldownUntil
    ) {
      return;
    }
    void connectBle().catch(() => {
      autoConnectCooldownUntil = Date.now() + AUTO_CONNECT_COOLDOWN_MS;
    });
  }, [
    driver,
    bleSnapshot.pairRestored,
    bleSnapshot.needsChooserToRestore,
    bleSnapshot.phase,
    connectBle,
  ]);

  // Unified passive NFC view (strictly mutually exclusive by driver).
  const activeNfc = useMemo(() => {
    if (staticDeploy) return null;
    if (driver === "bridge") {
      if (!passiveNfc.activeXid) return null;
      return {
        source: "bridge" as const,
        xid: passiveNfc.activeXid,
        sawActive: passiveNfc.sawActive,
        completed: passiveNfc.completed,
        isHistorical: passiveNfc.isHistorical,
        dedupeKey: passiveNfc.dedupeKey,
        autoSettleCandidate: pendingAutoSettle,
      };
    }
    if (driver === "web-bluetooth") {
      const px = bleSnapshot.passiveXpod;
      if (!px) return null;
      const autoSettle: AutoSettleCandidate | null =
        px.sawActive && px.completed && !px.settled && px.dedupeKey
          ? { xid: px.xid, dedupeKey: px.dedupeKey }
          : null;
      return {
        source: "web-bluetooth" as const,
        xid: px.xid,
        sawActive: px.sawActive,
        completed: px.completed,
        isHistorical: false,
        dedupeKey: px.dedupeKey,
        autoSettleCandidate: autoSettle,
      };
    }
    return null;
  }, [
    staticDeploy,
    driver,
    passiveNfc,
    pendingAutoSettle,
    bleSnapshot.passiveXpod,
  ]);

  const matchedNfcBean = useMemo(
    () => (activeNfc ? findBeanByXpodXid(beans, activeNfc.xid) : null),
    [beans, activeNfc],
  );

  const sortedBindableBeans = useMemo(() => {
    const rank = (b: BeanRecord) => {
      const stock = b.status === "in_stock" ? 0 : b.status === "frozen" ? 1 : 2;
      const pack = isPackTrackedBean(b) ? 0 : 1;
      return stock * 2 + pack;
    };
    return [...beans].sort((a, b) => rank(a) - rank(b));
  }, [beans]);

  const settleNfcBean = useCallback(
    async (
      bean: BeanRecord,
      dedupeKey: string,
      expectedXid: string,
    ): Promise<void> => {
      if (
        settledDedupeKeysRef.current.has(dedupeKey) ||
        settlingDedupeKeysRef.current.has(dedupeKey)
      ) {
        return;
      }
      settlingDedupeKeysRef.current.add(dedupeKey);
      setNfcDeductError((prev) => (prev?.dedupeKey === dedupeKey ? null : prev));
      const grams = bean.pack_size_g ?? bean.xpod_recipe?.dose_g ?? 15;
      try {
        const res = await api.consumeBean(bean.bean_id, {
          grams,
          dedupe_key: dedupeKey,
          expected_xpod_xid: expectedXid,
        });
        settledDedupeKeysRef.current.add(dedupeKey);
        bleSession.markPassiveXpodSettled(dedupeKey);
        setBeans((prev) =>
          prev.map((b) => (b.bean_id === res.bean.bean_id ? res.bean : b)),
        );
        setPendingAutoSettle((prev) =>
          prev?.dedupeKey === dedupeKey ? null : prev,
        );
        if (
          res.deducted_g > 0 &&
          !res.duplicate &&
          !res.skipped_untracked
        ) {
          const msg = isPackTrackedBean(bean)
            ? t("dashboard.nfcAutoDeducted")
                .replace("{name}", bean.name)
                .replace("{unit}", bean.pack_unit!.trim())
            : t("dashboard.nfcAutoDeductedGrams")
                .replace("{name}", bean.name)
                .replace("{g}", String(res.deducted_g));
          setNfcToast(msg);
        }
      } catch (e) {
        const isMismatch = e instanceof ApiError && e.status === 409;
        if (isMismatch) {
          settledDedupeKeysRef.current.add(dedupeKey);
          bleSession.markPassiveXpodSettled(dedupeKey);
          setPendingAutoSettle((prev) =>
            prev?.dedupeKey === dedupeKey ? null : prev,
          );
          setNfcDeductError({
            dedupeKey,
            message: t("dashboard.nfcDeductMismatch"),
            isMismatch: true,
          });
        } else {
          setNfcDeductError({
            dedupeKey,
            message: t("dashboard.nfcDeductError").replace(
              "{msg}",
              e instanceof Error ? e.message : String(e),
            ),
            isMismatch: false,
          });
        }
      } finally {
        settlingDedupeKeysRef.current.delete(dedupeKey);
      }
    },
    [bleSession, t],
  );

  // Idempotent auto-deduct effect when a live brew completes for a matched bean.
  useEffect(() => {
    if (staticDeploy || !activeNfc) return;
    const candidate = activeNfc.autoSettleCandidate;
    if (!candidate) return;
    const bean = findBeanByXpodXid(beans, candidate.xid);
    if (!bean || bean.remaining_g == null) return;
    if (
      settledDedupeKeysRef.current.has(candidate.dedupeKey) ||
      settlingDedupeKeysRef.current.has(candidate.dedupeKey)
    ) {
      return;
    }
    if (nfcDeductError?.dedupeKey === candidate.dedupeKey) return;
    void settleNfcBean(bean, candidate.dedupeKey, candidate.xid);
  }, [staticDeploy, activeNfc, beans, nfcDeductError, settleNfcBean]);

  const handleNfcBind = useCallback(async () => {
    if (!activeNfc || !nfcBindBeanId || nfcBindBusy) return;
    setNfcBindBusy(true);
    setActionError(null);
    try {
      const res = await api.updateBean(nfcBindBeanId, {
        xpod_xid: activeNfc.xid,
      });
      setBeans((prev) =>
        prev.map((b) => (b.bean_id === res.bean.bean_id ? res.bean : b)),
      );
      setNfcBindBeanId("");
      setNfcToast(
        t("dashboard.nfcBoundToast")
          .replace("{xid}", activeNfc.xid)
          .replace("{name}", res.bean.name),
      );
      // Note: if pendingAutoSettle is already latched (or Web BLE passiveXpod completed),
      // the auto-deduct effect triggers automatically on the updated beans state.
    } catch (e) {
      setActionError(e instanceof Error ? e.message : String(e));
    } finally {
      setNfcBindBusy(false);
    }
  }, [activeNfc, nfcBindBeanId, nfcBindBusy, t]);

  const handleDismissNfcCard = useCallback(() => {
    if (driver === "bridge") {
      const fresh = resetPassiveNfcState();
      passiveNfcRef.current = fresh;
      passiveTelemetryRef.current = [];
      passiveTelemetryCarryRef.current = initialTelemetryCarry();
      setPassiveNfc(fresh);
      setPendingAutoSettle(null);
      setPassiveTelemetrySamples([]);
    } else if (driver === "web-bluetooth") {
      bleSession.clearPassiveXpod();
    }
    setNfcRecipeExpanded(false);
    setNfcDeductError(null);
  }, [driver, bleSession]);

  const nfcTelemetrySamples =
    activeNfc?.source === "bridge"
      ? passiveTelemetrySamples
      : activeNfc?.source === "web-bluetooth" && activeNfc.sawActive
        ? (bleSnapshot.telemetrySamples ?? [])
        : [];
  const nfcRecipeContent = useMemo(
    () =>
      matchedNfcBean?.xpod_recipe
        ? xpodRecipeToCoffeeContent(matchedNfcBean.xpod_recipe)
        : null,
    [matchedNfcBean?.xpod_recipe],
  );

  const bridgeTitle =
    asTrimmedString(summaryObj?.recipe_name) ||
    asTrimmedString(summaryObj?.name) ||
    bridge?.machine ||
    t("dashboard.studioMachine");

  const openRebrew = (revisionId: string | null, name: string | null) => {
    const entry = findLocalRecipeForRebrew({
      recipe_revision_id: revisionId,
      recipe_name: name,
    });
    if (!entry) {
      setActionError(t("dashboard.rebrewMissing"));
      setActionGuidance(t("dashboard.rebrewMissingHint"));
      return;
    }
    const rev = toLatestRevision(entry);
    const rec = toRecipeRecord(entry);
    setBrewTarget({
      recipeRevisionId: rev.revision_id,
      content: entry.content,
      revision: rev,
      recipeName: entry.name,
      metadata: rec.metadata,
    });
  };

  return (
    <div>
      <PageHeader
        title={t("dashboard.title")}
        description={t("dashboard.desc")}
        actions={
          !staticDeploy ? (
            <IconButton
              label="Refresh status"
              onClick={() => {
                void pollStatus({ clearStickyBusy: true });
                void pollEvents({ rearmGap: true });
              }}
              disabled={actionBusy !== null}
            >
              <RefreshCw className="h-4 w-4" aria-hidden />
            </IconButton>
          ) : null
        }
      />

      {completed ? (
        <Alert
          tone={
            completed.outcome === "completed"
              ? "green"
              : completed.outcome === "cancelled"
                ? "amber"
                : "blue"
          }
          className="mb-4"
        >
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div>
              <div className="font-medium">
                {completed.outcome === "completed"
                  ? t("dashboard.brewDone")
                  : completed.outcome === "cancelled"
                    ? t("dashboard.brewCancelled")
                    : t("dashboard.brewEnded")}
              </div>
              <p className="mt-0.5 text-sm opacity-90">
                {completed.recipeName || t("dashboard.brewDoneAnon")}
                {" · "}
                {tMachineOrPhase(null, "terminal")}
              </p>
              {completedAnalysis && completedAnalysis.verdict !== "insufficient" ? (
                <div className="mt-2">
                  <DrawdownDiagnosisStrip analysis={completedAnalysis} />
                </div>
              ) : null}
            </div>
            <div className="flex flex-wrap gap-2">
              <Link
                to="/history"
                className="inline-flex h-8 items-center rounded-full border border-line bg-surface px-3 text-xs font-medium text-ink hover:bg-surface-2"
              >
                {t("dashboard.viewHistory")}
              </Link>
              <Button
                size="sm"
                variant="brand"
                onClick={() =>
                  openRebrew(
                    completed.recipeRevisionId,
                    completed.recipeName,
                  )
                }
              >
                {t("dashboard.brewAgain")}
              </Button>
              <Button
                size="sm"
                variant="secondary"
                onClick={() => bleSession.clearLastCompletedBrew()}
              >
                {t("common.close")}
              </Button>
            </div>
          </div>
        </Alert>
      ) : null}

      {nfcToast ? (
        <Alert tone="green" className="mb-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-sm">{nfcToast}</span>
            <Button
              size="sm"
              variant="secondary"
              className="h-7 px-2.5 text-xs"
              onClick={() => setNfcToast(null)}
            >
              {t("common.close")}
            </Button>
          </div>
        </Alert>
      ) : null}

      {activeNfc ? (
        <section
          className="mb-4 rounded-2xl border border-brand/35 bg-surface p-4 shadow-[var(--shadow-card)]"
          data-testid="nfc-recognition-card"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              <Radio className="h-4 w-4 shrink-0 text-brand" aria-hidden />
              <h2 className="text-sm font-semibold text-ink">
                {t("dashboard.nfcCardTitle")}
              </h2>
              <StatusPill tone="amber">
                <span className="font-mono">{activeNfc.xid}</span>
              </StatusPill>
              <StatusPill
                tone={
                  activeNfc.completed
                    ? "green"
                    : activeNfc.sawActive
                      ? "amber"
                      : "blue"
                }
              >
                {activeNfc.completed
                  ? t("dashboard.nfcStateCompleted")
                  : activeNfc.sawActive
                    ? t("dashboard.nfcStateBrewing")
                    : t("dashboard.nfcStateDetected")}
              </StatusPill>
            </div>
            <button
              type="button"
              onClick={handleDismissNfcCard}
              aria-label={t("common.close")}
              className="inline-flex h-7 items-center gap-1 rounded-full border border-line bg-surface-2 px-2.5 text-[11px] font-medium text-ink-muted hover:text-ink"
            >
              <X className="h-3 w-3" aria-hidden />
              {t("common.close")}
            </button>
          </div>

          {matchedNfcBean ? (
            <div className="mt-3 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-line bg-surface-2 px-3 py-2.5">
                <div className="min-w-0">
                  <div className="truncate text-sm font-semibold text-ink">
                    {matchedNfcBean.name}
                  </div>
                  {matchedNfcBean.remaining_g != null ? (
                    <div className="mt-0.5 text-xs tabular-nums text-ink-muted">
                      {(() => {
                        const pc = beanPackCounts(matchedNfcBean);
                        if (pc && pc.remaining != null) {
                          return t("dashboard.nfcRemainingPack")
                            .replace("{rem}", formatPackNumber(pc.remaining))
                            .replaceAll("{unit}", pc.unit)
                            .replace("{size}", formatPackNumber(pc.sizeG));
                        }
                        return t("dashboard.nfcRemainingGrams").replace(
                          "{rem}",
                          String(matchedNfcBean.remaining_g),
                        );
                      })()}
                    </div>
                  ) : null}
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  {matchedNfcBean.xpod_recipe ? (
                    <Button
                      size="sm"
                      variant="secondary"
                      className="h-7 px-2.5 text-[11px]"
                      onClick={() => setNfcRecipeExpanded((v) => !v)}
                    >
                      {nfcRecipeExpanded
                        ? t("dashboard.nfcHideRecipe")
                        : t("dashboard.nfcViewRecipe")}
                    </Button>
                  ) : null}
                  {activeNfc.isHistorical &&
                  activeNfc.completed &&
                  activeNfc.dedupeKey &&
                  matchedNfcBean.remaining_g != null &&
                  !settledDedupeKeysRef.current.has(activeNfc.dedupeKey) ? (
                    <Button
                      size="sm"
                      variant="brand"
                      className="h-7 px-2.5 text-[11px]"
                      onClick={() =>
                        void settleNfcBean(
                          matchedNfcBean,
                          activeNfc.dedupeKey!,
                          activeNfc.xid,
                        )
                      }
                    >
                      {isPackTrackedBean(matchedNfcBean)
                        ? t("dashboard.nfcManualDeduct").replace(
                            "{unit}",
                            matchedNfcBean.pack_unit!.trim(),
                          )
                        : t("dashboard.nfcManualDeductGrams").replace(
                            "{g}",
                            String(
                              matchedNfcBean.pack_size_g ??
                                matchedNfcBean.xpod_recipe?.dose_g ??
                                15,
                            ),
                          )}
                    </Button>
                  ) : null}
                </div>
              </div>

              {activeNfc.isHistorical && activeNfc.completed ? (
                <p className="text-xs text-ink-faint">
                  {t("dashboard.nfcHistoricalHint")}
                </p>
              ) : null}

              {!activeNfc.sawActive && !activeNfc.completed ? (
                <p className="text-xs text-ink-faint">
                  {t("dashboard.nfcWaitingBrew")}
                </p>
              ) : null}

              {nfcDeductError &&
              activeNfc.dedupeKey === nfcDeductError.dedupeKey ? (
                <Alert tone="amber">
                  <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                    <span>{nfcDeductError.message}</span>
                    {!nfcDeductError.isMismatch ? (
                      <Button
                        size="sm"
                        variant="secondary"
                        className="h-7 px-2.5 text-[11px]"
                        onClick={() => {
                          setNfcDeductError(null);
                          void settleNfcBean(
                            matchedNfcBean,
                            nfcDeductError.dedupeKey,
                            activeNfc.xid,
                          );
                        }}
                      >
                        {t("dashboard.nfcRetryDeduct")}
                      </Button>
                    ) : null}
                  </div>
                </Alert>
              ) : null}

              {nfcTelemetrySamples.length > 1 ? (
                <div className="rounded-xl border border-line bg-surface-2 px-3 py-2.5">
                  <div className="mb-1.5 text-[11px] text-ink-muted">
                    {t("dashboard.liveTelemetry")}
                  </div>
                  <LiveTelemetryChart samples={nfcTelemetrySamples} />
                </div>
              ) : null}

              {nfcRecipeExpanded && nfcRecipeContent ? (
                <RecipeCard
                  content={nfcRecipeContent}
                  name={matchedNfcBean.xpod_recipe?.name}
                  compact
                  badge={
                    <StatusPill tone="amber">
                      {t("beans.xpodOfficialBadge")}
                    </StatusPill>
                  }
                />
              ) : null}
            </div>
          ) : (
            <div className="mt-3 space-y-2.5 rounded-xl border border-line bg-surface-2 p-3">
              <div className="text-sm font-medium text-ink">
                {t("dashboard.nfcUnboundTitle").replace("{xid}", activeNfc.xid)}
              </div>
              <p className="text-xs text-ink-muted">
                {t("dashboard.nfcUnboundHint")}
              </p>
              {beans.length > 0 ? (
                <div className="flex flex-wrap items-center gap-2">
                  <Select
                    aria-label={t("dashboard.nfcBindAction")}
                    className="h-8 min-w-[160px] flex-1 text-xs"
                    value={nfcBindBeanId}
                    disabled={nfcBindBusy}
                    onChange={(e) => setNfcBindBeanId(e.target.value)}
                  >
                    <option value="">
                      {t("dashboard.nfcBindSelectPlaceholder")}
                    </option>
                    {sortedBindableBeans.map((b) => (
                      <option key={b.bean_id} value={b.bean_id}>
                        {b.name}
                        {b.xpod_xid ? ` (${b.xpod_xid})` : ""}
                      </option>
                    ))}
                  </Select>
                  <Button
                    size="sm"
                    variant="brand"
                    disabled={!nfcBindBeanId || nfcBindBusy}
                    onClick={() => void handleNfcBind()}
                  >
                    {nfcBindBusy
                      ? t("common.loading")
                      : t("dashboard.nfcBindAction")}
                  </Button>
                </div>
              ) : null}
            </div>
          )}
        </section>
      ) : null}

      {busyExternalBanner ? (
        <Alert tone="amber" title={t("dashboard.deviceBusyTitle")} className="mb-4">
          {busyExternalBanner}
        </Alert>
      ) : null}

      {staleMismatch ? (
        <Alert tone="amber" title={t("dashboard.workflowSwitchedTitle")} className="mb-4">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="min-w-0 text-sm">
              {t("dashboard.workflowSwitchedDesc")
                .replace(
                  "{active}",
                  controlResolution.actualActiveId
                    ? shortId(controlResolution.actualActiveId, 14)
                    : "—",
                )
                .replace("{tracked}", trackedId ? shortId(trackedId, 14) : "—")}
            </div>
            {controlResolution.actualActiveId ? (
              <Button
                variant="primary"
                size="sm"
                onClick={() => {
                  // UI-only acknowledgement: storage untouched, no hardware call.
                  setAckedActiveId(controlResolution.actualActiveId);
                  setStaleMismatch(false);
                  setActionError(null);
                  setActionGuidance(null);
                }}
              >
                {t("dashboard.useActiveWorkflow")}
              </Button>
            ) : null}
          </div>
        </Alert>
      ) : null}

      {eventSyncWarning ? (
        <Alert tone="amber" className="mb-4">
          {eventSyncWarning}
        </Alert>
      ) : null}

      {eventError ? (
        <Alert tone="red" className="mb-4">
          {eventError}
          {eventGuidance ? (
            <div className="mt-1 text-xs opacity-90">{eventGuidance}</div>
          ) : null}
        </Alert>
      ) : null}

      {statusError ? (
        <Alert tone="red" className="mb-4">
          {statusError}
          {statusGuidance ? (
            <div className="mt-1 text-xs opacity-90">{statusGuidance}</div>
          ) : null}
        </Alert>
      ) : null}

      {actionError ? (
        <Alert tone="red" className="mb-4">
          {actionError}
          {actionGuidance ? (
            <div className="mt-1 text-xs opacity-90">{actionGuidance}</div>
          ) : null}
        </Alert>
      ) : null}

      {recoveryRequired ? (
        <Alert tone="amber" title={t("dashboard.recovery")} className="mb-4">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="min-w-0 text-sm">
              <code className="text-ink">
                {shortId(
                  controlResolution.controlId || trackedId || "",
                  16,
                )}
              </code>
              {recovery?.detail ? (
                <div className="mt-1 text-xs opacity-90">
                  {formatRecoveryDetail(recovery.detail)}
                </div>
              ) : null}
            </div>
            <Button
              variant="primary"
              size="sm"
              disabled={
                actionBusy !== null ||
                !controlResolution.controlId ||
                controlResolution.staleMismatch ||
                controlResolution.needsAcknowledgement
              }
              onClick={() => void runControl("reconcile")}
            >
              {actionBusy === "reconcile" ? t("common.loading") : t("common.retry")}
            </Button>
          </div>
        </Alert>
      ) : null}

      {driver === "bridge" || Boolean(trackedId) || recoveryRequired || staleMismatch ? (
        <section className="mb-4 rounded-3xl border border-line bg-surface p-6 shadow-[var(--shadow-stage)] sm:p-8">
          {loading && !bridge ? (
            <div className="flex justify-center py-10">
              <Spinner label={t("common.loading")} />
            </div>
          ) : bridge ? (
            <div>
              {observeHealth !== "ok" || recoveryRequired || bridge.release_pending ? (
                <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-1.5">
                    {recoveryRequired ? (
                      <StatusPill tone="amber">{t("dashboard.recovery")}</StatusPill>
                    ) : null}
                    {bridge.release_pending ? (
                      <StatusPill tone="amber">{t("dashboard.bleReleasePending")}</StatusPill>
                    ) : null}
                  </div>
                  {observeHealth !== "ok" ? (
                    <StatusPill tone={observeHealth === "offline" ? "red" : "amber"}>
                      {observeHealth === "offline"
                        ? t("settings.bridgeOffline")
                        : "Stale"}
                    </StatusPill>
                  ) : null}
                </div>
              ) : null}

              <div className="flex flex-col items-center text-center">
                <img
                  src={`${import.meta.env.BASE_URL}studio-machine-close.webp`}
                  alt="xBloom Studio"
                  className="h-44 w-auto object-contain [filter:var(--shadow-machine)] sm:h-52"
                  draggable={false}
                />
                <h2 className="mt-4 text-lg font-semibold tracking-tight text-ink">
                  {bridgeHasActiveWorkflow
                    ? bridgeTitle
                    : bridge.machine || t("dashboard.studioMachine")}
                </h2>

                <div className="mt-2 flex flex-wrap items-center justify-center gap-2 text-sm text-ink-muted">
                  {autoConnectState === "connecting" || nfcListenBusy === "connect" ? (
                    <>
                      <span
                        className="h-2 w-2 shrink-0 animate-pulse rounded-full bg-brand"
                        aria-hidden
                      />
                      <span>{t("dashboard.autoConnecting")}</span>
                    </>
                  ) : bridge.connected && !bridgeHasActiveWorkflow ? (
                    <>
                      <span
                        className="h-2 w-2 shrink-0 rounded-full bg-accent-green"
                        aria-hidden
                      />
                      <Radio
                        className="h-3.5 w-3.5 shrink-0 text-accent-green"
                        aria-hidden
                      />
                      <span>{t("dashboard.studioConnectedReady")}</span>
                    </>
                  ) : bridge.connected && bridgeHasActiveWorkflow ? (
                    <>
                      <span
                        className="h-2 w-2 shrink-0 animate-pulse rounded-full bg-brand"
                        aria-hidden
                      />
                      <span>
                        {tMachineOrPhase(
                          asTrimmedString(bridge.activity) ||
                            asTrimmedString(bridge.machine_state),
                          phase,
                        )}
                      </span>
                    </>
                  ) : !bridge.connected && autoConnectState === "sleeping" && bridge.running ? (
                    <>
                      <span
                        className="h-2 w-2 shrink-0 rounded-full bg-ink-faint"
                        aria-hidden
                      />
                      <span>{t("dashboard.studioSleeping")}</span>
                      <Button
                        variant="secondary"
                        size="sm"
                        disabled={actionBusy !== null || nfcListenBusy !== null}
                        onClick={() => void handleBridgeNfcConnect()}
                      >
                        {t("dashboard.reconnect")}
                      </Button>
                    </>
                  ) : !bridge.connected && bridge.running ? (
                    <>
                      <span
                        className="h-2 w-2 shrink-0 rounded-full bg-accent-blue"
                        aria-hidden
                      />
                      <span>{t("dashboard.studioStandby")}</span>
                      <Button
                        variant="secondary"
                        size="sm"
                        data-testid="bridge-listen-nfc-btn"
                        disabled={actionBusy !== null || nfcListenBusy !== null}
                        onClick={() => void handleBridgeNfcConnect()}
                      >
                        <Radio className="h-3.5 w-3.5" aria-hidden />
                        {nfcListenBusy === "connect"
                          ? t("common.loading")
                          : t("dashboard.listenNfc")}
                      </Button>
                    </>
                  ) : (
                    <>
                      <span
                        className="h-2 w-2 shrink-0 rounded-full bg-accent-red"
                        aria-hidden
                      />
                      <span>{t("settings.bridgeOffline")}</span>
                    </>
                  )}
                </div>
              </div>

              {bridgeHasActiveWorkflow ? (
                <div className="mt-6 space-y-5 border-t border-line/70 pt-6">
                  <div className="grid grid-cols-2 gap-4">
                    <MatrixReadout
                      label={t("dashboard.cup")}
                      value={
                        bridgeCupG != null ? bridgeCupG.toFixed(1) : "—"
                      }
                      unit={bridgeCupG != null ? "g" : undefined}
                    />
                    <MatrixReadout
                      label={t("dashboard.water")}
                      value={
                        bridgeWaterMl != null
                          ? String(Math.round(bridgeWaterMl))
                          : "—"
                      }
                      unit={bridgeWaterMl != null ? "ml" : undefined}
                    />
                  </div>

                  <div>
                    <div className="mb-1.5 flex flex-wrap items-center justify-between gap-2 text-[11px] text-ink-muted">
                      <div className="flex flex-wrap items-center gap-2">
                        <span>{t("dashboard.workflowProgress")}</span>
                        {bridgeAnalysis.wetBrewS != null ? (
                          <span className="tabular-nums text-ink-faint">
                            {t("telemetry.wetBrew")}{" "}
                            {formatSec(bridgeAnalysis.wetBrewS)}
                          </span>
                        ) : null}
                        {!durableTerminal &&
                        bridgeAnalysis.liveFlowGps != null ? (
                          <span className="tabular-nums text-ink-faint">
                            {t("telemetry.liveFlow")}{" "}
                            {bridgeAnalysis.liveFlowGps.toFixed(2)} g/s
                          </span>
                        ) : null}
                      </div>
                      {bridgeTargetMl != null && bridgeWaterMl != null ? (
                        <span className="tabular-nums">
                          {Math.min(
                            100,
                            Math.round(
                              (bridgeWaterMl / Math.max(1, bridgeTargetMl)) *
                                100,
                            ),
                          )}
                          %
                        </span>
                      ) : null}
                    </div>
                    {bridgeTargetMl != null && bridgeWaterMl != null ? (
                      <div className="mb-3 h-1.5 overflow-hidden rounded-full bg-surface-3">
                        <div
                          className="h-full rounded-full bg-brand transition-[width] duration-300"
                          style={{
                            width: `${Math.min(
                              100,
                              Math.round(
                                (bridgeWaterMl /
                                  Math.max(1, bridgeTargetMl)) *
                                  100,
                              ),
                            )}%`,
                          }}
                        />
                      </div>
                    ) : null}
                    <LiveTelemetryChart samples={bridgeTelemetrySamples} />
                    <div className="mt-2 flex gap-3 text-[10px] text-ink-faint">
                      <span className="inline-flex items-center gap-1">
                        <span
                          className="inline-block h-1.5 w-3 rounded-sm"
                          style={{ background: "var(--color-chart-water)" }}
                        />
                        {t("dashboard.water")}
                      </span>
                      <span className="inline-flex items-center gap-1">
                        <span
                          className="inline-block h-1.5 w-3 rounded-sm"
                          style={{ background: "var(--color-chart-coffee)" }}
                        />
                        {t("dashboard.cup")}
                      </span>
                    </div>
                  </div>

                  {/* Controls hidden until stale active-workflow is acknowledged. */}
                  {trackedId &&
                  !staleMismatch &&
                  controlResolution.controlId &&
                  (!durableTerminal || recoveryRequired) ? (
                    <div className="flex flex-wrap justify-center gap-2 pt-1">
                      {controls.has("cancel") ? (
                        <Button
                          variant="secondary"
                          size="sm"
                          disabled={actionBusy !== null}
                          onClick={() => void runControl("cancel")}
                        >
                          <XCircle className="h-3.5 w-3.5" aria-hidden />
                          {actionBusy === "cancel"
                            ? t("dashboard.cancelling")
                            : t("dashboard.cancelBrew")}
                        </Button>
                      ) : null}
                      {controls.has("pause") ? (
                        <Button
                          variant="secondary"
                          size="sm"
                          disabled={actionBusy !== null}
                          onClick={() => void runControl("pause")}
                        >
                          <Pause className="h-3.5 w-3.5" aria-hidden />
                          {actionBusy === "pause"
                            ? t("dashboard.pausing")
                            : t("dashboard.pause")}
                        </Button>
                      ) : null}
                      {controls.has("resume") ? (
                        <Button
                          variant="success"
                          size="sm"
                          disabled={actionBusy !== null}
                          onClick={() => void runControl("resume")}
                        >
                          <Play className="h-3.5 w-3.5" aria-hidden />
                          {actionBusy === "resume"
                            ? t("dashboard.resuming")
                            : t("dashboard.resume")}
                        </Button>
                      ) : null}
                      {controls.has("stop") ? (
                        <Button
                          variant="danger"
                          size="sm"
                          disabled={actionBusy !== null}
                          onClick={() => void runControl("stop")}
                        >
                          <Square className="h-3.5 w-3.5" aria-hidden />
                          {actionBusy === "stop"
                            ? t("dashboard.cancelling")
                            : t("tools.stop")}
                        </Button>
                      ) : null}
                    </div>
                  ) : null}
                </div>
              ) : (
                <div className="mt-6 flex flex-col items-center gap-3">
                  <div className="flex flex-wrap items-center justify-center gap-2.5">
                    <Link
                      to="/recipes"
                      className="inline-flex h-10 items-center gap-1.5 rounded-full bg-brand px-5 text-sm font-medium text-[var(--color-brand-fg)] transition hover:brightness-105 active:brightness-95 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand/50"
                    >
                      <Beaker className="h-4 w-4" aria-hidden />
                      {t("dashboard.pickRecipe")}
                    </Link>
                    <Link
                      to="/recipes?random=1"
                      className="inline-flex h-10 items-center gap-1.5 rounded-full border border-line bg-surface-2 px-4 text-sm font-medium text-ink transition-colors hover:bg-surface-3 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand/40"
                    >
                      <Dices className="h-4 w-4 text-accent-green" aria-hidden />
                      {t("dashboard.random")}
                    </Link>
                  </div>
                  {(bridge.running && bridge.connected) ||
                  (webBluetooth.usable && !bridge.connected) ? (
                    <div className="flex flex-wrap items-center justify-center gap-3">
                      {bridge.running && bridge.connected ? (
                        <Link
                          to="/settings"
                          data-testid="bridge-stop-listen-nfc-btn"
                          className="text-xs font-medium text-ink-muted underline-offset-4 transition-colors hover:text-ink hover:underline"
                        >
                          {t("dashboard.stopListenNfc")}
                        </Link>
                      ) : null}
                      {webBluetooth.usable && !bridge.connected ? (
                        <Button
                          variant="secondary"
                          size="sm"
                          disabled={actionBusy !== null || nfcListenBusy !== null}
                          onClick={handleInlineBleConnect}
                        >
                          {t("dashboard.connectBleInline")}
                        </Button>
                      ) : null}
                    </div>
                  ) : null}
                </div>
              )}

              {bridge.last_error ? (
                <Alert tone="amber" className="mt-5">
                  {String(bridge.last_error)}
                </Alert>
              ) : null}
            </div>
          ) : (
            <EmptyMachineHint />
          )}
        </section>
      ) : null}

      {webBle ? (
        <Panel title={t("dashboard.webBle")} className="mb-4 rounded-3xl p-6 shadow-[var(--shadow-stage)] sm:p-8">
          <div className="space-y-4">
            <div className="flex flex-wrap gap-1.5">
              <StatusPill
                tone={
                  bleSnapshot.phase === "connected" ||
                  bleSnapshot.phase === "armed" ||
                  bleSnapshot.phase === "brewing" ||
                  bleSnapshot.phase === "starting" ||
                  bleSnapshot.phase === "loading"
                    ? "green"
                    : bleSnapshot.phase === "error"
                      ? "red"
                      : "neutral"
                }
              >
                {tPhase(bleSnapshot.phase)}
              </StatusPill>
              {bleSnapshot.machineStateName ? (
                <StatusPill tone="blue">
                  {tStatus(bleSnapshot.machineStateName)}
                </StatusPill>
              ) : null}
              {bleSnapshot.hasPairedDevice ? (
                <StatusPill tone="amber">
                  {bleSnapshot.deviceName || "paired"}
                </StatusPill>
              ) : null}
              {bleSnapshot.loaded ? (
                <StatusPill tone="amber">{t("status.armed")}</StatusPill>
              ) : null}
            </div>
            {bleSnapshot.hasPairedDevice ? (
              <p className="text-xs leading-relaxed text-ink-muted">
                {bleSnapshot.needsChooserToRestore
                  ? t("dashboard.pairNeedsChooser")
                  : bleSnapshot.deviceName
                    ? t("dashboard.pairedHint").replace(
                        "{name}",
                        bleSnapshot.deviceName,
                      )
                    : t("dashboard.pairedHintAnon")}
              </p>
            ) : null}

            {/* Live View–style machine hero + matrix readouts */}
            <div className="overflow-hidden rounded-2xl">
              <div className="flex flex-col items-center px-4 pb-2 pt-4">
                <img
                  src={`${import.meta.env.BASE_URL}studio-machine-close.webp`}
                  alt="xBloom Studio"
                  className="h-44 w-auto object-contain opacity-95 [filter:var(--shadow-machine)] sm:h-52"
                  draggable={false}
                />
                <div className="mt-3 text-center">
                  <div className="text-base font-semibold tracking-tight text-ink">
                    {bleSnapshot.recipeName ||
                      bleSnapshot.deviceName ||
                      "xBloom [Studio]"}
                  </div>
                  <div className="mt-0.5 text-xs text-ink-faint">
                    {tMachineOrPhase(
                      bleSnapshot.machineStateName,
                      bleSnapshot.phase,
                    )}
                    {bleSnapshot.brewElapsedMs != null && liveBrewing
                      ? ` · ${formatElapsed(bleSnapshot.brewElapsedMs)}`
                      : ""}
                  </div>
                </div>
              </div>
              {liveBrewing ? (
                <>
                  <div className="mt-4 grid grid-cols-2 gap-2 border-t border-line/70 px-4 py-5">
                    <MatrixReadout
                      label={t("dashboard.cup")}
                      value={
                        bleSnapshot.cupWeightG != null
                          ? bleSnapshot.cupWeightG.toFixed(1)
                          : "—"
                      }
                      unit={bleSnapshot.cupWeightG != null ? "g" : undefined}
                    />
                    <MatrixReadout
                      label={t("dashboard.water")}
                      value={
                        bleSnapshot.dispensedWaterMl != null
                          ? String(Math.round(bleSnapshot.dispensedWaterMl))
                          : "—"
                      }
                      unit={bleSnapshot.dispensedWaterMl != null ? "ml" : undefined}
                    />
                  </div>
                  <div className="border-t border-line/70 px-4 py-3">
                    <div className="mb-2 flex items-center justify-between text-[11px] text-ink-muted">
                      <span>{t("dashboard.liveTelemetry")}</span>
                      {bleSnapshot.targetWaterMl != null &&
                      bleSnapshot.dispensedWaterMl != null ? (
                        <span className="tabular-nums">
                          {Math.min(
                            100,
                            Math.round(
                              (bleSnapshot.dispensedWaterMl /
                                Math.max(1, bleSnapshot.targetWaterMl)) *
                                100,
                            ),
                          )}
                          %
                        </span>
                      ) : null}
                    </div>
                    {bleSnapshot.targetWaterMl != null ? (
                      <div className="mb-3 h-1.5 overflow-hidden rounded-full bg-surface-3">
                        <div
                          className="h-full rounded-full bg-brand transition-[width] duration-300"
                          style={{
                            width: `${Math.min(
                              100,
                              Math.round(
                                ((bleSnapshot.dispensedWaterMl ?? 0) /
                                  Math.max(1, bleSnapshot.targetWaterMl)) *
                                  100,
                              ),
                            )}%`,
                          }}
                        />
                      </div>
                    ) : null}
                    <LiveTelemetryChart
                      samples={bleSnapshot.telemetrySamples ?? []}
                    />
                    <div className="mt-2 flex gap-3 text-[10px] text-ink-faint">
                      <span className="inline-flex items-center gap-1">
                        <span
                          className="inline-block h-1.5 w-3 rounded-sm"
                          style={{ background: "var(--color-chart-water)" }}
                        />
                        {t("dashboard.water")}
                      </span>
                      <span className="inline-flex items-center gap-1">
                        <span
                          className="inline-block h-1.5 w-3 rounded-sm"
                          style={{ background: "var(--color-chart-coffee)" }}
                        />
                        {t("dashboard.cup")}
                      </span>
                    </div>
                  </div>
                </>
              ) : null}
            </div>

            <div className="flex flex-wrap justify-center gap-2 pt-2">
              {bleSnapshot.phase === "connecting" ? (
                <Button
                  variant="secondary"
                  size="sm"
                  disabled={actionBusy !== null}
                  onClick={() => {
                    bleSession.abortConnect();
                    setActionError(null);
                    setActionGuidance(
                      t("dashboard.connectRetryHint"),
                    );
                  }}
                >
                  {t("dashboard.cancelConnecting")}
                </Button>
              ) : bleSnapshot.phase === "idle" ||
                bleSnapshot.phase === "disconnected" ||
                bleSnapshot.phase === "error" ||
                bleSnapshot.phase === "terminal" ? (
                <>
                  <Button
                    variant="primary"
                    size="sm"
                    disabled={actionBusy !== null}
                    onClick={() => {
                      // Reuses saved pair when possible; picker only on first pair.
                      setActionError(null);
                      setActionGuidance(null);
                      void connectBle().catch((e) =>
                        setActionError(
                          e instanceof Error ? e.message : String(e),
                        ),
                      );
                    }}
                  >
                    {bleSnapshot.hasPairedDevice
                      ? t("dashboard.connectRemembered")
                      : t("dashboard.connect")}
                  </Button>
                  {bleSnapshot.hasPairedDevice ? (
                    <Button
                      variant="secondary"
                      size="sm"
                      disabled={actionBusy !== null}
                      onClick={() => {
                        setActionError(null);
                        setActionGuidance(null);
                        void connectBle({ forcePicker: true }).catch((e) =>
                          setActionError(
                            e instanceof Error ? e.message : String(e),
                          ),
                        );
                      }}
                    >
                      {t("dashboard.pickOtherDevice")}
                    </Button>
                  ) : null}
                </>
              ) : (
                <Button
                  variant="secondary"
                  size="sm"
                  disabled={actionBusy !== null}
                  onClick={handleBleReleaseClick}
                >
                  {t("dashboard.disconnect")}
                </Button>
              )}
              <Link
                to="/recipes"
                className="inline-flex h-8 items-center gap-1.5 rounded-full bg-brand px-3.5 text-xs font-medium text-[var(--color-brand-fg)] transition hover:brightness-105 active:brightness-95"
              >
                <Beaker className="h-3.5 w-3.5" aria-hidden />
                {t("dashboard.pickRecipe")}
              </Link>
              {webBleCanPause ? (
                <Button
                  variant="secondary"
                  size="sm"
                  disabled={actionBusy !== null}
                  onClick={() => void runControl("pause")}
                >
                  <Pause className="h-3.5 w-3.5" aria-hidden />
                  {actionBusy === "pause"
                    ? t("dashboard.pausing")
                    : t("dashboard.pause")}
                </Button>
              ) : null}
              {webBleCanResume ? (
                <Button
                  variant="success"
                  size="sm"
                  disabled={actionBusy !== null}
                  onClick={() => void runControl("resume")}
                >
                  <Play className="h-3.5 w-3.5" aria-hidden />
                  {actionBusy === "resume"
                    ? t("dashboard.resuming")
                    : t("dashboard.resume")}
                </Button>
              ) : null}
              {webBleCanCancel ? (
                <Button
                  variant="secondary"
                  size="sm"
                  disabled={actionBusy !== null}
                  onClick={() => void runControl("cancel")}
                >
                  <XCircle className="h-3.5 w-3.5" aria-hidden />
                  {actionBusy === "cancel"
                    ? t("dashboard.cancelling")
                    : t("dashboard.cancelBrew")}
                </Button>
              ) : null}
            </div>
          </div>
        </Panel>
      ) : null}

      {trackedId &&
      durableTerminal &&
      dismissedSummaryWorkflowId !== trackedId ? (
        <div className="mt-4">
          <FinalSummaryPanel
            summary={finalSummary}
            release={release}
            workflowId={trackedId}
            analysis={bridgeAnalysis}
            samples={bridgeTelemetrySamples}
            onDismiss={() => setDismissedSummaryWorkflowId(trackedId)}
          />
        </div>
      ) : null}

      <div className="mt-5 grid gap-3 sm:grid-cols-3">
        <Link
          to="/recipes"
          className="rounded-2xl border border-line bg-surface p-4 shadow-[var(--shadow-card)] transition-colors hover:bg-surface-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand/40"
        >
          <div className="flex items-center gap-2 text-sm font-medium text-ink">
            <Beaker className="h-4 w-4 text-accent-blue" aria-hidden />
            {t("dashboard.quickBeans")}
          </div>
          <p className="mt-1.5 text-xs leading-relaxed text-ink-muted">
            {t("dashboard.quickBeansDesc")}
          </p>
        </Link>
        <Link
          to="/recipes?random=1"
          className="rounded-2xl border border-line bg-surface p-4 shadow-[var(--shadow-card)] transition-colors hover:bg-surface-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand/40"
        >
          <div className="flex items-center gap-2 text-sm font-medium text-ink">
            <Dices className="h-4 w-4 text-accent-green" aria-hidden />
            {t("dashboard.random")}
          </div>
          <p className="mt-1.5 text-xs leading-relaxed text-ink-muted">
            {t("dashboard.randomHint")}
          </p>
        </Link>
        <Link
          to="/design"
          className="rounded-2xl border border-line bg-surface p-4 shadow-[var(--shadow-card)] transition-colors hover:bg-surface-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand/40"
        >
          <div className="flex items-center gap-2 text-sm font-medium text-ink">
            <Sparkles className="h-4 w-4 text-brand" aria-hidden />
            {t("dashboard.design")}
          </div>
          <p className="mt-1.5 text-xs leading-relaxed text-ink-muted">
            {t("dashboard.designHint")}
          </p>
        </Link>
      </div>

      {(driver === "bridge" || Boolean(trackedId) || recoveryRequired || staleMismatch) && bridge ? (
        <details
          className="group mt-5 rounded-2xl border border-line bg-surface shadow-[var(--shadow-card)]"
          open={recoveryRequired || undefined}
        >
          <summary className="flex cursor-pointer list-none items-center justify-between gap-2 px-4 py-3 text-xs font-medium text-ink-muted hover:text-ink">
            <span className="flex items-center gap-2">
              <span>{t("dashboard.techDetails")}</span>
              <StatusPill tone="blue">{connectionScope}</StatusPill>
              {events.length > 0 ? (
                <span className="tabular-nums text-[11px] text-ink-faint">
                  ({events.length})
                </span>
              ) : null}
            </span>
            <ChevronDown
              className="h-4 w-4 text-ink-faint transition-transform group-open:rotate-180"
              aria-hidden
            />
          </summary>
          <div className="space-y-4 border-t border-line px-4 pb-4 pt-3">
            <div className="flex flex-wrap gap-1.5">
              <StatusPill tone={bridge.running ? "green" : "red"}>
                {bridge.running
                  ? t("dashboard.daemonRunning")
                  : t("dashboard.daemonStopped")}
              </StatusPill>
              <StatusPill tone={bridge.connected ? "green" : "neutral"}>
                {bridge.connected
                  ? t("dashboard.machineLinked")
                  : t("dashboard.machineNotLinked")}
              </StatusPill>
              <StatusPill tone="blue">{connectionScope}</StatusPill>
            </div>
            <dl className="grid gap-x-8 gap-y-2 text-sm sm:grid-cols-2">
              <FieldRow label={t("history.machine")} value={bridge.machine ?? "-"} />
              <FieldRow
                label="Firmware"
                value={asTrimmedString(bridge.firmware) ?? "-"}
              />
              <FieldRow label={t("dashboard.connScope")} value={connectionScope} />
              <FieldRow label={t("history.source")} value={workflowSource} />
              <FieldRow
                label={t("dashboard.recovery")}
                value={
                  recoveryRequired ? "required" : recovery ? "clear" : "-"
                }
              />
              <FieldRow
                label={t("dashboard.lastBleRelease")}
                value={formatDisconnect(bridge)}
              />
              {bridge.last_disconnect_error ? (
                <FieldRow
                  label={t("dashboard.bleReleaseFailed")}
                  value={String(bridge.last_disconnect_error)}
                />
              ) : null}
              <FieldRow
                label={t("dashboard.phase")}
                value={tMachineOrPhase(asTrimmedString(bridge.activity), phase)}
              />
              <FieldRow
                label={t("dashboard.instance")}
                value={
                  asTrimmedString(bridge.instance_id)
                    ? shortId(String(bridge.instance_id), 12)
                    : "-"
                }
              />
            </dl>

            {trackedId ? (
              <div className="space-y-3 border-t border-line pt-3">
                <dl className="grid gap-x-8 gap-y-2 text-sm sm:grid-cols-2">
                  <FieldRow label={t("history.workflow")} value={shortId(trackedId, 18)} />
                  <FieldRow label={t("recipes.kind")} value={displayKind} />
                  <FieldRow
                    label={t("dashboard.phase")}
                    value={
                      asTrimmedString(summary?.state) ??
                      finalSummary.result ??
                      phase ??
                      "-"
                    }
                  />
                  <FieldRow
                    label={t("history.revision")}
                    value={
                      displayRevision ? shortId(String(displayRevision), 12) : "-"
                    }
                  />
                </dl>
                <div className="rounded-xl border border-line bg-surface-2 px-3 py-2 font-mono text-[11px] break-all text-ink">
                  {trackedId}
                </div>
                <TelemetryBlock bridge={bridge} />
                <EventTimeline events={events} />
              </div>
            ) : (
              <p className="text-xs text-ink-muted">
                {t("dashboard.noWorkflow")}
              </p>
            )}
          </div>
        </details>
      ) : null}

      <BrewConfirmDialog
        open={!!brewTarget}
        target={brewTarget}
        onClose={() => setBrewTarget(null)}
        onStarted={() => {
          setBrewTarget(null);
          bleSession.clearLastCompletedBrew();
        }}
      />
    </div>
  );
}

function FinalSummaryPanel({
  summary,
  release,
  workflowId,
  analysis,
  samples,
  onDismiss,
}: {
  summary: ReturnType<typeof buildFinalSummary>;
  release: ReturnType<typeof bleReleaseLabel>;
  workflowId: string;
  analysis?: BrewTelemetryAnalysis | null;
  samples?: TelemetrySample[];
  onDismiss?: () => void;
}) {
  const { t } = useI18n();
  const [showCurve, setShowCurve] = useState(false);

  useEffect(() => {
    setShowCurve(false);
  }, [workflowId]);

  const result = summary.result || "terminal";
  const tone =
    result === "completed" || result === "complete"
      ? "green"
      : result === "failed" || result === "error"
        ? "red"
        : "neutral";
  const hasCurve = (samples?.length ?? 0) > 1;

  return (
    <section
      className="rounded-2xl border border-line bg-surface p-5 shadow-[var(--shadow-card)]"
      data-testid="last-brew-summary"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <h3 className="text-sm font-semibold tracking-tight text-ink">
            {t("dashboard.lastBrewTitle")}
          </h3>
          <StatusPill tone={tone}>{result}</StatusPill>
          {release.kind === "released" ? (
            <StatusPill tone="green">{release.text}</StatusPill>
          ) : null}
          {release.kind === "finishing" ? (
            <StatusPill tone="amber">{release.text}</StatusPill>
          ) : null}
          {release.kind === "failed" ? (
            <StatusPill tone="red">{release.text}</StatusPill>
          ) : null}
        </div>
        {onDismiss ? (
          <button
            type="button"
            onClick={onDismiss}
            aria-label={t("common.close")}
            className="inline-flex h-7 w-7 items-center justify-center rounded-full text-ink-faint transition-colors hover:bg-surface-2 hover:text-ink"
          >
            <X className="h-4 w-4" aria-hidden />
          </button>
        ) : null}
      </div>
      <dl className="mt-3 grid gap-x-8 gap-y-2 text-sm sm:grid-cols-2">
        <FieldRow label={t("dashboard.phase")} value={summary.result ?? "-"} />
        <FieldRow
          label={t("history.when")}
          value={formatFinishedAt(summary.finishedAt)}
        />
        <FieldRow
          label={t("dashboard.water")}
          value={formatWaterLine(
            summary.dispensedWaterMl,
            summary.targetWaterMl,
          )}
        />
        <FieldRow
          label={t("dashboard.cup")}
          value={
            summary.cupDeltaG != null
              ? `${formatMaybeNumber(summary.cupDeltaG)} g`
              : "-"
          }
        />
        <FieldRow label={t("history.workflow")} value={shortId(workflowId, 14)} />
      </dl>
      {analysis && analysis.verdict !== "insufficient" ? (
        <div className="mt-3 border-t border-line pt-2.5">
          <DrawdownDiagnosisStrip analysis={analysis} />
        </div>
      ) : null}
      {hasCurve && showCurve ? (
        <div className="mt-3 border-t border-line pt-3">
          <LiveTelemetryChart samples={samples!} />
          <div className="mt-2 flex gap-3 text-[10px] text-ink-faint">
            <span className="inline-flex items-center gap-1">
              <span
                className="inline-block h-1.5 w-3 rounded-sm"
                style={{ background: "var(--color-chart-water)" }}
              />
              {t("dashboard.water")}
            </span>
            <span className="inline-flex items-center gap-1">
              <span
                className="inline-block h-1.5 w-3 rounded-sm"
                style={{ background: "var(--color-chart-coffee)" }}
              />
              {t("dashboard.cup")}
            </span>
          </div>
        </div>
      ) : null}
      <div className="mt-3 flex flex-wrap items-center gap-3">
        <Link
          to="/history"
          className="text-sm font-medium text-brand hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand/40"
        >
          {t("dashboard.viewHistory")}
        </Link>
        {hasCurve ? (
          <Button
            size="sm"
            variant="secondary"
            onClick={() => setShowCurve((v) => !v)}
          >
            {showCurve ? t("dashboard.hideCurve") : t("dashboard.showCurve")}
          </Button>
        ) : null}
      </div>
    </section>
  );
}

function formatFinishedAt(value: string | number | null | undefined): string {
  if (value == null || value === "") return "-";
  if (typeof value === "number") return formatEpochSeconds(value);
  const t = Date.parse(value);
  if (Number.isFinite(t)) {
    try {
      return new Date(t).toLocaleString();
    } catch {
      return String(value);
    }
  }
  return String(value);
}

function formatWaterLine(
  dispensed: number | null,
  target: number | null,
): string {
  if (dispensed == null && target == null) return "-";
  if (dispensed != null && target != null) {
    return `${formatMaybeNumber(dispensed)} / ${formatMaybeNumber(target)} ml`;
  }
  if (dispensed != null) return `${formatMaybeNumber(dispensed)} ml`;
  return `target ${formatMaybeNumber(target)} ml`;
}

function TelemetryBlock({ bridge }: { bridge: BridgeState | null }) {
  const { t, tStatus } = useI18n();
  if (!bridge) return null;
  const tel =
    bridge.telemetry && typeof bridge.telemetry === "object"
      ? (bridge.telemetry as Record<string, unknown>)
      : null;
  const targets =
    bridge.targets && typeof bridge.targets === "object"
      ? (bridge.targets as Record<string, unknown>)
      : null;
  const progress =
    bridge.liquid_progress && typeof bridge.liquid_progress === "object"
      ? (bridge.liquid_progress as Record<string, unknown>)
      : null;

  const water =
    pickNumber(progress, ["dispensed_water_ml", "water_ml"]) ??
    pickNumber(tel, [
      "water_peak_ml",
      "water_ml",
      "dispensed_water_peak_ml",
      "dispensed_water_ml",
    ]);
  const target =
    pickNumber(progress, ["target_dispensed_water_ml"]) ??
    pickNumber(targets, ["target_dispensed_water_ml", "volume_ml"]);
  const remaining = pickNumber(progress, ["remaining_ml"]);
  const cup =
    pickNumber(progress, ["cup_delta_g"]) ??
    pickNumber(tel, ["cup_delta_peak_g", "coffee_g", "cup_weight_g"]);
  const machineState = asTrimmedString(bridge.machine_state);

  if (
    water == null &&
    target == null &&
    cup == null &&
    !machineState &&
    !bridge.phase
  ) {
    return null;
  }

  return (
    <div>
      <h3 className="mb-2 text-xs font-medium text-ink-muted">
        {t("dashboard.liveTelemetry")}
      </h3>
      <dl className="grid gap-2 text-sm sm:grid-cols-2">
        <FieldRow
          label={t("dashboard.phase")}
          value={machineState ? tStatus(machineState) : "-"}
        />
        <FieldRow
          label={t("dashboard.water")}
          value={
            water != null
              ? `${formatMaybeNumber(water)} ml${
                  target != null ? ` / ${formatMaybeNumber(target)} ml` : ""
                }`
              : target != null
                ? `target ${formatMaybeNumber(target)} ml`
                : "-"
          }
        />
        <FieldRow
          label={t("dashboard.remaining")}
          value={
            remaining != null ? `${formatMaybeNumber(remaining)} ml` : "-"
          }
        />
        <FieldRow
          label={t("dashboard.cup")}
          value={cup != null ? `${formatMaybeNumber(cup)} g` : "-"}
        />
      </dl>
    </div>
  );
}

function EventTimeline({ events }: { events: BridgeEvent[] }) {
  const { t } = useI18n();
  if (!events.length) {
    return (
      <div>
        <h3 className="mb-2 text-xs font-medium text-ink-muted">
          {t("dashboard.durableEvents")}
        </h3>
        <p className="text-xs text-ink-faint">
          {t("dashboard.noDurableEvents")}
        </p>
      </div>
    );
  }
  // Show newest last; cap already applied in merge.
  const rows = events.slice(-40);
  return (
    <div>
      <h3 className="mb-2 text-xs font-medium text-ink-muted">
        {t("dashboard.durableEvents")}
        <span className="ml-1 font-normal text-ink-faint">
          ({events.length})
        </span>
      </h3>
      <ol className="max-h-64 space-y-1 overflow-auto rounded-xl border border-line bg-surface-2 p-2 text-xs">
        {rows.map((ev) => {
          const seq = Number(ev.seq);
          const type =
            asTrimmedString(ev.event_type) ||
            asTrimmedString(ev.state_name) ||
            "event";
          const when =
            ev.created_at != null ? formatEventTime(ev.created_at) : "";
          const key = ev.id != null ? String(ev.id) : `${seq}-${type}`;
          return (
            <li
              key={key}
              className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5 border-b border-line/70 py-1.5 last:border-0"
            >
              <span className="font-mono text-ink-faint">#{seq}</span>
              <span className="font-medium text-ink">{type}</span>
              {when ? (
                <span className="text-ink-faint">{when}</span>
              ) : null}
              {ev.payload && typeof ev.payload === "object" ? (
                <span className="basis-full truncate text-ink-muted">
                  {summarizePayload(ev.payload as Record<string, unknown>)}
                </span>
              ) : null}
            </li>
          );
        })}
      </ol>
    </div>
  );
}

function summarizePayload(payload: Record<string, unknown>): string {
  const parts: string[] = [];
  for (const key of [
    "result",
    "activity",
    "release_reason",
    "state",
    "phase",
    "dispensed_water_ml",
    "cup_delta_g",
  ] as const) {
    if (payload[key] != null && payload[key] !== "") {
      parts.push(`${key}=${String(payload[key])}`);
    }
  }
  if (!parts.length) {
    const keys = Object.keys(payload).slice(0, 3);
    return keys.map((k) => `${k}=${String(payload[k])}`).join(" ");
  }
  return parts.join(" ");
}

function formatEventTime(value: string | number): string {
  if (typeof value === "number") return formatEpochSeconds(value);
  const t = Date.parse(value);
  if (Number.isFinite(t)) {
    try {
      return new Date(t).toLocaleString();
    } catch {
      return value;
    }
  }
  return value;
}

function formatSec(seconds: number): string {
  const s = Math.max(0, Math.round(seconds));
  const m = Math.floor(s / 60);
  const r = s % 60;
  return `${m}:${String(r).padStart(2, "0")}`;
}

function DrawdownDiagnosisStrip({
  analysis,
}: {
  analysis: BrewTelemetryAnalysis;
}) {
  const { t } = useI18n();
  const verdictMeta: Record<
    Exclude<BrewTelemetryAnalysis["verdict"], "insufficient">,
    { tone: "green" | "amber" | "blue"; label: string }
  > = {
    smooth: { tone: "green", label: t("telemetry.verdictSmooth") },
    slow_clog: { tone: "amber", label: t("telemetry.verdictSlowClog") },
    fast: { tone: "blue", label: t("telemetry.verdictFast") },
  };
  if (analysis.verdict === "insufficient") return null;
  const meta = verdictMeta[analysis.verdict];
  const parts: string[] = [];
  if (analysis.wetBrewS != null) {
    parts.push(`${t("telemetry.wetBrew")} ${formatSec(analysis.wetBrewS)}`);
  }
  if (analysis.drawdownTailS != null) {
    parts.push(`${t("telemetry.tailDrawdown")} ${analysis.drawdownTailS}s`);
  }
  if (analysis.retentionRatio != null) {
    parts.push(`${t("telemetry.retention")} ${analysis.retentionRatio}×`);
  }
  return (
    <div
      className="flex flex-wrap items-center gap-2 text-xs"
      data-testid="drawdown-diagnosis"
    >
      <StatusPill tone={meta.tone}>{meta.label}</StatusPill>
      <span className="tabular-nums text-ink-muted">{parts.join(" · ")}</span>
    </div>
  );
}

function formatElapsed(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  const m = Math.floor(s / 60);
  const r = s % 60;
  return `${m}:${String(r).padStart(2, "0")}`;
}

function LiveTelemetryChart({
  samples,
}: {
  samples: Array<{
    t: number;
    cupWeightG?: number | null;
    dispensedWaterMl?: number | null;
  }>;
}) {
  const { t } = useI18n();
  const w = 320;
  const h = 72;
  const pad = 4;
  if (samples.length < 2) {
    return (
      <p className="text-[11px] text-ink-faint">
        {t("dashboard.collectingTelemetry")}
      </p>
    );
  }
  const xs = samples.map((s) => s.t);
  const water = samples.map((s) => s.dispensedWaterMl ?? 0);
  const cup = samples.map((s) => s.cupWeightG ?? 0);
  const tMin = Math.min(...xs);
  const tMax = Math.max(...xs) || 1;
  const wMax = Math.max(...water, 1);
  const cMax = Math.max(...cup, 1);
  // Shared Y scale (ml ≈ g) so dripper water accumulation is visible directly.
  const yMax = Math.max(wMax, cMax, 1);
  const pathFor = (vals: number[], vmax: number) =>
    vals
      .map((v, i) => {
        const x =
          pad + ((xs[i]! - tMin) / (tMax - tMin || 1)) * (w - pad * 2);
        const y = h - pad - (v / vmax) * (h - pad * 2);
        return `${i === 0 ? "M" : "L"}${x.toFixed(1)},${y.toFixed(1)}`;
      })
      .join(" ");
  const gridY1 = pad + (h - pad * 2) * 0.33;
  const gridY2 = pad + (h - pad * 2) * 0.66;
  return (
    <svg
      viewBox={`0 0 ${w} ${h}`}
      className="w-full rounded-xl border border-line"
      style={{ backgroundColor: "var(--color-chart-bg)" }}
      role="img"
      aria-label="Live brew telemetry"
    >
      <line
        x1={pad}
        y1={gridY1.toFixed(1)}
        x2={w - pad}
        y2={gridY1.toFixed(1)}
        stroke="var(--color-chart-grid)"
        strokeDasharray="3 3"
        strokeWidth="1"
      />
      <line
        x1={pad}
        y1={gridY2.toFixed(1)}
        x2={w - pad}
        y2={gridY2.toFixed(1)}
        stroke="var(--color-chart-grid)"
        strokeDasharray="3 3"
        strokeWidth="1"
      />
      <path
        d={pathFor(water, yMax)}
        fill="none"
        stroke="var(--color-chart-water)"
        strokeWidth="1.75"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <path
        d={pathFor(cup, yMax)}
        fill="none"
        stroke="var(--color-chart-coffee)"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function formatDisconnect(bridge: BridgeState): string {
  const reason = asTrimmedString(bridge.last_disconnect_reason);
  const time = bridge.last_disconnect_time;
  if (!reason && time == null) return "-";
  const when =
    time != null
      ? typeof time === "number"
        ? formatEpochSeconds(time)
        : String(time)
      : "";
  if (reason && when) return `${reason} @ ${when}`;
  return reason || when || "-";
}

function formatRecoveryDetail(detail: Record<string, unknown>): string {
  const reason = asTrimmedString(detail.reason);
  const phase = asTrimmedString(detail.phase);
  const msg = asTrimmedString(detail.message) || asTrimmedString(detail.error);
  return [reason, phase, msg].filter(Boolean).join(" | ") || "See bridge status";
}

function FieldRow({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex justify-between gap-3">
      <dt className="text-ink-muted">{label}</dt>
      <dd className="truncate text-right text-ink">{value}</dd>
    </div>
  );
}

function EmptyMachineHint({ compact = false }: { compact?: boolean }) {
  return (
    <div className={compact ? "" : "py-2"}>
      <img
        src={`${import.meta.env.BASE_URL}studio-machine.png`}
        alt="xBloom Studio"
        className={`mx-auto opacity-90 ${compact ? "h-16" : "h-24"} w-auto`}
        draggable={false}
      />
    </div>
  );
}
