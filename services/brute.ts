// Общая реализация МЕГА 1M (:3017) и SHARPE-МЕГА (:3018).
import { Worker } from 'node:worker_threads';
import { cpus } from 'node:os';
import { existsSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DATA_DIR, MODE, all, get, run, tx } from '../lib/db.ts';
import { DATA_MODES, EMBARGO_MIN, TOTAL, decode, groupCount, groupRange, groupSpec } from '../lib/engine.ts';
import type { Kind } from '../lib/engine.ts';
import { HttpError, Raw, num, serve, tick } from '../lib/http.ts';
import { CORE, fundingHistory, range } from '../lib/market.ts';
import { ANN, DSR_THRESHOLD, PBO_THRESHOLD, effectiveTrials, pbo, std, verdict } from '../lib/stats.ts';
import { FAMILIES, FILTERS, SIGNALS, exitName } from '../lib/strategies.ts';

const DAY = 864e5, IS_DAYS = 30, OOS_DAYS = 30, TOP = 3000, COLS = ['score', 'sharpe', 'dd', 'ret', 'trades', 'wr'] as const;
const FEE = 0.0005; // taker на сторону
type Cols = Record<(typeof COLS)[number], Float32Array>;
const shared = (n: number) => new Float32Array(new SharedArrayBuffer(n * 4));

