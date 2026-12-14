/**
 * Characterization tests for the cloud sync of usePortfolioState.
 *
 * They pin down how syncing behaves TODAY (including known weaknesses, marked
 * "CURRENT BEHAVIOUR") so refactors can prove they changed nothing, and later
 * tickets flip specific assertions on purpose.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { renderHook, act, waitFor, cleanup } from "@testing-library/react";

// ---------------------------------------------------------------------------
// Fake Supabase client (only the calls the sync code uses)
// ---------------------------------------------------------------------------
const fake = vi.hoisted(() => {
  const db = {
    row: null as null | { state: any; updated_at: string },
    failSelect: false,
    rpcMissing: false,
    failRpc: false,
    upserts: [] as any[],
    rpcCalls: [] as any[],
    history: [] as { id: number; state: any; reason: string; saved_at: string }[],
    restoreSqlMissing: false,
    clock: Date.UTC(2026, 0, 1),
  };
  let realtimeHandler: ((payload: any) => void) | null = null;
  let subscribeCb: ((status: string) => void) | null = null;
  const nextVersion = () => {
    db.clock += 1000;
    return new Date(db.clock).toISOString();
  };

  const client = {
    from(_table: string) {
      return {
        select(_cols: string) {
          return {
            eq() {
              return {
                maybeSingle: async () =>
                  db.failSelect ? { data: null, error: { message: "boom" } } : { data: db.row, error: null },
              };
            },
          };
        },
        upsert(rec: any) {
          db.upserts.push(structuredClone(rec));
          db.clock += 1000;
          const ts = new Date(db.clock).toISOString();
          db.row = { state: rec.state, updated_at: ts };
          return {
            select: () => ({ maybeSingle: async () => ({ data: { updated_at: ts }, error: null }) }),
            then: (res: any, rej: any) => Promise.resolve({ error: null }).then(res, rej),
          };
        },
      };
    },
    // Same contract as supabase/02_guardado_condicional.sql
    async rpc(name: string, args: any) {
      // Same contract as supabase/03_restaurar_y_reemplazar.sql (and 01's snapshot)
      const missing = (n: string) => ({ data: null, error: { code: "PGRST202", message: "Could not find the function public." + n } });
      const keep = (reason: string) => {
        if (db.row && Object.keys(db.row.state || {}).length) {
          db.history.unshift({ id: db.history.length + 1, state: structuredClone(db.row.state), reason, saved_at: new Date(db.clock).toISOString() });
        }
      };
      if (name === "snapshot_portfolio") {
        db.rpcCalls.push({ name, ...args });
        keep(args.p_reason);
        return { data: db.history.length, error: null };
      }
      if (name === "replace_portfolio") {
        db.rpcCalls.push({ name, ...structuredClone(args) });
        if (db.restoreSqlMissing) return missing(name);
        if (db.failRpc) return { data: null, error: { message: "TypeError: Failed to fetch" } };
        keep(args.p_reason);
        const ts = nextVersion();
        db.row = { state: structuredClone(args.p_state), updated_at: ts };
        return { data: { updated_at: ts }, error: null };
      }
      if (name === "restore_portfolio_version") {
        db.rpcCalls.push({ name, ...args });
        if (db.restoreSqlMissing) return missing(name);
        const h = db.history.find(x => x.id === args.p_id);
        if (!h) return { data: null, error: { message: "restore_portfolio_version: versión no encontrada" } };
        keep("restaurar");
        const ts = nextVersion();
        db.row = { state: structuredClone(h.state), updated_at: ts };
        return { data: { updated_at: ts, state: structuredClone(h.state) }, error: null };
      }
      if (name === "list_portfolio_versions") {
        if (db.restoreSqlMissing) return missing(name);
        return { data: db.history.map(h => ({ id: h.id, saved_at: h.saved_at, reason: h.reason, cuentas: h.state.instruments?.length ?? 0, tarjetas: 0, gastos: 0, movimientos: 0, inversiones: 0 })), error: null };
      }
      if (name !== "save_portfolio") throw new Error("rpc no simulado: " + name);
      db.rpcCalls.push(structuredClone(args));
      if (db.failRpc) return { data: null, error: { message: "TypeError: Failed to fetch" } };
      if (db.rpcMissing) return { data: null, error: { code: "PGRST202", message: "Could not find the function public.save_portfolio" } };
      const { p_state, p_base_updated_at } = args;
      if (!db.row) {
        if (p_base_updated_at != null) return { data: { saved: false, updated_at: null, state: null }, error: null };
      } else if (p_base_updated_at == null || db.row.updated_at !== p_base_updated_at) {
        return { data: { saved: false, updated_at: db.row.updated_at, state: structuredClone(db.row.state) }, error: null };
      }
      const ts = nextVersion();
      db.upserts.push({ user_id: "user-1", state: structuredClone(p_state) });
      db.row = { state: structuredClone(p_state), updated_at: ts };
      return { data: { saved: true, updated_at: ts }, error: null };
    },
    channel(_name: string) {
      const ch: any = {
        on(_evt: string, _filter: any, handler: (p: any) => void) {
          realtimeHandler = handler;
          return ch;
        },
        subscribe(cb?: (status: string) => void) {
          subscribeCb = cb || null;
          cb?.("SUBSCRIBED");
          return ch;
        },
      };
      return ch;
    },
    removeChannel() {},
  };

  return {
    db,
    client,
    push: (payload: any) => realtimeHandler?.(payload),
    resubscribe: () => subscribeCb?.("SUBSCRIBED"),
    /** Another device saves straight to the cloud (no realtime notification). */
    otherDeviceSaves(state: any) {
      db.row = { state: structuredClone(state), updated_at: nextVersion() };
    },
    reset() {
      db.row = null;
      db.failSelect = false;
      db.rpcMissing = false;
      db.failRpc = false;
      db.rpcCalls = [];
      db.upserts = [];
      db.history = [];
      db.restoreSqlMissing = false;
      db.clock = Date.UTC(2026, 0, 1);
      realtimeHandler = null;
      subscribeCb = null;
    },
  };
});

