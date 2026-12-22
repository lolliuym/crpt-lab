import type { Opt } from './market.ts';
import { normCdf } from './stats.ts';
const Y = 31536e6, pdf = (x: number) => Math.exp(-x * x / 2) / Math.sqrt(2 * Math.PI);
/** Black-76 без дисконтирования. */
export function bs(F: number, K: number, T: number, iv: number, type: 'C' | 'P') {
  const s = iv * Math.sqrt(Math.max(T, 1e-6)), d1 = Math.log(F / K) / s + s / 2, d2 = d1 - s, c = F * normCdf(d1) - K * normCdf(d2);
  return { price: type === 'C' ? c : c - F + K, delta: normCdf(d1) - (type === 'P' ? 1 : 0), gamma: pdf(d1) / (F * s) };
}
export const greeks = (o: Opt, now = Date.now()) => bs(o.fwd, o.strike, (o.expiry - now) / Y, o.iv, o.type);
const ivAt = (os: Opt[], d: number, now: number) => { const a = os.map(o => ({ d: greeks(o, now).delta, iv: o.iv })).sort((x, y) => x.d - y.d); for (let i = 1; i < a.length; i++) if (a[i - 1].d <= d && a[i].d >= d) { const w = (d - a[i - 1].d) / (a[i].d - a[i - 1].d || 1); return a[i - 1].iv * (1 - w) + a[i].iv * w; } return null; };
/** skew25 = IV(25Δ put) − IV(25Δ call), в долях. */
export function surface(all: Opt[], now = Date.now()) {
  return [...new Set(all.map(o => o.expiry))].sort((a, b) => a - b).filter(e => e > now).map(expiry => { const os = all.filter(o => o.expiry === expiry), P = os.filter(o => o.type === 'P'), C = os.filter(o => o.type === 'C'), p = ivAt(P, -.25, now), c = ivAt(C, .25, now), oi = (a: Opt[]) => a.reduce((s, o) => s + o.oi, 0); return { expiry, dte: (expiry - now) / 864e5, atm_iv: ivAt(C, .5, now), skew25: p !== null && c !== null ? p - c : null, put_call: oi(C) ? oi(P) / oi(C) : null, oi: oi(P) + oi(C), smile: os.filter(o => (o.type === 'C') === (o.strike >= o.fwd)).sort((a, b) => a.strike - b.strike).map(o => ({ k: o.strike, iv: o.iv })) }; });
}
/** GEX в USD на движение 1%: дилеры long call / short put (стандартное допущение). */
export function gex(all: Opt[], now = Date.now()) { const m = new Map<number, number>(); for (const o of all) { if (o.expiry <= now) continue; const g = greeks(o, now).gamma * o.oi * o.fwd * o.fwd * .01 * (o.type === 'C' ? 1 : -1); m.set(o.strike, (m.get(o.strike) ?? 0) + g); } const by = [...m].sort((a, b) => a[0] - b[0]).map(([strike, v]) => ({ strike, gex: v })); return { total: by.reduce((s, x) => s + x.gex, 0), by_strike: by }; }
