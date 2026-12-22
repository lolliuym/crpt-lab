import { MODE, kvGet, kvSet, run, tx } from '../lib/db.ts';
import { SMM, feeOf, runTargets } from '../lib/backtest.ts';
import { renkoBars } from '../lib/engine.ts';
import { HttpError, num, serve, sym, tick } from '../lib/http.ts';
import { TF, fundingCum, fundingHistory, range } from '../lib/market.ts';
import { validate } from '../lib/stats.ts';
import { Ind } from '../lib/strategies.ts';
let job: any = { state: 'idle' };
async function go(s: string, days: number, brick: number) {
  const to = s.startsWith('CSV') ? kvGet<any>(`csv:${s}`, {}).to : Date.now(), t0 = Date.now(), set = (phase: string, p: number) => { const el = (Date.now() - t0) / 1000; Object.assign(job, { phase, progress: p, elapsed_s: el, eta_s: p > .02 ? (el * (1 - p)) / p : null }); };
  const x = await range(s, '1m', to - days * 864e5, to + 6e4, p => set('Загрузка 1m', p * .7)); set('Ренко', .72); await tick(); if (x.c.length < 2000) throw new HttpError(404, 'Мало истории');
  const r = renkoBars(x, i => (x.c[i] * brick) / 100); if (r.c.length < 100) throw new HttpError(422, 'Слишком мало кирпичей, уменьшите размер'); const F = fundingCum(r, s.startsWith('CSV') ? [] : await fundingHistory(s, x.t[0])), ind = new Ind(r), out: any[] = [];
  for (const [i, c] of SMM.entries()) { const q = runTargets(r, c.target(ind), { fee: feeOf(), slip: 1e-4, funding: F }); out.push({ strategy: c.name, params: c.params, ...q.metrics, daily: q.daily, curve: q.curve }); set('Бэктест', .75 + (.24 * i) / SMM.length); await tick(); }
  const m = out.map(o => o.daily), b = out.reduce((k, o, i) => (o.sharpe > out[k].sharpe ? i : k), 0), k = Math.ceil(r.c.length / 400);
  kvSet('year_result', { source: MODE, symbol: s, days, brick, candles: x.c.length, bricks: r.c.length, took_s: (Date.now() - t0) / 1000, validation: validate(m, b), equity: Array.from(out[b].curve as Float64Array).filter((_, i) => i % k === 0), rows: out.map(({ daily, curve, ...o }) => o).sort((x, y) => y.sharpe - x.sharpe) });
}
const P = '/api/year';
serve('year-data', 3015, {
  [`POST ${P}/start`]: ({ body }) => { if (job.state === 'running') throw new HttpError(409, 'Годовой расчёт уже идёт'); const s = sym(body.symbol), d = num(body.days, 365, 7, 365, 'days'), b = num(body.brick, .5, .1, 5, 'brick'); job = { state: 'running', symbol: s, days: d, phase: 'Старт', progress: 0 }; go(s, d, b).then(() => { job = { ...job, state: 'done', progress: 1, eta_s: 0 }; }).catch(e => { console.error(e.message); job = { ...job, state: 'error', error: e.message }; }); return { ok: true }; },
  [`GET ${P}/status`]: () => job, [`GET ${P}/result`]: () => kvGet('year_result', null), [`GET ${P}/imports`]: () => kvGet('csv_list', []),
  [`GET ${P}/candles`]: async ({ q }) => { const s = sym(q.get('symbol')), tf = q.get('tf') ?? '1h', n = num(q.get('limit'), 500, 10, 3000, 'limit'), src = s.startsWith('CSV'), m = kvGet<any>(`csv:${s}`, {}); if (src && !m.to) throw new HttpError(404, 'Импорт не найден'); const T = src ? '1m' : tf; if (!TF[T]) throw new HttpError(400, 'Неизвестный таймфрейм'); const to = src ? m.to + 6e4 : Date.now(), b = await range(s, T, to - n * TF[T], to); return { source: src ? 'import' : MODE, symbol: s, tf: T, rows: Array.from(b.t, (t, i) => [t, b.o[i], b.h[i], b.l[i], b.c[i], b.v[i]]) }; },
  [`POST ${P}/import`]: ({ q, body }) => {
    const s = `CSV${sym(q.get('name') || 'DATA').slice(0, 12)}`; let rows: any[];
    if (typeof body === 'string') rows = body.trim().split(/\r?\n/).map(l => l.split(/[,;\t]/)); else rows = (Array.isArray(body) ? body : body.rows ?? []).map((r: any) => (Array.isArray(r) ? r : [r.t ?? r.time ?? r.timestamp, r.o ?? r.open, r.h ?? r.high, r.l ?? r.low, r.c ?? r.close, r.v ?? r.volume]));
    const ts = (v: any) => { const n = Number(v); const x = Number.isFinite(n) ? (n > 1e14 ? n / 1000 : n < 1e11 ? n * 1000 : n) : Date.parse(v); return Math.floor(x / 6e4) * 6e4; };
    const ok = rows.map(r => [ts(r[0]), ...r.slice(1, 6).map(Number)]).filter(r => r.length === 6 && r.every(Number.isFinite) && r[2] >= Math.max(r[1], r[4]) && r[3] <= Math.min(r[1], r[4]) && r[3] > 0);
    if (ok.length < 100) throw new HttpError(422, `Распознано ${ok.length} свечей, нужно минимум 100. Формат: time,open,high,low,close,volume`);
    tx(() => { run('DELETE FROM candles WHERE symbol=?', s); for (const r of ok) run('INSERT OR REPLACE INTO candles VALUES(?,?,?,?,?,?,?,?)', s, '1m', ...r); });
    let from = Infinity, to = 0; for (const r of ok) { from = Math.min(from, r[0]); to = Math.max(to, r[0]); } kvSet(`csv:${s}`, { from, to }); kvSet('csv_list', [...new Set([...kvGet<string[]>('csv_list', []), s])]); return { ok: true, symbol: s, imported: ok.length, rejected: rows.length - ok.length, from, to };
  },
});
