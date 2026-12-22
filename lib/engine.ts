// Движок перебора 1M: таблицы первого касания TP/SL/trail/времени считаются один раз на бар,
// после чего каждая конфигурация — это прыжки от сделки к сделке без прохода по барам.
import { Ind, SIGNALS, FILTERS, TP, SL, TRAIL, HOLD, N_EXITS, exitOf, toMask } from './strategies.ts';
import type { Bars, Mask } from './strategies.ts';

export type Kind = 'mega' | 'sharpe';
export const TOTAL = 1_000_000;
export const N_SINGLE = 620_000;
export const N_ENSEMBLE = 380_000;
export const DATA_MODES = ['1m', 'renko_0.5%', 'renko_1ATR'] as const;
export const LEVERS = [1, 2, 3, 5, 10];
export const EMBARGO_MIN = 1440; // не меньше максимального горизонта позиции (HOLD)
const NONE = 65535;

export type Decoded = { g: number; group: number; mode: number; lev: number; sig: number; sig2: number; filter: number; exit: number };
const hash = (x: number) => { x = Math.imul(x ^ (x >>> 16), 0x45d9f3b); x = Math.imul(x ^ (x >>> 16), 0x45d9f3b); return (x ^ (x >>> 16)) >>> 0; };
const S = SIGNALS.length, FL = FILTERS.length, G_SINGLE = S * FL, G_ENS = 1000, G_SHARPE = 3 * S * FL;
/** Шаг, взаимно простой с размером группы, — выборка без повторов. */
const STRIDE = 1237;
export const groupCount = (k: Kind) => (k === 'mega' ? G_SINGLE + G_ENS : G_SHARPE);
export function groupRange(k: Kind, q: number): [number, number] {
  const r = (i: number, N: number, G: number) => Math.ceil((i * N) / G);
  if (k === 'sharpe') return [r(q, TOTAL, G_SHARPE), r(q + 1, TOTAL, G_SHARPE)];
  if (q < G_SINGLE) return [r(q, N_SINGLE, G_SINGLE), r(q + 1, N_SINGLE, G_SINGLE)];
  const e = q - G_SINGLE; return [N_SINGLE + r(e, N_ENSEMBLE, G_ENS), N_SINGLE + r(e + 1, N_ENSEMBLE, G_ENS)];
}
export function groupOf(k: Kind, g: number) {
  if (k === 'sharpe') return Math.floor((g * G_SHARPE) / TOTAL);
  return g < N_SINGLE ? Math.floor((g * G_SINGLE) / N_SINGLE) : G_SINGLE + Math.floor(((g - N_SINGLE) * G_ENS) / N_ENSEMBLE);
}
export function groupSpec(k: Kind, q: number) {
  if (k === 'sharpe') return { mode: Math.floor(q / G_SINGLE), sig: Math.floor((q % G_SINGLE) / FL), filter: q % FL, sig2: -1 };
  if (q < G_SINGLE) return { mode: 0, sig: Math.floor(q / FL), filter: q % FL, sig2: -1 };
  // Пары (sig, sig2, filter) перечисляются с шагом 7919, взаимно простым с S*(S-1)*FL, поэтому группы не повторяются.
  const id = ((q - G_SINGLE) * 7919 + 101) % (S * (S - 1) * FL), pair = Math.floor(id / FL), sig = Math.floor(pair / (S - 1)), r = pair % (S - 1);
  return { mode: 0, sig, filter: id % FL, sig2: r >= sig ? r + 1 : r };
}
export function decode(k: Kind, g: number): Decoded {
  const group = groupOf(k, g), s = groupSpec(k, group), [from] = groupRange(k, group);
  const size = k === 'sharpe' ? N_EXITS * LEVERS.length : N_EXITS;
  const id = ((g - from) * STRIDE + (hash(group) % size)) % size;
  return { g, group, ...s, exit: id % N_EXITS, lev: LEVERS[Math.floor(id / N_EXITS)] };
}

