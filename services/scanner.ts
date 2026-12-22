import { createHash } from 'node:crypto';
import { MODE, all, get, kvGet, kvSet, run, tx } from '../lib/db.ts';
import { BATTERY, SMM, feeOf, metrics, runTargets } from '../lib/backtest.ts';
import type { Cfg } from '../lib/backtest.ts';
import { renkoBars } from '../lib/engine.ts';
import { HttpError, every, num, serve, sym, tick } from '../lib/http.ts';
import { vwapFill } from '../lib/l2.ts';
import { CORE, TF, depth, fundingCum, fundingHistory, last, price, tickers } from '../lib/market.ts';
import { closePos, dirPnl, equity, markPos, openPos, positions, sizeFor } from '../lib/paper.ts';
import { capWeights, corrMatrix, hrp, kelly, maxDrawdown, quantile, selectUncorrelated, sharpe, totalReturn, validate } from '../lib/stats.ts';
import { Ind } from '../lib/strategies.ts';

const list = async (b: any, max = 40) => { const a = Array.isArray(b?.symbols) && b.symbols.length ? b.symbols.map((s: any) => sym(s)) : (await tickers()).slice(0, num(b?.top, 10, 1, max, 'top')).map(t => t.symbol); if (a.length > max) throw new HttpError(400, `Не больше ${max} монет за запрос`); return [...new Set(a)] as string[]; };
/** Издержки исполнения: l2_realistic — VWAP по текущему стакану + поправка на задержку; legacy_close — без проскальзывания. */
async function costOf(s: string, b: any, vol: number) {
  const mode = b?.simulation_mode === 'legacy_close' ? 'legacy_close' : 'l2_realistic', fee = feeOf(num(b?.vip, 0, 0, 9, 'vip'), !!b?.bnb, !!b?.maker);
  if (mode === 'legacy_close') return { fee, slip: 0, mode };
  const lat = num(b?.latency_ms, 100, 0, 1000, 'latency_ms'), bk = await depth(s), f = vwapFill(bk, 'BUY', num(b?.notional, 1000, 10, 1e7, 'notional'));
  return { fee, slip: f.slippage + vol * Math.sqrt(lat / 6e4) * .4, mode };
}
const minuteVol = (c: Float64Array, tf: string) => { let s = 0; for (let i = 1; i < c.length; i++) s += (c[i] / c[i - 1] - 1) ** 2; return Math.sqrt(s / c.length / (TF[tf] / 6e4)); };
async function evalSet(s: string, cfgs: Cfg[], tf: string, days: number, b: any) {
  const x = await last(s, tf, Math.round((days * 864e5) / TF[tf])); if (x.c.length < 300) throw new HttpError(404, `${s}: мало истории`);
  const cost = await costOf(s, b, minuteVol(x.c, tf)), F = fundingCum(x, await fundingHistory(s, x.t[0]).catch(e => { if (e.status === 400) return []; throw e; })), ind = new Ind(x), out: { cfg: Cfg; r: ReturnType<typeof runTargets> }[] = [];
  for (const cfg of cfgs) { out.push({ cfg, r: runTargets(x, cfg.target(ind), { fee: cost.fee, slip: cost.slip, funding: F, leverage: num(b?.leverage, 1, 1, 6, 'leverage'), maker: !!b?.maker }) }); await tick(); }
  return { x, out, cost };
}
const best = (o: { r: { metrics: { sharpe: number } } }[]) => o.reduce((a, r, i) => (r.r.metrics.sharpe > o[a].r.metrics.sharpe ? i : a), 0);
const thin = (a: ArrayLike<number>, n = 200) => { const k = Math.max(1, Math.ceil(a.length / n)); return Array.from(a).filter((_, i) => i % k === 0 || i === a.length - 1); };

