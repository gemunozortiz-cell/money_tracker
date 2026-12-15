// @vitest-environment node
import { describe, it, expect, vi } from "vitest";
import { createGuard, createIpLimiter, mexicoDay, DAILY_LIMIT_MESSAGE, secretMatches } from "./guard";

describe("secreto del cron (ticket 10)", () => {
  it("solo acepta el secreto exacto", () => {
    expect(secretMatches("s3cr3t-largo", "s3cr3t-largo")).toBe(true);
    expect(secretMatches("s3cr3t-larg0", "s3cr3t-largo")).toBe(false);
    expect(secretMatches("corto", "s3cr3t-largo")).toBe(false);
  });
  it("sin secreto configurado, vacío, repetido o ausente → no", () => {
    expect(secretMatches("", "")).toBe(false);
    expect(secretMatches("algo", "")).toBe(false);
    expect(secretMatches(undefined, "s3cr3t")).toBe(false);
    expect(secretMatches(["s3cr3t", "s3cr3t"], "s3cr3t")).toBe(false);
  });
});

const OWNER = "duena@example.test";
const users: Record<string, { id: string; email: string }> = {
  "tok-a": { id: "user-a", email: "persona@example.test" },
  "tok-owner": { id: "user-owner", email: OWNER }
};

function fakeAuth() {
  const getUser = vi.fn(async (token: string) =>
    users[token] ? { data: { user: users[token] }, error: null } : { data: { user: null }, error: { message: "invalid" } }
  );
  return { client: { auth: { getUser } } as any, getUser };
}

function run(guard: ReturnType<typeof createGuard>, authorization?: string) {
  const req: any = { headers: authorization ? { authorization } : {} };
  const out: any = { status: 200, body: null, locals: {} };
  const res: any = {
    locals: out.locals,
    status(c: number) { out.status = c; return res; },
    json(b: any) { out.body = b; return res; }
  };
  let nextCalled = false;
  return guard.requireUser(req, res, () => { nextCalled = true; }).then(() => ({ ...out, nextCalled }));
}

const base = (over: Partial<Parameters<typeof createGuard>[0]> = {}) => {
  const { client, getUser } = fakeAuth();
  const guard = createGuard({ authClient: client, adminClient: null, dailyLimit: 3, ownerLimit: 5, ownerEmails: [OWNER], ...over });
  return { guard, getUser };
};

describe("requireUser (ticket 09)", () => {
  it("sin sesión → 401 y no sigue", async () => {
    const r = await run(base().guard);
    expect(r.status).toBe(401);
    expect(r.body.errorKind).toBe("auth");
    expect(r.nextCalled).toBe(false);
  });
  it("token inválido → 401", async () => {
    const r = await run(base().guard, "Bearer inventado");
    expect(r.status).toBe(401);
    expect(r.nextCalled).toBe(false);
  });
  it("sesión válida → sigue, con el usuario del TOKEN", async () => {
    const r = await run(base().guard, "Bearer tok-a");
    expect(r.nextCalled).toBe(true);
    expect(r.locals.user).toEqual({ id: "user-a", email: "persona@example.test" });
  });
  it("el token verificado se recuerda un minuto (no se pregunta a Supabase en cada gasto)", async () => {
    const { guard, getUser } = base();
    await run(guard, "Bearer tok-a");
    await run(guard, "Bearer tok-a");
    expect(getUser).toHaveBeenCalledTimes(1);
  });
  it("si Supabase no responde → 503 (no deja pasar)", async () => {
    const guard = createGuard({
      authClient: { auth: { getUser: async () => { throw new Error("timeout"); } } } as any,
      adminClient: null, dailyLimit: 3, ownerLimit: 5, ownerEmails: []
    });
    const r = await run(guard, "Bearer tok-a");
    expect(r.status).toBe(503);
    expect(r.nextCalled).toBe(false);
  });
  it("servidor sin Supabase (desarrollo local) → no exige sesión", async () => {
    const guard = createGuard({ authClient: null, adminClient: null, dailyLimit: 3, ownerLimit: 5, ownerEmails: [] });
    const r = await run(guard);
    expect(r.nextCalled).toBe(true);
    expect(r.locals.user).toBeNull();
  });
});

describe("límite diario de Gemini (ticket 09)", () => {
  const A = { id: "user-a", email: "persona@example.test" };
  const O = { id: "user-owner", email: OWNER.toUpperCase() };

  it("cuenta hasta el límite y luego dice que no", async () => {
    const { guard } = base();
    const r = [];
    for (let i = 0; i < 4; i++) r.push(await guard.consumeQuota(A));
    expect(r.map(x => x.allowed)).toEqual([true, true, true, false]);
    expect(r[3]).toMatchObject({ used: 3, limit: 3 });
  });
  it("la cuenta del dueño tiene su límite mayor (sin importar mayúsculas)", async () => {
    const { guard } = base();
    const r = [];
    for (let i = 0; i < 6; i++) r.push((await guard.consumeQuota(O)).allowed);
    expect(r).toEqual([true, true, true, true, true, false]);
  });
  it("se reinicia a medianoche de la Ciudad de México", async () => {
    let t = new Date("2026-12-15T05:30:00Z"); // 23:30 del 14 en CDMX
    const { guard } = base({ now: () => t });
    for (let i = 0; i < 3; i++) await guard.consumeQuota(A);
    expect((await guard.consumeQuota(A)).allowed).toBe(false);
    t = new Date("2026-12-15T06:05:00Z"); // 00:05 del 15 en CDMX
    expect((await guard.consumeQuota(A)).allowed).toBe(true);
    expect(mexicoDay(t)).toBe("2026-12-15");
  });
  it("usa el contador de Supabase si existe", async () => {
    const rpc = vi.fn(async () => ({ data: { allowed: false, used: 3, limit: 3 }, error: null }));
    const { guard } = base({ adminClient: { rpc } as any });
    expect(await guard.consumeQuota(A)).toEqual({ allowed: false, used: 3, limit: 3 });
    expect(rpc).toHaveBeenCalledWith("consume_ai_quota", { p_user: "user-a", p_limit: 3 });
  });
  it("si falta el SQL 04, cuenta en memoria", async () => {
    const rpc = vi.fn(async () => ({ data: null, error: { code: "PGRST202", message: "Could not find the function" } }));
    const { guard } = base({ adminClient: { rpc } as any });
    for (let i = 0; i < 3; i++) expect((await guard.consumeQuota(A)).allowed).toBe(true);
    expect((await guard.consumeQuota(A)).allowed).toBe(false);
  });
  it("el mensaje es el acordado", () => {
    expect(DAILY_LIMIT_MESSAGE).toBe("Llegaste al límite de hoy del asesor, vuelve mañana");
  });
});

describe("límite por IP (ticket 09)", () => {
  it("frena ráfagas y limpia IPs viejas", () => {
    let t = 0;
    const lim = createIpLimiter(() => t);
    const r = [];
    for (let i = 0; i < 4; i++) r.push(lim.limited("1.2.3.4", 3));
    expect(r).toEqual([false, false, false, true]);
    expect(lim.limited("5.6.7.8", 3)).toBe(false);
    t = 61_000;
    lim.sweep();
    expect(lim.size()).toBe(0);
  });
});
