/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * Edit an account: name, and its rate tiers ("tramos") FROM a date onward.
 * Saving a different rate adds a period to the account's rate history
 * (lib/rates), so interest earned before that date keeps the old rate.
 */

import { useState } from "react";
import { Plus, Trash2, X } from "lucide-react";
import type { FinancialInstrument } from "../types";
import { periodOn, rateLabel, rateScheduleOf, tierLines, type RatePeriod } from "../lib/rates";

interface Props {
  instrument: FinancialInstrument;
  /** Today's date (YYYY-MM-DD), the default "aplica desde". */
  today: string;
  onSave: (fields: { name?: string; period?: RatePeriod }) => void;
  onRemovePeriod: (from: string) => void;
  onClose: () => void;
}

type TierDraft = { upTo: string; rate: string };

const fmtDate = (ymd: string) => {
  const [y, m, d] = ymd.split("-").map(Number);
  return new Date(y, m - 1, d).toLocaleDateString("es-MX", { day: "numeric", month: "short", year: "numeric" });
};

const sameRates = (a: RatePeriod, b: Omit<RatePeriod, "from">) =>
  JSON.stringify([a.tiers, a.dayCount, a.withholdingRate || 0]) === JSON.stringify([b.tiers, b.dayCount, b.withholdingRate || 0]);

