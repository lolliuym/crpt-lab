// Пространство поиска: 222 варианта входа (46 семейств) × 14 фильтров × 784 выхода.
export type Bars = { t: Float64Array; o: Float64Array; h: Float64Array; l: Float64Array; c: Float64Array; v: Float64Array };
export type Mask = Uint8Array;
type F = Float64Array;

/** Индикаторы с кэшем. Значение на баре i использует только бары ≤ i. */
export class Ind {
  b: Bars; n: number; private m = new Map<string, F>();
  constructor(b: Bars) { this.b = b; this.n = b.c.length; }
  private memo(k: string, f: (out: F) => void) { let r = this.m.get(k); if (!r) { r = new Float64Array(this.n); f(r); this.m.set(k, r); } return r; }
  clear() { this.m.clear(); }
  emaOf(x: F, p: number, key: string) { return this.memo(`ema${key}${p}`, r => { const a = 2 / (p + 1); let e = x[0]; for (let i = 0; i < this.n; i++) { e += a * (x[i] - e); r[i] = e; } }); }
  ema(p: number) { return this.emaOf(this.b.c, p, 'c'); }
  smaOf(x: F, p: number, key: string) { return this.memo(`sma${key}${p}`, r => { let s = 0; for (let i = 0; i < this.n; i++) { s += x[i]; if (i >= p) s -= x[i - p]; r[i] = s / Math.min(p, i + 1); } }); }
  sma(p: number) { return this.smaOf(this.b.c, p, 'c'); }
  sd(p: number) {
    return this.memo(`sd${p}`, r => {
      const c = this.b.c, c0 = c[0]; let s = 0, q = 0;
      for (let i = 0; i < this.n; i++) { const x = c[i] - c0; s += x; q += x * x; if (i >= p) { const y = c[i - p] - c0; s -= y; q -= y * y; } const k = Math.min(p, i + 1); r[i] = Math.sqrt(Math.max(0, q / k - (s / k) ** 2)); }
    });
  }
  z(p: number) { return this.memo(`z${p}`, r => { const m = this.sma(p), s = this.sd(p), c = this.b.c; for (let i = 0; i < this.n; i++) r[i] = s[i] > 1e-9 * c[i] ? (c[i] - m[i]) / s[i] : 0; }); }
  private ext(x: F, p: number, sign: number, key: string) { // скользящий максимум (sign=1) / минимум (−1), монотонная очередь
    return this.memo(`x${key}${p}`, r => {
      const q = new Int32Array(this.n); let a = 0, b = 0;
      for (let i = 0; i < this.n; i++) { while (b > a && sign * x[q[b - 1]] <= sign * x[i]) b--; q[b++] = i; if (q[a] <= i - p) a++; r[i] = x[q[a]]; }
    });
  }
  hh(p: number) { return this.ext(this.b.h, p, 1, 'h'); }
  ll(p: number) { return this.ext(this.b.l, p, -1, 'l'); }
  tr() { return this.memo('tr', r => { const { h, l, c } = this.b; for (let i = 0; i < this.n; i++) r[i] = i ? Math.max(h[i], c[i - 1]) - Math.min(l[i], c[i - 1]) : h[i] - l[i]; }); }
  atr(p: number) { return this.smaOf(this.tr(), p, 'tr'); }
  rsi(p: number) {
    return this.memo(`rsi${p}`, r => { const c = this.b.c; let u = 0, d = 0; for (let i = 0; i < this.n; i++) { const x = i ? c[i] - c[i - 1] : 0; u += (Math.max(x, 0) - u) / p; d += (Math.max(-x, 0) - d) / p; r[i] = u + d > 0 ? (100 * u) / (u + d) : 50; } });
  }
  stoch(p: number) { return this.memo(`st${p}`, r => { const H = this.hh(p), L = this.ll(p), c = this.b.c; for (let i = 0; i < this.n; i++) r[i] = H[i] > L[i] ? (100 * (c[i] - L[i])) / (H[i] - L[i]) : 50; }); }
  macd() { return this.memo('macd', r => { const a = this.ema(12), b = this.ema(26); for (let i = 0; i < this.n; i++) r[i] = a[i] - b[i]; }); }
  pv() { return this.memo('pv', r => { const { h, l, c, v } = this.b; for (let i = 0; i < this.n; i++) r[i] = ((h[i] + l[i] + c[i]) / 3) * v[i]; }); }
  vol(p: number) { return this.smaOf(this.b.v, p, 'v'); }
  vwap(p: number) { return this.memo(`vw${p}`, r => { const a = this.smaOf(this.pv(), p, 'pv'), b = this.vol(p), c = this.b.c; for (let i = 0; i < this.n; i++) r[i] = b[i] > 1e-12 ? a[i] / b[i] : c[i]; }); }
  signedVol() { return this.memo('sv', r => { const { h, l, c, v } = this.b; for (let i = 0; i < this.n; i++) r[i] = h[i] > l[i] ? (v[i] * (2 * c[i] - h[i] - l[i])) / (h[i] - l[i]) : 0; }); }
  dir() { return this.memo('dir', r => { const { o, c } = this.b; for (let i = 0; i < this.n; i++) r[i] = Math.sign(c[i] - o[i]); }); }
  obv() { return this.memo('obv', r => { const d = this.dir(), v = this.b.v; let s = 0; for (let i = 0; i < this.n; i++) { s += d[i] * v[i]; r[i] = s; } }); }
  er(p: number) { return this.memo(`er${p}`, r => { const c = this.b.c; let s = 0; for (let i = 1; i < this.n; i++) { s += Math.abs(c[i] - c[i - 1]); if (i > p) s -= Math.abs(c[i - p] - c[i - p - 1]); r[i] = i >= p && s > 0 ? (c[i] - c[i - p]) / s : 0; } }); }
}
type P = number[];
type Cond = (i: number) => boolean;
type Family = [name: string, variants: P[], build: (x: Ind, p: P) => Cond];
const up = (a: F, b: F): Cond => i => a[i] > b[i] && a[i - 1] <= b[i - 1];
const upAt = (a: F, k: number): Cond => i => a[i] > k && a[i - 1] <= k;
const PAIRS = [[5, 20], [9, 21], [12, 26], [20, 50], [50, 200]];
const one = (...a: number[]) => a.map(x => [x]);