async function scan({ body }: any) {
  const S = await list(body, 25), tf = body.tf ?? '1h', days = num(body.days, 90, 20, 365, 'days'); if (!['15m', '1h', '4h'].includes(tf)) throw new HttpError(400, 'tf: 15m, 1h или 4h');
  const rows: any[] = [], errors: string[] = [], n = S.length * 48;
  for (const s of S) try {
    const { out, cost } = await evalSet(s, Object.values(BATTERY).flat(), tf, days, body), m = out.map(o => o.r.daily);
    for (const [name] of Object.entries(BATTERY)) {
      const ix = out.map((o, i) => i).filter(i => out[i].cfg.name === name), k = ix[best(ix.map(i => out[i]))], v = validate(m, k, n), o = out[k];
      const wf = validate(ix.map(i => m[i]), ix.indexOf(k), n).wf_folds;
      rows.push({ symbol: s, strategy: name, params: o.cfg.params, ...o.r.metrics, ...v, wf_folds: wf, slip_bps: cost.slip * 1e4, equity: thin(o.r.curve, 120), pnls: o.r.trades.map(t => t.pnl).slice(-500), daily: o.r.daily });
    }
  } catch (e: any) { if (e.status === 404) errors.push(e.message); else throw e; }
  rows.sort((a, b) => b.sharpe - a.sharpe);
  const res = { source: MODE, tf, days, n_trials: n, simulation_mode: body.simulation_mode ?? 'l2_realistic', funding: 'actual', errors, rows };
  kvSet('last_scan', { ts: Date.now(), ...res }); return res;
}
async function optimize({ body }: any) {
  const s = sym(body.symbol), days = num(body.days, 30, 7, 90, 'days'), x = await last(s, '1m', days * 1440), F0 = await fundingHistory(s, x.t[0]), rows: any[] = [], mat: number[][] = [], slip = (await costOf(s, body, minuteVol(x.c, '1m'))).slip;
  for (const brick of [.2, .3, .5, .8, 1.2]) {
    const r = renkoBars(x, i => (x.c[i] * brick) / 100); if (r.c.length < 80) continue; const ind = new Ind(r), F = fundingCum(r, F0), d0 = Math.floor(x.t[0] / 864e5), nd = Math.floor(x.t[x.t.length - 1] / 864e5) - d0 + 1;
    for (const cfg of SMM.filter((_, i) => i % 5 === 2)) {
      const tg = cfg.target(ind);
      for (const maker of [false, true]) for (const lev of [1, 2, 3]) {
        const q = runTargets(r, tg, { fee: feeOf(0, false, maker), slip, funding: F, leverage: lev, maker }), full = new Array(nd).fill(0), off = Math.floor(r.t[0] / 864e5) - d0; q.daily.forEach((v, i) => (full[off + i] = v)); mat.push(full);
        rows.push({ brick, strategy: cfg.name, params: cfg.params, execution: maker ? 'maker' : 'taker', leverage: lev, missed_fills: q.missed, ...metrics(full, q.trades.map(t => t.pnl)), i: mat.length - 1 });
      }
    }
    await tick();
  }
  if (!rows.length) throw new HttpError(422, 'Слишком мало кирпичей за период'); rows.sort((a, b) => b.sharpe - a.sharpe);
  return { source: MODE, symbol: s, days, tested: rows.length, queue_model: 'trade-through (по OHLC)', validation: validate(mat, rows[0].i), rows: rows.slice(0, 60) };
}
async function aggregate({ body }: any) {
  const S = await list(body, 20), days = num(body.days, 90, 30, 365, 'days'), rows: any[] = [], errors: string[] = [];
  for (const s of S) try { const { out } = await evalSet(s, Object.values(BATTERY).flat(), '1h', days, body), half = (d: number[]) => d.slice(0, d.length >> 1); let k = 0; out.forEach((o, i) => { if (sharpe(half(o.r.daily)) > sharpe(half(out[k].r.daily))) k = i; }); rows.push({ symbol: s, strategy: out[k].cfg.name, params: out[k].cfg.params, daily: out[k].r.daily }); } catch (e: any) { if (e.status !== 404) throw e; errors.push(e.message); }
  if (!rows.length) throw new HttpError(404, 'Нет данных'); const n = Math.min(...rows.map(r => r.daily.length)); rows.forEach(r => (r.daily = r.daily.slice(-n)));
  const h = n >> 1, IS = rows.map(r => r.daily.slice(0, h)), order = rows.map((_, i) => i).sort((a, b) => sharpe(IS[b]) - sharpe(IS[a])), rho = num(body.max_rho, .6, .1, 1, 'max_rho'), sel = selectUncorrelated(IS, order, rho, 10), w = capWeights(hrp(sel.map(i => IS[i])), .3);
  const oos = Array.from({ length: n - h }, (_, t) => sel.reduce((s, i, k) => s + w[k] * rows[i].daily[h + t], 0));
  return { source: MODE, days: n, method: 'Отбор и HRP по первой половине, проверка на второй', max_rho: rho, errors, portfolio: { sharpe: sharpe(oos), ret: totalReturn(oos), dd: maxDrawdown(oos), daily: oos }, rows: sel.map((i, k) => ({ symbol: rows[i].symbol, strategy: rows[i].strategy, params: rows[i].params, weight: w[k], kelly: kelly(IS[i]), is_sharpe: sharpe(IS[i]), oos_sharpe: sharpe(rows[i].daily.slice(h)) })), dropped: rows.length - sel.length, correlation: corrMatrix(sel.map(i => rows[i].daily)) };
}
async function smm({ body }: any) {
  const s = sym(body.symbol), windows = num(body.windows, 3, 1, 6, 'windows'), x = await last(s, '1m', windows * 30 * 1440), F0 = await fundingHistory(s, x.t[0]), slip = (await costOf(s, body, minuteVol(x.c, '1m'))).slip, r = renkoBars(x, i => x.c[i] * .004), ind = new Ind(r), F = fundingCum(r, F0);
  const c = (n: string, i: number) => SMM.filter(z => z.name === n)[i], fam: Record<string, Cfg[]> = { base: [c('momentum', 2), c('majority', 2), c('twap', 3)], anti: [c('invert', 2), c('mean_rev', 3), c('rsi', 4)], aggr: [c('breakout', 0), c('momentum', 0), c('combo', 0)] };
  const rows: any[] = [{ family: 'off', strategy: 'вне рынка', params: [], windows: Array(windows).fill({ ret: 0, sharpe: 0 }), equity: [1, 1], sharpe: 0, ret: 0, dd: 0, trades: 0 }];
  for (const [family, cs] of Object.entries(fam)) for (const cfg of cs) { const q = runTargets(r, cfg.target(ind), { fee: feeOf(), slip, funding: F }), k = Math.ceil(q.daily.length / windows); rows.push({ family, strategy: cfg.name, params: cfg.params, ...q.metrics, equity: thin(q.curve, 150), windows: Array.from({ length: windows }, (_, i) => { const d = q.daily.slice(i * k, (i + 1) * k); return { ret: totalReturn(d), sharpe: sharpe(d) }; }) }); }
  return { source: MODE, symbol: s, window_days: 30, rows };
}
// ---------- Impulse v2.1 ----------
async function impulse({ body }: any) {
  if (kvGet('impulse_kill', false)) throw new HttpError(409, 'Impulse Engine остановлен kill-switch'); const S = await list({ top: body.top ?? 10, ...body }, 30), tf = body.tf === '4h' ? '4h' : '1h', sha = createHash('sha256'), data: any[] = [];
  for (const s of S) { const x = await last(s, tf, (tf === '4h' ? 6 : 24) * 180).catch(e => { if (e.status === 404) return null; throw e; }); if (!x || x.c.length < 300) continue; sha.update(s); for (const k of ['t', 'o', 'h', 'l', 'c', 'v'] as const) sha.update(Buffer.from(x[k].buffer)); data.push({ s, x, a: new Ind(x) }); }
  if (!data.length) throw new HttpError(404, 'Нет данных');
  const d0 = Math.min(...data.map(d => Math.floor(d.x.t[0] / 864e5))), nd = 182, cfgs: any[] = [], fee = feeOf() + 2e-4;
  for (const k of [1.5, 2, 2.5]) for (const vm of [1, 1.5, 2, 3]) for (const tp of [1.5, 2.5, 4]) for (const sl of [1, 1.5]) for (const hold of [12, 36]) cfgs.push({ k, vm, tp, sl, hold }); // 144
  const mat: number[][] = [], tr: any[][] = [];
  for (const g of cfgs) {
    const day = new Array(nd).fill(0), ts: any[] = [];
    for (const { s, x, a } of data) { const at = a.atr(24), v = a.vol(24); for (let i = 50; i < x.c.length - 1; i++) { const m = x.c[i] - x.o[i]; if (Math.abs(m) < g.k * at[i - 1] || x.v[i] < g.vm * v[i - 1]) continue; const d = Math.sign(m), e = x.o[i + 1], T = at[i] * g.tp, L = at[i] * g.sl; let j = i + 1, px = 0, mfe = 0, mae = 0, why = 'TIME'; for (; j < Math.min(x.c.length, i + 1 + g.hold); j++) { mfe = Math.max(mfe, d > 0 ? x.h[j] - e : e - x.l[j]); mae = Math.min(mae, d > 0 ? x.l[j] - e : e - x.h[j]); if (mae <= -L) { px = e - d * L; why = 'SL'; break; } if (mfe >= T) { px = e + d * T; why = 'TP'; break; } } if (!px) { j = Math.min(j, x.c.length - 1); px = x.c[j]; } const r = d * (px / e - 1) - 2 * fee; day[Math.min(nd - 1, Math.floor(x.t[j] / 864e5) - d0)] += r / data.length; ts.push({ symbol: s, side: d, pnl: r, mfe: mfe / e, mae: mae / e, reason: why, exit_ts: x.t[j] }); i = j; } }
    mat.push(day); tr.push(ts); await tick();
  }
  const b = mat.reduce((k, r, i) => (sharpe(r) > sharpe(mat[k]) ? i : k), 0), p = tr[b].map(t => t.pnl / data.length), dds: number[] = [], rets: number[] = [];
  for (let m = 0; m < 1000 && p.length; m++) { const r = p.map(() => p[(Math.random() * p.length) | 0]); dds.push(maxDrawdown(r)); rets.push(totalReturn(r)); }
  const res = { source: MODE, dataset: { sha256: sha.digest('hex'), symbols: data.map(d => d.s), tf, days: 180 }, configs: cfgs.length, best: cfgs[b], metrics: metrics(mat[b], tr[b].map(t => t.pnl)), validation: validate(mat, b, cfgs.length, 2), monte_carlo: { n: 1000, ret_p5: quantile(rets, .05), ret_p50: quantile(rets, .5), ret_p95: quantile(rets, .95), dd_p95: quantile(dds, .95) }, trades: tr[b].slice(-200), daily: mat[b] };
  kvSet('last_impulse', { ts: Date.now(), daily: mat[b], status: res.validation.status }); return res;
}
// ---------- Paper-live ----------
type Live = { running: boolean; mode: string; started_at: number; ticks: number; last_tick: number; log: string[]; pick?: any; error?: string };
const idle: Live = { running: false, mode: 'live', started_at: 0, ticks: 0, last_tick: 0, log: [] };
const liveState = () => kvGet<Live>('paper_live', idle);
const USE: [string, string][] = [['A', 'Donchian-Breakout'], ['C', 'MeanReversion-Z']];
async function liveTick(force = false) {
  const st = liveState(); if (!st.running && !force) return; const say = (m: string) => { st.log = [`${new Date().toISOString().slice(5, 16).replace('T', ' ')} ${m}`, ...st.log].slice(0, 60); };
  try {
    for (const p of positions().filter(p => p.meta.engine === 'scanner')) { const px = await price(p.symbol); markPos(p, px, dirPnl(p, px)); const r = p.upnl / p.size; if (r < -.03) { closePos(p.id, 'SL'); say(`${p.symbol}: стоп −3%`); } }
    if (st.running && st.ticks % 15 === 0) for (const [bucket, name] of USE) { // «всегда лучший»: переоценка раз в 15 тиков
      let top: any = null;
      for (const s of CORE) { const { x, out } = await evalSet(s, BATTERY[name], '1h', 60, {}); const k = best(out), t = out[k].cfg.target(new Ind(x)); if (!top || out[k].r.metrics.sharpe > top.sh) top = { s, sh: out[k].r.metrics.sharpe, params: out[k].cfg.params, sig: t[t.length - 1], v: validate(out.map(o => o.r.daily), k, 60) }; }
      const cur = positions().find(p => p.bucket === bucket && p.meta.engine === 'scanner'), id = `${name}(${top.params})`; st.pick = { ...st.pick, [bucket]: { strategy: id, symbol: top.s, sharpe: top.sh, dsr: top.v.dsr, status: top.v.status, signal: top.sig } };
      const side = top.sig > 0 ? 'LONG' : top.sig < 0 ? 'SHORT' : null;
      if (cur && (cur.symbol !== top.s || cur.side !== side || cur.strategy_id !== id)) { closePos(cur.id, 'ROTATE'); say(`${cur.symbol}: закрыта (ротация)`); }
      if (side && !positions().some(p => p.bucket === bucket)) { try { const px = await price(top.s), lev = bucket === 'A' ? 2 : 1.5; openPos({ strategy_id: id, bucket, symbol: top.s, side, entry_px: px, margin: sizeFor(), leverage: lev, meta: { engine: 'scanner', validation: top.v.status } }); say(`${top.s}: ${side} ${id} @ ${px.toPrecision(6)}`); } catch (e: any) { say(`${top.s}: вход отклонён — ${e.message}`); } }
      await tick();
    }
    if (st.running) { st.ticks++; st.last_tick = Date.now(); } st.error = undefined;
    if (st.mode === 'cycle30' && st.ticks >= 30) { st.running = false; say('Цикл из 30 тиков завершён'); }
    if (st.mode === 'campaign' && Date.now() - st.started_at > 14 * 864e5) { st.running = false; say('Кампания 14 дней завершена'); }
  } catch (e: any) { st.error = e.message; say(`Ошибка: ${e.message}`); }
  if (liveState().running || !st.running) kvSet('paper_live', st);
}
const startLive = (mode: string) => () => { const s = liveState(); if (s.running) throw new HttpError(409, 'Paper-live уже запущен'); kvSet('paper_live', { ...idle, running: true, mode, started_at: Date.now(), log: ['Запуск'] }); setTimeout(() => liveTick(), 50); return { ok: true, mode }; };
async function universe() {
  const t = await tickers(), date = new Date().toISOString().slice(0, 10);
  if (!get('SELECT 1 FROM universe_snapshots WHERE date=?', date)) tx(() => { const now = new Set(t.map(x => x.symbol)); for (const p of all("SELECT DISTINCT symbol FROM universe_snapshots WHERE date=(SELECT max(date) FROM universe_snapshots)")) if (!now.has(p.symbol)) run('INSERT OR IGNORE INTO universe_snapshots VALUES(?,?,0,1,0)', p.symbol, date); for (const x of t) run('INSERT OR IGNORE INTO universe_snapshots VALUES(?,?,1,0,?)', x.symbol, date, x.volume); });
  return t.map(x => ({ ...x, state: Math.abs(x.change) >= 2.5 ? 'ACTIVE' : 'FLAT' }));
}
const P = '/api/scanner';
serve('multi-scanner', 3016, {
  [`GET ${P}/universe`]: async ({ q }) => { const d = q.get('date'); if (d) return { date: d, rows: all('SELECT * FROM universe_snapshots WHERE date=?', d) }; return { source: MODE, rows: await universe(), snapshots: all('SELECT DISTINCT date FROM universe_snapshots ORDER BY date DESC LIMIT 60').map(r => r.date) }; },
  [`POST ${P}/scan`]: scan, [`GET ${P}/scan/last`]: () => kvGet('last_scan', null), [`POST ${P}/optimize`]: optimize, [`POST ${P}/aggregate`]: aggregate, [`POST ${P}/smm`]: smm, [`POST ${P}/impulse`]: impulse,
  [`POST ${P}/impulse/kill`]: ({ body }) => { kvSet('impulse_kill', body.on !== false); return { ok: true, killed: body.on !== false }; },
  [`GET ${P}/live`]: () => ({ source: MODE, equity: equity(), ...liveState(), positions: positions().filter(p => p.meta.engine === 'scanner') }),
  [`POST ${P}/live`]: startLive('live'), [`POST ${P}/cycle30`]: startLive('cycle30'), [`POST ${P}/campaign`]: startLive('campaign'), [`POST ${P}/live/stop`]: () => { kvSet('paper_live', { ...liveState(), running: false }); return { ok: true }; },
  [`GET ${P}/cache`]: () => ({ source: MODE, rows: all('SELECT symbol, tf, count(*) n, min(t) from_ts, max(t) to_ts FROM candles GROUP BY symbol, tf') }),
});
every(6e4, () => liveTick());
every(36e5, universe);
if (MODE === 'real') every(3e5, async () => { for (const s of CORE) await last(s, '1m', 1440); });