/** Событийные бары Ренко на реальных ценах: бар закрывается на close минуты, прошедшей кирпич (без фантомных исполнений). */
export function renkoBars(b: Bars, brick: (i: number) => number): Bars {
  const o: number[][] = [[], [], [], [], [], []]; let ref = b.c[0], hi = -Infinity, lo = Infinity, vol = 0, open = b.o[0];
  for (let i = 0; i < b.c.length; i++) {
    hi = Math.max(hi, b.h[i]); lo = Math.min(lo, b.l[i]); vol += b.v[i];
    if (Math.abs(b.c[i] - ref) >= brick(i)) {
      [b.t[i], open, hi, lo, b.c[i], vol].forEach((x, j) => o[j].push(x));
      ref = b.c[i]; open = b.o[i + 1] ?? b.c[i]; hi = -Infinity; lo = Infinity; vol = 0;
    }
  }
  const [t, op, h, l, c, v] = o.map(x => Float64Array.from(x)); return { t, o: op, h, l, c, v };
}
export function toMode(b: Bars, mode: number): Bars {
  if (mode === 0) return b;
  if (mode === 1) { return renkoBars(b, i => b.c[i] * 0.005); }
  const a = new Ind(b).atr(1440); return renkoBars(b, i => Math.max(a[i] * 1, b.c[i] * 0.0005));
}

export type Tables = {
  n: number; day: Uint16Array; o: Float64Array; b: Bars; cumF: Float64Array | null;
  tp: Uint16Array[]; sl: Uint16Array[]; slR: Float32Array[]; tr: Uint16Array[]; trR: Float32Array[]; tm: Uint16Array[]; tmR: Float32Array[];
};
/** cumF — накопленный funding на бар (long платит положительный). */
export function buildTables(b: Bars, t0: number, cumF: Float64Array | null): Tables {
  const n = b.c.length, u = (k: number) => Array.from({ length: k }, () => new Uint16Array(n).fill(NONE)), f = (k: number) => Array.from({ length: k }, () => new Float32Array(n));
  const T: Tables = { n, day: new Uint16Array(n), o: b.o, b, cumF, tp: u(7), sl: u(7), slR: f(7), tr: u(4), trR: f(4), tm: u(4), tmR: f(4) };
  const { t, o, h, l, c } = b;
  for (let i = 0; i < n; i++) {
    T.day[i] = Math.max(0, Math.floor((t[i] - t0) / 864e5));
    const e = o[i]; let a = 0, s = 0, r = 1, q = 0, peak = e, j = i;
    for (; j < n; j++) {
      const k = j - i;
      while (s < 7 && l[j] <= e * (1 - SL[s])) { T.sl[s][i] = k; T.slR[s][i] = Math.min(o[j], e * (1 - SL[s])) / e - 1; s++; }
      while (r < 4) { const st = peak * (1 - TRAIL[r]); if (l[j] > st) break; T.tr[r][i] = k; T.trR[r][i] = Math.min(o[j], st) / e - 1; r++; }
      while (a < 7 && h[j] >= e * (1 + TP[a])) { T.tp[a][i] = k; a++; }
      if (h[j] > peak) peak = h[j];
      while (q < 4 && t[j] - t[i] >= (HOLD[q] - 1) * 6e4) { T.tm[q][i] = k; T.tmR[q][i] = c[j] / e - 1; q++; }
      if (q === 4 || k >= NONE - 1) break;
    }
    const k = Math.min(j, n - 1) - i;
    for (; q < 4; q++) { T.tm[q][i] = k; T.tmR[q][i] = c[i + k] / e - 1; }
  }
  return T;
}
/** nx[i] — первый бар ≥ i, на open которого есть вход (сигнал на закрытии предыдущего бара). */
export function nextEntry(sig: Mask, sig2: Mask | null, flt: Mask, out: Int32Array) {
  const n = sig.length; out[n] = out[n + 1] = n; let next = n;
  let recent = 0; const tmp = nextEntry.buf.length >= n ? nextEntry.buf : (nextEntry.buf = new Uint8Array(n));
  for (let i = 0; i < n; i++) {
    if (sig[i]) recent = 11; else if (recent) recent--;
    tmp[i] = flt[i] && (sig2 ? (recent && sig2[i]) : sig[i]) ? 1 : 0; // ансамбль: sig2 подтверждает sig в пределах 10 баров
  }
  for (let i = n - 1; i >= 0; i--) { if (i > 0 && tmp[i - 1]) next = i; out[i] = next; }
}
nextEntry.buf = new Uint8Array(0);

