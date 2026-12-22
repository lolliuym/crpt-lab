// Общий paper-портфель: состояние в SQLite, переживает рестарт любого сервиса.
import { all, get, kvGet, kvSet, run, tx } from './db.ts';
import { HttpError } from './http.ts';
import { checkPosition, evaluate } from './risk.ts';
import type { RiskState } from './risk.ts';
export const START = 10_000;
export const BUCKETS = [
  { id: 'A', name: 'Renko Trend 1m', w: .25, lev: 2, maxdd: -.2 }, { id: 'B', name: 'Funding/Basis Carry', w: .2, lev: 3, maxdd: -.05 }, { id: 'C', name: 'Mean-Reversion Z', w: .15, lev: 1.5, maxdd: -.18 },
  { id: 'D', name: 'Microstructure OFI', w: .15, lev: 2.5, maxdd: -.25 }, { id: 'E', name: 'Deribit Options', w: .1, lev: 1, maxdd: -.3 }, { id: 'F', name: 'Cross-exchange Basis', w: .1, lev: 2, maxdd: -.08 }, { id: 'G', name: 'Event/Liquidation', w: .05, lev: 1, maxdd: -.4 },
];
export type Pos = { id: number; strategy_id: string; bucket: string; symbol: string; side: string; size: number; entry_px: number; mark_px: number; leverage: number; margin: number; upnl: number; status: string; opened_at: number; meta: any };
const row = (r: any): Pos => ({ ...r, meta: JSON.parse(r.meta || '{}') });
export const positions = (): Pos[] => all("SELECT * FROM positions WHERE status='OPEN' ORDER BY opened_at").map(row);
export const equity = () => START + get('SELECT coalesce(sum(pnl),0) s FROM trades')!.s + get("SELECT coalesce(sum(upnl),0) s FROM positions WHERE status='OPEN'")!.s;
export type Halt = { until: number; manual: boolean; reason?: string };
export const haltState = () => { const h = kvGet<Halt>('halt', { until: 0, manual: false }); return { ...h, active: h.manual || h.until > Date.now(), size_mult: kvGet('size_mult', 1) }; };
export const sizeFor = (frac = .08) => equity() * Math.min(.08, frac) * haltState().size_mult;
export function openPos(p: { strategy_id: string; bucket: string; symbol: string; side: 'LONG' | 'SHORT' | 'CARRY' | 'SPREAD'; entry_px: number; margin: number; leverage: number; confluence?: number; meta?: any }): number {
  return tx(() => {
    const h = haltState(); if (h.active) throw new HttpError(409, `Торговля остановлена: ${h.reason ?? 'kill-switch'}`);
    const o = positions(), bad = checkPosition({ margin: p.margin, equity: equity(), leverage: p.leverage, open: o.length, bucketTaken: o.some(x => x.bucket === p.bucket), confluence: p.confluence });
    if (bad) throw new HttpError(409, bad);
    return Number(run("INSERT INTO positions(strategy_id,bucket,symbol,side,size,entry_px,mark_px,leverage,margin,upnl,status,opened_at,meta) VALUES(?,?,?,?,?,?,?,?,?,0,'OPEN',?,?)", p.strategy_id, p.bucket, p.symbol, p.side, p.margin * p.leverage, p.entry_px, p.entry_px, p.leverage, p.margin, Date.now(), JSON.stringify({ mfe: 0, mae: 0, ...p.meta })).lastInsertRowid);
  });
}
export const markPos = (p: Pos, px: number, upnl: number, meta = p.meta) => { meta.mfe = Math.max(meta.mfe ?? 0, upnl / p.size); meta.mae = Math.min(meta.mae ?? 0, upnl / p.size); run("UPDATE positions SET mark_px=?, upnl=?, meta=? WHERE id=? AND status='OPEN'", px, upnl, JSON.stringify(meta), p.id); p.upnl = upnl; p.mark_px = px; };
export const dirPnl = (p: Pos, px: number) => (p.side === 'SHORT' ? -1 : 1) * p.size * (px / p.entry_px - 1) - p.size * 0.001;
export function closePos(id: number, reason: string, frac = 1) {
  return tx(() => {
    const r = get("SELECT * FROM positions WHERE id=? AND status='OPEN'", id); if (!r) throw new HttpError(404, 'Открытая позиция не найдена'); const p = row(r);
    run('INSERT INTO trades(strategy_id,bucket,symbol,side,entry_ts,exit_ts,entry_px,exit_px,size,pnl,mfe,mae,exit_reason) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)', p.strategy_id, p.bucket, p.symbol, p.side, p.opened_at, Date.now(), p.entry_px, p.mark_px, p.size * frac, p.upnl * frac, p.meta.mfe, p.meta.mae, reason);
    if (frac >= 1) run("UPDATE positions SET status='CLOSED' WHERE id=?", id); else run('UPDATE positions SET size=size*?, margin=margin*?, upnl=upnl*? WHERE id=?', 1 - frac, 1 - frac, 1 - frac, id);
    return { ok: true, pnl: p.upnl * frac };
  });
}
const event = (type: string, value: number, threshold: number, action: string) => run('INSERT INTO risk_events(ts,type,value,threshold,action_taken) VALUES(?,?,?,?,?)', Date.now(), type, value, threshold, action);
export function closeAll(trigger: string) { const ps = positions(), eq = equity(); run('INSERT INTO kill_switches(ts,trigger,portfolio_state) VALUES(?,?,?)', Date.now(), trigger, JSON.stringify({ equity: eq, positions: ps })); ps.forEach(p => closePos(p.id, `KILL:${trigger}`)); return ps.length; }
export function kill(reason: string, h: Halt) { const n = closeAll(reason); kvSet('halt', { ...h, reason }); return n; }
const eqAt = (ts: number) => get('SELECT equity FROM equity WHERE ts<=? ORDER BY ts DESC LIMIT 1', ts)?.equity ?? START;
export function riskState(corr_alerts = 0): RiskState & { equity: number; peak: number } {
  const e = equity(), day = Math.floor(Date.now() / 864e5) * 864e5, peak = Math.max(e, START * (kvGet('peak_from', 0) ? 0 : 1), get('SELECT max(equity) m FROM equity WHERE ts>=?', kvGet('peak_from', 0))?.m ?? 0);
  const drag = positions().reduce((s, p) => s + Math.max(0, -(p.meta.funding_pnl ?? 0)), 0) / e;
  return { equity: e, peak, daily: e / eqAt(day) - 1, weekly: e / eqAt(day - ((new Date(day).getUTCDay() + 6) % 7) * 864e5) - 1, drawdown: e / peak - 1, funding_drag: drag, corr_alerts };
}
/** Применить сработавшие правила. Каждое правило действует один раз на свой период. */
export function enforce(s: RiskState) {
  const d = new Date().toISOString().slice(0, 10), wk = Math.floor((Date.now() / 864e5 + 3) / 7), done: string[] = [];
  for (const a of evaluate(s)) {
    const key = `fired:${a.type}:${a.type === 'weekly' ? wk : a.type === 'corr_alerts' ? Math.floor(Date.now() / 36e5) : d}`; if (kvGet(key, false)) continue; kvSet(key, true);
    if (a.action === 'close_all_halt_manual') kill('drawdown', { until: 0, manual: true });
    if (a.action === 'close_all_halt_24h') { const h = haltState(); kill('daily', { until: Date.now() + 864e5, manual: h.manual }); }
    if (a.action === 'close_all_half_size') { closeAll('weekly'); kvSet('size_mult', haltState().size_mult * .5); }
    if (a.action === 'reduce_perp_50') for (const p of positions()) if (p.side !== 'SPREAD') closePos(p.id, 'REDUCE:funding_drag', .5);
    if (a.action === 'kill_weaker') { const w = positions().sort((x, y) => x.upnl / x.size - y.upnl / y.size)[0]; if (w) closePos(w.id, 'KILL:correlation'); }
    event(a.type, a.value, a.threshold, a.action); done.push(a.type);
  }
  return done;
}
export function resume() { kvSet('halt', { until: 0, manual: false }); kvSet('peak_from', Date.now()); event('resume', 0, 0, 'manual_resume'); return { ok: true }; }