export const FAMILIES: Family[] = [
  ['ema_cross', PAIRS, (x, [a, b]) => up(x.ema(a), x.ema(b))],
  ['sma_cross', PAIRS, (x, [a, b]) => up(x.sma(a), x.sma(b))],
  ['price_ema', one(10, 20, 50, 100, 200), (x, [p]) => up(x.b.c, x.ema(p))],
  ['donchian_break', one(20, 50, 100, 200, 400), (x, [p]) => { const H = x.hh(p), c = x.b.c; return i => c[i] > H[i - 1]; }],
  ['donchian_mid', one(20, 50, 100, 200, 400), (x, [p]) => { const H = x.hh(p), L = x.ll(p), c = x.b.c; return i => c[i] > (H[i] + L[i]) / 2 && c[i - 1] <= (H[i - 1] + L[i - 1]) / 2; }],
  ['boll_break', [[20, 2], [20, 2.5], [50, 2], [100, 2], [200, 2.5]], (x, [p, k]) => upAt(x.z(p), k)],
  ['boll_revert', [[20, 2], [20, 2.5], [50, 2], [100, 2], [200, 2.5]], (x, [p, k]) => { const z = x.z(p); return i => z[i] < -k; }],
  ['z_reclaim', [[20, 2], [50, 2], [50, 2.5], [100, 2], [200, 2]], (x, [p, k]) => upAt(x.z(p), -k)],
  ['rsi_oversold', [[7, 20], [7, 25], [14, 25], [14, 30], [21, 35]], (x, [p, k]) => { const r = x.rsi(p); return i => r[i] < k; }],
  ['rsi_cross50', one(7, 14, 21, 28, 50), (x, [p]) => upAt(x.rsi(p), 50)],
  ['rsi_momentum', [[7, 75], [7, 80], [14, 65], [14, 70], [21, 65]], (x, [p, k]) => upAt(x.rsi(p), k)],
  ['macd_zero', one(0, 5, 15, 30), (x, [d]) => { const m = x.macd(); return i => i > d && m[i] > 0 && m[i - 1 - d] <= 0 && m[i - d] > 0; }],
  ['macd_signal', one(5, 9, 14, 21, 34), (x, [s]) => { const m = x.macd(); return up(m, x.emaOf(m, s, 'macd')); }],
  ['stoch_oversold', [[14, 10], [14, 20], [50, 10], [100, 10], [200, 5]], (x, [p, k]) => upAt(x.stoch(p), k)],
  ['stoch_break', [[14, 90], [50, 90], [100, 90], [200, 95], [400, 95]], (x, [p, k]) => upAt(x.stoch(p), k)],
  ['cci_revert', [[20, 150], [20, 200], [50, 150], [100, 150]], (x, [p, k]) => { const z = x.z(p); return i => z[i] < -k / 66.7 && z[i] > z[i - 1]; }],
  ['cci_break', [[20, 100], [50, 100], [100, 100], [200, 100]], (x, [p, k]) => { const z = x.z(p); return i => z[i] > k / 66.7 && z[i] > z[i - 1]; }],
  ['roc_momentum', [[5, 2], [15, 3], [30, 4], [60, 5], [240, 8]], (x, [p, k]) => { const c = x.b.c, a = x.atr(60); return i => i >= p && c[i] - c[i - p] > k * a[i]; }],
  ['roc_revert', [[5, 2], [15, 3], [30, 4], [60, 5], [240, 8]], (x, [p, k]) => { const c = x.b.c, a = x.atr(60); return i => i >= p && c[i] - c[i - p] < -k * a[i]; }],
  ['atr_thrust', one(1.5, 2, 2.5, 3, 4), (x, [k]) => { const { o, c } = x.b, a = x.atr(50); return i => c[i] - o[i] > k * a[i - 1]; }],
  ['atr_dip', one(1.5, 2, 2.5, 3, 4), (x, [k]) => { const { o, c } = x.b, a = x.atr(50); return i => o[i] - c[i] > k * a[i - 1]; }],
  ['keltner_break', [[20, 2], [20, 3], [50, 2], [50, 4], [100, 5]], (x, [p, k]) => { const c = x.b.c, e = x.ema(p), a = x.atr(p); return i => c[i] > e[i] + k * a[i] && c[i - 1] <= e[i - 1] + k * a[i - 1]; }],
  ['keltner_revert', [[20, 2], [20, 3], [50, 2], [50, 4], [100, 5]], (x, [p, k]) => { const c = x.b.c, e = x.ema(p), a = x.atr(p); return i => c[i] < e[i] - k * a[i]; }],
  ['vwap_revert', [[60, 0.3], [60, 0.6], [240, 0.5], [240, 1], [480, 1.5]], (x, [p, k]) => { const c = x.b.c, w = x.vwap(p); return i => c[i] < w[i] * (1 - k / 100); }],
  ['vwap_reclaim', one(30, 60, 120, 240, 480), (x, [p]) => up(x.b.c, x.vwap(p))],
  ['volume_thrust', one(2, 3, 4, 6, 8), (x, [k]) => { const v = x.b.v, a = x.vol(60), d = x.dir(); return i => v[i] > k * a[i - 1] && d[i] > 0; }],
  ['volume_capitulation', one(2, 3, 4, 6, 8), (x, [k]) => { const v = x.b.v, a = x.vol(60), d = x.dir(); return i => v[i] > k * a[i - 1] && d[i] < 0; }],
  ['obv_trend', one(20, 50, 100, 200, 400), (x, [p]) => { const o = x.obv(); return up(o, x.emaOf(o, p, 'obv')); }],
  ['flow_oversold', [[14, .3], [30, .2], [60, .15], [120, .1], [240, .08]], (x, [p, k]) => { const s = x.smaOf(x.signedVol(), p, 'sv'), v = x.vol(p); return i => s[i] < -k * v[i]; }],
  ['flow_positive', [[14, .3], [30, .2], [60, .15], [120, .1], [240, .08]], (x, [p, k]) => { const s = x.smaOf(x.signedVol(), p, 'sv'), v = x.vol(p); return i => s[i] > k * v[i] && s[i - 1] <= k * v[i - 1]; }],
  ['efficiency_trend', [[20, .5], [50, .35], [100, .3], [200, .2], [400, .15]], (x, [p, k]) => upAt(x.er(p), k)],
  ['efficiency_revert', [[20, .5], [50, .35], [100, .3], [200, .2], [400, .15]], (x, [p, k]) => { const e = x.er(p); return i => e[i] < -k; }],
  ['fresh_high', one(30, 60, 120, 240, 480), (x, [p]) => { const H = x.hh(p), h = x.b.h; return i => h[i] >= H[i] && x.b.c[i] > x.b.o[i]; }],
  ['streak_up', one(3, 4, 5, 6, 7), (x, [k]) => { const s = x.smaOf(x.dir(), k, 'dir'); return i => s[i] > 0.999; }],
  ['streak_down', one(3, 4, 5, 6, 7), (x, [k]) => { const s = x.smaOf(x.dir(), k, 'dir'); return i => s[i] < -0.999; }],
  ['hammer', one(1.5, 2, 3, 4), (x, [k]) => { const { o, h, l, c } = x.b, a = x.atr(50); return i => { const w = Math.min(o[i], c[i]) - l[i]; return w > k * Math.abs(c[i] - o[i]) && w > a[i] * .6 && h[i] - Math.max(o[i], c[i]) < w / 2; }; }],
  ['engulfing', one(.5, 1, 1.5, 2), (x, [k]) => { const { o, c } = x.b, a = x.atr(50); return i => c[i - 1] < o[i - 1] && c[i] > o[i - 1] && c[i] - o[i] > k * a[i]; }],
  ['inside_break', one(1, 2, 3, 4), (x, [n]) => { const { h, l, c } = x.b; return i => { if (i < n + 2) return false; const m = i - n - 1; for (let j = m + 1; j < i; j++) if (h[j] > h[m] || l[j] < l[m]) return false; return c[i] > h[m]; }; }],
  ['narrow_range', one(4, 7, 10, 20, 40), (x, [p]) => { const t = x.tr(), a = x.atr(p), { h, c } = x.b; return i => t[i - 1] < a[i - 1] * .5 && c[i] > h[i - 1]; }],
  ['squeeze_break', [[20, .7], [20, .5], [50, .7], [50, .5], [100, .7]], (x, [p, k]) => { const s = x.sd(p), m = x.smaOf(s, p * 4, `sd${p}`), z = x.z(p); return i => s[i - 1] < k * m[i - 1] && z[i] > 1.5; }],
  ['dema_cross', PAIRS, (x, [a, b]) => { const e = x.ema(a), f = x.ema(b), ee = x.emaOf(e, a, `e${a}_`), ff = x.emaOf(f, b, `e${b}_`); return i => 2 * e[i] - ee[i] > 2 * f[i] - ff[i] && 2 * e[i - 1] - ee[i - 1] <= 2 * f[i - 1] - ff[i - 1]; }],
  ['slope_turn', one(20, 50, 100, 200), (x, [p]) => { const s = x.sma(p); return i => i > 12 && s[i] > s[i - 5] && s[i - 5] < s[i - 10]; }],
  ['hour_open', one(0, 4, 8, 14, 20), (x, [h]) => { const t = x.b.t; return i => Math.floor(t[i] / 3.6e6) % 24 === h && Math.floor(t[i - 1] / 3.6e6) % 24 !== h; }],
  ['majority', [[9, .5], [15, .4], [21, .35], [41, .25], [81, .2]], (x, [p, k]) => upAt(x.smaOf(x.dir(), p, 'dir'), k)],
  ['pullback', [[50, 5], [100, 10], [200, 10], [200, 20], [400, 30]], (x, [s, q]) => { const S = x.ema(s), Q = x.ema(q), c = x.b.c; return i => S[i] > S[i - 1] && c[i] > S[i] && c[i] < Q[i] && c[i - 1] >= Q[i - 1]; }],
  ['acceleration', one(5, 15, 30, 60), (x, [p]) => { const c = x.b.c, a = x.atr(60); return i => i >= 2 * p && c[i] - 2 * c[i - p] + c[i - 2 * p] > 3 * a[i] && c[i] > c[i - p]; }],
];
export const SIGNALS = FAMILIES.flatMap(([family, vs, build], f) => vs.map(p => ({ f, family, p, build, name: `${family}(${p.join(',')})` })));