vi.mock("../lib/supabase", () => ({
  supabase: fake.client,
  isSupabaseConfigured: true,
  startedInPasswordRecovery: false,
  readCachedSession: () => null,
}));

import { usePortfolioState } from "./usePortfolioState";

const KEY = "portfolio_state_v3"; // local-only mode (and the old shared copy)
const USER = "user-1";
const UKEY = `portfolio_state_v3:${USER}`; // this account's device copy
const BKEY = `portfolio_sync_base_v1:${USER}`;
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

const baseState = (over: Record<string, any> = {}) => ({
  instruments: [],
  btcPurchases: [],
  customAssets: [],
  customAssetPurchases: [],
  creditCards: [],
  cardExpenses: [],
  transactions: [],
  currentDateOffsetDays: 0,
  ...over,
});
const inst = (id: string) => ({
  id,
  name: id,
  type: "DAILY_COMPOUND",
  initialBalance: 100,
  currentBalance: 100,
  annualRate: 10,
  createdDate: "2026-01-01",
});

beforeEach(() => {
  fake.reset();
  localStorage.clear();
  vi.spyOn(console, "log").mockImplementation(() => {});
});

afterEach(() => {
  cleanup(); // unmount hooks so their window listeners don't leak into the next test
  vi.unstubAllGlobals();
});

describe("usePortfolioState · arranque y caché local", () => {
  it("lee el caché local, agrega customAssets si falta y filtra compras demo viejas", () => {
    localStorage.setItem(
      KEY,
      JSON.stringify({
        instruments: [inst("a")],
        creditCards: [],
        customAssetPurchases: [{ id: "buyinst-spy-1" }, { id: "keep-me" }],
      }),
    );
    const { result } = renderHook(() => usePortfolioState(null));
    expect(result.current.state.instruments.map(i => i.id)).toEqual(["a"]);
    expect(result.current.state.customAssets).toEqual([]);
    expect(result.current.state.customAssetPurchases!.map((p: any) => p.id)).toEqual(["keep-me"]);
  });

  it("sin sesión: estado 'offline', guarda en el dispositivo y nunca en la nube", async () => {
    const { result } = renderHook(() => usePortfolioState(null));
    expect(result.current.syncStatus).toBe("offline");
    act(() => result.current.addInstrument("Caja", 10, 500));
    await sleep(250);
    expect(JSON.parse(localStorage.getItem(KEY)!).instruments).toHaveLength(1);
    expect(fake.db.upserts).toHaveLength(0);
  });
});