export type Sim = { trades: number; wins: number; dd: number; gp: number; gl: number };
export type TradeRec = { entry_ts: number; exit_ts: number; entry_px: number; exit_px: number; pnl: number; mfe: number; mae: number; reason: string; bars: number };
export const newSim = (): Sim => ({ trades: 0, wins: 0, dd: 0, gp: 0, gl: 0 });
/** Прогон одной конфигурации. days — множители капитала по дням. При равенстве баров SL раньше trail раньше TP (пессимистично). */
export function simulate(T: Tables, nx: Int32Array, exit: number, lev: number, fee: number, days: Float64Array, out: Sim, rec?: TradeRec[]) {
  const x = exitOf(exit), tpO = T.tp[x.tp], slO = T.sl[x.sl], slR = T.slR[x.sl], trO = T.tr[x.tr], trR = T.trR[x.tr], tmO = T.tm[x.tm], tmR = T.tmR[x.tm];
  const tpv = TP[x.tp], n = T.n, day = T.day, F = T.cumF, cost = 2 * fee;
  days.fill(1); let i = nx[0], eq = 1, peak = 1, dd = 0, k = 0, w = 0, gp = 0, gl = 0;
  while (i < n) {
    let off = tmO[i], r = tmR[i], why = 0;
    if (tpO[i] <= off) { off = tpO[i]; r = tpv; why = 1; }
    if (trO[i] <= off) { off = trO[i]; r = trR[i]; why = 2; }
    if (slO[i] <= off) { off = slO[i]; r = slR[i]; why = 3; }
    const e = i + off; let p = r - cost;
    if (F) p -= F[e] - F[i];
    p = Math.max(-1, p * lev);
    eq *= 1 + p; days[day[e]] *= 1 + p;
    if (eq > peak) peak = eq; else if (1 - eq / peak > dd) dd = 1 - eq / peak;
    k++; if (p > 0) { w++; gp += p; } else gl -= p;
    if (rec) {
      let hi = -Infinity, lo = Infinity; for (let j = i; j <= e; j++) { hi = Math.max(hi, T.b.h[j]); lo = Math.min(lo, T.b.l[j]); }
      const px = T.o[i]; rec.push({ entry_ts: T.b.t[i], exit_ts: T.b.t[e], entry_px: px, exit_px: px * (1 + r), pnl: p, mfe: hi / px - 1, mae: lo / px - 1, reason: ['TIME', 'TP', 'TRAIL', 'SL'][why], bars: off + 1 });
    }
    if (eq <= 0) break;
    i = nx[e + 1];
  }
  out.trades = k; out.wins = w; out.dd = dd; out.gp = gp; out.gl = gl;
}
export class MaskCache {
  ind: Ind; private s = new Map<number, Mask>(); private f = new Map<number, Mask>();
  constructor(b: Bars) { this.ind = new Ind(b); }
  sig(i: number) { let m = this.s.get(i); if (!m) { const x = SIGNALS[i]; m = toMask(this.ind.n, x.build(this.ind, x.p)); this.s.set(i, m); } return m; }
  filter(i: number) { let m = this.f.get(i); if (!m) { m = toMask(this.ind.n, FILTERS[i][1](this.ind)); this.f.set(i, m); } return m; }
}