export function EditInstrumentModal({ instrument, today, onSave, onRemovePeriod, onClose }: Props) {
  const schedule = rateScheduleOf(instrument);
  const current = periodOn(schedule, today);

  const [name, setName] = useState(instrument.name);
  const [tiers, setTiers] = useState<TierDraft[]>(
    current.tiers.map(t => ({ upTo: t.upTo !== undefined ? String(t.upTo) : "", rate: String(t.rate) }))
  );
  const [dayCount, setDayCount] = useState<360 | 365>(current.dayCount);
  const [withholding, setWithholding] = useState(current.withholdingRate ? String(current.withholdingRate) : "");
  const [from, setFrom] = useState(today);
  const [error, setError] = useState("");

  const setTier = (i: number, field: keyof TierDraft, value: string) =>
    setTiers(ts => ts.map((t, j) => (j === i ? { ...t, [field]: value } : t)));

  // Adding a tier: the previous last tier gets a limit, the new one takes the rest.
  const addTier = () => setTiers(ts => [...ts, { upTo: "", rate: "" }]);
  const removeTier = (i: number) => setTiers(ts => ts.filter((_, j) => j !== i));

  const save = () => {
    if (!name.trim()) return setError("Nombre requerido.");
    const parsed: RatePeriod["tiers"] = [];
    let prev = 0;
    for (let i = 0; i < tiers.length; i++) {
      const isLast = i === tiers.length - 1;
      const rate = parseFloat(tiers[i].rate);
      if (isNaN(rate) || rate < 0 || rate > 100) return setError(`Tramo ${i + 1}: la tasa debe ser de 0 a 100%.`);
      if (isLast) {
        parsed.push({ rate });
      } else {
        const upTo = parseFloat(tiers[i].upTo);
        if (isNaN(upTo) || upTo <= prev) return setError(`Tramo ${i + 1}: el límite debe ser mayor a $${prev.toLocaleString("es-MX")}.`);
        parsed.push({ upTo, rate });
        prev = upTo;
      }
    }
    const w = withholding.trim() === "" ? 0 : parseFloat(withholding);
    if (isNaN(w) || w < 0 || w > 100) return setError("La retención debe ser de 0 a 100%.");
    if (!/^\d{4}-\d{2}-\d{2}$/.test(from)) return setError("Elige desde qué fecha aplica.");

    const rates: Omit<RatePeriod, "from"> = { tiers: parsed, dayCount, ...(w > 0 ? { withholdingRate: w } : {}) };
    const changedRates = !sameRates(periodOn(schedule, from), rates);
    onSave({
      ...(name.trim() !== instrument.name ? { name: name.trim() } : {}),
      ...(changedRates ? { period: { from, ...rates } } : {})
    });
    onClose();
  };

  const input = "w-full text-sm border border-white/10 bg-[#080d19] text-white rounded-lg p-2.5 focus:outline-none focus:border-emerald-500 font-mono";

  return (
    <div className="fixed inset-0 z-50 bg-black/60 backdrop-blur-sm flex items-end sm:items-center justify-center sm:p-4" onClick={onClose}>
      <div
        className="bg-[#0e1424] rounded-t-3xl sm:rounded-3xl border-t sm:border border-white/10 w-full max-w-md p-5 shadow-2xl animate-fade-in max-h-[88dvh] overflow-y-auto"
        style={{ paddingBottom: "max(1.25rem, env(safe-area-inset-bottom))" }}
        onClick={e => e.stopPropagation()}
      >
        <div className="flex items-center justify-between mb-4">
          <div>
            <span className="text-[10px] uppercase font-extrabold text-emerald-300 tracking-widest">Editar instrumento</span>
            <h3 className="text-sm font-black text-white font-display">Nombre y tasas</h3>
          </div>
          <button onClick={onClose} className="text-slate-400 hover:text-white p-1" aria-label="Cerrar">
            <X className="w-5 h-5" />
          </button>
        </div>

        <div className="space-y-3">
          <div>
            <label className="block text-[10px] text-slate-400 font-bold uppercase mb-1">Nombre</label>
            <input type="text" value={name} onChange={e => setName(e.target.value)} className={input.replace(" font-mono", "")} />
          </div>

          <div className="pt-1 border-t border-white/10">
            <p className="text-[10px] uppercase font-bold text-indigo-300 tracking-widest mt-2 mb-1">Tasa anual por tramos</p>
            <p className="text-[10px] text-slate-500 mb-2 leading-snug">
              Un solo tramo = misma tasa para todo el saldo. Ej. Nu Caja Turbo: hasta $25,000 al 13% y el resto al 0%.
            </p>
            <div className="space-y-2">
              {tiers.map((t, i) => {
                const isLast = i === tiers.length - 1;
                return (
                  <div key={i} className="grid grid-cols-[1fr_0.8fr_auto] gap-2 items-end">
                    <div>
                      <label className="block text-[9px] text-slate-400 font-bold uppercase mb-1">
                        {isLast ? (i === 0 ? "Todo el saldo" : "El resto") : "Hasta $"}
                      </label>
                      {isLast ? (
                        <div className="text-xs text-slate-400 p-2.5 border border-white/5 rounded-lg">{i === 0 ? "sin límite" : "excedente"}</div>
                      ) : (
                        <input type="number" step="0.01" placeholder="ej. 25000" value={t.upTo} onChange={e => setTier(i, "upTo", e.target.value)} className={input} />
                      )}
                    </div>
                    <div>
                      <label className="block text-[9px] text-slate-400 font-bold uppercase mb-1">Tasa %</label>
                      <input type="number" step="0.01" value={t.rate} onChange={e => setTier(i, "rate", e.target.value)} className={input} />
                    </div>
                    <button
                      type="button"
                      onClick={() => removeTier(i)}
                      disabled={tiers.length === 1}
                      className="p-2.5 text-slate-500 hover:text-rose-400 disabled:opacity-20"
                      aria-label={`Quitar tramo ${i + 1}`}
                    >
                      <Trash2 className="w-4 h-4" />
                    </button>
                  </div>
                );
              })}
            </div>
            <button type="button" onClick={addTier} className="mt-2 text-[11px] font-bold text-indigo-300 flex items-center gap-1">
              <Plus className="w-3.5 h-3.5" /> Agregar tramo
            </button>

            <div className="grid grid-cols-2 gap-2 mt-3">
              <div>
                <label className="block text-[9px] text-slate-400 font-bold uppercase mb-1">Días por año</label>
                <select value={dayCount} onChange={e => setDayCount(Number(e.target.value) as 360 | 365)} className={input}>
                  <option value={365}>365 (ACT/365)</option>
                  <option value={360}>360 (ACT/360)</option>
                </select>
              </div>
              <div>
                <label className="block text-[9px] text-slate-400 font-bold uppercase mb-1">Retención ISR anual %</label>
                <input type="number" step="0.01" placeholder="ej. 0.9" value={withholding} onChange={e => setWithholding(e.target.value)} className={input} />
              </div>
            </div>
          </div>

          <div>
            <label className="block text-[10px] text-slate-400 font-bold uppercase mb-1">Si cambias la tasa, aplica desde</label>
            <input type="date" value={from} onChange={e => setFrom(e.target.value)} className={input} />
            <p className="text-[10px] text-slate-500 mt-1 leading-snug">Los intereses de antes de esta fecha se quedan con la tasa anterior.</p>
          </div>

          {schedule.length > 1 && (
            <div className="pt-1 border-t border-white/10">
              <p className="text-[10px] uppercase font-bold text-slate-400 tracking-widest mt-2 mb-1">Historial de tasas</p>
              <ul className="space-y-1.5">
                {schedule.map((p, i) => (
                  <li key={p.from} className="flex items-start justify-between gap-2 text-[11px] text-slate-300 bg-white/[0.03] rounded-lg px-2.5 py-1.5">
                    <span>
                      <strong className="text-white">{i === 0 ? "Desde el inicio" : `Desde ${fmtDate(p.from)}`}</strong>: {rateLabel(p)}
                      <span className="block text-[10px] text-slate-500">{tierLines(p).join(" · ")}{p.withholdingRate ? ` · retención ${p.withholdingRate}%` : ""}</span>
                    </span>
                    {i > 0 && (
                      <button type="button" onClick={() => onRemovePeriod(p.from)} className="text-slate-500 hover:text-rose-400 p-0.5" aria-label={`Quitar tasa desde ${p.from}`}>
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    )}
                  </li>
                ))}
              </ul>
            </div>
          )}

          {error && <p className="text-xs text-rose-400 font-bold">{error}</p>}

          <div className="flex gap-2 pt-1">
            <button onClick={save} className="flex-1 bg-emerald-500 hover:bg-emerald-400 active:bg-emerald-600 text-white font-bold text-sm py-2.5 rounded-lg shadow-md">
              Guardar cambios
            </button>
            <button onClick={onClose} className="px-4 py-2.5 bg-white/5 border border-white/10 text-slate-300 hover:text-white text-sm font-bold rounded-lg">
              Cancelar
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
