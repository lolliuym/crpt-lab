// Статистика и валидация: Sharpe/DSR/PBO/walk-forward, HRP, HMM. Чистые функции без I/O.
export const ANN = Math.sqrt(365);
export const DSR_THRESHOLD = 0.95;
export const PBO_THRESHOLD = 0.2;
type Arr = ArrayLike<number>;

export const mean = (a: Arr) => { let s = 0; for (let i = 0; i < a.length; i++) s += a[i]; return a.length ? s / a.length : 0; };
export const std = (a: Arr) => {
  if (a.length < 2) return 0;
  const m = mean(a); let s = 0;
  for (let i = 0; i < a.length; i++) s += (a[i] - m) ** 2;
  return Math.sqrt(s / (a.length - 1));
};
export const median = (a: Arr) => {
  if (!a.length) return 0;
  const b = Array.from(a).sort((x, y) => x - y), m = b.length >> 1;
  return b.length % 2 ? b[m] : (b[m - 1] + b[m]) / 2;
};
export const quantile = (a: Arr, q: number) => {
  if (!a.length) return 0;
  const b = Array.from(a).sort((x, y) => x - y), p = (b.length - 1) * q, lo = Math.floor(p);
  return b[lo] + (b[Math.min(lo + 1, b.length - 1)] - b[lo]) * (p - lo);
};
/** Sharpe на один период (день), без аннуализации. */
export const sr = (r: Arr) => { const s = std(r); return s > 1e-12 ? mean(r) / s : 0; };
export const sharpe = (r: Arr) => sr(r) * ANN;
export const sortino = (r: Arr) => {
  let d = 0; for (let i = 0; i < r.length; i++) d += Math.min(0, r[i]) ** 2;
  const s = Math.sqrt(d / Math.max(1, r.length));
  return s > 1e-12 ? (mean(r) / s) * ANN : 0;
};
export function maxDrawdown(r: Arr) {
  let e = 1, p = 1, dd = 0;
  for (let i = 0; i < r.length; i++) { e *= 1 + r[i]; p = Math.max(p, e); dd = Math.max(dd, 1 - e / p); }
  return dd;
}
export const totalReturn = (r: Arr) => { let e = 1; for (let i = 0; i < r.length; i++) e *= 1 + r[i]; return e - 1; };

export function normCdf(x: number) {
  const t = 1 / (1 + 0.2316419 * Math.abs(x));
  const p = 0.3989422804014327 * Math.exp(-x * x / 2) * t *
    (0.31938153 + t * (-0.356563782 + t * (1.781477937 + t * (-1.821255978 + t * 1.330274429))));
  return x >= 0 ? 1 - p : p;
}
export function normInv(p: number): number {
  if (p <= 0) return -Infinity;
  if (p >= 1) return Infinity;
  const a = [-39.69683028665376, 220.9460984245205, -275.9285104469687, 138.357751867269, -30.66479806614716, 2.506628277459239];
  const b = [-54.47609879822406, 161.5858368580409, -155.6989798598866, 66.80131188771972, -13.28068155288572];
  const c = [-0.007784894002430293, -0.3223964580411365, -2.400758277161838, -2.549732539343734, 4.374664141464968, 2.938163982698783];
  const d = [0.007784695709041462, 0.3224671290700398, 2.445134137142996, 3.754408661907416];
  if (p < 0.02425) { const q = Math.sqrt(-2 * Math.log(p)); return (((((c[0]*q+c[1])*q+c[2])*q+c[3])*q+c[4])*q+c[5]) / ((((d[0]*q+d[1])*q+d[2])*q+d[3])*q+1); }
  if (p > 1 - 0.02425) return -normInv(1 - p);
  const q = p - 0.5, r = q * q;
  return (((((a[0]*r+a[1])*r+a[2])*r+a[3])*r+a[4])*r+a[5]) * q / (((((b[0]*r+b[1])*r+b[2])*r+b[3])*r+b[4])*r+1);
}
export function wilson(wins: number, n: number, z = 1.96): [number, number] {
  if (!n) return [0, 1];
  const p = wins / n, d = 1 + z * z / n, c = p + z * z / (2 * n), h = z * Math.sqrt(p * (1 - p) / n + z * z / (4 * n * n));
  return [(c - h) / d, (c + h) / d];
}

