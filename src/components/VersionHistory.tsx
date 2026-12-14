/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * "Restaurar versión": the cloud history of the portfolio (last 30 days).
 * Restoring first saves a copy of the current version, so it can be undone.
 */

import { useState } from "react";
import { History, Loader2 as Spinner } from "lucide-react";
import type { PortfolioVersion } from "../hooks/usePortfolioState";
import { describeSummary } from "../lib/portfolioState";

const REASONS: Record<string, string> = {
  auto: "Copia automática",
  encogio: "Antes de un cambio grande",
  inicial: "Copia inicial",
  manual: "Copia manual",
  importar: "Antes de importar",
  limpiar: "Antes de limpiar todo",
  ejemplo: "Antes de cargar ejemplo",
  restaurar: "Antes de restaurar"
};

const when = (iso: string) =>
  new Date(iso).toLocaleString("es-MX", {
    weekday: "short",
    day: "numeric",
    month: "short",
    hour: "2-digit",
    minute: "2-digit"
  });

export function VersionHistory({
  listVersions,
  restoreVersion,
  onRestored
}: {
  listVersions: () => Promise<PortfolioVersion[]>;
  restoreVersion: (id: number) => Promise<void>;
  onRestored: (msg: string) => void;
}) {
  const [versions, setVersions] = useState<PortfolioVersion[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [busyId, setBusyId] = useState<number | null>(null);
  const [error, setError] = useState("");

  const load = async () => {
    setLoading(true);
    setError("");
    try {
      setVersions(await listVersions());
    } catch (e: any) {
      setError(e?.message || "No se pudo leer el historial.");
    } finally {
      setLoading(false);
    }
  };

  const restore = async (v: PortfolioVersion) => {
    const label = `${when(v.saved_at)} (${describeSummary(v)})`;
    if (
      !confirm(
        `¿Volver a la versión del ${label}?\n\nTodo tu portafolio quedará como estaba entonces, en todos tus dispositivos. ` +
          `Antes se guarda una copia de cómo está ahora, así que puedes deshacerlo desde esta misma lista.`
      )
    )
      return;
    setBusyId(v.id);
    setError("");
    try {
      await restoreVersion(v.id);
      onRestored(`Listo: se restauró la versión del ${when(v.saved_at)}`);
      setVersions(null);
    } catch (e: any) {
      setError(e?.message || "No se pudo restaurar.");
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div>
      <h4 className="text-[10px] uppercase font-extrabold text-slate-400 tracking-widest mb-2">Restaurar versión</h4>
      {versions === null ? (
        <button
          onClick={load}
          disabled={loading}
          className="w-full flex items-center justify-center gap-1.5 px-3 py-2 rounded-lg text-xs font-bold bg-white/5 hover:bg-white/10 text-slate-200 border border-white/10 disabled:opacity-60"
        >
          {loading ? <Spinner className="w-3.5 h-3.5 animate-spin" /> : <History className="w-3.5 h-3.5" />}
          Ver versiones anteriores
        </button>
      ) : versions.length === 0 ? (
        <p className="text-[11px] text-slate-400">Aún no hay copias guardadas. Se crean solas mientras usas la app.</p>
      ) : (
        <ul className="max-h-64 overflow-y-auto divide-y divide-white/5 rounded-xl border border-white/10 bg-white/5">
          {versions.map(v => (
            <li key={v.id} className="flex items-center justify-between gap-2 px-3 py-2">
              <div className="min-w-0">
                <p className="text-xs text-white font-bold first-letter:uppercase">{when(v.saved_at)}</p>
                <p className="text-[10px] text-slate-400 truncate">
                  {REASONS[v.reason] || v.reason} · {describeSummary(v)}
                </p>
              </div>
              <button
                onClick={() => restore(v)}
                disabled={busyId !== null}
                className="flex-shrink-0 px-2.5 py-1.5 rounded-lg text-[11px] font-bold bg-indigo-500/10 hover:bg-indigo-500/20 text-indigo-300 border border-indigo-500/30 disabled:opacity-60"
              >
                {busyId === v.id ? <Spinner className="w-3 h-3 animate-spin" /> : "Restaurar"}
              </button>
            </li>
          ))}
        </ul>
      )}
      {error && <p className="text-[10px] text-rose-400 mt-2">{error}</p>}
      <p className="text-[10px] text-slate-500 mt-2">
        Se guardan copias de los últimos 30 días: una por hora mientras haces cambios y siempre antes de importar, limpiar o restaurar.
      </p>
    </div>
  );
}
