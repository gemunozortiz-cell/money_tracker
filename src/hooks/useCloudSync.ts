/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * Cloud sync of the portfolio with Supabase (safe between iPhone and PC).
 *
 * Model
 *  - "base": the last cloud version this device agreed with ({ updatedAt, state }).
 *    It is kept in localStorage too, so changes that never reached the cloud
 *    (app closed offline, rejected save) are recognised as such on next open.
 *  - "dirty": the local portfolio differs from the base → there is something to save.
 *  - Every save goes through the Supabase function save_portfolio(state, base
 *    version). If the cloud changed meanwhile, the server refuses and returns
 *    the current cloud copy; the app then merges (additions on both sides are
 *    kept, edit/delete conflicts → cloud wins + notice) and saves again.
 *  - All cloud operations run one at a time (a small queue), so a refresh, a
 *    realtime push and a save can never interleave.
 *
 * Moments
 *  (1)   sign-in: read the cloud (nothing is uploaded until this succeeds; retries with backoff)
 *  (1.5) realtime: apply newer versions written by other devices
 *  (1.6) back to foreground / reconnect: re-read the cloud before saving
 *  (2)   every change: device cache + debounced conditional save
 *  (3)   hide/close: if (and only if) there is an unsaved change, send it with fetch+keepalive
 */

import { useState, useEffect, useMemo, useRef, type Dispatch, type SetStateAction } from "react";
import { supabase } from "../lib/supabase";
import { INITIAL_STATE, SYNC_BASE_STORAGE_KEY, baseKeyFor, cacheKeyFor, type PortfolioState } from "../lib/portfolioState";
import { mergeWithCloud } from "../lib/mergePortfolio";
import { migratePortfolio } from "../lib/rates";

/**
 * offline  – not signed in (device-only mode)
 * loading  – first read of the cloud copy in progress
 * retrying – the first read failed; working on the device copy, retrying (nothing is uploaded)
 * syncing  – saving a change to the cloud
 * synced   – cloud and device agree
 * error    – a save failed (the change stays on the device and is retried)
 */
export type SyncStatus = "offline" | "loading" | "retrying" | "syncing" | "synced" | "error";

/** One copy in the cloud history (Supabase portfolios_history), with a summary. */
export type PortfolioVersion = {
  id: number;
  saved_at: string;
  reason: string;
  cuentas: number;
  tarjetas: number;
  gastos: number;
  movimientos: number;
  inversiones: number;
};

export const MISSING_RESTORE_SQL =
  "Falta instalar en Supabase el archivo supabase/03_restaurar_y_reemplazar.sql.";

export { SYNC_BASE_STORAGE_KEY };
export const CONFLICT_NOTICE = "Tu último cambio no se guardó porque se actualizó desde otro dispositivo.";

type Base = { updatedAt: string | null; state: PortfolioState };

// Every portfolio read from the cloud gets the current shape (e.g. rate schedules, lib/rates).
const normalize = (s: any): PortfolioState => migratePortfolio({ ...INITIAL_STATE, ...(s || {}) });

/** Same portfolio content, ignoring the device-local time machine offset. */
export function sameContent(a: any, b: any): boolean {
  const keys = new Set([...Object.keys(a || {}), ...Object.keys(b || {})]);
  keys.delete("currentDateOffsetDays");
  for (const k of keys) if (JSON.stringify(a?.[k]) !== JSON.stringify(b?.[k])) return false;
  return true;
}

/** Postgres/PostgREST/Realtime timestamps → ms (formats differ slightly between them). */
export function versionMs(v: string | null | undefined): number {
  if (!v) return 0;
  const iso = v.replace(" ", "T").replace(/([+-]\d\d)$/, "$1:00");
  return Date.parse(iso) || 0;
}

const isMissingFunction = (e: any) =>
  e?.code === "PGRST202" || e?.code === "42883" || /could not find the function/i.test(e?.message || "");

function readPersistedBase(userId: string): Base | null {
  try {
    const b = JSON.parse(localStorage.getItem(baseKeyFor(userId)) || "null");
    if (b && b.userId === userId && b.state && typeof b.state === "object") {
      return { updatedAt: b.updatedAt ?? null, state: migratePortfolio(b.state) };
    }
  } catch {
    /* ignore */
  }
  return null;
}