/** Ожидаемый максимум Sharpe среди N случайных испытаний (Bailey & López de Prado, 2014). */
export function expectedMaxSr(varSr: number, n: number) {
  if (n <= 1) return 0;
  const g = 0.5772156649;
  return Math.sqrt(varSr) * ((1 - g) * normInv(1 - 1 / n) + g * normInv(1 - 1 / (n * Math.E)));
}
/** Deflated Sharpe Ratio: вероятность [0..1], что истинный Sharpe > 0 с поправкой на число испытаний. */
export function dsr(returns: Arr, varSr: number, nEff: number) {
  const T = returns.length, s = std(returns), m = mean(returns);
  if (T < 5 || s < 1e-12) return 0;
  let m3 = 0, m4 = 0;
  for (let i = 0; i < T; i++) { const z = (returns[i] - m) / s; m3 += z ** 3; m4 += z ** 4; }
  const skew = m3 / T, kurt = m4 / T, x = m / s;
  const den = Math.sqrt(Math.max(1e-9, 1 - skew * x + ((kurt - 1) / 4) * x * x));
  return normCdf(((x - expectedMaxSr(varSr, nEff)) * Math.sqrt(T - 1)) / den);
}
export function corr(a: Arr, b: Arr) {
  const n = Math.min(a.length, b.length); if (n < 3) return 0;
  let ma = 0, mb = 0; for (let i = 0; i < n; i++) { ma += a[i]; mb += b[i]; } ma /= n; mb /= n;
  let ab = 0, aa = 0, bb = 0;
  for (let i = 0; i < n; i++) { const x = a[i] - ma, y = b[i] - mb; ab += x * y; aa += x * x; bb += y * y; }
  return aa > 1e-18 && bb > 1e-18 ? ab / Math.sqrt(aa * bb) : 0;
}
/** Эффективное число независимых испытаний по средней корреляции выборки. */
export function effectiveTrials(sample: Arr[], n: number) {
  const s = sample.filter(r => std(r) > 1e-12).slice(0, 250);
  if (s.length < 2) return Math.max(1, n);
  let c = 0, k = 0;
  for (let i = 0; i < s.length; i++) for (let j = i + 1; j < s.length; j++) { c += corr(s[i], s[j]); k++; }
  return Math.max(1, Math.round(1 + (n - 1) * (1 - Math.max(0, c / k))));
}
/** PBO через CSCV: доля разбиений, где лучший in-sample оказывается ниже медианы out-of-sample. */
export function pbo(matrix: Arr[], S = 10): number | null {
  const M = matrix.filter(r => std(r) > 1e-12), T = M[0]?.length ?? 0;
  if (M.length < 4 || T < S * 2) return null;
  const size = Math.floor(T / S);
  const sum = M.map(r => Array.from({ length: S }, (_, b) => { let s = 0; for (let i = b * size; i < (b + 1) * size; i++) s += r[i]; return s; }));
  const sq = M.map(r => Array.from({ length: S }, (_, b) => { let s = 0; for (let i = b * size; i < (b + 1) * size; i++) s += r[i] ** 2; return s; }));
  const n = size * S / 2; let bad = 0, total = 0;
  const srOf = (k: number, mask: number, inv: boolean) => {
    let a = 0, q = 0;
    for (let b = 0; b < S; b++) if (((mask >> b) & 1) === (inv ? 0 : 1)) { a += sum[k][b]; q += sq[k][b]; }
    const m = a / n, v = q / n - m * m; return v > 1e-15 ? m / Math.sqrt(v) : 0;
  };
  for (let mask = 0; mask < 1 << S; mask++) {
    let bits = 0; for (let b = 0; b < S; b++) bits += (mask >> b) & 1;
    if (bits !== S / 2) continue;
    let best = 0, bs = -Infinity;
    for (let k = 0; k < M.length; k++) { const s = srOf(k, mask, false); if (s > bs) { bs = s; best = k; } }
    const o = srOf(best, mask, true); let rank = 0.5;
    for (let k = 0; k < M.length; k++) if (k !== best && srOf(k, mask, true) < o) rank++;
    if (rank / M.length <= 0.5) bad++;
    total++;
  }
  return bad / total;
}
export type Fold = { fold: number; from: number; to: number; is_sharpe: number | null; oos_sharpe: number; oos_return: number; chosen?: number };
/** Purged walk-forward: на каждом фолде выбираем лучшую конфигурацию на прошлом, отступаем embargo, тестируем дальше. */
export function walkForward(matrix: Arr[], folds = 4, embargo = 1): Fold[] {
  const T = matrix[0]?.length ?? 0, step = Math.floor(T / (folds + 1)), out: Fold[] = [];
  if (step < 3) return out;
  for (let f = 1; f <= folds; f++) {
    const from = f * step, to = f === folds ? T : (f + 1) * step, end = Math.max(2, from - embargo);
    let best = 0, bs = -Infinity;
    matrix.forEach((r, k) => { const s = sharpe(Array.prototype.slice.call(r, 0, end)); if (s > bs) { bs = s; best = k; } });
    const o = Array.prototype.slice.call(matrix[best], from, to) as number[];
    out.push({ fold: f, from, to, is_sharpe: bs, oos_sharpe: sharpe(o), oos_return: totalReturn(o), chosen: best });
  }
  return out;
}
export const verdict = (d: number, p: number | null) => (d >= DSR_THRESHOLD && p !== null && p < PBO_THRESHOLD ? 'ACTIVE' : 'REJECTED');
/** Полный блок валидации для сетки конфигураций (строки — дневные доходности). */
export function validate(matrix: Arr[], best: number, nTrials = matrix.length, embargoDays = 1) {
  const n_eff = effectiveTrials(matrix, nTrials), srs = matrix.map(sr), p = pbo(matrix);
  const d = dsr(matrix[best] ?? [], std(srs) ** 2, n_eff);
  return { dsr: d, dsr_threshold: DSR_THRESHOLD, n_trials: nTrials, n_eff, pbo: p, wf_folds: walkForward(matrix, 4, embargoDays), purged_gap: embargoDays * 1440, status: verdict(d, p) };
}

