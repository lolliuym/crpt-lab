// Побаровый бэктестер целевых позиций: решение на close бара i, исполнение на open бара i+1.
import { Ind } from './strategies.ts';
import type { Bars } from './strategies.ts';
import { maxDrawdown, sharpe, sortino, totalReturn, wilson } from './stats.ts';
export type Cost = { fee: number; slip: number; leverage?: number; funding?: Float64Array | null; maker?: boolean };
export type BtTrade = { side: number; entry_ts: number; exit_ts: number; entry_px: number; exit_px: number; pnl: number; mfe: number; mae: number };
/** Maker-модель без L2: заявка на open исполняется, только если цена прошла сквозь уровень (иначе очередь перед нами не съедена). */
export function runTargets(b: Bars, target: ArrayLike<number>, cost: Cost) {
  const n = b.c.length, lev = cost.leverage ?? 1, d0 = Math.floor(b.t[0] / 864e5), nd = Math.floor(b.t[n - 1] / 864e5) - d0 + 1, daily = new Float64Array(nd).fill(1), trades: BtTrade[] = [];
  let pos = 0, eq = 1, missed = 0, cur: BtTrade | null = null, base = 1; const curve = new Float64Array(n);
  const close = (i: number, px: number) => { if (cur) { cur.exit_ts = b.t[i]; cur.exit_px = px; cur.pnl = eq / base - 1; trades.push(cur); cur = null; } };
  for (let i = 0; i < n && eq > 0; i++) {
    const e0 = eq;
    if (i) {
      eq *= Math.max(0, 1 + pos * lev * (b.o[i] / b.c[i - 1] - 1));
      if (cost.funding) eq *= 1 - pos * lev * (cost.funding[i] - cost.funding[i - 1]);
      const w = target[i - 1];
      if (w !== pos) {
        const d = Math.sign(w - pos), thru = d > 0 ? b.l[i] < b.o[i] * (1 - 1e-4) : b.h[i] > b.o[i] * (1 + 1e-4);
        if (cost.maker && !thru) missed++;
        else {
          const px = b.o[i] * (1 + d * (cost.maker ? 0 : cost.slip));
          eq *= Math.max(0, 1 - Math.abs(w - pos) * lev * (cost.fee + (cost.maker ? 0 : cost.slip)));
          if (cur && Math.sign(w) !== cur.side) close(i, px);
          if (w && !cur) { base = eq; cur = { side: Math.sign(w), entry_ts: b.t[i], exit_ts: 0, entry_px: px, exit_px: 0, pnl: 0, mfe: 0, mae: 0 }; }
          pos = w;
        }
      }
      eq *= Math.max(0, 1 + pos * lev * (b.c[i] / b.o[i] - 1));
      if (cur) { const u = (b.h[i] / cur.entry_px - 1) * cur.side, v = (b.l[i] / cur.entry_px - 1) * cur.side; cur.mfe = Math.max(cur.mfe, u, v); cur.mae = Math.min(cur.mae, u, v); }
    }
    curve[i] = eq; daily[Math.floor(b.t[i] / 864e5) - d0] *= e0 > 0 ? eq / e0 : 1;
  }
  if (cur) close(n - 1, b.c[n - 1]);
  const r = Array.from(daily, x => x - 1); return { daily: r, trades, curve, missed, metrics: metrics(r, trades.map(t => t.pnl)) };
}
export function metrics(daily: number[], pnl: number[]) {
  const w = pnl.filter(x => x > 0), gl = -pnl.filter(x => x < 0).reduce((a, b) => a + b, 0), gp = w.reduce((a, b) => a + b, 0), dd = maxDrawdown(daily), ret = totalReturn(daily), y = daily.length ? (1 + ret) ** (365 / daily.length) - 1 : 0;
  return { trades: pnl.length, wr: pnl.length ? w.length / pnl.length : 0, wr_ci: wilson(w.length, pnl.length), pf: gl > 0 ? gp / gl : null, ret, dd, sharpe: sharpe(daily), sortino: sortino(daily), calmar: dd > 1e-9 ? y / dd : null };
}
const hold = (n: number, f: (i: number, p: number) => number, from = 60) => { const r = new Float64Array(n); let p = 0; for (let i = from; i < n; i++) r[i] = p = f(i, p); return r; };
export type Cfg = { name: string; params: number[]; target: (x: Ind) => Float64Array };
const grid = (name: string, ps: number[][], f: (x: Ind, p: number[]) => Float64Array): Cfg[] => ps.map(params => ({ name, params, target: x => f(x, params) }));
const cross = (a: number[], b: number[]) => a.flatMap(x => b.map(y => [x, y]));
export const BATTERY: Record<string, Cfg[]> = {
  'MeanReversion-Z': grid('MeanReversion-Z', cross([20, 50, 100, 200], [1.5, 2, 2.5]), (x, [p, k]) => { const z = x.z(p); return hold(x.n, (i, q) => (z[i] < -k ? 1 : z[i] > k ? -1 : q * z[i] >= 0 ? 0 : q)); }),
  'Donchian-Breakout': grid('Donchian-Breakout', cross([20, 40, 80, 160], [.25, .5, 1]), (x, [p, k]) => { const H = x.hh(p), L = x.ll(p), e = Math.max(5, Math.round(p * k)), h = x.hh(e), l = x.ll(e), c = x.b.c; return hold(x.n, (i, q) => (c[i] > H[i - 1] ? 1 : c[i] < L[i - 1] ? -1 : (q > 0 && c[i] < l[i - 1]) || (q < 0 && c[i] > h[i - 1]) ? 0 : q)); }),
  'EMA-Momentum': grid('EMA-Momentum', cross([8, 12, 20, 30], [50, 100, 200]), (x, [f, s]) => { const a = x.ema(f), b = x.ema(s), t = x.atr(50); return hold(x.n, (i, q) => { const d = (a[i] - b[i]) / (t[i] || 1); return d > .3 ? 1 : d < -.3 ? -1 : q; }); }),
  'VolBand-Grid': grid('VolBand-Grid', cross([30, 60, 120, 240], [1, 1.5, 2]), (x, [p, k]) => { const m = x.sma(p), a = x.atr(p), c = x.b.c; return hold(x.n, i => { const d = (m[i] - c[i]) / (k * (a[i] || 1) * 2); return Math.max(-1, Math.min(1, Math.round(d * 2) / 2)); }); }),
};
const seq = (n: number, f = (i: number) => i + 1) => Array.from({ length: n }, (_, i) => [f(i)]);
/** 95 SMM-стратегий для Ренко-баров. */
export const SMM: Cfg[] = [
  ...grid('momentum', seq(10), (x, [n]) => { const s = x.smaOf(x.dir(), n, 'dir'); return hold(x.n, (i, q) => (s[i] > .999 ? 1 : s[i] < -.999 ? -1 : q), n); }),
  ...grid('invert', seq(10), (x, [n]) => { const s = x.smaOf(x.dir(), n, 'dir'); return hold(x.n, (i, q) => (s[i] > .999 ? -1 : s[i] < -.999 ? 1 : q), n); }),
  ...grid('majority', seq(10, i => 3 + 2 * i), (x, [n]) => { const s = x.smaOf(x.dir(), n, 'dir'); return hold(x.n, (i, q) => Math.sign(s[i]) || q, n); }),
  ...grid('twap', seq(10, i => 5 + 5 * i), (x, [n]) => { const m = x.sma(n), c = x.b.c; return hold(x.n, i => (c[i] > m[i] ? 1 : -1), n); }),
  ...grid('grid', seq(10, i => 6 + 6 * i), (x, [n]) => { const s = x.stoch(n); return hold(x.n, i => Math.round((50 - s[i]) / 25) / 2, n); }),
  ...grid('mean_rev', cross([10, 20, 30, 50, 80], [1.5, 2]), (x, [n, k]) => { const z = x.z(n); return hold(x.n, (i, q) => (z[i] < -k ? 1 : z[i] > k ? -1 : q * z[i] >= 0 ? 0 : q), n); }),
  ...grid('breakout', seq(10, i => 5 + 5 * i), (x, [n]) => { const H = x.hh(n), L = x.ll(n), c = x.b.c; return hold(x.n, (i, q) => (c[i] > H[i - 1] ? 1 : c[i] < L[i - 1] ? -1 : q), n); }),
  ...grid('flat', seq(5, i => 10 + 10 * i), (x, [n]) => { const e = x.er(n), s = x.stoch(n); return hold(x.n, i => (Math.abs(e[i]) > .3 ? 0 : s[i] < 20 ? 1 : s[i] > 80 ? -1 : 0), n); }),
  ...grid('combo', cross([3, 5, 7, 9, 11], [20, 50]), (x, [n, m]) => { const s = x.smaOf(x.dir(), n, 'dir'), e = x.ema(m), c = x.b.c; return hold(x.n, i => (s[i] > 0 && c[i] > e[i] ? 1 : s[i] < 0 && c[i] < e[i] ? -1 : 0), n); }),
  ...grid('rsi', cross([5, 7, 10, 14, 21], [25, 35]), (x, [n, k]) => { const r = x.rsi(n); return hold(x.n, (i, q) => (r[i] < k ? 1 : r[i] > 100 - k ? -1 : (q > 0 && r[i] > 50) || (q < 0 && r[i] < 50) ? 0 : q), n); }),
];
/** Ставки Binance USDT-M по VIP: [maker, taker]; BNB −10%. */
const VIP = [[.0002, .0005], [.00016, .0004], [.00014, .00035], [.00012, .00032], [.0001, .0003], [.00008, .00027], [.00006, .00025], [.00004, .00022], [.00002, .0002], [0, .00017]];
export const feeOf = (vip = 0, bnb = false, maker = false) => VIP[Math.max(0, Math.min(9, vip | 0))][maker ? 0 : 1] * (bnb ? .9 : 1);