describe("usePortfolioState · carga inicial desde la nube", () => {
  it("si la nube tiene datos, gana la nube (conservando la máquina del tiempo local)", async () => {
    localStorage.setItem(UKEY, JSON.stringify(baseState({ instruments: [inst("local")], currentDateOffsetDays: 5 })));
    fake.db.row = { state: baseState({ instruments: [inst("nube")] }), updated_at: "2026-01-01T00:00:00Z" };
    const { result } = renderHook(() => usePortfolioState(USER));
    await waitFor(() => expect(result.current.syncStatus).toBe("synced"));
    expect(result.current.state.instruments.map(i => i.id)).toEqual(["nube"]);
    expect(result.current.state.currentDateOffsetDays).toBe(5);
  });

  it("si la nube está vacía, sube lo que hay en el dispositivo", async () => {
    localStorage.setItem(UKEY, JSON.stringify(baseState({ instruments: [inst("local")] })));
    const { result } = renderHook(() => usePortfolioState(USER));
    await waitFor(() => expect(fake.db.upserts).toHaveLength(1));
    await waitFor(() => expect(result.current.syncStatus).toBe("synced"));
    expect(fake.db.upserts[0]).toMatchObject({ user_id: USER });
    expect(fake.db.upserts[0].state.instruments.map((i: any) => i.id)).toEqual(["local"]);
  });

  it("ticket 03: si la carga falla, NADA se sube a la nube (ni cambios, ni al ocultar la app)", async () => {
    fake.db.failSelect = true;
    fake.db.row = { state: baseState({ instruments: [inst("nube")] }), updated_at: "2026-01-01T00:00:00Z" };
    localStorage.setItem("sb-test-auth-token", JSON.stringify({ access_token: "tok-123" }));
    const fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 201 }));
    vi.stubGlobal("fetch", fetchMock);
    const { result } = renderHook(() => usePortfolioState(USER));
    await waitFor(() => expect(result.current.syncStatus).toBe("retrying"));
    act(() => result.current.addInstrument("Caja", 10, 500));
    act(() => {
      window.dispatchEvent(new Event("pagehide"));
    });
    await sleep(400);
    expect(fake.db.upserts).toHaveLength(0);
    expect(fetchMock).not.toHaveBeenCalled();
    // ...but the change is kept on the device
    expect(JSON.parse(localStorage.getItem(UKEY)!).instruments).toHaveLength(1);
  });

  it("ticket 03: al reconectar, lee la nube y conserva lo capturado sin conexión (fusión)", async () => {
    fake.db.failSelect = true;
    fake.db.row = { state: baseState({ instruments: [inst("nube")] }), updated_at: "2026-01-01T00:00:00Z" };
    localStorage.setItem(UKEY, JSON.stringify(baseState({ instruments: [inst("viejo-local")] })));
    const { result } = renderHook(() => usePortfolioState(USER));
    await waitFor(() => expect(result.current.syncStatus).toBe("retrying"));
    act(() => result.current.addInstrument("Capturada sin red", 10, 500));

    fake.db.failSelect = false;
    act(() => {
      window.dispatchEvent(new Event("online"));
    });
    await waitFor(() => expect(result.current.syncStatus).toBe("synced"));
    const names = result.current.state.instruments.map(i => i.name);
    // cloud wins over the stale cache ("viejo-local" is gone), the offline capture survives
    expect(names).toEqual(["nube", "Capturada sin red"]);
    await waitFor(() => expect(fake.db.upserts.length).toBeGreaterThan(0));
    expect(fake.db.upserts.at(-1).state.instruments.map((i: any) => i.name)).toEqual(["nube", "Capturada sin red"]);
  });

  it("ticket 03: dispositivo vacío + falla de Supabase nunca vacía la nube", async () => {
    fake.db.failSelect = true;
    fake.db.row = { state: baseState({ instruments: [inst("nube")] }), updated_at: "2026-01-01T00:00:00Z" };
    const { result } = renderHook(() => usePortfolioState(USER));
    await waitFor(() => expect(result.current.syncStatus).toBe("retrying"));
    act(() => result.current.setUserProfile({ skipped: true } as any)); // e.g. onboarding on a fresh device
    await sleep(300);
    expect(fake.db.upserts).toHaveLength(0);
    fake.db.failSelect = false;
    act(() => {
      window.dispatchEvent(new Event("online"));
    });
    await waitFor(() => expect(result.current.syncStatus).toBe("synced"));
    expect(result.current.state.instruments.map(i => i.id)).toEqual(["nube"]);
    expect(fake.db.row!.state.instruments.map((i: any) => i.id)).toEqual(["nube"]);
  });

  it("ticket 03: reintenta solo con espera creciente", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      fake.db.failSelect = true;
      const { result } = renderHook(() => usePortfolioState(USER));
      await waitFor(() => expect(result.current.syncStatus).toBe("retrying"));
      fake.db.failSelect = false;
      fake.db.row = { state: baseState({ instruments: [inst("nube")] }), updated_at: "2026-01-01T00:00:00Z" };
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2100); // first retry after 2 s
      });
      await waitFor(() => expect(result.current.syncStatus).toBe("synced"));
      expect(result.current.state.instruments.map(i => i.id)).toEqual(["nube"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("ticket 03: un cambio remoto que llega antes de la primera lectura se ignora (la fusión manda)", async () => {
    fake.db.failSelect = true;
    const { result } = renderHook(() => usePortfolioState(USER));
    await waitFor(() => expect(result.current.syncStatus).toBe("retrying"));
    act(() => result.current.addInstrument("Capturada sin red", 10, 500));
    act(() =>
      fake.push({ eventType: "UPDATE", new: { state: baseState({ instruments: [inst("remoto")] }), updated_at: "2030-01-01T00:00:00Z" } }),
    );
    await sleep(100);
    expect(result.current.state.instruments.map(i => i.name)).toEqual(["Capturada sin red"]);
  });
});