export const corrMatrix = (rows: Arr[]) => rows.map((a, i) => rows.map((b, j) => (i === j ? 1 : corr(a, b))));
/** Hierarchical Risk Parity (López de Prado, 2016). */
export function hrp(rows: Arr[]): number[] {
  const n = rows.length; if (!n) return []; if (n === 1) return [1];
  const C = corrMatrix(rows), v = rows.map(r => Math.max(std(r) ** 2, 1e-12)), sd = v.map(Math.sqrt);
  const D = C.map(r => r.map(x => Math.sqrt(Math.max(0, (1 - x) / 2))));
  let cl = rows.map((_, i) => [i]);
  while (cl.length > 1) {
    let bi = 0, bj = 1, bd = Infinity;
    for (let i = 0; i < cl.length; i++) for (let j = i + 1; j < cl.length; j++)
      for (const a of cl[i]) for (const b of cl[j]) if (D[a][b] < bd) { bd = D[a][b]; bi = i; bj = j; }
    const m = [...cl[bi], ...cl[bj]];
    cl = cl.filter((_, k) => k !== bi && k !== bj); cl.push(m);
  }
  const w = new Array(n).fill(1);
  const cv = (ix: number[]) => {
    const iv = ix.map(i => 1 / v[i]), s = iv.reduce((a, b) => a + b, 0); let r = 0;
    ix.forEach((a, i) => ix.forEach((b, j) => { r += (iv[i] / s) * (iv[j] / s) * C[a][b] * sd[a] * sd[b]; }));
    return r;
  };
  const split = (ix: number[]) => {
    if (ix.length < 2) return;
    const h = ix.length >> 1, L = ix.slice(0, h), R = ix.slice(h), l = cv(L), r = cv(R), a = 1 - l / (l + r);
    L.forEach(i => (w[i] *= a)); R.forEach(i => (w[i] *= 1 - a));
    split(L); split(R);
  };
  split(cl[0]);
  return w;
}
/** Ограничить веса сверху, распределив излишек между остальными. Если cap*n < 1, остаток уходит в кэш. */
export function capWeights(w: number[], cap: number) {
  const x = [...w], fixed = new Set<number>();
  for (let it = 0; it < x.length; it++) {
    const over = x.map((v, i) => i).filter(i => !fixed.has(i) && x[i] > cap + 1e-12);
    if (!over.length) break;
    let ex = 0; for (const i of over) { ex += x[i] - cap; x[i] = cap; fixed.add(i); }
    const free = x.map((_, i) => i).filter(i => !fixed.has(i)), s = free.reduce((a, i) => a + x[i], 0);
    if (!free.length || s <= 0) break;
    for (const i of free) x[i] += ex * x[i] / s;
  }
  return x;
}
/** Жадный отбор по убыванию качества с ограничением корреляции PnL. */
export function selectUncorrelated(rows: Arr[], order: number[], maxRho: number, K: number) {
  const out: number[] = [];
  for (const i of order) { if (out.length >= K) break; if (out.every(j => corr(rows[i], rows[j]) < maxRho)) out.push(i); }
  return out;
}
export const kelly = (r: Arr, frac = 0.35, cap = 1) => { const v = std(r) ** 2; return v > 1e-12 ? Math.max(0, Math.min(cap, frac * mean(r) / v)) : 0; };

