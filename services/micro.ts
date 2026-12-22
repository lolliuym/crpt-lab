import { MODE, all, kvGet, kvSet, run } from '../lib/db.ts';
import { HttpError, every, num, serve, sym } from '../lib/http.ts';
import { QueueOrder, Vpin, depthMid, microprice, ofiStep, vwapFill } from '../lib/l2.ts';
import type { Book } from '../lib/l2.ts';
import { demoPrice, depth, price } from '../lib/market.ts';
import { closePos, dirPnl, markPos, openPos, positions, sizeFor } from '../lib/paper.ts';
import { mean, std } from '../lib/stats.ts';
type S = { symbol: string; book: Book; bids: Map<number, number>; asks: Map<number, number>; last: number; synced: boolean; pend: any[]; acc: number; ofi: { t: number; v: number; mid: number }[]; vpin: Vpin; msgs: number; rate: number; lat: number[]; ws?: WebSocket; closed?: boolean; order?: QueueOrder & { placed: number; dir: number }; stats: { placed: number; filled: number; cancelled: number }; saved: number; dm?: number };
const subs = new Map<string, S>(), WSS = process.env.BINANCE_WS_URL ?? 'wss://stream.binance.com:9443';
const top = (m: Map<number, number>, sg: number) => [...m].sort((a, b) => sg * (a[0] - b[0])).slice(0, 50);
function update(s: S, b: Book) { if (!b.bids.length || !b.asks.length) return; if (s.book.bids.length) s.acc += ofiStep(s.book, b); s.book = b; if (s.order) { const o = s.order, lv = (o.side === 'BUY' ? b.bids : b.asks).find(x => x[0] === o.px); if (lv) o.onDepth(lv[1]); } }
function trade(s: S, px: number, q: number, buy: boolean) { s.vpin.add(q * px, buy); s.order?.onTrade(px, q, buy, Date.now()); }
function apply(s: S, d: any) { for (const [k, side] of [['b', s.bids], ['a', s.asks]] as const) for (const [p, q] of d[k]) +q ? side.set(+p, +q) : side.delete(+p); s.last = d.u; }
function connect(s: S) {
  const l = s.symbol.toLowerCase(), ws = new WebSocket(`${WSS}/stream?streams=${l}@depth@100ms/${l}@aggTrade`); s.ws = ws; s.synced = false; s.pend = [];
  const sync = async () => { const d = await depth(s.symbol, 1000); s.bids = new Map(d.bids as any); s.asks = new Map(d.asks as any); s.last = d.lastUpdateId; for (const e of s.pend) if (e.u > s.last) apply(s, e); s.pend = []; s.synced = true; };
  ws.onopen = () => setTimeout(() => sync().catch(() => ws.close()), 500);
  ws.onmessage = ev => {
    s.msgs++; const d = JSON.parse(String(ev.data)).data; s.lat.push(Date.now() - d.E); if (s.lat.length > 200) s.lat.shift();
    if (d.e === 'aggTrade') return trade(s, +d.p, +d.q, !d.m);
    if (!s.synced) { s.pend.push(d); return; } if (d.u <= s.last) return; if (d.U > s.last + 1) { ws.close(); return; } // разрыв последовательности → пересинхронизация
    apply(s, d); update(s, { bids: top(s.bids, -1), asks: top(s.asks, 1) });
  };
  ws.onclose = () => { if (!s.closed) setTimeout(() => connect(s), 3000); }; ws.onerror = () => ws.close();
}
/** Демо-поток: случайный дисбаланс, который частично двигает цену. */
function demoStep(s: S) {
  const p0 = demoPrice(s.symbol), tk = Math.max(1e-6, +(p0 * 1e-5).toPrecision(1)); s.dm = (s.dm ?? 0) * .97 + (Math.random() - .5) * .5;
  const mid = Math.round((p0 * (1 + s.dm * 2e-5)) / tk) * tk, lv = (g: number) => Array.from({ length: 20 }, (_, i) => [+(mid + g * tk * (i + 1)).toFixed(8), (9000 / p0) * (.3 + Math.random() * 1.5) * (1 + (i ? 0 : g < 0 ? s.dm! : -s.dm!) * .3)]).map(x => [x[0], Math.max(1e-6, x[1])]);
  s.msgs += 2; update(s, { bids: lv(-1), asks: lv(1) }); const buy = Math.random() < .5 + s.dm * .25; trade(s, buy ? s.book.asks[0][0] : s.book.bids[0][0], (4000 / p0) * Math.random() ** 3 * 4, buy);
}
function subscribe(symbol: string) {
  if (subs.has(symbol)) return; if (subs.size >= 5) throw new HttpError(409, 'Не больше 5 подписок одновременно');
  const s: S = { symbol, book: { bids: [], asks: [] }, bids: new Map(), asks: new Map(), last: 0, synced: false, pend: [], acc: 0, ofi: [], vpin: new Vpin(MODE === 'demo' ? 6e4 : 5e5), msgs: 0, rate: 0, lat: [], stats: { placed: 0, filled: 0, cancelled: 0 }, saved: 0 };
  subs.set(symbol, s); if (MODE === 'real') connect(s); kvSet('l2_subs', [...subs.keys()]);
}
const z = (s: S) => { const w = s.ofi.slice(-300, -1).map(x => x.v), sd = std(w); return w.length > 30 && sd > 0 ? (s.ofi[s.ofi.length - 1].v - mean(w)) / sd : 0; };
const signal = (s: S) => { const v = s.vpin.value, q = z(s); return v === null || v >= .3 ? 0 : q > 3 ? 1 : q < -3 ? -1 : 0; };
function second() {
  for (const s of subs.values()) {
    s.rate = s.msgs; s.msgs = 0; if (!s.book.bids.length) continue; const mid = (s.book.bids[0][0] + s.book.asks[0][0]) / 2, now = Date.now();
    s.ofi.push({ t: now, v: s.acc, mid }); s.acc = 0; if (s.ofi.length > 900) s.ofi.shift();
    if (now - s.saved > 1e4) { s.saved = now; run('INSERT OR REPLACE INTO l2_depth VALUES(?,?,?,?)', s.symbol, now, JSON.stringify(s.book.bids.slice(0, 20)), JSON.stringify(s.book.asks.slice(0, 20))); run('INSERT OR REPLACE INTO features VALUES(?,?,?,?)', s.symbol, 'ofi_z', now, z(s)); if (s.vpin.value !== null) run('INSERT OR REPLACE INTO features VALUES(?,?,?,?)', s.symbol, 'vpin', now, s.vpin.value); }
    const pos = positions().find(p => p.meta.engine === 'micro' && p.symbol === s.symbol);
    if (pos) { markPos(pos, mid, dirPnl(pos, mid) + pos.size * 6e-4); if (now - pos.opened_at > 6e4 || pos.upnl / pos.size < -.003) closePos(pos.id, now - pos.opened_at > 6e4 ? 'TIME' : 'SL'); }
    const o = s.order;
    if (o) {
      if (o.filled > 0 && (o.filled >= o.qty || now - o.placed > 3000)) { // частичное исполнение тоже открывает позицию
        s.stats.filled++; s.order = undefined; run('INSERT INTO fills(ts,venue,symbol,side,expected_px,fill_px,req_qty,fill_qty,latency_ms) VALUES(?,?,?,?,?,?,?,?,?)', now, 'paper-queue', s.symbol, o.side, mid, o.px, o.qty, o.filled, now - o.placed);
        try { openPos({ strategy_id: 'ofi-3s', bucket: 'D', symbol: s.symbol, side: o.dir > 0 ? 'LONG' : 'SHORT', entry_px: o.px, margin: (o.filled * o.px) / 2.5, leverage: 2.5, meta: { engine: 'micro' } }); } catch { /* отказ лимитов: позиция не открывается */ }
      } else if (now - o.placed > 3000) { s.stats.cancelled++; s.order = undefined; }
    } else if (kvGet('micro_auto', false) && !pos) { const g = signal(s); if (g) { const side = g > 0 ? 'BUY' : 'SELL', lv = g > 0 ? s.book.bids[0] : s.book.asks[0], q = new QueueOrder(side, lv[0], (sizeFor(.04) * 2.5) / lv[0], lv[1], now); s.order = Object.assign(q, { placed: now, dir: g }); s.stats.placed++; } }
  }
}
const need = (q: URLSearchParams) => { const s = subs.get(sym(q.get('symbol'))); if (!s) throw new HttpError(404, 'Нет подписки на L2: POST /api/micro/l2/subscribe'); if (!s.book.bids.length) throw new HttpError(503, 'Стакан ещё синхронизируется'); return s; };
const P = '/api/micro';
serve('microstructure', 3020, {
  [`POST ${P}/l2/subscribe`]: async ({ body }) => { const s = sym(body.symbol); await price(s); subscribe(s); return { ok: true, symbols: [...subs.keys()] }; },
  [`POST ${P}/l2/unsubscribe`]: ({ body }) => { const s = subs.get(sym(body.symbol)); if (s) { s.closed = true; s.ws?.close(); subs.delete(s.symbol); kvSet('l2_subs', [...subs.keys()]); } return { ok: true }; },
  [`POST ${P}/auto`]: ({ body }) => { kvSet('micro_auto', !!body.on); return { ok: true, on: !!body.on }; },
  [`GET ${P}/ofi`]: ({ q }) => { const s = need(q), w = num(q.get('window'), 300, 10, 900, 'window'); return { source: MODE, symbol: s.symbol, z: z(s), signal: signal(s), series: s.ofi.slice(-w) }; },
  [`GET ${P}/vpin`]: ({ q }) => { const s = need(q); return { source: MODE, symbol: s.symbol, vpin: s.vpin.value, buckets: s.vpin.done }; },
  [`GET ${P}/microprice`]: ({ q }) => { const s = need(q), b = s.book; return { source: MODE, symbol: s.symbol, bid: b.bids[0][0], ask: b.asks[0][0], mid: (b.bids[0][0] + b.asks[0][0]) / 2, microprice: microprice(b), depth_mid: depthMid(b) }; },
  [`GET ${P}/state`]: ({ q }) => { const s = need(q), b = s.book, l = [...s.lat].sort((x, y) => x - y); return { source: MODE, symbol: s.symbol, subs: [...subs.keys()], auto: kvGet('micro_auto', false), z: z(s), vpin: s.vpin.value, signal: signal(s), mid: (b.bids[0][0] + b.asks[0][0]) / 2, microprice: microprice(b), depth_mid: depthMid(b), spread_bps: (b.asks[0][0] / b.bids[0][0] - 1) * 1e4, msg_rate: s.rate, feed_latency_p50: l.length ? l[l.length >> 1] : null, series: s.ofi.slice(-300), bids: b.bids.slice(0, 12), asks: b.asks.slice(0, 12), slippage: [1e3, 1e4, 1e5].map(n => ({ notional: n, ...vwapFill(b, 'BUY', n) })), orders: s.stats, order: s.order ? { side: s.order.side, px: s.order.px, queue: s.order.queue, filled: s.order.filled } : null, positions: positions().filter(p => p.meta.engine === 'micro'), trades: all("SELECT * FROM trades WHERE bucket='D' ORDER BY exit_ts DESC LIMIT 30") }; },
});
for (const s of kvGet<string[]>('l2_subs', ['BTCUSDT'])) subscribe(s);
if (MODE === 'demo') setInterval(() => { for (const s of subs.values()) demoStep(s); }, 250);
every(1000, second);
every(36e5, () => { run('DELETE FROM l2_depth WHERE ts<?', Date.now() - 7 * 864e5); run('DELETE FROM features WHERE ts<?', Date.now() - 30 * 864e5); });