describe("usePortfolioState · guardado y tiempo real", () => {
  async function loaded() {
    fake.db.row = { state: baseState({ instruments: [inst("nube")] }), updated_at: "2026-01-01T00:00:00Z" };
    const hook = renderHook(() => usePortfolioState(USER));
    await waitFor(() => expect(hook.result.current.syncStatus).toBe("synced"));
    await sleep(250); // dejar pasar cualquier escritura posterior a la carga
    return hook;
  }

  it("un cambio local sube el portafolio COMPLETO tras ~150 ms", async () => {
    const { result } = await loaded();
    const before = fake.db.upserts.length;
    act(() => result.current.addInstrument("Caja", 10, 500));
    await waitFor(() => expect(fake.db.upserts.length).toBe(before + 1));
    const sent = fake.db.upserts.at(-1);
    expect(sent.user_id).toBe(USER);
    expect(sent.state.instruments.map((i: any) => i.id)).toContain("nube");
    expect(sent.state.instruments).toHaveLength(2);
    await waitFor(() => expect(result.current.syncStatus).toBe("synced"));
  });

  it("varios cambios seguidos se agrupan en una sola escritura", async () => {
    const { result } = await loaded();
    const before = fake.db.upserts.length;
    act(() => {
      result.current.addInstrument("A", 10, 1);
      result.current.addInstrument("B", 10, 2);
      result.current.addInstrument("C", 10, 3);
    });
    await sleep(400);
    expect(fake.db.upserts.length).toBe(before + 1);
    expect(fake.db.upserts.at(-1).state.instruments).toHaveLength(4);
  });

  it("un cambio que llega de otro dispositivo (más nuevo) se aplica y NO se reenvía", async () => {
    const { result } = await loaded();
    const before = fake.db.upserts.length;
    act(() =>
      fake.push({ eventType: "UPDATE", new: { state: baseState({ instruments: [inst("otro-dispositivo")] }), updated_at: "2030-01-01T00:00:00Z" } }),
    );
    await waitFor(() => expect(result.current.state.instruments.map(i => i.id)).toEqual(["otro-dispositivo"]));
    await sleep(300);
    expect(fake.db.upserts.length).toBe(before);
  });

  it("un cambio remoto más viejo que lo que ya tenemos se ignora", async () => {
    const { result } = await loaded();
    act(() =>
      fake.push({ eventType: "UPDATE", new: { state: baseState({ instruments: [inst("viejo")] }), updated_at: "2020-01-01T00:00:00Z" } }),
    );
    await sleep(100);
    expect(result.current.state.instruments.map(i => i.id)).toEqual(["nube"]);
  });

  it("al ocultar la app con un guardado pendiente, lo manda con fetch keepalive", async () => {
    const { result } = await loaded();
    localStorage.setItem("sb-test-auth-token", JSON.stringify({ access_token: "tok-123" }));
    const fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 201 }));
    vi.stubGlobal("fetch", fetchMock);
    act(() => result.current.addInstrument("Caja", 10, 500));
    act(() => {
      window.dispatchEvent(new Event("pagehide"));
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(String(url)).toMatch(/\/rest\/v1\/rpc\/save_portfolio$/);
    expect(init.keepalive).toBe(true);
    expect(init.headers.Authorization).toBe("Bearer tok-123");
    const body = JSON.parse(init.body);
    expect(body.p_state.instruments).toHaveLength(2);
    expect(body.p_base_updated_at).toBe("2026-01-01T00:00:00Z"); // conditional, like every save
  });

  it("ticket 05: si ya se guardó todo, ocultar la app NO vuelve a subir nada", async () => {
    const { result } = await loaded();
    act(() => result.current.addInstrument("Caja", 10, 500));
    await sleep(400); // el guardado normal ya terminó: no hay nada pendiente
    localStorage.setItem("sb-test-auth-token", JSON.stringify({ access_token: "tok-123" }));
    const fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 201 }));
    vi.stubGlobal("fetch", fetchMock);
    act(() => {
      window.dispatchEvent(new Event("pagehide"));
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("usePortfolioState · precios en vivo (ticket 04)", () => {
  const asset = { id: "ca-voo", name: "Vanguard S&P", symbol: "VOO", type: "ETF", livePriceMxn: 10000, livePriceUsd: 500 };
  const buy = { id: "cap-1", assetId: "ca-voo", date: "2026-12-01", montoMXN: 20000, cantidadUnits: 2, purchasePricePerUnit: 10000 };
  const valuation = (r: any) => r.current.getComputedBalances(new Date(2026, 11, 14)).totalCustomAssetsValuationMxn;

  it("un precio nuevo cambia el valor en pantalla pero NO escribe en la nube ni en el portafolio guardado", async () => {
    fake.db.row = { state: baseState({ customAssets: [asset], customAssetPurchases: [buy] }), updated_at: "2026-01-01T00:00:00Z" };
    const { result } = renderHook(() => usePortfolioState(USER));
    await waitFor(() => expect(result.current.syncStatus).toBe("synced"));
    expect(valuation(result)).toBe(20000);
    await sleep(250); // dejar pasar cualquier escritura posterior a la carga
    const writesBefore = fake.db.upserts.length;

    for (let i = 1; i <= 5; i++) {
      act(() => result.current.updateCustomAssetPrices({ VOO: { mxn: 10000 + i * 100, usd: 500 + i } }));
    }
    await sleep(400);
    expect(valuation(result)).toBe(2 * 10500); // same math, new price
    expect(result.current.state.customAssets![0].livePriceMxn).toBe(10500);
    expect(fake.db.upserts.length).toBe(writesBefore);
    // the saved portfolio keeps its own (old) price; the live one is device-only
    expect(JSON.parse(localStorage.getItem(UKEY)!).customAssets[0].livePriceMxn).toBe(10000);
    expect(JSON.parse(localStorage.getItem("live_prices_v1")!).VOO).toEqual({ mxn: 10500, usd: 505 });
  });

  it("al abrir, muestra el último precio conocido del dispositivo; sin él, el precio guardado en el portafolio", () => {
    localStorage.setItem(KEY, JSON.stringify(baseState({ customAssets: [asset], customAssetPurchases: [buy] })));
    const fresh = renderHook(() => usePortfolioState(null));
    expect(valuation(fresh.result)).toBe(20000); // portfolio's stored price as fallback (old portfolios keep working)
    fresh.unmount();

    localStorage.setItem("live_prices_v1", JSON.stringify({ VOO: { mxn: 11000, usd: 550 } }));
    const { result } = renderHook(() => usePortfolioState(null));
    expect(valuation(result)).toBe(22000);
  });

  it("un precio repetido no genera ningún cambio de estado", () => {
    localStorage.setItem(KEY, JSON.stringify(baseState({ customAssets: [asset] })));
    const { result } = renderHook(() => usePortfolioState(null));
    act(() => result.current.updateCustomAssetPrices({ VOO: { mxn: 11000, usd: 550 } }));
    const s1 = result.current.state;
    act(() => result.current.updateCustomAssetPrices({ VOO: { mxn: 11000, usd: 550 } }));
    expect(result.current.state).toBe(s1);
  });
});

describe("usePortfolioState · guardado seguro entre dispositivos (ticket 05)", () => {
  const exp = (id: string) => ({ id, cardId: "c1", concept: id, amount: 10, date: "2026-12-01" });
  const V1 = "2026-01-01T00:00:00Z";
  async function loaded(cloud: any = baseState({ instruments: [inst("nube")] })) {
    fake.db.row = { state: cloud, updated_at: V1 };
    const hook = renderHook(() => usePortfolioState(USER));
    await waitFor(() => expect(hook.result.current.syncStatus).toBe("synced"));
    await sleep(250);
    return hook;
  }
  const comeBack = () =>
    act(() => {
      Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "visible" });
      document.dispatchEvent(new Event("visibilitychange"));
    });

  it("al abrir la app no reenvía a la nube lo que acaba de leer", async () => {
    await loaded();
    expect(fake.db.rpcCalls).toHaveLength(0);
    expect(fake.db.upserts).toHaveLength(0);
  });

  it("iPhone y PC agregan cosas distintas: se conservan TODAS", async () => {
    const { result } = await loaded();
    fake.otherDeviceSaves(baseState({ instruments: [inst("nube"), inst("del-iphone")] })); // sin aviso en tiempo real
    act(() => result.current.addInstrument("De la PC", 10, 500));
    await waitFor(() => expect(fake.db.row!.state.instruments.map((i: any) => i.name)).toEqual(["nube", "del-iphone", "De la PC"]));
    expect(result.current.state.instruments.map(i => i.name)).toEqual(["nube", "del-iphone", "De la PC"]);
    expect(fake.db.rpcCalls).toHaveLength(2); // 1 rechazado (versión vieja) + 1 bueno tras fusionar
    expect(result.current.syncNotice).toBeNull();
    await waitFor(() => expect(result.current.syncStatus).toBe("synced"));
  });

  it("una pestaña 'dormida' que vuelve relee la nube y no borra nada de la otra", async () => {
    const { result } = await loaded(baseState({ cardExpenses: [exp("a")] }));
    fake.otherDeviceSaves(baseState({ cardExpenses: [exp("del-iphone"), exp("a")] }));
    comeBack();
    await waitFor(() => expect(result.current.state.cardExpenses.map(e => e.id)).toEqual(["del-iphone", "a"]));
    await sleep(300);
    expect(fake.db.rpcCalls).toHaveLength(0); // solo leyó; nada que subir
    // y lo siguiente que haga se guarda sin choque, sobre la versión nueva
    act(() => result.current.addInstrument("Caja", 10, 1));
    await waitFor(() => expect(fake.db.rpcCalls).toHaveLength(1));
    expect(fake.db.row!.state.cardExpenses.map((e: any) => e.id)).toEqual(["del-iphone", "a"]);
  });

  it("conflicto de edición: gana la nube y se avisa", async () => {
    const { result } = await loaded();
    fake.otherDeviceSaves(baseState({ instruments: [{ ...inst("nube"), name: "Editada en iPhone" }] }));
    act(() => result.current.updateInstrumentDetails("nube", { name: "Editada en PC" }));
    await waitFor(() => expect(result.current.syncNotice).toMatch(/no se guardó porque se actualizó desde otro dispositivo/));
    expect(result.current.state.instruments[0].name).toBe("Editada en iPhone");
    expect(fake.db.row!.state.instruments[0].name).toBe("Editada en iPhone");
    await sleep(300);
    expect(fake.db.rpcCalls).toHaveLength(1); // nada más que subir
    act(() => result.current.dismissSyncNotice());
    expect(result.current.syncNotice).toBeNull();
  });

  it("lo capturado sin red en una sesión ANTERIOR se conserva al abrir (base recordada en el dispositivo)", async () => {
    const agreed = baseState({ cardExpenses: [exp("a")] });
    localStorage.setItem(BKEY, JSON.stringify({ userId: USER, updatedAt: V1, state: agreed }));
    localStorage.setItem(UKEY, JSON.stringify(baseState({ cardExpenses: [exp("sin-red-ayer"), exp("a")] })));
    fake.db.row = { state: baseState({ cardExpenses: [exp("del-iphone"), exp("a")] }), updated_at: "2026-01-02T00:00:00.000Z" };
    const { result } = renderHook(() => usePortfolioState(USER));
    await waitFor(() => expect(fake.db.upserts.length).toBe(1));
    expect(result.current.state.cardExpenses.map(e => e.id)).toEqual(["sin-red-ayer", "del-iphone", "a"]);
    expect(fake.db.row!.state.cardExpenses.map((e: any) => e.id)).toEqual(["sin-red-ayer", "del-iphone", "a"]);
  });

  it("al reconectar el tiempo real, relee la nube", async () => {
    const { result } = await loaded();
    fake.otherDeviceSaves(baseState({ instruments: [inst("nube"), inst("mientras-desconectado")] }));
    act(() => fake.resubscribe());
    await waitFor(() => expect(result.current.state.instruments.map(i => i.id)).toEqual(["nube", "mientras-desconectado"]));
  });

  it("un cambio remoto en tiempo real mientras tengo algo sin guardar: se conservan ambos", async () => {
    const { result } = await loaded();
    act(() => result.current.addInstrument("Mío sin guardar", 10, 1));
    act(() => fake.otherDeviceSaves(baseState({ instruments: [inst("nube"), inst("remoto")] })));
    act(() => fake.push({ eventType: "UPDATE", new: { state: fake.db.row!.state, updated_at: fake.db.row!.updated_at } }));
    await waitFor(() => expect(fake.db.row!.state.instruments.map((i: any) => i.name)).toEqual(["nube", "remoto", "Mío sin guardar"]));
  });

  it("si la función de Supabase aún no está instalada, guarda a la manera anterior", async () => {
    const { result } = await loaded();
    fake.db.rpcMissing = true;
    vi.spyOn(console, "warn").mockImplementation(() => {});
    act(() => result.current.addInstrument("Caja", 10, 500));
    await waitFor(() => expect(fake.db.upserts).toHaveLength(1));
    expect(fake.db.row!.state.instruments).toHaveLength(2);
    await waitFor(() => expect(result.current.syncStatus).toBe("synced"));
  });
});

