/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * Supabase client. Reads credentials from Vite env (VITE_SUPABASE_URL / VITE_SUPABASE_ANON_KEY).
 * If not configured, the app falls back to local-only mode (localStorage).
 */

import { createClient, SupabaseClient } from "@supabase/supabase-js";

const url = import.meta.env.VITE_SUPABASE_URL;
const anonKey = import.meta.env.VITE_SUPABASE_ANON_KEY;

export const isSupabaseConfigured = !!(url && anonKey);

// Captured BEFORE createClient: supabase-js strips the URL hash while it
// processes the recovery link, so we read it first to know the user arrived
// from a "reset password" email and must set a new password.
export const startedInPasswordRecovery =
  typeof window !== "undefined" && /type=recovery/.test(window.location.hash);

// Every Supabase HTTP call gets a hard timeout. When Supabase/Cloudflare
// misbehaves (e.g. intermittent 526s or a stalled connection) a request with
// no timeout can hang forever and leave the app stuck on its loading spinner.
const REQUEST_TIMEOUT_MS = 15000;
const fetchWithTimeout: typeof fetch = (input, init) => {
  if (init?.signal || typeof AbortSignal === "undefined" || typeof AbortSignal.timeout !== "function") {
    return fetch(input, init);
  }
  return fetch(input, { ...init, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
};

export const supabase: SupabaseClient | null = isSupabaseConfigured
  ? createClient(url, anonKey, {
      auth: {
        persistSession: true,
        autoRefreshToken: true,
        detectSessionInUrl: true,
      },
      global: { fetch: fetchWithTimeout },
    })
  : null;

/**
 * The session supabase-js persisted in localStorage, read directly without any
 * network call. Used as a fallback when Supabase is slow/unreachable on startup,
 * so a signed-in user still gets into the app (with their locally cached data)
 * instead of an endless spinner.
 */
export function readCachedSession(): any | null {
  if (!supabase) return null;
  try {
    const key: string =
      (supabase.auth as any).storageKey ||
      `sb-${new URL(url).hostname.split(".")[0]}-auth-token`;
    const raw = localStorage.getItem(key);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    const session = parsed?.currentSession ?? parsed;
    return session?.user && session?.access_token ? session : null;
  } catch {
    return null;
  }
}
