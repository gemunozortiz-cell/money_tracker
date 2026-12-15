/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * Calls to our own server's private endpoints (Gemini, push). Sends the user's
 * Supabase session so the server knows who is asking; without it they answer 401.
 */

import { supabase } from "./supabase";

export const DAILY_LIMIT_MESSAGE = "Llegaste al límite de hoy del asesor, vuelve mañana";

export async function authHeaders(): Promise<Record<string, string>> {
  if (!supabase) return {};
  try {
    const { data } = await supabase.auth.getSession(); // local; refreshes the token if it expired
    const token = data.session?.access_token;
    return token ? { Authorization: `Bearer ${token}` } : {};
  } catch {
    return {};
  }
}

/** POST JSON to one of our /api endpoints with the session attached. */
export async function apiPost(path: string, body: unknown): Promise<Response> {
  return fetch(path, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(await authHeaders()) },
    body: JSON.stringify(body)
  });
}

/** A user-facing message for the server's refusals (limit reached, no session…), or null. */
export function refusalMessage(status: number, data: any): string | null {
  if (data?.errorKind === "daily-limit") return data.error || DAILY_LIMIT_MESSAGE;
  if (status === 401 || data?.errorKind === "auth") return "Tu sesión expiró. Vuelve a iniciar sesión para usar el asesor.";
  if (data?.errorKind === "auth-unavailable") return "No se pudo verificar tu sesión. Intenta de nuevo en un momento.";
  if (status === 429 || data?.errorKind === "ratelimit") return "Demasiadas consultas seguidas. Espera un minuto e intenta de nuevo.";
  return null;
}