describe("usePortfolioState · cambios pendientes que no se pierden (ticket 06)", () => {
  const V1 = "2026-01-01T00:00:00Z";
  const cloud = () => baseState({ instruments: [inst("nube")] });
  async function open() {
    const hook = renderHook(() => usePortfolioState(USER));
    await waitFor(() => expect(hook.result.current.syncStatus).toBe("synced"));
    await sleep(250);
    return hook;
  }

  it("guardado fallido → 'pendiente'; cerrar y reabrir con red → el gasto llega a la nube", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    fake.db.row = { state: cloud(), updated_at: V1 };
    const first = await open();
    expect(first.result.current.hasPendingChanges).toBe(false);

    fake.db.failRpc = true; // sin señal
    act(() => first.result.current.addInstrument("Capturada sin red", 10, 500));
    await waitFor(() => expect(first.result.current.syncStatus).toBe("error"));
    expect(first.result.current.hasPendingChanges).toBe(true);
    expect(fake.db.row!.state.instruments).toHaveLength(1);
    first.unmount(); // se cierra la app

    fake.db.failRpc = false; // vuelve la señal; la app se reabre
    const { result } = renderHook(() => usePortfolioState(USER));
    await waitFor(() => expect(fake.db.row!.state.instruments.map((i: any) => i.name)).toEqual(["nube", "Capturada sin red"]));
    await waitFor(() => expect(result.current.hasPendingChanges).toBe(false));
    expect(result.current.syncStatus).toBe("synced");
  });

  it("al reabrir, una EDICIÓN pendiente se conserva si la nube no cambió (no gana la nube a ciegas)", async () => {
    const agreed = cloud();
    localStorage.setItem(BKEY, JSON.stringify({ userId: USER, updatedAt: V1, state: agreed }));
    localStorage.setItem(UKEY, JSON.stringify(baseState({ instruments: [{ ...inst("nube"), name: "Renombrada sin red" }] })));
    fake.db.row = { state: agreed, updated_at: V1 };
    const { result } = renderHook(() => usePortfolioState(USER));
    await waitFor(() => expect(fake.db.row!.state.instruments[0].name).toBe("Renombrada sin red"));
    expect(result.current.state.instruments[0].name).toBe("Renombrada sin red");
    expect(result.current.syncNotice).toBeNull();
  });

  it("'Sincronizar ahora' reintenta de inmediato (sin esperar)", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    fake.db.row = { state: cloud(), updated_at: V1 };
    const { result } = await open();
    fake.db.failRpc = true;
    act(() => result.current.addInstrument("Caja", 10, 1));
    await waitFor(() => expect(result.current.syncStatus).toBe("error"));
    fake.db.failRpc = false;
    act(() => result.current.syncNow());
    await waitFor(() => expect(result.current.hasPendingChanges).toBe(false), { timeout: 2000 });
    expect(fake.db.row!.state.instruments).toHaveLength(2);
  });

  it("al volver la conexión se reintenta solo", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    fake.db.row = { state: cloud(), updated_at: V1 };
    const { result } = await open();
    fake.db.failRpc = true;
    act(() => result.current.addInstrument("Caja", 10, 1));
    await waitFor(() => expect(result.current.syncStatus).toBe("error"));
    fake.db.failRpc = false;
    act(() => {
      window.dispatchEvent(new Event("online"));
    });
    await waitFor(() => expect(fake.db.row!.state.instruments).toHaveLength(2), { timeout: 2000 });
  });

  it("al reabrir SIN red con un cambio pendiente de antes, se muestra como pendiente", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    localStorage.setItem(BKEY, JSON.stringify({ userId: USER, updatedAt: V1, state: cloud() }));
    localStorage.setItem(UKEY, JSON.stringify(baseState({ instruments: [inst("nube"), inst("pendiente")] })));
    fake.db.failSelect = true;
    const { result } = renderHook(() => usePortfolioState(USER));
    await waitFor(() => expect(result.current.syncStatus).toBe("retrying"));
    expect(result.current.hasPendingChanges).toBe(true);
  });

  it("si la primera lectura falla y capturo algo, se marca pendiente", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    fake.db.failSelect = true;
    const { result } = renderHook(() => usePortfolioState(USER));
    await waitFor(() => expect(result.current.syncStatus).toBe("retrying"));
    expect(result.current.hasPendingChanges).toBe(false);
    act(() => result.current.addInstrument("Caja", 10, 1));
    expect(result.current.hasPendingChanges).toBe(true);
  });
});