/** Гауссов HMM (Baum–Welch, 3 состояния, сортировка по волатильности). */
export function hmmRegime(r: Arr, iters = 25) {
  const K = 3, T = r.length; if (T < 60) return null;
  const s0 = std(r) || 1e-6; let mu = [0, 0, 0], sg = [0.5 * s0, s0, 2 * s0], pi = [1 / 3, 1 / 3, 1 / 3];
  let A: number[][] = [0, 1, 2].map(i => [0, 1, 2].map(j => (i === j ? 0.96 : 0.02)));
  const pdf = (x: number, k: number) => Math.exp(-0.5 * ((x - mu[k]) / sg[k]) ** 2) / sg[k] + 1e-300;
  let al: number[][] = [];
  for (let it = 0; it <= iters; it++) {
    al = []; const sc: number[] = [], B: number[][] = [];
    for (let t = 0; t < T; t++) {
      B[t] = [0, 1, 2].map(k => pdf(r[t], k));
      const a = [0, 1, 2].map(k => (t ? al[t - 1].reduce((s, x, j) => s + x * A[j][k], 0) : pi[k]) * B[t][k]);
      sc[t] = a[0] + a[1] + a[2]; al[t] = a.map(x => x / sc[t]);
    }
    if (it === iters) break;
    let be = [1, 1, 1]; const g: number[][] = []; const X = [0, 1, 2].map(() => [0, 0, 0]);
    for (let t = T - 1; t >= 0; t--) {
      g[t] = al[t].map((x, k) => x * be[k]); const z = g[t][0] + g[t][1] + g[t][2]; g[t] = g[t].map(x => x / z);
      if (t) {
        for (let i = 0; i < K; i++) for (let j = 0; j < K; j++) X[i][j] += al[t - 1][i] * A[i][j] * B[t][j] * be[j] / sc[t];
        const prev = be; be = [0, 1, 2].map(i => [0, 1, 2].reduce((s, j) => s + A[i][j] * B[t][j] * prev[j], 0) / sc[t]);
      }
    }
    for (let k = 0; k < K; k++) {
      let w = 0, m = 0; for (let t = 0; t < T; t++) { w += g[t][k]; m += g[t][k] * r[t]; }
      mu[k] = m / (w + 1e-12); let q = 0; for (let t = 0; t < T; t++) q += g[t][k] * (r[t] - mu[k]) ** 2;
      sg[k] = Math.max(Math.sqrt(q / (w + 1e-12)), s0 * 0.05); pi[k] = g[0][k];
      const xs = X[k].reduce((a, b) => a + b, 0); if (xs > 0) A[k] = X[k].map(x => x / xs);
    }
  }
  const last = al[T - 1], ord = [0, 1, 2].sort((a, b) => sg[a] - sg[b]), names = ['CALM', 'NORMAL', 'STRESS'];
  const probs = Object.fromEntries(ord.map((k, i) => [names[i], last[k]])) as Record<string, number>;
  return { regime: names[ord.indexOf(last.indexOf(Math.max(...last)))], probs, sigma: ord.map(k => sg[k]) };
}
