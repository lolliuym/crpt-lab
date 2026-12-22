import { createHash } from 'node:crypto';
import { MODE, all, get, kvGet, run } from '../lib/db.ts';
import { BATTERY, SMM, feeOf, metrics, runTargets } from '../lib/backtest.ts';
import { renkoBars } from '../lib/engine.ts';
import { HttpError, every, num, serve, sym, tick } from '../lib/http.ts';
import type { Req } from '../lib/http.ts';
import { vwapFill } from '../lib/l2.ts';
import { CORE, depth, fundingCum, fundingHistory, getJson, last, price } from '../lib/market.ts';
import { BUCKETS, closePos, enforce, equity, haltState, kill, positions, resume, riskState } from '../lib/paper.ts';
import { LIMITS, checkPosition } from '../lib/risk.ts';
import { capWeights, corr, corrMatrix, hmmRegime, hrp, kelly, maxDrawdown, mean, quantile, sharpe, totalReturn, validate } from '../lib/stats.ts';
import { Ind } from '../lib/strategies.ts';

function cached<T>(ms: number, f: () => Promise<T>) { let v: Promise<T> | null = null, t = 0; return () => { if (!v || Date.now() - t > ms) { t = Date.now(); v = f(); v.catch(() => (v = null)); } return v; }; }
// ---------- портфель: дневные серии корзин по фиксированным (не подобранным) параметрам ----------
const series = cached(6e5, async () => {
  const D = 90, acc: Record<string, number[][]> = { A: [], C: [], G: [], B: [] };
  for (const s of CORE) {
    const x = await last(s, '1h', D * 24), ind = new Ind(x), F = fundingCum(x, await fundingHistory(s, x.t[0])), c = { fee: feeOf(), slip: 2e-4, funding: F }, at = ind.atr(24);
    const go = (n: string, p: number[]) => runTargets(x, BATTERY[n].find(z => String(z.params) === String(p))!.target(ind), c).daily;
    acc.A.push(go('Donchian-Breakout', [40, .5])); acc.C.push(go('MeanReversion-Z', [100, 2]));
    const imp = new Float64Array(x.c.length); let p = 0, left = 0; for (let i = 30; i < imp.length; i++) { const m = x.c[i] - x.o[i]; if (Math.abs(m) > 2.5 * at[i - 1]) { p = Math.sign(m); left = 12; } else if (left && !--left) p = 0; imp[i] = p; } acc.G.push(runTargets(x, imp, c).daily);
    const day = new Array(acc.A[0].length).fill(0), f = await fundingHistory(s, x.t[0]), d0 = Math.floor(x.t[0] / 864e5); let on = false; f.forEach((q, i) => { const k = Math.floor(q.ts / 864e5) - d0; if (on && k < day.length) day[k] += q.rate * 1.5; const l = f.slice(Math.max(0, i - 2), i + 1); if (!on && l.length === 3 && l.every(z => z.rate > 2e-4)) { on = true; if (k < day.length) day[k] -= .00225; } else if (on && l.slice(-2).every(z => z.rate < 5e-5)) on = false; }); acc.B.push(day); await tick();
  }
  const n = Math.min(...Object.values(acc).flat().map(r => r.length)), avg = (m: number[][]) => Array.from({ length: n }, (_, i) => mean(m.map(r => r[r.length - n + i])));
  return Object.entries(acc).map(([bucket, m]) => ({ bucket, daily: avg(m) })).filter(r => r.daily.some(v => v)).sort((a, b) => a.bucket.localeCompare(b.bucket));
});
const allocation = async () => {
  const s = await series(), w = capWeights(hrp(s.map(r => r.daily)), LIMITS.bucket_cap), C = corrMatrix(s.map(r => r.daily)), warn: any[] = [];
  s.forEach((a, i) => s.forEach((b, j) => { if (j > i && C[i][j] > LIMITS.corr_cap) { const k = sharpe(a.daily) < sharpe(b.daily) ? i : j; w[k] = 0; warn.push({ pair: [a.bucket, b.bucket], rho: C[i][j], removed: s[k].bucket }); } }));
  const port = s[0] ? s[0].daily.map((_, t) => s.reduce((q, r, i) => q + w[i] * r.daily[t], 0)) : [];
  return { source: MODE, buckets: BUCKETS.map(b => { const i = s.findIndex(r => r.bucket === b.id); return { ...b, hrp: i < 0 ? 0 : w[i], kelly: i < 0 ? null : kelly(s[i].daily, LIMITS.kelly), sharpe: i < 0 ? null : sharpe(s[i].daily), dd: i < 0 ? null : maxDrawdown(s[i].daily), status: i < 0 ? 'Нет истории' : w[i] ? 'В портфеле' : 'Снята по корреляции' }; }), cash: 1 - w.reduce((a, b) => a + b, 0), corr_cap: LIMITS.corr_cap, warnings: warn, portfolio: { sharpe: sharpe(port), ret: totalReturn(port), dd: maxDrawdown(port), daily: port } };
};
const correlation = async () => { const s = await series(); return { source: MODE, cap: LIMITS.corr_cap, names: s.map(r => r.bucket), matrix: corrMatrix(s.map(r => r.daily)) }; };
const regime = cached(3e5, async () => { const x = await last('BTCUSDT', '1h', 24 * 45), r = Array.from(x.c, (c, i) => (i ? Math.log(c / x.c[i - 1]) : 0)); return hmmRegime(r); });
/** Число пар открытых позиций с корреляцией часовых доходностей выше cap. */
const corrAlerts = cached(3e5, async () => { const ps = positions().filter(p => p.side === 'LONG' || p.side === 'SHORT'), r = await Promise.all(ps.map(async p => { const x = await last(p.symbol, '1h', 168); return Array.from(x.c).slice(1).map((c, i) => (c / x.c[i] - 1) * (p.side === 'SHORT' ? -1 : 1)); })); let n = 0; r.forEach((a, i) => r.forEach((b, j) => { if (j > i && corr(a, b) > LIMITS.corr_cap) n++; })); return n; });
async function limits() {
  const s = riskState(await corrAlerts().catch(() => 0)), ps = positions(), a = await allocation(), d = a.portfolio.daily, v = quantile(d, .05), tail = d.filter(x => x <= v), lev = ps.reduce((q, p) => q + p.size, 0) / s.equity, tr = get('SELECT count(*) n, coalesce(sum(pnl>0),0) w FROM trades')!;
  const conc = BUCKETS.map(b => ({ id: b.id, name: b.name, value: ps.filter(p => p.bucket === b.id).reduce((q, p) => q + p.margin, 0) / s.equity }));
  const var30 = d.slice(-30).map((_, i) => -quantile(d.slice(0, d.length - 29 + i), .05));
  return { source: MODE, state: s, halt: haltState(), limits: LIMITS, leverage: lev, concentration: conc, var95: -v, cvar95: -mean(tail), var_spark: var30, hit_rate: tr.n ? tr.w / tr.n : null, n_trades: tr.n, events: all('SELECT * FROM risk_events ORDER BY ts DESC LIMIT 30'), kills: all('SELECT id, ts, trigger FROM kill_switches ORDER BY ts DESC LIMIT 10') };
}
async function dashboard() {
  const [l, a, c, g, s] = await Promise.all([limits(), allocation(), correlation(), regime(), series()]), e = all('SELECT ts, equity FROM equity WHERE ts>? ORDER BY ts', Date.now() - 30 * 864e5), k = Math.max(1, Math.ceil(e.length / 300)), n = s[0]?.daily.length ?? 0, today = Math.floor(Date.now() / 864e5);
  return { ...l, regime: g, allocation: a, correlation: c, heatmap: { days: Array.from({ length: Math.min(30, n) }, (_, i) => new Date((today - Math.min(30, n) + 1 + i) * 864e5).toISOString().slice(5, 10)), rows: s.map(r => ({ name: `${r.bucket} · ${BUCKETS.find(b => b.id === r.bucket)!.name}`, values: r.daily.slice(-30) })) }, equity_curve: e.filter((_, i) => i % k === 0 || i === e.length - 1), positions: positions(), trades: all('SELECT * FROM trades ORDER BY exit_ts DESC LIMIT 20') };
}
// ---------- Renko SMM ----------
async function smm({ body }: Req) {
  const s = sym(body.symbol), days = num(body.days, 45, 14, 120, 'days'), br = (Array.isArray(body.bricks) ? body.bricks : [.3, .5, .8]).slice(0, 5).map((b: any) => num(b, .5, .1, 5, 'brick')), vip = num(body.vip, 0, 0, 9, 'vip'), x = await last(s, '1m', days * 1440), F0 = await fundingHistory(s, x.t[0]), real = body.simulation_mode !== 'legacy_close', slip = real ? vwapFill(await depth(s), 'BUY', num(body.notional, 1000, 10, 1e7, 'notional')).slippage + 1e-4 : 0;
  const d0 = Math.floor(x.t[0] / 864e5), nd = Math.floor(x.t[x.t.length - 1] / 864e5) - d0 + 1, cut = Math.floor(nd * .7), rows: any[] = [], mat: number[][] = [];
  for (const b of br) { const r = renkoBars(x, i => (x.c[i] * b) / 100); if (r.c.length < 80) continue; const ind = new Ind(r), F = fundingCum(r, F0), off = Math.floor(r.t[0] / 864e5) - d0;
    for (const c of SMM) { const t = c.target(ind); for (const maker of [false, true]) { const q = runTargets(r, t, { fee: feeOf(vip, !!body.bnb, maker), slip, maker, funding: F }), full = new Array(nd).fill(0); q.daily.forEach((v, i) => (full[off + i] = v)); const is = full.slice(0, cut), oos = full.slice(cut + 1); mat.push(full); rows.push({ i: mat.length - 1, brick: b, strategy: c.name, params: c.params, execution: maker ? 'maker' : 'taker', trades: q.trades.length, wr: metrics(full, q.trades.map(z => z.pnl)).wr, missed: q.missed, is_sharpe: sharpe(is), oos_sharpe: sharpe(oos), oos_ret: totalReturn(oos), dd: maxDrawdown(full), ret: totalReturn(full) }); } } await tick(); }
  if (!rows.length) throw new HttpError(422, 'Слишком мало кирпичей: уменьшите размер или увеличьте период'); rows.sort((a, b) => b.is_sharpe - a.is_sharpe);
  const cum = (d: number[]) => { let e = 1; return d.map(v => (e *= 1 + v)); };
  return { source: MODE, symbol: s, days: nd, oos_from: cut + 1, tested: rows.length, simulation_mode: real ? 'l2_realistic' : 'legacy_close', slip_bps: slip * 1e4, funding_sum: F0.reduce((a, f) => a + f.rate, 0), validation: validate(mat.map(r => r.slice(0, cut)), rows[0].i), equity: cum(mat[rows[0].i]), rows: rows.slice(0, 100) };
}
// ---------- Live: браузер подписывает запрос, сервер видит только ключ API и подпись ----------
const HOST: Record<string, string> = { testnet: process.env.BINANCE_TESTNET_URL ?? 'https://testnet.binancefuture.com', mainnet: process.env.BINANCE_FUTURES_URL ?? 'https://fapi.binance.com', spot: process.env.BINANCE_SPOT_TESTNET_URL ?? 'https://testnet.binance.vision' };
const acct = new Map<string, { ts: number; equity: number; open: string[]; lev: Record<string, number> }>();
async function relay(r: Req, method: string, fut: string, spot: string | null) {
  const env = String(r.body.env ?? 'testnet'), key = String(r.headers['x-mbx-apikey'] ?? ''), q = String(r.body.query ?? '');
  if (MODE === 'demo') throw new HttpError(403, 'Сервер в демо-режиме с синтетическими ценами: реальная торговля отключена');
  if (!Object.hasOwn(HOST, env)) throw new HttpError(400, 'env: testnet, mainnet или spot'); if (!/^[A-Za-z0-9]{16,128}$/.test(key)) throw new HttpError(400, 'Нет ключа API'); if (!/^[A-Za-z0-9_.=&%-]+&signature=[a-f0-9]{64}$/.test(q)) throw new HttpError(400, 'Запрос не подписан');
  if (env === 'mainnet' && process.env.ALLOW_MAINNET !== '1') throw new HttpError(403, 'Mainnet отключён на сервере (ALLOW_MAINNET=1). По ТЗ перед ним нужны 14 дней live-paper.');
  const path = env === 'spot' ? spot : fut; if (!path) throw new HttpError(400, 'Операция недоступна для spot'); const t = Date.now(); let res: Response;
  try { res = await fetch(`${HOST[env]}${path}${method === 'POST' ? '' : `?${q}`}`, { method, headers: { 'X-MBX-APIKEY': key, ...(method === 'POST' ? { 'content-type': 'application/x-www-form-urlencoded' } : {}) }, body: method === 'POST' ? q : undefined, signal: AbortSignal.timeout(8000) }); } catch { throw new HttpError(503, 'Биржа недоступна. Статус запроса неизвестен, проверьте позиции.'); }
  const j: any = await res.json().catch(() => ({})); if (!res.ok) throw new HttpError(res.status === 401 ? 400 : 422, `Binance: ${j.msg ?? res.status}`);
  return { j, env, id: createHash('sha256').update(env + key).digest('hex'), p: new URLSearchParams(q), ms: Date.now() - t };
}
async function account(r: Req) {
  const { j, env, id } = await relay(r, 'GET', '/fapi/v2/account', '/api/v3/account'); if (env === 'spot') return { env, balances: j.balances.filter((b: any) => +b.free + +b.locked > 0) };
  const pos = j.positions.filter((p: any) => +p.positionAmt), old = acct.get(id); acct.set(id, { ts: Date.now(), equity: +j.totalMarginBalance, open: pos.map((p: any) => p.symbol), lev: { ...Object.fromEntries(j.positions.map((p: any) => [p.symbol, +p.leverage])), ...(old && Date.now() - old.ts < 3e4 ? old.lev : {}) } });
  if (acct.size > 1000) acct.delete(acct.keys().next().value!); return { env, equity: +j.totalMarginBalance, available: +j.availableBalance, upnl: +j.totalUnrealizedProfit, positions: pos.map((p: any) => ({ symbol: p.symbol, amount: +p.positionAmt, entry: +p.entryPrice, upnl: +p.unrealizedProfit, leverage: +p.leverage })) };
}
async function order(r: Req, close: boolean) {
  const p = new URLSearchParams(String(r.body.query ?? '')), s = sym(p.get('symbol'), ''), env = String(r.body.env ?? 'testnet'), qty = Number(p.get('quantity')), side = p.get('side') === 'SELL' ? 'SELL' : 'BUY'; if (!(qty > 0)) throw new HttpError(400, 'Некорректное количество');
  if (env === 'mainnet' && r.body.confirmed !== true) throw new HttpError(428, 'Mainnet-ордер требует удержания кнопки 2 секунды'); if (close && env !== 'spot' && p.get('reduceOnly') !== 'true') throw new HttpError(400, 'Закрытие должно быть reduceOnly');
  if (MODE === 'demo') throw new HttpError(403, 'Сервер в демо-режиме с синтетическими ценами: реальная торговля отключена');
  const bk = env === 'spot' ? null : await getJson(`${HOST[env]}/fapi/v1/depth?symbol=${s}&limit=100`), b = bk && { bids: bk.bids.map((v: string[]) => v.map(Number)), asks: bk.asks.map((v: string[]) => v.map(Number)) };
  if (!close) {
    const h = haltState(); if (h.active) throw new HttpError(409, `Торговля остановлена: ${h.reason}`);
    if (env !== 'spot') { const a = acct.get(createHash('sha256').update(env + String(r.headers['x-mbx-apikey'] ?? '')).digest('hex')); if (!a || Date.now() - a.ts > 6e4) throw new HttpError(409, 'Сначала обновите счёт: лимиты считаются от актуального equity'); const lev = a.lev[s]; if (!lev) throw new HttpError(409, 'Плечо по символу неизвестно: установите его перед ордером'); const px = b ? b.asks[0][0] : await price(s), bad = checkPosition({ margin: (qty * px) / lev, equity: a.equity, leverage: lev, open: a.open.length, bucketTaken: a.open.includes(s), confluence: num(r.body.confluence, 0, 0, 1) }); if (bad) throw new HttpError(409, bad.replace('В корзине', 'По символу')); }
  }
  const { j, ms } = await relay(r, 'POST', '/fapi/v1/order', '/api/v3/order'), px = +(j.avgPrice ?? 0) || (+j.cummulativeQuoteQty / +j.executedQty || 0), exp = b ? vwapFill(b, side, qty * b.asks[0][0]).vwap : px;
  run('INSERT INTO audit(ts,action,detail) VALUES(?,?,?)', Date.now(), close ? 'close' : 'order', JSON.stringify({ env, symbol: s, side, qty, type: p.get('type'), orderId: j.orderId, status: j.status, avg: px })); if (px) run('INSERT INTO fills(ts,venue,symbol,side,expected_px,fill_px,req_qty,fill_qty,latency_ms) VALUES(?,?,?,?,?,?,?,?,?)', Date.now(), env, s, side, exp, px, qty, +j.executedQty, ms);
  return { ok: true, orderId: j.orderId, status: j.status, avg_price: px, executed: +j.executedQty, latency_ms: ms };
}
const reconciliation = () => { const f = all('SELECT * FROM fills ORDER BY ts DESC LIMIT 200').map(x => ({ ...x, slippage_delta: ((x.fill_px / x.expected_px - 1) * (x.side === 'BUY' ? 1 : -1)) * 1e4, fill_ratio: x.fill_qty / x.req_qty })), v = [...new Set(f.map(x => x.venue))]; return { summary: v.map(venue => { const r = f.filter(x => x.venue === venue); return { venue, n: r.length, slippage_delta_bps: mean(r.map(x => x.slippage_delta)), fill_ratio: mean(r.map(x => x.fill_ratio)), latency_p95: quantile(r.map(x => x.latency_ms), .95) }; }), fills: f }; };
const kl = (b: any) => Array.from(b.t as Float64Array, (t, i) => [t, b.o[i], b.h[i], b.l[i], b.c[i], b.v[i]]);
const B = '/api/binance';
serve('app-host', 3010, {
  'GET /api/dashboard': dashboard, 'GET /api/portfolio/allocation': allocation, 'GET /api/portfolio/correlation': correlation, 'GET /api/risk/limits': limits, 'GET /api/live/reconciliation': reconciliation,
  'POST /api/portfolio/rebalance': async () => { const a = await allocation(), e = equity(), ps = positions(); return { ok: true, plan: a.buckets.map(b => { const cur = ps.filter(p => p.bucket === b.id).reduce((q, p) => q + p.margin, 0); return { bucket: b.id, target_usd: b.hrp * e, position_cap_usd: Math.min(b.hrp, LIMITS.position_margin) * e, current_usd: cur, reduce_usd: Math.max(0, cur - b.hrp * e) }; }), applied: ps.filter(p => { const b = a.buckets.find(b => b.id === p.bucket)!; const f = 1 - (b.hrp * e) / p.margin; if (b.status === 'Нет истории' || f < .02) return false; closePos(p.id, 'REBALANCE', Math.min(1, f)); return true; }).length }; },
  'POST /api/risk/kill': ({ body }) => ({ ok: true, closed: kill(String(body.reason ?? 'manual').slice(0, 40), { until: 0, manual: true }), halt: haltState() }),
  'POST /api/risk/resume': resume, 'GET /api/risk/regime': regime,
  'POST /api/positions/close': ({ body }) => closePos(num(body.id, -1, 1, 1e12, 'id'), 'MANUAL'),
  'GET /api/audit': () => all('SELECT * FROM audit ORDER BY ts DESC LIMIT 100'),
  'POST /api/strategies/disable': ({ body }) => { const r = run("UPDATE strategies SET status='DISABLED' WHERE id=?", String(body.id)); if (!r.changes) throw new HttpError(404, 'Стратегия не сохранена в базе (хранятся топ-200 прогона)'); return { ok: true }; },
  [`POST ${B}/smm`]: smm,
  [`GET ${B}/price`]: async ({ q }) => { const s = sym(q.get('symbol')); return { source: MODE, symbol: s, price: await price(s) }; },
  [`GET ${B}/klines`]: async ({ q }) => ({ source: MODE, rows: kl(await last(sym(q.get('symbol')), q.get('interval') ?? '1h', num(q.get('limit'), 500, 10, 3000, 'limit'))) }),
  [`GET ${B}/ohlcv`]: async ({ q }) => { const x = await last(sym(q.get('symbol')), '1m', num(q.get('days'), 7, 1, 60, 'days') * 1440), b = num(q.get('brick'), .3, .05, 5, 'brick'); return { source: MODE, rows: kl(renkoBars(x, i => (x.c[i] * b) / 100)) }; },
  [`GET ${B}/symbol-info`]: async ({ q }) => { const s = sym(q.get('symbol')); if (MODE === 'demo') return { source: MODE, symbol: s, stepSize: .001, tickSize: .1, minNotional: 100 }; const env = q.get('env') === 'mainnet' ? 'mainnet' : 'testnet', j = await getJson(`${HOST[env]}/fapi/v1/exchangeInfo`), i = j.symbols.find((v: any) => v.symbol === s); if (!i) throw new HttpError(404, 'Символ не найден'); const f = (t: string) => i.filters.find((v: any) => v.filterType === t); return { source: MODE, symbol: s, stepSize: +(f('MARKET_LOT_SIZE') ?? f('LOT_SIZE')).stepSize, tickSize: +f('PRICE_FILTER').tickSize, minNotional: +(f('MIN_NOTIONAL')?.notional ?? 0) }; },
  [`GET ${B}/time`]: async ({ q }) => { const e = q.get('env') ?? 'testnet'; if (!Object.hasOwn(HOST, e)) throw new HttpError(400, 'env'); const j = await getJson(`${HOST[e]}${e === 'spot' ? '/api/v3/time' : '/fapi/v1/time'}`); return { serverTime: j.serverTime }; },
  [`POST ${B}/connect`]: account, [`POST ${B}/account`]: account,
  [`POST ${B}/leverage`]: async r => { const l = Number(new URLSearchParams(String(r.body.query)).get('leverage')); if (!(l >= 1 && l <= LIMITS.leverage_hard)) throw new HttpError(409, `Плечо от 1 до ${LIMITS.leverage_hard}`); const { j, id, p } = await relay(r, 'POST', '/fapi/v1/leverage', null), a = acct.get(id); if (a) { a.lev[p.get('symbol')!] = +j.leverage; } return { ok: true, leverage: +j.leverage }; },
  [`POST ${B}/margin-type`]: async r => { try { await relay(r, 'POST', '/fapi/v1/marginType', null); } catch (e: any) { if (!/No need to change/i.test(e.message)) throw e; } return { ok: true }; },
  [`POST ${B}/take-profit`]: async r => { const p = new URLSearchParams(String(r.body.query)); if (p.get('type') !== 'LIMIT' || p.get('reduceOnly') !== 'true') throw new HttpError(400, 'TP должен быть LIMIT reduceOnly'); const { j } = await relay(r, 'POST', '/fapi/v1/order', null); run('INSERT INTO audit(ts,action,detail) VALUES(?,?,?)', Date.now(), 'take-profit', JSON.stringify({ symbol: p.get('symbol'), price: p.get('price'), orderId: j.orderId })); return { ok: true, orderId: j.orderId }; },
  [`POST ${B}/place-order`]: r => order(r, false), [`POST ${B}/close-position`]: r => order(r, true),
  [`POST ${B}/history`]: async r => (await relay(r, 'GET', '/fapi/v1/userTrades', '/api/v3/myTrades')).j,
});
every(1e4, async () => { const c = await corrAlerts().catch(() => 0); const f = enforce(riskState(c)); if (f.length) console.log('risk:', f); });
every(6e4, () => run('INSERT OR REPLACE INTO equity VALUES(?,?)', Math.floor(Date.now() / 6e4) * 6e4, equity()));