describe("usePortfolioState · copia del dispositivo separada por cuenta (ticket 07)", () => {
  const V1 = "2026-01-01T00:00:00Z";

  it("la copia vieja compartida se migra a la cuenta SI el dispositivo sabe que es suya", async () => {
    const agreed = baseState({ instruments: [inst("nube")] });
    localStorage.setItem("portfolio_sync_base_v1", JSON.stringify({ userId: USER, updatedAt: V1, state: agreed }));
    localStorage.setItem(KEY, JSON.stringify(baseState({ instruments: [inst("nube"), inst("sin-subir")] })));
    fake.db.row = { state: agreed, updated_at: V1 };
    const { result } = renderHook(() => usePortfolioState(USER));
    expect(result.current.state.instruments.map(i => i.id)).toEqual(["nube", "sin-subir"]); // nada se pierde
    await waitFor(() => expect(fake.db.row!.state.instruments).toHaveLength(2));
    expect(localStorage.getItem(KEY)).toBeNull();
    expect(localStorage.getItem("portfolio_sync_base_v1")).toBeNull();
    expect(JSON.parse(localStorage.getItem(UKEY)!).instruments).toHaveLength(2);
  });

  it("la copia vieja de OTRA cuenta no se migra, no se muestra y no se sube", async () => {
    localStorage.setItem("portfolio_sync_base_v1", JSON.stringify({ userId: "otra-cuenta", updatedAt: V1, state: baseState() }));
    localStorage.setItem(KEY, JSON.stringify(baseState({ instruments: [inst("de-otra-persona")] })));
    const { result } = renderHook(() => usePortfolioState(USER)); // cuenta nueva, nube vacía
    expect(result.current.state.instruments).toEqual([]);
    await waitFor(() => expect(result.current.syncStatus).toBe("synced"));
    await sleep(300);
    expect(JSON.stringify(fake.db.upserts)).not.toContain("de-otra-persona");
    expect(result.current.state.instruments).toEqual([]);
  });

  it("copia vieja sin dueño conocido: no se migra (los datos vienen de la nube)", async () => {
    localStorage.setItem(KEY, JSON.stringify(baseState({ instruments: [inst("dueño-desconocido")] })));
    fake.db.row = { state: baseState({ instruments: [inst("nube")] }), updated_at: V1 };
    const { result } = renderHook(() => usePortfolioState(USER));
    expect(result.current.state.instruments).toEqual([]);
    await waitFor(() => expect(result.current.state.instruments.map(i => i.id)).toEqual(["nube"]));
    await sleep(300);
    expect(JSON.stringify(fake.db.upserts)).not.toContain("dueño-desconocido");
  });

  it("cada cuenta ve y guarda solo su copia, también si cambia la cuenta sin recargar", async () => {
    localStorage.setItem(UKEY, JSON.stringify(baseState({ instruments: [inst("de-user-1")] })));
    localStorage.setItem("portfolio_state_v3:user-2", JSON.stringify(baseState({ instruments: [inst("de-user-2")] })));
    const hook = renderHook(({ uid }) => usePortfolioState(uid), { initialProps: { uid: USER as string | null } });
    expect(hook.result.current.state.instruments.map(i => i.id)).toEqual(["de-user-1"]);
    hook.rerender({ uid: "user-2" });
    expect(hook.result.current.state.instruments.map(i => i.id)).toEqual(["de-user-2"]);
    expect(JSON.parse(localStorage.getItem(UKEY)!).instruments[0].id).toBe("de-user-1"); // intacta
  });

  it("mientras no se sabe la cuenta (abriendo/cerrando sesión) no se lee ni se escribe ninguna copia", async () => {
    localStorage.setItem(KEY, JSON.stringify(baseState({ instruments: [inst("copia-compartida")] })));
    localStorage.setItem(UKEY, JSON.stringify(baseState({ instruments: [inst("de-user-1")] })));
    const hook = renderHook(({ uid }) => usePortfolioState(uid), { initialProps: { uid: undefined as string | null | undefined } });
    expect(hook.result.current.state.instruments).toEqual([]);
    expect(hook.result.current.syncStatus).toBe("loading");
    act(() => hook.result.current.addInstrument("No debe guardarse", 1, 1));
    await sleep(50);
    expect(JSON.parse(localStorage.getItem(KEY)!).instruments[0].id).toBe("copia-compartida"); // intacta
    hook.rerender({ uid: USER });
    expect(hook.result.current.state.instruments.map(i => i.id)).toEqual(["de-user-1"]);
  });

  it("al cerrar sesión se borra la copia de esa cuenta del dispositivo (la nube conserva todo)", async () => {
    const { clearDeviceCopy } = await import("../lib/portfolioState");
    localStorage.setItem(UKEY, "{}");
    localStorage.setItem(BKEY, "{}");
    localStorage.setItem("portfolio_state_v3:user-2", "{}");
    localStorage.setItem("live_prices_v1", "{}");
    clearDeviceCopy(USER);
    expect(localStorage.getItem(UKEY)).toBeNull();
    expect(localStorage.getItem(BKEY)).toBeNull();
    expect(localStorage.getItem("live_prices_v1")).toBeNull();
    expect(localStorage.getItem("portfolio_state_v3:user-2")).toBe("{}"); // otras cuentas no se tocan
  });
});

