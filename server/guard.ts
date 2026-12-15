/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * Who may use the server's paid/private endpoints (Gemini, push):
 *  - requireUser: the request must carry the user's Supabase session
 *    (Authorization: Bearer <access token>). The server verifies it with
 *    Supabase; the user is ALWAYS taken from the token, never from the body.
 *  - consumeQuota: daily Gemini calls per account (Mexico City day). Stored in
 *    Supabase (consume_ai_quota, supabase/04_limite_gemini.sql) so restarts
 *    don't reset it; falls back to an in-memory count if that isn't installed.
 */

import { createHash, timingSafeEqual } from "node:crypto";
import type { Request, Response, NextFunction } from "express";
import type { SupabaseClient } from "@supabase/supabase-js";

export const DAILY_LIMIT_MESSAGE = "Llegaste al límite de hoy del asesor, vuelve mañana";
export const AUTH_MESSAGE = "Inicia sesión para usar esta función.";

export type GuardUser = { id: string; email: string | null };
export type Quota = { allowed: boolean; used: number; limit: number };

export type GuardOptions = {
  /** Client used to verify access tokens. null = server without Supabase (local dev): no auth. */
  authClient: SupabaseClient | null;
  /** Service-role client for the persistent daily counter (optional). */
  adminClient: SupabaseClient | null;
  dailyLimit: number;
  ownerLimit: number;
  ownerEmails: string[];
  now?: () => Date;
};

const TOKEN_CACHE_MS = 60_000;
const TOKEN_CACHE_MAX = 2000;

/** YYYY-MM-DD in Mexico City (the day resets at local midnight). */
export function mexicoDay(d: Date): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/Mexico_City" }).format(d);
}

const isMissingFunction = (e: any) =>
  e?.code === "PGRST202" || e?.code === "42883" || /could not find the function/i.test(e?.message || "");

export function createGuard(opts: GuardOptions) {
  const now = opts.now ?? (() => new Date());
  const owners = new Set(opts.ownerEmails.map(e => e.trim().toLowerCase()).filter(Boolean));
  const tokenCache = new Map<string, { user: GuardUser; until: number }>();
  const memUsage = new Map<string, { day: string; count: number }>();
  let warnedMemory = false;

  const limitFor = (user: GuardUser) =>
    user.email && owners.has(user.email.toLowerCase()) ? opts.ownerLimit : opts.dailyLimit;

  async function userFromToken(token: string): Promise<GuardUser | null> {
    const t = now().getTime();
    const hit = tokenCache.get(token);
    if (hit && hit.until > t) return hit.user;
    const { data, error } = await opts.authClient!.auth.getUser(token);
    if (error || !data?.user?.id) return null;
    const user = { id: data.user.id, email: data.user.email ?? null };
    if (tokenCache.size >= TOKEN_CACHE_MAX) tokenCache.clear();
    tokenCache.set(token, { user, until: t + TOKEN_CACHE_MS });
    return user;
  }

  /** Express middleware: 401 unless the request has a valid session. Sets res.locals.user. */
  async function requireUser(req: Request, res: Response, next: NextFunction) {
    if (!opts.authClient) {
      res.locals.user = null; // server without Supabase: local-only dev mode
      return next();
    }
    const m = /^Bearer\s+(.+)$/i.exec(String(req.headers.authorization || ""));
    const token = m?.[1]?.trim();
    if (!token || token.length > 4096) return res.status(401).json({ error: AUTH_MESSAGE, errorKind: "auth" });
    try {
      const user = await userFromToken(token);
      if (!user) return res.status(401).json({ error: AUTH_MESSAGE, errorKind: "auth" });
      res.locals.user = user;
      return next();
    } catch (e: any) {
      console.error("[auth] No se pudo verificar la sesión:", e?.message || e);
      return res.status(503).json({ error: "No se pudo verificar tu sesión. Intenta de nuevo.", errorKind: "auth-unavailable" });
    }
  }

  function consumeInMemory(user: GuardUser, limit: number): Quota {
    const day = mexicoDay(now());
    const cur = memUsage.get(user.id);
    const count = cur && cur.day === day ? cur.count : 0;
    if (count >= limit) return { allowed: false, used: count, limit };
    memUsage.set(user.id, { day, count: count + 1 });
    return { allowed: true, used: count + 1, limit };
  }

  /** Count one Gemini call for this user today. `null` user = no-auth dev mode (unlimited). */
  async function consumeQuota(user: GuardUser | null): Promise<Quota> {
    if (!user) return { allowed: true, used: 0, limit: Infinity };
    const limit = limitFor(user);
    if (opts.adminClient) {
      const { data, error } = await opts.adminClient.rpc("consume_ai_quota", { p_user: user.id, p_limit: limit });
      if (!error && data && typeof data.allowed === "boolean") {
        return { allowed: data.allowed, used: Number(data.used) || 0, limit };
      }
      if (error && !isMissingFunction(error)) {
        console.error("[quota] Falló el contador en Supabase; uso el de memoria:", error.message || error);
      } else if (!warnedMemory) {
        warnedMemory = true;
        console.warn("[quota] consume_ai_quota no existe (falta supabase/04_limite_gemini.sql): contador en memoria.");
      }
    }
    return consumeInMemory(user, limit);
  }

  /** Drop expired tokens and old in-memory counts (call periodically). */
  function sweep() {
    const t = now().getTime();
    for (const [k, v] of tokenCache) if (v.until <= t) tokenCache.delete(k);
    const day = mexicoDay(now());
    for (const [k, v] of memUsage) if (v.day !== day) memUsage.delete(k);
  }

  return { requireUser, consumeQuota, sweep, limitFor };
}

/**
 * Constant-time check of a shared secret (cron). False if either side is
 * missing/empty or the header came repeated. Hashing first makes both sides the
 * same length, so not even the secret's length leaks through timing.
 */
export function secretMatches(given: unknown, expected: string): boolean {
  if (!expected || typeof given !== "string" || !given) return false;
  const a = createHash("sha256").update(given).digest();
  const b = createHash("sha256").update(expected).digest();
  return timingSafeEqual(a, b);
}

/** Per-IP sliding-window limiter (burst protection on top of the daily quota). */
export function createIpLimiter(now: () => number = Date.now) {
  const hits = new Map<string, number[]>();
  return {
    limited(ip: string, maxPerMinute: number): boolean {
      const t = now();
      const recent = (hits.get(ip) || []).filter(x => x > t - 60_000);
      recent.push(t);
      hits.set(ip, recent);
      return recent.length > maxPerMinute;
    },
    sweep() {
      const t = now();
      for (const [ip, list] of hits) {
        const recent = list.filter(x => x > t - 60_000);
        if (recent.length) hits.set(ip, recent);
        else hits.delete(ip);
      }
    },
    size: () => hits.size
  };
}
