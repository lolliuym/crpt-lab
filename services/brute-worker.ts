import { parentPort, workerData } from 'node:worker_threads';
import { MaskCache, buildTables, decode, groupCount, groupRange, groupSpec, newSim, nextEntry, simulate, toMode } from '../lib/engine.ts';
import type { Kind, Tables, TradeRec } from '../lib/engine.ts';
import { fundingCum } from '../lib/market.ts';
import { dsr, maxDrawdown, median, sharpe, sortino, totalReturn, wilson } from '../lib/stats.ts';
import type { Bars } from '../lib/strategies.ts';

type Win = { name: string; t0: number; days: number };
const { kind, task, symbols, fee, wins, cols, ctl, sample, list, meta } = workerData as {
  kind: Kind; task: 'scan' | 'detail' | 'replay'; symbols: { s: string; b: Bars; f: any[] }[]; fee: number; wins: Win[];
  cols: Record<string, Float32Array>; ctl: Int32Array; sample: Float64Array; list: number[]; meta: any;
};
type Ctx = { T: Tables; m: MaskCache; nx: Int32Array };
const ctx = new Map<string, Ctx[]>();
const cut = (b: Bars, a: number, z: number): Bars => { let i = 0, j = b.t.length; while (i < j && b.t[i] < a) i++; while (j > i && b.t[j - 1] >= z) j--; return { t: b.t.slice(i, j), o: b.o.slice(i, j), h: b.h.slice(i, j), l: b.l.slice(i, j), c: b.c.slice(i, j), v: b.v.slice(i, j) }; };
function getCtx(mode: number, w: Win) {
  const key = `${mode}|${w.name}`; let r = ctx.get(key);
  if (!r) {
    for (const k of ctx.keys()) if (k.split('|')[1] === w.name && k !== key) ctx.delete(k); // держим один режим данных в памяти
    r = symbols.map(({ b, f }) => { const x = toMode(cut(b, w.t0, w.t0 + w.days * 864e5), mode); return { T: buildTables(x, w.t0, kind === 'sharpe' ? fundingCum(x, f) : null), m: new MaskCache(x), nx: new Int32Array(x.c.length + 2) }; });
    ctx.set(key, r);
  }
  return r;
}
const prep = (C: Ctx[], g: { sig: number; sig2: number; filter: number }) => { for (const c of C) nextEntry(c.m.sig(g.sig), g.sig2 < 0 ? null : c.m.sig(g.sig2), c.m.filter(g.filter), c.nx); };

if (task === 'scan') {
  const w = wins[0], D = w.days, nS = symbols.length, day = symbols.map(() => new Float64Array(D + 1)), port = new Float64Array(D), sims = symbols.map(newSim), G = groupCount(kind);
  const ann = Math.sqrt(365), srs = new Float64Array(nS), dds = new Float64Array(nS);
  for (;;) {
    const q = Atomics.add(ctl, 0, 1); if (q >= G || Atomics.load(ctl, 2)) break;
    const sp = groupSpec(kind, q), C = getCtx(sp.mode, w); prep(C, sp);
    const [a, z] = groupRange(kind, q);
    for (let g = a; g < z; g++) {
      const d = decode(kind, g); let tr = 0, wn = 0; port.fill(0);
      for (let k = 0; k < nS; k++) {
        simulate(C[k].T, C[k].nx, d.exit, d.lev, fee, day[k], sims[k]); tr += sims[k].trades; wn += sims[k].wins; dds[k] = sims[k].dd;
        let m = 0, v = 0; for (let i = 0; i < D; i++) { const r = day[k][i] - 1; port[i] += r / nS; m += r; v += r * r; }
        m /= D; v = (v - D * m * m) / (D - 1); srs[k] = v > 1e-16 ? (m / Math.sqrt(v)) * ann : 0;
      }
      let m = 0, v = 0, e = 1; for (let i = 0; i < D; i++) { m += port[i]; v += port[i] ** 2; e *= 1 + port[i]; }
      m /= D; v = (v - D * m * m) / (D - 1);
      const sh = kind === 'mega' ? (v > 1e-16 ? (m / Math.sqrt(v)) * ann : 0) : median(srs), dd = median(dds);
      cols.sharpe[g] = sh; cols.dd[g] = dd; cols.ret[g] = e - 1; cols.trades[g] = tr; cols.wr[g] = tr ? wn / tr : 0;
      cols.score[g] = tr >= 20 ? sh - (kind === 'sharpe' ? 0.05 * dd * 100 : 0) : -999;
      if (g % 1000 === 0) sample.set(port, (g / 1000) * D);
    }
    Atomics.add(ctl, 1, z - a);
  }
} else {
  const one = (g: number, w: Win, rec?: (TradeRec & { symbol: string })[]) => {
    const d = decode(kind, g), C = getCtx(d.mode, w); prep(C, d);
    const port = new Float64Array(w.days), day = new Float64Array(w.days + 1), srs: number[] = [], dds: number[] = []; let tr = 0, wn = 0, gp = 0, gl = 0; const per: any[] = [];
    C.forEach((c, k) => {
      const s = newSim(), rr: TradeRec[] | undefined = rec ? [] : undefined; simulate(c.T, c.nx, d.exit, d.lev, fee, day, s, rr);
      const r = Array.from(day.subarray(0, w.days), x => x - 1); r.forEach((x, i) => (port[i] += x / C.length));
      srs.push(sharpe(r)); dds.push(s.dd); tr += s.trades; wn += s.wins; gp += s.gp; gl += s.gl;
      per.push({ symbol: symbols[k].s, trades: s.trades, ret: totalReturn(r), sharpe: sharpe(r), dd: s.dd }); rr?.forEach(x => rec!.push({ ...x, symbol: symbols[k].s }));
    });
    return { port, m: { sharpe: kind === 'mega' ? sharpe(port) : median(srs), sortino: sortino(port), ret: totalReturn(port), dd: median(dds), port_dd: maxDrawdown(port), trades: tr, wr: tr ? wn / tr : 0, wr_ci: wilson(wn, tr), pf: gl > 0 ? gp / gl : null }, per };
  };
  if (task === 'replay') {
    const rec: any[] = [], w = wins.find(x => x.name === meta.scope)!, r = one(list[0], w, rec);
    const b = symbols.map(s => ({ symbol: s.s })); rec.sort((x, y) => x.exit_ts - y.exit_ts);
    parentPort!.postMessage({ daily: Array.from(r.port), metrics: r.m, per_symbol: r.per, trades: rec, symbols: b, t0: w.t0 });
  } else {
    const order = list.map((g, i) => ({ g, i })).sort((a, b) => a.g - b.g), out = new Array(list.length);
    order.forEach(({ g, i }, k) => {
      const a = one(g, wins[0]), o = one(g, wins[1]), step = Math.floor(wins[1].days / 5);
      const wf = Array.from({ length: 5 }, (_, f) => { const x = o.port.slice(f * step, f === 4 ? undefined : (f + 1) * step); return { fold: f + 1, oos_sharpe: sharpe(x), oos_return: totalReturn(x) }; });
      const wa = a.port;
      out[i] = { g, is: a.m, oos: o.m, wf_folds: wf, dsr: dsr(wa, meta.varSr, meta.nEff), eq: k < 1e9 && i < 100 ? Array.from(o.port) : undefined };
      Atomics.store(ctl, 3, k + 1);
    });
    parentPort!.postMessage(out);
  }
}