export function describe(kind: Kind, g: number) {
  const d = decode(kind, g);
  return { g, family: SIGNALS[d.sig].family + (d.sig2 >= 0 ? `+${SIGNALS[d.sig2].family}` : ''), signal: SIGNALS[d.sig].name + (d.sig2 >= 0 ? ` → ${SIGNALS[d.sig2].name}` : ''), filter: FILTERS[d.filter][0], exit: exitName(d.exit), leverage: d.lev, data: DATA_MODES[d.mode], type: d.sig2 >= 0 ? 'ensemble' : 'single' };
}
export function bruteService(kind: Kind, port: number) {
  const base = `/api/scanner/${kind}`, workers = Math.max(1, +(process.env.WORKERS || Math.min(cpus().length, 8)));
  let live: any = { state: 'idle' }, ctl: Int32Array | null = null, last: { run: any; cols: Cols; top: any[]; order: Uint32Array } | null = null, pool: Worker[] = [];
  run("UPDATE runs SET status='interrupted' WHERE engine=? AND status='running'", kind);
  const bin = (id: string) => join(DATA_DIR, 'runs', `${id}.f32`), js = (id: string) => join(DATA_DIR, 'runs', `${id}.json`);
  const rank = (c: Cols) => Uint32Array.from({ length: TOTAL }, (_, i) => i).sort((a, b) => c.score[b] - c.score[a] || a - b);
  const loadLast = () => {
    if (last) return last;
    const r = get("SELECT * FROM runs WHERE engine=? AND status='done' ORDER BY finished_at DESC LIMIT 1", kind);
    if (!r || !existsSync(bin(r.id))) return null;
    const b = readFileSync(bin(r.id)), f = new Float32Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.length));
    const cols = Object.fromEntries(COLS.map((c, i) => [c, f.subarray(i * TOTAL, (i + 1) * TOTAL)])) as Cols;
    return (last = { run: { ...r, meta: JSON.parse(r.meta) }, cols, top: JSON.parse(readFileSync(js(r.id), 'utf8')), order: rank(cols) });
  };
  const need = () => { const l = loadLast(); if (!l) throw new HttpError(404, 'Завершённых прогонов ещё нет'); return l; };
  async function loadData(t0: number, days: number, symbols: string[], skip?: string[]) {
    const out: any[] = [];
    for (const [i, s] of symbols.entries()) {
      try {
        const b = await range(s, '1m', t0, t0 + days * DAY, p => { live.progress = (i + p) / symbols.length; });
        if (b.t.length < days * 1440 * 0.98) throw new HttpError(404, 'неполная история');
        out.push({ s, b, f: kind === 'sharpe' ? await fundingHistory(s, t0, t0 + days * DAY) : [] });
      } catch (e: any) { if (e.status === 404 && skip) skip.push(`${s}: ${e.message}`); else throw e; }
      live.progress = (i + 1) / symbols.length; await tick();
    }
    if (!out.length) throw new HttpError(503, 'Нет данных ни по одной монете'); return out;
  }
  const work = (data: any) => new Promise<any>((ok, bad) => {
    const w = new Worker(new URL('./brute-worker.ts', import.meta.url), { workerData: { kind, fee: FEE, ...data } }); pool.push(w); let r: any;
    w.on('message', m => (r = m)); w.on('error', bad); w.on('exit', c => { pool = pool.filter(x => x !== w); c ? bad(new Error(`worker exit ${c}`)) : ok(r); });
  });
  async function go(id: string) {
    const t = Date.now(), end = Math.floor(t / DAY) * DAY, gap = EMBARGO_MIN / 1440, t0 = end - (IS_DAYS + gap + OOS_DAYS) * DAY;
    const wins = [{ name: 'is', t0, days: IS_DAYS }, { name: 'oos', t0: t0 + (IS_DAYS + gap) * DAY, days: OOS_DAYS }];
    const skipped: string[] = [], wanted = MODE === 'demo' ? CORE : [...CORE, 'SOXLBUSDT'];
    const symbols = await loadData(t0, IS_DAYS + gap + OOS_DAYS, wanted, skipped);
    live.phase = 'scan'; const scanStart = Date.now(); live.scan_started = scanStart;
    const cols = Object.fromEntries(COLS.map(c => [c, shared(TOTAL)])) as Cols, sample = new Float64Array(new SharedArrayBuffer(8 * 1000 * IS_DAYS));
    ctl = new Int32Array(new SharedArrayBuffer(16));
    await Promise.all(Array.from({ length: workers }, () => work({ task: 'scan', symbols, wins, cols, ctl, sample })));
    if (ctl[2]) throw new HttpError(499, 'cancelled');
    const scan_s = (Date.now() - scanStart) / 1000; live.phase = 'validate'; await tick();
    const rows = Array.from({ length: 1000 }, (_, i) => sample.slice(i * IS_DAYS, (i + 1) * IS_DAYS)), traded: number[] = [];
    for (let i = 0; i < TOTAL; i++) if (cols.trades[i] >= 20) traded.push(cols.sharpe[i] / ANN);
    const nEff = effectiveTrials(rows, TOTAL), p = pbo(rows), varSr = std(traded) ** 2, order = rank(cols);
    live.phase = 'oos';
    const detail: any[] = await work({ task: 'detail', symbols, wins, cols, ctl, sample, list: Array.from(order.subarray(0, TOP)), meta: { varSr, nEff } });
    if (ctl[2]) throw new HttpError(499, 'cancelled');
    detail.forEach(d => { d.pbo = p; d.status = verdict(d.dsr, p); d.purged_gap = EMBARGO_MIN; });
    const buf = new Float32Array(TOTAL * COLS.length); COLS.forEach((c, i) => buf.set(cols[c], i * TOTAL));
    writeFileSync(bin(id), new Uint8Array(buf.buffer)); writeFileSync(js(id), JSON.stringify(detail));
    const meta = { symbols: symbols.map(s => s.s), skipped, source: MODE, scan_s, total_s: (Date.now() - t) / 1000, workers, t0, days: IS_DAYS + gap + OOS_DAYS, wins, n_eff: nEff, pbo: p, dsr_threshold: DSR_THRESHOLD, pbo_threshold: PBO_THRESHOLD, traded: traded.length, accepted: detail.filter(d => d.status === 'ACTIVE').length, oos_positive: detail.filter(d => d.oos.sharpe > 0).length / detail.length, fee: FEE, purged_gap: EMBARGO_MIN, simulation_mode: 'legacy_close' };
    tx(() => {
      run("UPDATE runs SET status='done', finished_at=?, meta=? WHERE id=?", Date.now(), JSON.stringify(meta), id);
      for (const d of detail.slice(0, 200)) { const x = describe(kind, d.g); run('INSERT OR REPLACE INTO strategies VALUES(?,?,?,?,?,?,?,?,?,?)', `${id}:${d.g}`, id, x.family, JSON.stringify(x), JSON.stringify(d.is), JSON.stringify(d.oos), d.dsr, p, JSON.stringify(d.wf_folds), d.status); }
    });
    last = { run: { id, engine: kind, finished_at: Date.now(), meta }, cols, top: detail, order };
    const keep = all('SELECT id FROM runs WHERE engine=? AND status=? ORDER BY finished_at DESC LIMIT 5', kind, 'done').map(r => r.id);
    for (const f of readdirSync(join(DATA_DIR, 'runs'))) if (f.startsWith(kind) && !keep.includes(f.replace(/\.\w+$/, ''))) unlinkSync(join(DATA_DIR, 'runs', f));
  }
  const start = () => {
    if (live.state === 'running') throw new HttpError(409, 'Прогон уже идёт');
    const other = get("SELECT engine FROM runs WHERE status='running'"); if (other) throw new HttpError(409, `Занято: идёт прогон ${other.engine}. Дождитесь завершения.`);
    const id = `${kind}-${Date.now()}`; live = { state: 'running', id, phase: 'data', started_at: Date.now(), progress: 0 }; ctl = null;
    run("INSERT INTO runs VALUES(?,?,?,NULL,?,'running',NULL)", id, kind, Date.now(), TOTAL);
    go(id).then(() => { live = { state: 'done', id }; }).catch(e => { const c = e.message === 'cancelled'; live = { state: c ? 'cancelled' : 'error', id, error: c ? undefined : e.message }; run('UPDATE runs SET status=?, finished_at=? WHERE id=?', c ? 'cancelled' : 'error', Date.now(), id); if (!c) console.error(e); });
    return { ok: true, id, n_configs: TOTAL };
  };
  const cancel = () => { if (live.state !== 'running') throw new HttpError(409, 'Нет активного прогона'); if (!ctl) throw new HttpError(409, 'Идёт загрузка данных, отмена доступна на этапе перебора'); Atomics.store(ctl, 2, 1); return { ok: true }; };
  const agg = (key: (q: number, g: number) => string) => {
    const { cols } = need(), m = new Map<string, any>();
    for (let q = 0; q < groupCount(kind); q++) { const [a, z] = groupRange(kind, q); for (let g = a; g < z; g++) {
      const k = key(q, g); let r = m.get(k); if (!r) m.set(k, (r = { name: k, tested: 0, traded: 0, positive: 0, sum: 0, best: -999, best_g: -1 }));
      r.tested++; if (cols.trades[g] >= 20) { r.traded++; r.sum += cols.sharpe[g]; if (cols.sharpe[g] > 0) r.positive++; if (cols.score[g] > r.best) { r.best = cols.score[g]; r.best_g = g; } }
    } }
    return [...m.values()].map(({ sum, ...r }) => ({ ...r, avg_sharpe: r.traded ? sum / r.traded : 0, positive: r.traded ? r.positive / r.traded : 0 })).sort((a, b) => b.best - a.best);
  };
  let replayBusy = false;
  serve(kind === 'mega' ? 'mega-engine' : 'sharpe-mega', port, {
    [`GET ${base}/start`]: start, [`POST ${base}/start`]: start, [`POST ${base}/cancel`]: cancel, [`GET ${base}/cancel`]: cancel,
    [`GET ${base}/status`]: () => {
      const done = ctl ? ctl[1] : 0, el = live.scan_started ? (Date.now() - live.scan_started) / 1000 : 0, l = loadLast();
      return { ...live, total: TOTAL, done, progress: live.phase === 'scan' ? done / TOTAL : live.phase === 'oos' && ctl ? ctl[3] / TOP : live.progress ?? 0, rate: live.phase === 'scan' && el > 0 ? done / el : 0, eta_s: live.phase === 'scan' && done ? (el * (TOTAL - done)) / done : null, last_run: l ? { id: l.run.id, finished_at: l.run.finished_at, ...l.run.meta } : null };
    },
    [`GET ${base}/results`]: ({ q }) => {
      const l = need(), lim = num(q.get('limit'), 100, 1, 1000, 'limit'), off = num(q.get('offset'), 0, 0, TOTAL, 'offset'), ds = new Set(all("SELECT id FROM strategies WHERE run_id=? AND status='DISABLED'", l.run.id).map(r => r.id));
      const rows = Array.from(l.order.subarray(off, off + lim), (g, i) => {
        const d = l.top[off + i], m = Object.fromEntries(COLS.map(c => [c, l.cols[c][g]]));
        return { rank: off + i + 1, ...describe(kind, g), score: m.score, is: d?.is ?? m, oos: d?.oos ?? null, dsr: d?.dsr ?? null, pbo: d?.pbo ?? l.run.meta.pbo, wf_folds: d?.wf_folds ?? [], purged_gap: EMBARGO_MIN, status: ds.has(`${l.run.id}:${g}`) ? 'DISABLED' : d?.status ?? 'REJECTED', eq: d?.eq };
      });
      return { run_id: l.run.id, total: TOTAL, ...l.run.meta, rows };
    },
    [`GET ${base}/families`]: () => agg((q, g) => FAMILIES[SIGNALS[groupSpec(kind, q).sig].f][0]),
    [`GET ${base}/coverage`]: () => ({ total: TOTAL, families: FAMILIES.length, signals: SIGNALS.length, filters: FILTERS.length, exits: 784, by_filter: agg(q => FILTERS[groupSpec(kind, q).filter][0]), by_type: agg(q => (groupSpec(kind, q).sig2 < 0 ? 'single' : 'ensemble')) }),
    [`GET ${base}/compare`]: () => agg((_, g) => { const d = decode(kind, g); return `${DATA_MODES[d.mode]} × ${d.lev}x`; }),
    [`GET ${base}/export.csv`]: ({ q }) => {
      const l = need(), n = num(q.get('top'), 8000, 1, 100000, 'top');
      return new Raw('rank,config,data,leverage,signal,filter,exit,score,is_sharpe,is_return,is_dd,trades,win_rate,oos_sharpe,oos_return,dsr,pbo,status\n' + Array.from(l.order.subarray(0, n), (g, i) => {
        const x = describe(kind, g), d = l.top[i], c = l.cols, f = (v: any) => (v == null ? '' : typeof v === 'number' ? +v.toFixed(5) : `"${v}"`);
        return [i + 1, g, x.data, x.leverage, x.signal, x.filter, x.exit, c.score[g], c.sharpe[g], c.ret[g], c.dd[g], c.trades[g], c.wr[g], d?.oos.sharpe, d?.oos.ret, d?.dsr, l.run.meta.pbo, d?.status ?? 'NOT_VALIDATED'].map(f).join(',');
      }).join('\n'));
    },
    [`GET ${base}/replay`]: async ({ q }) => {
      const l = need(), g = num(q.get('g'), -1, 0, TOTAL - 1, 'g'), scope = q.get('scope') === 'is' ? 'is' : 'oos';
      if (!Number.isInteger(g) || g < 0) throw new HttpError(400, 'g: номер конфигурации');
      if (replayBusy) throw new HttpError(409, 'Другой replay ещё считается'); replayBusy = true;
      try {
        const symbols = await loadData(l.run.meta.t0, l.run.meta.days, l.run.meta.symbols);
        const r = await work({ task: 'replay', symbols, wins: l.run.meta.wins, cols: l.cols, ctl: new Int32Array(4), sample: null, list: [g], meta: { scope } });
        return { ...describe(kind, g), scope, ...r, n_trades: r.trades.length, trades: r.trades.slice(-1500) };
      } finally { replayBusy = false; }
    },
  });
}
