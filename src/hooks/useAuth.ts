/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * Auth hook. Tracks the active Supabase session and exposes sign-in / sign-up /
 * sign-out helpers. When Supabase isn't configured, returns a "not configured"
 * state so the app can fall back to local-only mode without crashing.
 */

import { useState, useEffect, useCallback } from "react";
import type { Session, User } from "@supabase/supabase-js";
import { supabase, isSupabaseConfigured, startedInPasswordRecovery, readCachedSession } from "../lib/supabase";

// How long to wait for Supabase to confirm the session on startup before
// falling back to the session cached on this device.
const STARTUP_AUTH_TIMEOUT_MS = 6000;

export interface UseAuthResult {
  session: Session | null;
  user: User | null;
  loading: boolean;
  configured: boolean;
  signIn: (email: string, password: string) => Promise<{ error: Error | null }>;
  signUp: (email: string, password: string) => Promise<{ error: Error | null; needsConfirmation: boolean }>;
  signOut: () => Promise<void>;
  /** True while the user arrived from a password-reset email and must pick a new password. */
  recovering: boolean;
  sendPasswordReset: (email: string) => Promise<{ error: Error | null }>;
  updatePassword: (password: string) => Promise<{ error: Error | null }>;
}

export function useAuth(): UseAuthResult {
  const [session, setSession] = useState<Session | null>(null);
  const [loading, setLoading] = useState(true);
  const [recovering, setRecovering] = useState(startedInPasswordRecovery);

  useEffect(() => {
    if (!supabase) {
      setLoading(false);
      return;
    }

    let mounted = true;
    let settled = false;

    // If Supabase doesn't answer in time (outage, stalled refresh, iOS lock),
    // don't spin forever: open the app with the session cached on this device.
    // getSession / onAuthStateChange will still correct it once Supabase replies.
    const fallbackTimer = setTimeout(() => {
      if (!mounted || settled) return;
      const cached = readCachedSession();
      console.warn("Supabase tardó en responder; usando la sesión guardada en este dispositivo.");
      if (cached) setSession(cached as Session);
      setLoading(false);
    }, STARTUP_AUTH_TIMEOUT_MS);

    supabase.auth.getSession().then(({ data, error }) => {
      settled = true;
      clearTimeout(fallbackTimer);
      if (!mounted) return;
      // A network/server error while refreshing (e.g. Supabase returning 5xx)
      // is not a sign-out: keep the cached session instead of kicking the
      // user back to the login screen. A real sign-out returns no error.
      const cached = !data.session && error ? readCachedSession() : null;
      setSession(data.session ?? (cached as Session | null));
      setLoading(false);
      // Seed the Realtime socket with the current access token so its JWT
      // doesn't go stale and loop on CHANNEL_ERROR.
      if (data.session?.access_token) {
        try { supabase!.realtime.setAuth(data.session.access_token); } catch {}
      }
    }).catch(() => {
      settled = true;
      clearTimeout(fallbackTimer);
      if (!mounted) return;
      setSession(readCachedSession() as Session | null);
      setLoading(false);
    });

    const { data: { subscription } } = supabase.auth.onAuthStateChange((event, newSession) => {
      if (!mounted) return;
      setSession(newSession);
      if (event === "PASSWORD_RECOVERY") setRecovering(true);
      // CRITICAL: when Supabase refreshes the token (~hourly) or signs in,
      // hand the fresh token to the Realtime socket. Without this the
      // websocket keeps using the expired JWT and reconnect-loops forever.
      if (newSession?.access_token) {
        try { supabase!.realtime.setAuth(newSession.access_token); } catch {}
      }
    });

    return () => {
      mounted = false;
      clearTimeout(fallbackTimer);
      subscription.unsubscribe();
    };
  }, []);

  const signIn = useCallback(async (email: string, password: string) => {
    if (!supabase) return { error: new Error("Supabase no está configurado") };
    const { error } = await supabase.auth.signInWithPassword({ email: email.trim(), password });
    return { error: error as Error | null };
  }, []);

  const signUp = useCallback(async (email: string, password: string) => {
    if (!supabase) return { error: new Error("Supabase no está configurado"), needsConfirmation: false };
    const { data, error } = await supabase.auth.signUp({
      email: email.trim(),
      password,
      options: { emailRedirectTo: window.location.origin },
    });
    // If Supabase returned a user but no session, email confirmation is required
    const needsConfirmation = !!data?.user && !data?.session;
    return { error: error as Error | null, needsConfirmation };
  }, []);

  const signOut = useCallback(async () => {
    if (!supabase) return;
    await supabase.auth.signOut();
  }, []);

  const sendPasswordReset = useCallback(async (email: string) => {
    if (!supabase) return { error: new Error("Supabase no está configurado") };
    const { error } = await supabase.auth.resetPasswordForEmail(email.trim(), {
      redirectTo: window.location.origin,
    });
    return { error: error as Error | null };
  }, []);

  const updatePassword = useCallback(async (password: string) => {
    if (!supabase) return { error: new Error("Supabase no está configurado") };
    const { error } = await supabase.auth.updateUser({ password });
    if (!error) setRecovering(false);
    return { error: error as Error | null };
  }, []);

  return {
    session,
    user: session?.user || null,
    loading,
    configured: isSupabaseConfigured,
    signIn,
    signUp,
    signOut,
    recovering,
    sendPasswordReset,
    updatePassword,
  };
}