describe("usePortfolioState · importar, limpiar, ejemplo y restaurar versión (ticket 08)", () => {
  const V1 = "2026-01-01T00:00:00.000Z";
  const open = async (instruments: string[]) => {
    fake.db.row = { state: baseState({ instruments: instruments.map(inst) }), updated_at: V1 };
    const hook = renderHook(() => usePortfolioState(USER));
    await waitFor(() => expect(hook.result.current.syncStatus).toBe("synced"));
    return hook;
  };
  const ids = (r: any) => r.current.state.instruments.map((i: any) => i.id);

  it("importar con sesión reemplaza la nube, guarda antes una copia y no la pisa después", async () => {
    const { result } = await open(["mio-1", "mio-2"]);
    await act(() => result.current.importBackup(baseState({ instruments: [inst("del-respaldo")] }) as any));
    expect(ids(result)).toEqual(["del-respaldo"]);
    expect(fake.db.row!.state.instruments.map((i: any) => i.id)).toEqual(["del-respaldo"]);
    expect(fake.db.history[0]).toMatchObject({ reason: "importar" });
    expect(fake.db.history[0].state.instruments).toHaveLength(2);
    await sleep(300);
    expect(fake.db.rpcCalls.filter(c => !c.name)).toHaveLength(0); // no extra save afterwards
    expect(result.current.hasPendingChanges).toBe(false);
    expect(result.current.syncStatus).toBe("synced");
    expect(JSON.parse(localStorage.getItem(UKEY)!).instruments[0].id).toBe("del-respaldo");
  });

  it("antes de reemplazar sube lo pendiente, para que la copia lo incluya", async () => {
    const { result } = await open(["mio"]);
    act(() => result.current.addInstrument("Recién agregada", 10, 1));
    await act(() => result.current.clearAllData());
    expect(fake.db.history[0].reason).toBe("limpiar");
    expect(fake.db.history[0].state.instruments.map((i: any) => i.name)).toContain("Recién agregada");
    expect(result.current.state.instruments).toEqual([]);
    expect(fake.db.row!.state.instruments).toEqual([]);
  });

  it("restaurar una versión vuelve a ella en la nube y se puede deshacer", async () => {
    const { result } = await open(["original"]);
    await act(() => result.current.clearAllData());
    const versions = await result.current.listVersions();
    expect(versions[0]).toMatchObject({ reason: "limpiar", cuentas: 1 });
    await act(() => result.current.restoreVersion(versions[0].id));
    expect(ids(result)).toEqual(["original"]);
    expect(fake.db.row!.state.instruments.map((i: any) => i.id)).toEqual(["original"]);
    const after = await result.current.listVersions();
    expect(after[0]).toMatchObject({ reason: "restaurar", cuentas: 0 }); // the empty one, to undo
    await sleep(300);
    expect(result.current.hasPendingChanges).toBe(false);
  });

  it("otro dispositivo sin cambios propios recibe la versión importada tal cual", async () => {
    const { result } = await open(["a", "b"]);
    fake.push({ eventType: "UPDATE", new: { state: baseState({ instruments: [inst("importado")] }), updated_at: "2026-01-01T00:10:00.000Z" } });
    await waitFor(() => expect(ids(result)).toEqual(["importado"]));
  });

  it("sin conexión con la nube no reemplaza nada y lo dice", async () => {
    fake.db.failSelect = true;
    localStorage.setItem(UKEY, JSON.stringify(baseState({ instruments: [inst("en-el-dispositivo")] })));
    const { result } = renderHook(() => usePortfolioState(USER));
    await waitFor(() => expect(result.current.syncStatus).toBe("retrying"));
    await expect(result.current.clearAllData()).rejects.toThrow(/conexión con la nube/);
    expect(ids(result)).toEqual(["en-el-dispositivo"]);
    expect(fake.db.row).toBeNull();
  });

  it("si la nube rechaza el reemplazo, no se cambia nada", async () => {
    const { result } = await open(["mio"]);
    fake.db.failRpc = true;
    await expect(result.current.resetToDemo()).rejects.toThrow();
    expect(ids(result)).toEqual(["mio"]);
    expect(fake.db.row!.state.instruments.map((i: any) => i.id)).toEqual(["mio"]);
  });

  it("si falta el SQL 03: importar guarda la copia con la función del 01 y sube con el guardado normal", async () => {
    const { result } = await open(["mio"]);
    fake.db.restoreSqlMissing = true;
    await act(() => result.current.importBackup(baseState({ instruments: [inst("nuevo")] }) as any));
    expect(fake.db.history[0].reason).toBe("importar");
    await waitFor(() => expect(fake.db.row!.state.instruments.map((i: any) => i.id)).toEqual(["nuevo"]));
    await expect(result.current.listVersions()).rejects.toThrow(/03_restaurar/);
  });

  it("modo sin cuenta: importar solo cambia el dispositivo", async () => {
    const { result } = renderHook(() => usePortfolioState(null));
    await act(() => result.current.importBackup(baseState({ instruments: [inst("local")] }) as any));
    expect(ids(result)).toEqual(["local"]);
    expect(JSON.parse(localStorage.getItem(KEY)!).instruments[0].id).toBe("local");
    expect(fake.db.rpcCalls).toHaveLength(0);
  });
});