export const FILTERS: [string, (x: Ind) => Cond][] = [
  ['none', () => () => true],
  ['above_ema200', x => { const e = x.ema(200), c = x.b.c; return i => c[i] > e[i]; }],
  ['below_ema200', x => { const e = x.ema(200), c = x.b.c; return i => c[i] < e[i]; }],
  ['ema50>ema200', x => { const a = x.ema(50), b = x.ema(200); return i => a[i] > b[i]; }],
  ['volatility_high', x => { const a = x.atr(14), b = x.atr(100); return i => a[i] > b[i]; }],
  ['volatility_low', x => { const a = x.atr(14), b = x.atr(100); return i => a[i] <= b[i]; }],
  ['volume_high', x => { const a = x.vol(14), b = x.vol(100); return i => a[i] > b[i]; }],
  ['volume_low', x => { const a = x.vol(14), b = x.vol(100); return i => a[i] <= b[i]; }],
  ['session_asia', x => i => (x.b.t[i] / 3.6e6) % 24 < 8],
  ['session_eu', x => i => { const h = (x.b.t[i] / 3.6e6) % 24; return h >= 7 && h < 15; }],
  ['session_us', x => i => (x.b.t[i] / 3.6e6) % 24 >= 13],
  ['weekday', x => i => { const d = (Math.floor(x.b.t[i] / 864e5) + 4) % 7; return d >= 1 && d <= 5; }],
  ['rsi14<70', x => { const r = x.rsi(14); return i => r[i] < 70; }],
  ['trend_240', x => { const s = x.sma(240); return i => i > 60 && s[i] > s[i - 60]; }],
];
export const TP = [0.003, 0.005, 0.008, 0.012, 0.02, 0.03, 0.05];
export const SL = [0.003, 0.005, 0.008, 0.012, 0.02, 0.03, 0.05];
export const TRAIL = [0, 0.005, 0.01, 0.02];
export const HOLD = [30, 120, 480, 1440]; // минут
export const N_EXITS = TP.length * SL.length * TRAIL.length * HOLD.length;
export const exitOf = (e: number) => ({ tp: e % 7, sl: Math.floor(e / 7) % 7, tr: Math.floor(e / 49) % 4, tm: Math.floor(e / 196) });
export const exitName = (e: number) => { const x = exitOf(e); return `TP ${(TP[x.tp] * 100).toFixed(1)}% · SL ${(SL[x.sl] * 100).toFixed(1)}%${x.tr ? ` · trail ${TRAIL[x.tr] * 100}%` : ''} · ${HOLD[x.tm]}м`; };
export const WARMUP = 400;
export function toMask(n: number, cond: Cond): Mask { const m = new Uint8Array(n); for (let i = WARMUP; i < n; i++) if (cond(i)) m[i] = 1; return m; }
