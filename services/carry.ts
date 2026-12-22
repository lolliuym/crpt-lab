import { MODE, all, kvGet, kvSet } from '../lib/db.ts';
import { HttpError, every, num, serve, sym } from '../lib/http.ts';
import { CORE, fundingHistory, perps, triangle } from '../lib/market.ts';
import type { Perp } from '../lib/market.ts';
import { closePos, markPos, openPos, positions, sizeFor } from '../lib/paper.ts';
import type { Pos } from '../lib/paper.ts';
type Cfg = { running: boolean; universe: string[]; min_funding: number; leverage: number; started_at: number; error?: string };
const def: Cfg = { running: false, universe: [...CORE, 'BNBUSDT', 'DOGEUSDT', 'ADAUSDT', 'LINKUSDT', 'AVAXUSDT'], min_funding: 2e-4, leverage: 3, started_at: 0 };
const cfg = () => kvGet<Cfg>('carry', def);
const EXIT = 5e-5, SPREAD = 1.5e-3, REB = .02, COST = .0015; // спот + перп, вход и выход, на ноционал
const mine = () => positions().filter(p => p.meta.engine === 'carry');
let cache: { ts: number; rows: any[]; tri: any } | null = null;
async function market() {
  if (cache && Date.now() - cache.ts < 2e4) return cache;
  const c = cfg(), px = await perps(c.universe), rows = await Promise.all(px.map(async p => { const h = await fundingHistory(p.symbol, Date.now() - 30 * 864e5), l3 = h.slice(-3), cross = p.bybit ? p.mark / p.bybit - 1 : null; return { ...p, basis: p.mark / p.index - 1, last3: l3.map(x => x.rate), apr30: (h.reduce((s, x) => s + x.rate, 0) / 30) * 365, history: h.map(x => x.rate), signal: l3.length === 3 && l3.every(x => x.rate > c.min_funding), cross_basis: cross, cross_signal: cross !== null && Math.abs(cross) > 5e-4 }; }));
  return (cache = { ts: Date.now(), rows: rows.sort((a, b) => b.apr30 - a.apr30), tri: await triangle() });
}
/** Δ-нейтральная пара: long spot + short perp. PnL = funding + сближение базиса − издержки. */
async function mark(p: Pos, m: Perp) {
  const x = p.meta, h = (await fundingHistory(p.symbol, p.opened_at)).filter(f => f.ts > p.opened_at);
  const spot = m.index / x.spot0 - 1, perp = m.mark / p.entry_px - 1; x.funding_pnl = h.reduce((s, f) => s + f.rate, 0) * p.size; x.basis = m.mark / m.index - 1;
  x.delta_drift = (x.adj ?? 0) + spot - perp; if (Math.abs(x.delta_drift) > REB) { x.adj = (x.adj ?? 0) - x.delta_drift; x.rebalances = (x.rebalances ?? 0) + 1; x.delta_drift = 0; }
  markPos(p, m.mark, p.size * (spot - perp) + x.funding_pnl - p.size * COST, x); return h;
}
async function step() {
  const c = cfg(), open = mine(); if (!c.running && !open.length) return;
  try {
    const { rows } = await market();
    for (const p of open) { const m = rows.find(r => r.symbol === p.symbol); if (!m) continue; await mark(p, m); const l2 = m.last3.slice(-2); if (l2.length === 2 && l2.every((r: number) => r < EXIT)) closePos(p.id, 'FUNDING_LOW'); else if (Math.abs(m.basis) > SPREAD) closePos(p.id, 'SPREAD'); }
    if (c.running && !mine().length) { const s = rows.filter(r => r.signal && Math.abs(r.basis) < SPREAD)[0]; if (s) openPos({ strategy_id: 'funding-carry', bucket: 'B', symbol: s.symbol, side: 'CARRY', entry_px: s.mark, margin: sizeFor(), leverage: c.leverage, meta: { engine: 'carry', spot0: s.index } }); }
    kvSet('carry', { ...cfg(), error: undefined });
  } catch (e: any) { kvSet('carry', { ...cfg(), error: e.message }); }
}
const P = '/api/carry';
serve('carry-engine', 3019, {
  [`POST ${P}/start`]: ({ body }) => { const u = Array.isArray(body.universe) && body.universe.length ? body.universe.slice(0, 13).map((s: any) => sym(s)) : def.universe; kvSet('carry', { running: true, universe: u, min_funding: num(body.min_funding, 2e-4, 0, .01, 'min_funding'), leverage: num(body.leverage, 3, 1, 3.5, 'leverage'), started_at: Date.now() }); cache = null; setTimeout(step, 50); return { ok: true }; },
  [`POST ${P}/stop`]: () => { kvSet('carry', { ...cfg(), running: false }); return { ok: true }; },
  [`GET ${P}/status`]: async () => { const m = await market(), ps = mine(); return { source: MODE, ...cfg(), rows: m.rows, triangle: { ...m.tri, signal: Math.max(m.tri.edge, m.tri.reverse) > 8e-4 }, metrics: { funding_yield: ps.reduce((s, p) => s + (p.meta.funding_pnl ?? 0), 0), basis_spread: ps[0]?.meta.basis ?? null, delta_drift: ps[0]?.meta.delta_drift ?? null }, positions: ps }; },
  [`GET ${P}/positions`]: mine,
  [`POST ${P}/close`]: ({ body }) => { const p = mine().find(x => x.id === Number(body.id)); if (!p) throw new HttpError(404, 'Позиция не найдена'); return closePos(p.id, 'MANUAL'); },
  [`GET ${P}/history`]: () => all("SELECT * FROM trades WHERE bucket='B' ORDER BY exit_ts DESC LIMIT 200"),
});
every(6e4, step);
