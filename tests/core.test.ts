import test from 'node:test';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
process.env.DATA_MODE = 'demo'; process.env.DATA_DIR = mkdtempSync(join(tmpdir(), 'crpt-'));
const E = await import('../lib/engine.ts'), S = await import('../lib/stats.ts'), ST = await import('../lib/strategies.ts'), M = await import('../lib/market.ts'), R = await import('../lib/risk.ts'), L = await import('../lib/l2.ts'), P = await import('../lib/paper.ts'), DB = await import('../lib/db.ts'), O = await import('../lib/options.ts'), B = await import('../lib/backtest.ts');
const t0 = Date.UTC(2026, 10, 1), bars = await M.range('ETHUSDT', '1m', t0, t0 + 5 * 864e5);
let seed = 42; const u = () => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 2 ** 32), rnd = () => (u() + u() + u() + u() - 2) * .02;

test('пространство: 46 семейств, 222 варианта, 14 фильтров, 784 выхода, 1M без повторов', () => {
  assert.deepEqual([ST.FAMILIES.length, ST.SIGNALS.length, ST.FILTERS.length, ST.N_EXITS], [46, 222, 14, 784]);
  for (const k of ['mega', 'sharpe'] as const) { const seen = new Set<string>(); for (let g = 0; g < E.TOTAL; g++) { const d = E.decode(k, g); seen.add(`${d.mode}|${d.sig}|${d.sig2}|${d.filter}|${d.exit}|${d.lev}`); } assert.equal(seen.size, 1_000_000); }
});
test('быстрый движок совпадает с прямым побаровым расчётом', () => {
  const T = E.buildTables(bars, t0, null), C = new E.MaskCache(bars), nx = new Int32Array(bars.c.length + 2), days = new Float64Array(6), sim = E.newSim(); let total = 0;
  for (let g = 137; g < E.TOTAL; g += 9973) {
    const d = E.decode('mega', g), x = ST.exitOf(d.exit), a = C.sig(d.sig), b = d.sig2 < 0 ? null : C.sig(d.sig2), f = C.filter(d.filter), rec: any[] = []; E.nextEntry(a, b, f, nx); E.simulate(T, nx, d.exit, 1, .0005, days, sim, rec);
    const ref: number[][] = []; const n = bars.c.length; let i = 1;
    while (i < n) {
      const s = i - 1; let ok = f[s] && (b ? b[s] : a[s]); if (ok && b) { ok = 0; for (let k = 0; k <= 10; k++) if (a[s - k]) ok = 1; } if (!ok) { i++; continue; }
      const e = bars.o[i]; let peak = e, j = i, r = 0;
      for (; ; j++) { const sl = e * (1 - ST.SL[x.sl]), tr = x.tr ? peak * (1 - ST.TRAIL[x.tr]) : 0; if (bars.l[j] <= sl) { r = Math.min(bars.o[j], sl) / e - 1; break; } if (x.tr && bars.l[j] <= tr) { r = Math.min(bars.o[j], tr) / e - 1; break; } if (bars.h[j] >= e * (1 + ST.TP[x.tp])) { r = ST.TP[x.tp]; break; } peak = Math.max(peak, bars.h[j]); if (j - i >= ST.HOLD[x.tm] - 1 || j === n - 1) { r = bars.c[j] / e - 1; break; } }
      ref.push([i, j, r - .001]); i = j + 1;
    }
    assert.equal(rec.length, ref.length, `g=${g}`); ref.forEach((q, k) => { assert.equal(rec[k].entry_ts, bars.t[q[0]]); assert.equal(rec[k].exit_ts, bars.t[q[1]]); assert.ok(Math.abs(rec[k].pnl - q[2]) < 1e-6, `g=${g} #${k}`); }); total += ref.length;
  }
  assert.ok(total > 1000);
});
test('сигналы и фильтры не заглядывают в будущее', () => {
  const k = 3000, cut = Object.fromEntries(Object.entries(bars).map(([a, b]) => [a, (b as Float64Array).slice(0, k)])) as any, A = new E.MaskCache(bars), C = new E.MaskCache(cut);
  for (let i = 0; i < 222; i++) assert.deepEqual(C.sig(i), A.sig(i).slice(0, k), ST.SIGNALS[i].name); for (let i = 0; i < 14; i++) assert.deepEqual(C.filter(i), A.filter(i).slice(0, k), ST.FILTERS[i][0]);
  const T = B.SMM.concat(Object.values(B.BATTERY).flat()); assert.equal(B.SMM.length, 95); const X = new ST.Ind(bars), Y = new ST.Ind(cut); for (const c of T) assert.deepEqual(c.target(Y), c.target(X).slice(0, k), c.name);
});
test('DSR и PBO отличают шум от настоящего преимущества', () => {
  const N = Array.from({ length: 60 }, () => Array.from({ length: 200 }, rnd)), b = N.reduce((k, r, i) => (S.sharpe(r) > S.sharpe(N[k]) ? i : k), 0), v = S.validate(N, b, 1_000_000); assert.equal(v.status, 'REJECTED'); assert.ok(v.pbo! > .2 && v.dsr < .1);
  const W = N.map((r, i) => (i === 7 ? r.map(x => x + .006) : r)), w = S.validate(W, 7, 60); assert.equal(w.status, 'ACTIVE'); assert.ok(w.pbo! < .05); assert.ok(w.wf_folds.every(f => f.chosen === 7)); assert.ok(Math.abs(S.normInv(S.normCdf(1.3)) - 1.3) < 1e-5);
});
test('HRP: сумма 1, меньше веса у волатильных, cap соблюдается; HMM находит стресс', () => {
  const r = [1, 1, 4].map(k => Array.from({ length: 300 }, () => rnd() * k)), w = S.hrp(r); assert.ok(Math.abs(w.reduce((a, b) => a + b) - 1) < 1e-9 && w[2] < Math.min(w[0], w[1])); assert.ok(S.capWeights([.7, .2, .1], .4).every(x => x <= .4 + 1e-9));
  const h = S.hmmRegime([...Array.from({ length: 300 }, () => rnd() * .1), ...Array.from({ length: 80 }, () => rnd() * 3)])!; assert.equal(h.regime, 'STRESS');
});
test('kill-switch: все 5 триггеров и лимиты позиций', () => {
  const ok = { daily: 0, weekly: 0, drawdown: 0, funding_drag: 0, corr_alerts: 0 }; assert.equal(R.evaluate(ok).length, 0);
  for (const [k, v, a] of [['daily', -.07, 'close_all_halt_24h'], ['weekly', -.15, 'close_all_half_size'], ['drawdown', -.35, 'close_all_halt_manual'], ['funding_drag', .026, 'reduce_perp_50'], ['corr_alerts', 2, 'kill_weaker']] as const) assert.deepEqual(R.evaluate({ ...ok, [k]: v }).map(x => x.action), [a]);
  const p = { margin: 800, equity: 1e4, leverage: 2, open: 0, bucketTaken: false }; assert.equal(R.checkPosition(p), null); for (const bad of [{ margin: 801 }, { leverage: 7 }, { leverage: 5 }, { open: 8 }, { bucketTaken: true }]) assert.ok(R.checkPosition({ ...p, ...bad })); assert.equal(R.checkPosition({ ...p, leverage: 5, confluence: .8 }), null);
});
test('paper: дневной убыток закрывает всё, блокирует входы и действует один раз', () => {
  const id = P.openPos({ strategy_id: 't', bucket: 'A', symbol: 'BTCUSDT', side: 'LONG', entry_px: 100, margin: 800, leverage: 2 }), p = P.positions()[0]; P.markPos(p, 50, -760); assert.equal(P.equity(), 9240);
  assert.deepEqual(P.enforce(P.riskState()), ['daily']); assert.equal(P.positions().length, 0); assert.equal(P.equity(), 9240); assert.ok(P.haltState().active); assert.throws(() => P.openPos({ strategy_id: 't', bucket: 'A', symbol: 'X', side: 'LONG', entry_px: 1, margin: 1, leverage: 1 }), /остановлена/); assert.deepEqual(P.enforce(P.riskState()), []);
  assert.equal(DB.get('SELECT count(*) n FROM kill_switches')!.n, 1); P.resume(); P.openPos({ strategy_id: 't', bucket: 'A', symbol: 'X', side: 'LONG', entry_px: 1, margin: 100, leverage: 1 }); P.enforce({ daily: 0, weekly: -.2, drawdown: 0, funding_drag: 0, corr_alerts: 0 }); assert.equal(P.haltState().size_mult, .5); assert.ok(id);
});
test('L2: VWAP, очередь maker, VPIN, OFI', () => {
  const b = { bids: [[99, 1], [98, 5]], asks: [[101, 1], [102, 5]] }, f = L.vwapFill(b, 'BUY', 203); assert.ok(Math.abs(f.vwap - 101.5) < .01 && f.filled_ratio === 1); assert.ok(L.vwapFill(b, 'BUY', 1e6).filled_ratio < 1);
  const q = new L.QueueOrder('BUY', 99, 2, 10, 0, 50); q.onTrade(99, 100, false, 10); assert.equal(q.filled, 0); q.onTrade(99, 6, false, 60); q.onDepth(2); assert.equal(q.queue, 2); q.onTrade(99, 3, false, 70); assert.equal(q.filled, 1); q.onTrade(98.9, 1, false, 80); assert.equal(q.filled, 2);
  const v = new L.Vpin(10, 5); v.add(50, true); assert.equal(v.value, 1); assert.equal(L.ofiStep(b, { bids: [[99, 3]], asks: [[101, 1]] }), 2);
});
test('опционы: put-call parity и знак skew', async () => { const c = O.bs(100, 110, .1, .6, 'C'), p = O.bs(100, 110, .1, .6, 'P'); assert.ok(Math.abs(c.price - p.price + 10) < 1e-6 && Math.abs(c.delta - p.delta - 1) < 1e-6); const s = O.surface((await M.optionChain('BTC')).options); assert.ok(s.some(x => x.skew25 !== null && x.atm_iv! > .3)); });
test('на случайном блуждании без комиссий ни бэктестер, ни движок не находят преимущества', () => {
  const T = 40_000, bt: number[] = [], en: number[] = [];
  for (let path = 0; path < 16; path++) {
    const mk = () => new Float64Array(T), r: any = { t: mk(), o: mk(), h: mk(), l: mk(), c: mk(), v: mk() }; let p = 100;
    for (let i = 0; i < T; i++) { const w = [p]; for (let k = 0; k < 8; k++) w.push(w[k] * (1 + rnd() * .02)); r.t[i] = t0 + i * 6e4; r.o[i] = p; p = r.c[i] = w[8]; r.h[i] = Math.max(...w); r.l[i] = Math.min(...w); r.v[i] = 100 * (.5 + u()); }
    const X = new ST.Ind(r); bt.push(S.mean([...Object.values(B.BATTERY).flat(), ...B.SMM].map(c => S.sharpe(B.runTargets(r, c.target(X), { fee: 0, slip: 0 }).daily))));
    const Tb = E.buildTables(r, t0, null), C = new E.MaskCache(r), nx = new Int32Array(T + 2), d = new Float64Array(29), z: number[] = [];
    for (let i = 0; i < 222; i += 5) { E.nextEntry(C.sig(i), null, C.filter(0), nx); const rec: any[] = []; E.simulate(Tb, nx, 584, 1, 0, d, E.newSim(), rec); const q = rec.map(x => x.pnl); if (q.length > 30) z.push(S.sr(q) * Math.sqrt(q.length)); } en.push(S.mean(z));
  }
  const t = (a: number[]) => S.sr(a) * Math.sqrt(a.length); assert.ok(Math.abs(t(bt)) < 3, `бэктестер t=${t(bt)} ${S.mean(bt)}`); assert.ok(t(en) < 2.5 && S.mean(en) < .5, `движок t=${t(en)} среднее ${S.mean(en)}`); console.log('бэктестер', S.mean(bt).toFixed(2), 'движок', S.mean(en).toFixed(2));
});
