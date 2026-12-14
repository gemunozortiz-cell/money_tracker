/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * Cloud sync of the portfolio with Supabase.
 * Cloud is source-of-truth when signed in; localStorage stays in sync as offline cache.
 *  (1)   on sign-in: load the cloud snapshot (or seed it from the device)
 *  (1.5) Realtime: apply newer changes written by other devices
 *  (2)   on every change: write the device cache + debounced upsert to the cloud
 *  (3)   on hide/close: flush a pending write with fetch+keepalive
 */

import { useState, useEffect, useRef, type Dispatch, type SetStateAction } from "react";
import { supabase } from "../lib/supabase";
import { INITIAL_STATE, PORTFOLIO_STORAGE_KEY, type PortfolioState } from "../lib/portfolioState";
import { mergeLocalAdditions } from "../lib/mergePortfolio";

/**
 * offline  – not signed in (device-only mode)
 * loading  – first read of the cloud copy in progress
 * retrying – the first read failed; working on the device copy, retrying (nothing is uploaded)
 * syncing  – saving a change to the cloud
 * synced   – cloud and device agree
 * error    – a save failed (the change stays on the device)
 */
export type SyncStatus = "offline" | "loading" | "retrying" | "syncing" | "synced" | "error";

export function useCloudSync(
  userId: string | null,
  state: PortfolioState,
  setState: Dispatch<SetStateAction<PortfolioState>>
): { syncStatus: SyncStatus; lastSyncedAt: Date | null } {
  // Cloud is source-of-truth when signed in. localStorage stays in sync as offline cache.
  const [syncStatus, setSyncStatus] = useState<SyncStatus>("offline");
  const [lastSyncedAt, setLastSyncedAt] = useState<Date | null>(null);
  const hasLoadedFromCloudRef = useRef<boolean>(false);
  const cloudWriteTimerRef = useRef<number | null>(null);
  // When true, the current state update came from a Realtime push from another device
  // (or the same device's own write echo) — skip writing it back to avoid loops.
  const applyingRealtimeRef = useRef<boolean>(false);
  // Latest cloud `updated_at` (ms) we've applied or written. Guards against a
  // stale Realtime push (e.g. a delayed echo of an older state, or another
  // device that was behind) overwriting a newer local edit — the "expense
  // appears then vanishes" class of bug.
  const lastUpdatedAtRef = useRef<number>(0);

  // Latest local state, readable from async callbacks without re-subscribing.
  const stateRef = useRef(state);
  stateRef.current = state;

  // (1) On sign-in: read the cloud snapshot.
  // SAFETY RULE: nothing is ever written to the cloud until this read has
  // succeeded at least once. If it fails (Supabase down, timeout, no signal),
  // the app keeps working on the device copy and retries with backoff, on
  // reconnect and when the app comes back to the foreground. Things captured
  // meanwhile are merged into the cloud copy (never the other way around).
  useEffect(() => {
    hasLoadedFromCloudRef.current = false;
    if (!userId || !supabase) {
      setSyncStatus("offline");
      return;
    }

    setSyncStatus("loading");
    let cancelled = false;
    let inFlight = false;
    let attempt = 0;
    let retryTimer: number | undefined;
    // What this device had when it last agreed with the cloud (its cache at sign-in).
    const base: PortfolioState = stateRef.current;

    const tryLoad = async () => {
      if (cancelled || inFlight || hasLoadedFromCloudRef.current) return;
      inFlight = true;
      attempt++;
      window.clearTimeout(retryTimer);
      try {
        const { data, error } = await supabase!
          .from("portfolios")
          .select("state, updated_at")
          .eq("user_id", userId)
          .maybeSingle();

        if (cancelled) return;
        if (error) throw error;

        if (data?.state && Object.keys(data.state).length > 0) {
          // Cloud has a saved portfolio → it wins, keeping anything ADDED on
          // this device since sign-in (e.g. captured while the cloud was down).
          const cloud: PortfolioState = { ...INITIAL_STATE, ...data.state };
          setState(prev => {
            const { state: merged, keptLocalAdditions, droppedLocalEdits } = mergeLocalAdditions(base, prev, cloud);
            if (keptLocalAdditions || droppedLocalEdits) {
              console.warn(`[Sync] Fusión con la nube: ${keptLocalAdditions} agregado(s) en este dispositivo se conservan; ${droppedLocalEdits} edición(es) local(es) descartadas.`);
            }
            return { ...merged, currentDateOffsetDays: prev.currentDateOffsetDays };
          });
        } else {
          // Cloud is empty → push whatever we have locally up (first-time setup)
          const { error: upsertErr } = await supabase!.from("portfolios").upsert({
            user_id: userId,
            state: stateRef.current
          });
          if (upsertErr) throw upsertErr;
        }

        if (data?.updated_at) lastUpdatedAtRef.current = new Date(data.updated_at).getTime();
        hasLoadedFromCloudRef.current = true;
        setSyncStatus("synced");
        setLastSyncedAt(new Date());
      } catch (e: any) {
        if (cancelled) return;
        // Exponential backoff: 2s, 4s, 8s, 16s, then every 30s.
        const delay = Math.min(30000, 2000 * 2 ** (attempt - 1));
        console.error(`Supabase initial load failed (intento ${attempt}, reintento en ${delay / 1000}s):`, e?.message || e);
        setSyncStatus("retrying");
        retryTimer = window.setTimeout(tryLoad, delay);
      } finally {
        inFlight = false;
      }
    };

    const retryNow = () => {
      if (!cancelled && !hasLoadedFromCloudRef.current) void tryLoad();
    };
    const onVisible = () => {
      if (document.visibilityState === "visible") retryNow();
    };
    window.addEventListener("online", retryNow);
    document.addEventListener("visibilitychange", onVisible);
    void tryLoad();

    return () => {
      cancelled = true;
      window.clearTimeout(retryTimer);
      window.removeEventListener("online", retryNow);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [userId]);

  // (1.5) Subscribe to Realtime changes — auto-update when another device writes
  useEffect(() => {
    if (!userId || !supabase) return;
    console.log("[Realtime] Setting up subscription for user", userId);

    const channel = supabase
      .channel(`portfolio-${userId}`)
      .on(
        "postgres_changes",
        {
          event: "*", // INSERT or UPDATE
          schema: "public",
          table: "portfolios",
          filter: `user_id=eq.${userId}`
        },
        (payload: any) => {
          console.log("[Realtime] Event received:", payload?.eventType, payload?.new?.updated_at);
          const incoming = payload?.new?.state;
          if (!incoming) {
            console.log("[Realtime] No state in payload, ignoring");
            return;
          }
          // Until the initial read succeeds, the merge in (1) owns reconciliation:
          // applying a push here would silently drop things captured offline.
          if (!hasLoadedFromCloudRef.current) {
            console.log("[Realtime] Initial cloud read pending, ignoring push");
            return;
          }
          // Ignore stale pushes (delayed echoes or a device that was behind):
          // only apply state strictly newer than what we've already got.
          const incomingTs = payload?.new?.updated_at ? new Date(payload.new.updated_at).getTime() : 0;
          if (incomingTs && incomingTs <= lastUpdatedAtRef.current) {
            console.log("[Realtime] Ignoring stale/echo push (not newer than local)");
            return;
          }
          setState(prev => {
            // Compare without `currentDateOffsetDays` (that's device-local for the time machine)
            const stripOffset = (s: any) => {
              const { currentDateOffsetDays, ...rest } = s || {};
              return JSON.stringify(rest);
            };
            if (stripOffset(prev) === stripOffset(incoming)) {
              console.log("[Realtime] State unchanged, skipping (echo from this device)");
              return prev;
            }
            console.log("[Realtime] Applying remote state change");
            applyingRealtimeRef.current = true;
            return {
              ...INITIAL_STATE,
              ...incoming,
              currentDateOffsetDays: prev.currentDateOffsetDays // keep local time machine
            };
          });
          if (incomingTs) lastUpdatedAtRef.current = incomingTs;
          setLastSyncedAt(new Date(payload.new.updated_at || Date.now()));
          setSyncStatus("synced");
        }
      )
      .subscribe((status: string, err?: Error) => {
        console.log("[Realtime] Subscription status:", status);
        if (err) console.error("[Realtime] Subscription error:", err);
      });

    return () => {
      console.log("[Realtime] Removing subscription");
      supabase.removeChannel(channel);
    };
  }, [userId]);

  // (2) On every state change: write to localStorage (always) + debounced upsert to cloud (if signed in)
  useEffect(() => {
    try {
      localStorage.setItem(PORTFOLIO_STORAGE_KEY, JSON.stringify(state));
    } catch (e) {
      console.error("Could not write portfolio state to localStorage:", e);
    }

    if (!userId || !supabase || !hasLoadedFromCloudRef.current) return;

    // Skip cloud write if this state update came from a Realtime push
    if (applyingRealtimeRef.current) {
      applyingRealtimeRef.current = false;
      return;
    }

    if (cloudWriteTimerRef.current) window.clearTimeout(cloudWriteTimerRef.current);
    setSyncStatus("syncing");
    // 150ms debounce: fast enough that user can't refresh between action and write,
    // slow enough to batch micro-rapid updates into a single Supabase call.
    cloudWriteTimerRef.current = window.setTimeout(async () => {
      try {
        const { data: up, error } = await supabase
          .from("portfolios")
          .upsert({ user_id: userId, state })
          .select("updated_at")
          .maybeSingle();
        if (error) throw error;
        // Advance our watermark so the Realtime echo of THIS write is ignored.
        if (up?.updated_at) lastUpdatedAtRef.current = new Date(up.updated_at).getTime();
        setSyncStatus("synced");
        setLastSyncedAt(new Date());
      } catch (e: any) {
        console.error("Supabase sync failed:", e?.message || e);
        setSyncStatus("error");
      }
    }, 150);
  }, [state, userId]);

  // Safety net: if the user refreshes/closes the tab DURING a pending write,
  // flush the localStorage version to Supabase synchronously via fetch+keepalive.
  // This catches the edge case where someone hits Ctrl+R extremely fast after an action.
  useEffect(() => {
    if (!userId || !supabase) return;
    const handler = () => {
      if (!cloudWriteTimerRef.current) return;
      // Same safety rule as (1): never upload before the cloud copy was read.
      if (!hasLoadedFromCloudRef.current) return;
      window.clearTimeout(cloudWriteTimerRef.current);
      cloudWriteTimerRef.current = null;
      try {
        const stateRaw = localStorage.getItem(PORTFOLIO_STORAGE_KEY);
        if (!stateRaw) return;
        const sessionRaw = Object.keys(localStorage).find(k => k.startsWith("sb-") && k.endsWith("-auth-token"));
        if (!sessionRaw) return;
        const session = JSON.parse(localStorage.getItem(sessionRaw) || "null");
        const accessToken = session?.access_token;
        if (!accessToken) return;
        const url = `${import.meta.env.VITE_SUPABASE_URL}/rest/v1/portfolios`;
        fetch(url, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "apikey": import.meta.env.VITE_SUPABASE_ANON_KEY,
            "Authorization": `Bearer ${accessToken}`,
            "Prefer": "resolution=merge-duplicates"
          },
          body: JSON.stringify({ user_id: userId, state: JSON.parse(stateRaw) }),
          keepalive: true
        }).catch(() => {});
      } catch {
        /* best-effort */
      }
    };
    // iOS Safari/PWA does NOT reliably fire `beforeunload`. `pagehide` and
    // `visibilitychange`→hidden DO fire when the app is backgrounded or closed,
    // so we flush any pending write there too. Without this, an expense added
    // right before switching apps never reaches the cloud and "disappears".
    const onHide = () => { if (document.visibilityState === "hidden") handler(); };
    window.addEventListener("beforeunload", handler);
    window.addEventListener("pagehide", handler);
    document.addEventListener("visibilitychange", onHide);
    return () => {
      window.removeEventListener("beforeunload", handler);
      window.removeEventListener("pagehide", handler);
      document.removeEventListener("visibilitychange", onHide);
    };
  }, [userId]);

  return { syncStatus, lastSyncedAt };
}