export function useCloudSync(
  userId: string | null | undefined,
  state: PortfolioState,
  setState: Dispatch<SetStateAction<PortfolioState>>
): {
  syncStatus: SyncStatus;
  lastSyncedAt: Date | null;
  /** This device has changes the cloud doesn't have yet (survives closing the app). */
  hasPendingChanges: boolean;
  /** Retry right now (first read, re-read + save). */
  syncNow: () => void;
  syncNotice: string | null;
  dismissSyncNotice: () => void;
  /**
   * Replace the WHOLE portfolio (import, clear, demo). Signed in: a copy of the
   * current cloud version is saved to the history first, in the same step.
   */
  replacePortfolio: (next: PortfolioState, reason: string) => Promise<void>;
  /** Go back to a copy from the cloud history (the current one is saved first). */
  restoreVersion: (id: number) => Promise<void>;
  listVersions: () => Promise<PortfolioVersion[]>;
} {
  const [syncStatus, setSyncStatus] = useState<SyncStatus>("offline");
  const [lastSyncedAt, setLastSyncedAt] = useState<Date | null>(null);
  const [syncNotice, setSyncNotice] = useState<string | null>(null);
  const [baseTick, setBaseTick] = useState(0); // re-render when the base changes

  const stateRef = useRef(state);
  stateRef.current = state;
  const userRef = useRef(userId);
  userRef.current = userId;

  const loadedRef = useRef(false); // first cloud read succeeded
  const baseRef = useRef<Base | null>(null);
  const saveTimerRef = useRef<number | undefined>(undefined);
  const retryTimerRef = useRef<number | undefined>(undefined);
  const queueRef = useRef<Promise<void>>(Promise.resolve());
  const conflictStreakRef = useRef(0);
  const warnedLegacyRef = useRef(false);
  const wakeUpRef = useRef<(() => void) | null>(null);

  // ---------------------------------------------------------------- helpers
  const isDirty = () => !!baseRef.current && !sameContent(stateRef.current, baseRef.current.state);

  const setBase = (uid: string, updatedAt: string | null, s: PortfolioState) => {
    baseRef.current = { updatedAt, state: s };
    setBaseTick(t => t + 1);
    try {
      localStorage.setItem(baseKeyFor(uid), JSON.stringify({ userId: uid, updatedAt, state: s }));
    } catch {
      /* storage full: the in-memory base still protects this session */
    }
  };

  /** Run cloud operations strictly one after another. */
  const enqueue = (task: () => Promise<void>) => {
    queueRef.current = queueRef.current.then(task).catch(e => console.error("[Sync]", e?.message || e));
    return queueRef.current;
  };

  /**
   * Take a cloud version as the new base, keeping what this device ADDED since
   * the previous base. Local edits/deletions the cloud doesn't reflect are
   * discarded (cloud wins) and the user is told.
   */
  const adoptCloud = (uid: string, cloudRaw: any, updatedAt: string | null) => {
    const cloud = normalize(cloudRaw);
    const mergeBase = baseRef.current?.state ?? stateRef.current;
    const preview = mergeWithCloud(mergeBase, stateRef.current, cloud);
    if (preview.keptLocalAdditions || preview.keptLocalEdits || preview.droppedLocalEdits) {
      console.warn(
        `[Sync] Fusión con la nube: se conservan ${preview.keptLocalAdditions} agregado(s) y ` +
          `${preview.keptLocalEdits} cambio(s) de este dispositivo; ${preview.droppedLocalEdits} conflicto(s) (ganó la nube).`
      );
    }
    setState(prev => {
      const { state: merged } = mergeWithCloud(mergeBase, prev, cloud);
      return { ...merged, currentDateOffsetDays: prev.currentDateOffsetDays };
    });
    setBase(uid, updatedAt, cloud);
    if (preview.droppedLocalEdits > 0) setSyncNotice(CONFLICT_NOTICE);
  };

  const scheduleSave = (uid: string, delay = 150) => {
    window.clearTimeout(saveTimerRef.current);
    saveTimerRef.current = window.setTimeout(() => {
      saveTimerRef.current = undefined;
      void enqueue(() => saveNow(uid));
    }, delay);
  };

  const scheduleRetry = (uid: string, delay = 15000) => {
    window.clearTimeout(retryTimerRef.current);
    retryTimerRef.current = window.setTimeout(() => scheduleSave(uid, 0), delay);
  };

  // Old-style blind save, only used if the save_portfolio function isn't installed yet.
  const legacySave = async (uid: string, toSave: PortfolioState) => {
    if (!warnedLegacyRef.current) {
      warnedLegacyRef.current = true;
      console.warn("[Sync] save_portfolio no existe en Supabase: usando guardado sin verificación de versión.");
    }
    const { data, error } = await supabase!
      .from("portfolios")
      .upsert({ user_id: uid, state: toSave })
      .select("updated_at")
      .maybeSingle();
    if (error) throw error;
    setBase(uid, data?.updated_at ?? null, toSave);
  };

  const saveNow = async (uid: string) => {
    if (!supabase || userRef.current !== uid || !loadedRef.current || !baseRef.current) return;
    if (!isDirty()) {
      setSyncStatus("synced");
      return;
    }
    const toSave = stateRef.current;
    const base = baseRef.current;
    setSyncStatus("syncing");
    try {
      const { data, error } = await supabase.rpc("save_portfolio", {
        p_state: toSave,
        p_base_updated_at: base.updatedAt
      });
      if (userRef.current !== uid) return;
      if (error) {
        if (!isMissingFunction(error)) throw error;
        await legacySave(uid, toSave);
      } else if (data?.saved) {
        setBase(uid, data.updated_at ?? null, toSave);
      } else {
        // The cloud changed since our base (another device saved): merge and try again.
        conflictStreakRef.current++;
        console.warn("[Sync] Conflicto: la nube cambió desde otro dispositivo; fusionando y reintentando.");
        if (data?.state == null) setBase(uid, null, normalize({}));
        else adoptCloud(uid, data.state, data.updated_at ?? null);
        setLastSyncedAt(new Date());
        if (conflictStreakRef.current > 3) {
          setSyncStatus("error");
          scheduleRetry(uid);
        } else {
          scheduleSave(uid);
        }
        return;
      }
      conflictStreakRef.current = 0;
      window.clearTimeout(retryTimerRef.current);
      setSyncStatus("synced");
      setLastSyncedAt(new Date());
      if (isDirty()) scheduleSave(uid); // something changed while we were saving
    } catch (e: any) {
      console.error("Supabase sync failed:", e?.message || e);
      setSyncStatus("error");
      scheduleRetry(uid);
    }
  };

  /** Run a whole-portfolio replacement in the queue; the caller gets its outcome. */
  const runReplacement = (work: (uid: string) => Promise<{ updatedAt: string | null; state: any } | null>) => {
    const uid = userRef.current;
    if (uid === undefined) return Promise.reject(new Error("Todavía se está abriendo tu cuenta; intenta en un momento."));
    return new Promise<void>((resolve, reject) => {
      void enqueue(async () => {
        try {
          if (userRef.current !== uid) throw new Error("Cambió la cuenta; no se hizo nada.");
          if (uid && supabase) {
            if (!loadedRef.current) {
              throw new Error("Aún no hay conexión con la nube. Intenta de nuevo cuando diga “Sincronizado”.");
            }
            // Upload pending changes first, so the copy saved to the history includes them.
            window.clearTimeout(saveTimerRef.current);
            saveTimerRef.current = undefined;
            if (isDirty()) await saveNow(uid);
          }
          const done = await work(uid as string);
          if (userRef.current !== uid) return resolve();
          if (done) {
            const next = normalize(done.state);
            setState(prev => ({ ...next, currentDateOffsetDays: prev.currentDateOffsetDays }));
            if (uid && supabase && done.updatedAt !== undefined) {
              window.clearTimeout(saveTimerRef.current);
              saveTimerRef.current = undefined;
              setBase(uid, done.updatedAt, next);
              conflictStreakRef.current = 0;
              setSyncStatus("synced");
              setLastSyncedAt(new Date());
            }
          }
          resolve();
        } catch (e: any) {
          reject(e instanceof Error ? e : new Error(e?.message || String(e)));
        }
      });
    });
  };

  const replacePortfolio = (next: PortfolioState, reason: string) =>
    runReplacement(async uid => {
      if (!uid || !supabase) return { updatedAt: null, state: next }; // local-only mode
      const { data, error } = await supabase.rpc("replace_portfolio", { p_state: normalize(next), p_reason: reason });
      if (!error) return { updatedAt: data?.updated_at ?? null, state: next };
      if (!isMissingFunction(error)) throw new Error(error.message || "No se pudo guardar en la nube.");
      // 03 not installed yet: save a copy with the 01 function, then let the
      // normal conditional save upload the replacement.
      const snap = await supabase.rpc("snapshot_portfolio", { p_reason: reason });
      if (snap.error) throw new Error("No se pudo guardar la copia de seguridad previa; no se cambió nada.");
      const n = normalize(next);
      setState(prev => ({ ...n, currentDateOffsetDays: prev.currentDateOffsetDays }));
      scheduleSave(uid);
      return null;
    });

  const restoreVersion = (id: number) =>
    runReplacement(async uid => {
      if (!uid || !supabase) throw new Error("Restaurar versiones requiere iniciar sesión.");
      const { data, error } = await supabase.rpc("restore_portfolio_version", { p_id: id });
      if (error) throw new Error(isMissingFunction(error) ? MISSING_RESTORE_SQL : error.message || "No se pudo restaurar.");
      return { updatedAt: data?.updated_at ?? null, state: data?.state };
    });

  const listVersions = async (): Promise<PortfolioVersion[]> => {
    if (!userRef.current || !supabase) return [];
    const { data, error } = await supabase.rpc("list_portfolio_versions");
    if (error) throw new Error(isMissingFunction(error) ? MISSING_RESTORE_SQL : error.message || "No se pudo leer el historial.");
    return (data as PortfolioVersion[]) || [];
  };

  /** Re-read the cloud; adopt it if another device saved since our base. */
  const refresh = (uid: string) =>
    enqueue(async () => {
      if (!supabase || userRef.current !== uid || !loadedRef.current) return;
      const { data, error } = await supabase
        .from("portfolios")
        .select("state, updated_at")
        .eq("user_id", uid)
        .maybeSingle();
      if (userRef.current !== uid) return;
      if (error) {
        console.warn("[Sync] No se pudo releer la nube:", error.message || error);
      } else if (data && versionMs(data.updated_at) !== versionMs(baseRef.current?.updatedAt)) {
        console.log("[Sync] La nube cambió mientras la app estaba en segundo plano; actualizando.");
        adoptCloud(uid, data.state, data.updated_at ?? null);
        setLastSyncedAt(new Date());
      }
      scheduleSave(uid); // no-op unless there's something unsaved
    });

  // ------------------------------------------------- (1) sign-in: first read
  // SAFETY RULE: nothing is ever written to the cloud until this read has
  // succeeded at least once. If it fails (Supabase down, timeout, no signal),
  // the app keeps working on the device copy and retries with backoff, on
  // reconnect and when the app comes back to the foreground.
  useEffect(() => {
    loadedRef.current = false;
    baseRef.current = null;
    conflictStreakRef.current = 0;
    if (userId === undefined) {
      setSyncStatus("loading"); // waiting to know the account
      return;
    }
    if (!userId || !supabase) {
      setSyncStatus("offline");
      return;
    }

    // Merge base until the cloud answers: the last version agreed with the
    // cloud (if this device remembers one for this account), else the cache.
    baseRef.current = readPersistedBase(userId) ?? { updatedAt: null, state: stateRef.current };
    setBaseTick(t => t + 1); // so "pending changes" reflects the remembered base right away

    setSyncStatus("loading");
    let cancelled = false;
    let inFlight = false;
    let attempt = 0;
    let retryTimer: number | undefined;

    const tryLoad = async () => {
      if (cancelled || inFlight || loadedRef.current) return;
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
          // Cloud has a portfolio → it wins, keeping what this device added
          // since it last agreed with the cloud (e.g. captured offline).
          adoptCloud(userId, data.state, data.updated_at ?? null);
        } else {
          // Cloud empty (or no row yet) → this device's copy gets uploaded.
          setBase(userId, data?.updated_at ?? null, normalize({}));
        }
        loadedRef.current = true;
        setSyncStatus(isDirty() ? "syncing" : "synced");
        setLastSyncedAt(new Date());
        scheduleSave(userId); // only writes if there's really something new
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

    // (1.6) Back to foreground / network back: finish the first read, or re-read the cloud.
    // Also used by "Sincronizar ahora" (skips the backoff wait: tryLoad resets its timer).
    const wakeUp = () => {
      if (cancelled) return;
      if (!loadedRef.current) void tryLoad();
      else void refresh(userId);
    };
    const onVisible = () => {
      if (document.visibilityState === "visible") wakeUp();
    };
    wakeUpRef.current = wakeUp;
    window.addEventListener("online", wakeUp);
    document.addEventListener("visibilitychange", onVisible);
    void tryLoad();

    return () => {
      cancelled = true;
      wakeUpRef.current = null;
      window.clearTimeout(retryTimer);
      window.clearTimeout(saveTimerRef.current);
      window.clearTimeout(retryTimerRef.current);
      saveTimerRef.current = undefined;
      window.removeEventListener("online", wakeUp);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [userId]);

  // ------------------------------------------- (1.5) realtime from other devices
  useEffect(() => {
    if (!userId || !supabase) return;
    console.log("[Realtime] Setting up subscription for user", userId);
    let subscribedBefore = false;

    const channel = supabase
      .channel(`portfolio-${userId}`)
      .on(
        "postgres_changes",
        { event: "*", schema: "public", table: "portfolios", filter: `user_id=eq.${userId}` },
        (payload: any) => {
          const incoming = payload?.new?.state;
          const version: string | null = payload?.new?.updated_at ?? null;
          console.log("[Realtime] Event received:", payload?.eventType, version);
          if (!incoming) return;
          // Until the first read succeeds, (1) owns reconciliation.
          if (!loadedRef.current) {
            console.log("[Realtime] Initial cloud read pending, ignoring push");
            return;
          }
          void enqueue(async () => {
            if (userRef.current !== userId) return;
            // Ignore echoes of our own saves and anything not newer than our base.
            if (versionMs(version) <= versionMs(baseRef.current?.updatedAt)) {
              console.log("[Realtime] Ignoring stale/echo push (not newer than local)");
              return;
            }
            console.log("[Realtime] Applying remote state change");
            adoptCloud(userId, incoming, version);
            setLastSyncedAt(new Date());
            setSyncStatus(s => (s === "error" ? s : "synced"));
          });
        }
      )
      .subscribe((status: string, err?: Error) => {
        console.log("[Realtime] Subscription status:", status);
        if (err) console.error("[Realtime] Subscription error:", err);
        if (status === "SUBSCRIBED") {
          // A RE-subscription means we may have missed pushes while disconnected.
          if (subscribedBefore && loadedRef.current) void refresh(userId);
          subscribedBefore = true;
        }
      });

    return () => {
      console.log("[Realtime] Removing subscription");
      supabase.removeChannel(channel);
    };
  }, [userId]);

  // ------------------------------------- (2) every change: cache + conditional save
  useEffect(() => {
    if (userId === undefined) return; // account not known yet: never write a device copy
    try {
      localStorage.setItem(cacheKeyFor(userId), JSON.stringify(state));
    } catch (e) {
      console.error("Could not write portfolio state to localStorage:", e);
    }
    if (!userId || !supabase || !loadedRef.current) return;
    if (!isDirty()) return; // e.g. we just adopted the cloud copy: nothing to send back
    setSyncStatus("syncing");
    // Short debounce: batches rapid updates into one save.
    scheduleSave(userId);
  }, [state, userId]);

  // ------------------- (3) hide/close: send an UNSAVED change with fetch+keepalive
  useEffect(() => {
    if (!userId || !supabase) return;
    const handler = () => {
      // Never upload before the first cloud read, and only if there's really something unsaved.
      if (!loadedRef.current || !baseRef.current || !isDirty()) return;
      window.clearTimeout(saveTimerRef.current);
      saveTimerRef.current = undefined;
      try {
        const sessionKey = Object.keys(localStorage).find(k => k.startsWith("sb-") && k.endsWith("-auth-token"));
        if (!sessionKey) return;
        const accessToken = JSON.parse(localStorage.getItem(sessionKey) || "null")?.access_token;
        if (!accessToken) return;
        // Same conditional save as always: if another device saved meanwhile,
        // the server refuses and the change stays on this device, to be merged
        // on next open (the base is remembered in localStorage).
        fetch(`${import.meta.env.VITE_SUPABASE_URL}/rest/v1/rpc/save_portfolio`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            apikey: import.meta.env.VITE_SUPABASE_ANON_KEY,
            Authorization: `Bearer ${accessToken}`
          },
          body: JSON.stringify({ p_state: stateRef.current, p_base_updated_at: baseRef.current.updatedAt }),
          keepalive: true
        }).catch(() => {});
      } catch {
        /* best-effort */
      }
    };
    // iOS Safari/PWA does NOT reliably fire `beforeunload`. `pagehide` and
    // `visibilitychange`→hidden DO fire when the app is backgrounded or closed.
    const onHide = () => {
      if (document.visibilityState === "hidden") handler();
    };
    window.addEventListener("beforeunload", handler);
    window.addEventListener("pagehide", handler);
    document.addEventListener("visibilitychange", onHide);
    return () => {
      window.removeEventListener("beforeunload", handler);
      window.removeEventListener("pagehide", handler);
      document.removeEventListener("visibilitychange", onHide);
    };
  }, [userId]);

  const hasPendingChanges = useMemo(
    () => !!userId && !!baseRef.current && !sameContent(state, baseRef.current.state),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [state, baseTick, userId]
  );

  return {
    syncStatus,
    lastSyncedAt,
    hasPendingChanges,
    syncNow: () => wakeUpRef.current?.(),
    syncNotice,
    dismissSyncNotice: () => setSyncNotice(null),
    replacePortfolio,
    restoreVersion,
    listVersions
  };
}
