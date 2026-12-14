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
    upserts: [] as any[],
    clock: Date.UTC(2026, 0, 1),
  };
  let realtimeHandler: ((payload: any) => void) | null = null;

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
    channel(_name: string) {
      const ch: any = {
        on(_evt: string, _filter: any, handler: (p: any) => void) {
          realtimeHandler = handler;
          return ch;
        },
        subscribe() {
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
    reset() {
      db.row = null;
      db.failSelect = false;
      db.upserts = [];
      db.clock = Date.UTC(2026, 0, 1);
      realtimeHandler = null;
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

const KEY = "portfolio_state_v3";
const USER = "user-1";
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
    localStorage.setItem(KEY, JSON.stringify(baseState({ instruments: [inst("local")], currentDateOffsetDays: 5 })));
    fake.db.row = { state: baseState({ instruments: [inst("nube")] }), updated_at: "2026-01-01T00:00:00Z" };
    const { result } = renderHook(() => usePortfolioState(USER));
    await waitFor(() => expect(result.current.syncStatus).toBe("synced"));
    expect(result.current.state.instruments.map(i => i.id)).toEqual(["nube"]);
    expect(result.current.state.currentDateOffsetDays).toBe(5);
  });

  it("si la nube está vacía, sube lo que hay en el dispositivo", async () => {
    localStorage.setItem(KEY, JSON.stringify(baseState({ instruments: [inst("local")] })));
    const { result } = renderHook(() => usePortfolioState(USER));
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
    expect(JSON.parse(localStorage.getItem(KEY)!).instruments).toHaveLength(1);
  });

  it("ticket 03: al reconectar, lee la nube y conserva lo capturado sin conexión (fusión)", async () => {
    fake.db.failSelect = true;
    fake.db.row = { state: baseState({ instruments: [inst("nube")] }), updated_at: "2026-01-01T00:00:00Z" };
    localStorage.setItem(KEY, JSON.stringify(baseState({ instruments: [inst("viejo-local")] })));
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
    expect(String(url)).toMatch(/\/rest\/v1\/portfolios$/);
    expect(init.keepalive).toBe(true);
    expect(init.headers.Authorization).toBe("Bearer tok-123");
    expect(init.headers.Prefer).toBe("resolution=merge-duplicates");
    expect(JSON.parse(init.body).state.instruments).toHaveLength(2);
  });

  it("CURRENT BEHAVIOUR (ticket 05 lo cambiará): tras cualquier guardado, cada vez que la app se oculta vuelve a subir TODO aunque no haya nada pendiente", async () => {
    const { result } = await loaded();
    act(() => result.current.addInstrument("Caja", 10, 500));
    await sleep(400); // el guardado normal ya terminó: no hay nada pendiente
    localStorage.setItem("sb-test-auth-token", JSON.stringify({ access_token: "tok-123" }));
    const fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 201 }));
    vi.stubGlobal("fetch", fetchMock);
    act(() => {
      window.dispatchEvent(new Event("pagehide"));
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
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
    expect(JSON.parse(localStorage.getItem(KEY)!).customAssets[0].livePriceMxn).toBe(10000);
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
