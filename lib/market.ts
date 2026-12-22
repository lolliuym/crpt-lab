// Рыночные данные. real: публичные API бирж, при недоступности — ошибка. demo: детерминированная синтетика.
// Автоматической подмены реальных данных синтетикой нет намеренно.
import { MODE, all, get, run, tx } from './db.ts';
import { HttpError, tick } from './http.ts';
import type { Bars } from './strategies.ts';
const list = (k: string, d: string) => (process.env[k] ?? d).split(',');
const SPOT = list('BINANCE_SPOT_URLS', 'https://data-api.binance.vision,https://api.binance.com');
const FUT = list('BINANCE_FUTURES_URL', 'https://fapi.binance.com')[0], OKX = list('OKX_URL', 'https://www.okx.com')[0];
const BYBIT = list('BYBIT_URL', 'https://api.bybit.com')[0], DERIBIT = list('DERIBIT_URL', 'https://www.deribit.com')[0];
export const TF: Record<string, number> = { '1m': 6e4, '5m': 3e5, '15m': 9e5, '1h': 36e5, '4h': 144e5, '1d': 864e5 };
export const CORE = ['BTCUSDT', 'ETHUSDT', 'SOLUSDT', 'XRPUSDT', 'ZECUSDT'];

export async function getJson(url: string, ms = 8000): Promise<any> {
  let r: Response;
  try { r = await fetch(url, { signal: AbortSignal.timeout(ms) }); } catch { throw new HttpError(503, `Биржа недоступна: ${new URL(url).host}`); }
  if (!r.ok) throw new HttpError(r.status === 400 ? 400 : 502, `${new URL(url).host} ответил ${r.status}`);
  return r.json();
}
async function spot(path: string) { let err: any; for (const h of SPOT) { try { return await getJson(h + path); } catch (e: any) { err = e; if (e.status === 400) throw e; } } throw err; }

// ---------- синтетика ----------
const BASE: Record<string, number> = { BTCUSDT: 90000, ETHUSDT: 3100, SOLUSDT: 140, XRPUSDT: 2.1, ZECUSDT: 380, BNBUSDT: 860, DOGEUSDT: .15, ADAUSDT: .42, LINKUSDT: 13, AVAXUSDT: 14, SUIUSDT: 1.5, LTCUSDT: 82, TRXUSDT: .28, DOTUSDT: 2.1, NEARUSDT: 1.6, AAVEUSDT: 190, UNIUSDT: 5.6, ATOMUSDT: 2.2, FILUSDT: 1.4, ARBUSDT: .21 };
const h32 = (s: string) => { let h = 2166136261; for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619); h ^= h >>> 16; h = Math.imul(h, 0x85ebca6b); h ^= h >>> 13; h = Math.imul(h, 0xc2b2ae35); return (h ^ (h >>> 16)) >>> 0; };
export const u01 = (s: string) => h32(s) / 4294967296;
function rng(seed: number) { let a = seed; return () => { a = (a + 0x6d2b79f5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }
const wave = (k: string, x: number) => { const i = Math.floor(x), f = x - i, s = f * f * (3 - 2 * f); return (u01(`${k}|${i}`) * (1 - s) + u01(`${k}|${i + 1}`) * s) * 2 - 1; };
// Дневной уровень — случайное блуждание с очень слабым возвратом (полураспад ~140 дней): у демо-рынка нет встроенного преимущества.
const EPOCH = 19000, walks = new Map<string, number[]>();
function level(k: string, d: number) { let w = walks.get(k); if (!w) walks.set(k, (w = [0])); for (let i = w.length; i <= d - EPOCH; i++) { const z = [0, 1, 2, 3].reduce((s, j) => s + u01(`${k}|${j}|${i}`), -2) * 1.73; w[i] = w[i - 1] * .995 + z; } return w[Math.max(0, d - EPOCH)]; }
const bnd = (s: string, d: number) => (BASE[s] ?? 1 + 20 * u01(s)) * Math.exp(.012 * level('MKT', d) + (s === 'BTCUSDT' ? .012 : .022) * level(s, d));
const incr = (k: string, d: number) => { const r = rng(h32(`${k}#${d}`)), z = new Float64Array(1440); for (let i = 0; i < 1440; i++) { const x = r() + r() + r() + r() - 2; z[i] = x * 1.73 * (r() < .01 ? 3 : 1); } return z; };
const mk = (n: number): Bars => ({ t: new Float64Array(n), o: new Float64Array(n), h: new Float64Array(n), l: new Float64Array(n), c: new Float64Array(n), v: new Float64Array(n) });
const days = new Map<string, Bars>();
function demoDay(s: string, d: number): Bars {
  const key = s + d; let b = days.get(key); if (b) return b;
  b = mk(1440); const a = bnd(s, d), z = Math.log(bnd(s, d + 1) / a), m = incr('MKT', d), q = incr(s, d), r = rng(h32(`${s}v${d}`));
  const sg = (s === 'BTCUSDT' ? .00037 : .00055) * (.7 + u01(`vol${d}`) * .8), w = new Float64Array(1441);
  for (let i = 0; i < 1440; i++) w[i + 1] = w[i] + sg * (1 + .5 * Math.sin((i / 1440) * 6.283 - 2)) * (.6 * m[i] + .8 * q[i]);
  let prev = a;
  for (let i = 0; i < 1440; i++) {
    const f = (i + 1) / 1440, c = a * Math.exp(w[i + 1] + f * (z - w[1440])), up = prev * sg * r() * .7, dn = prev * sg * r() * .7;
    b.t[i] = d * 864e5 + i * 6e4; b.o[i] = prev; b.c[i] = c; b.h[i] = Math.max(prev, c) + up; b.l[i] = Math.min(prev, c) - dn;
    b.v[i] = (2e8 / 1440 / a) * (.4 + r() * 1.2) * (1 + Math.abs(c / prev - 1) / sg); prev = c;
  }
  if (days.size > 700) days.delete(days.keys().next().value!);
  days.set(key, b); return b;
}
async function demoBars(s: string, tf: number, from: number, to: number): Promise<Bars> {
  const n = Math.max(0, Math.floor((to - from) / tf)), out = mk(n), k = tf / 6e4;
  for (let i = 0; i < n; i++) {
    const t = from + i * tf; out.t[i] = t; out.h[i] = -Infinity; out.l[i] = Infinity;
    for (let j = 0; j < k; j++) {
      const x = t + j * 6e4, d = Math.floor(x / 864e5), b = demoDay(s, d), m = (x - d * 864e5) / 6e4;
      if (!j) out.o[i] = b.o[m];
      if (b.h[m] > out.h[i]) out.h[i] = b.h[m]; if (b.l[m] < out.l[i]) out.l[i] = b.l[m]; out.c[i] = b.c[m]; out.v[i] += b.v[m];
    }
    if (i % 5000 === 4999) await tick();
  }
  return out;
}
export function demoPrice(s: string, now = Date.now()) { const d = Math.floor(now / 864e5), x = (now - d * 864e5) / 6e4, m = Math.floor(x), b = demoDay(s, d); return b.o[m] + (b.c[m] - b.o[m]) * (x - m); }

// ---------- свечи ----------
type Row = [number, number, number, number, number, number];
async function fetchPage(s: string, tf: string, from: number, to: number): Promise<Row[]> {
  try { return (await spot(`/api/v3/klines?symbol=${s}&interval=${tf}&startTime=${from}&endTime=${to - 1}&limit=1000`)).map((k: any[]) => k.slice(0, 6).map(Number)); }
  catch (e: any) {
    if (e.status === 400) throw new HttpError(404, `${s}: пара не найдена на Binance`);
    const bar = ({ '1m': '1m', '5m': '5m', '15m': '15m', '1h': '1H', '4h': '4H', '1d': '1Dutc' } as any)[tf], out: Row[] = []; let before = to;
    while (before > from) {
      const j = await getJson(`${OKX}/api/v5/market/history-candles?instId=${s.replace(/USDT$/, '-USDT')}&bar=${bar}&after=${before}&limit=100`);
      const rows: Row[] = (j.data ?? []).map((k: string[]) => k.slice(0, 6).map(Number)); if (!rows.length) break;
      out.push(...rows.filter(r => r[0] >= from)); before = rows[rows.length - 1][0];
    }
    return out.reverse();
  }
}
/** Только закрытые свечи [from, to). onProgress — доля загрузки. */
export async function range(s: string, tf: string, from: number, to: number, onProgress?: (p: number) => void): Promise<Bars> {
  const ms = TF[tf]; if (!ms) throw new HttpError(400, 'Неизвестный таймфрейм');
  from = Math.ceil(from / ms) * ms; to = Math.min(Math.floor(to / ms) * ms, Math.floor(Date.now() / ms) * ms);
  if (MODE === 'demo' && !get('SELECT 1 FROM candles WHERE symbol=? AND tf=? LIMIT 1', s, tf)) return demoBars(s, ms, from, to);
  const step = 1000 * ms;
  for (let a = Math.floor(from / step) * step; a < to && MODE === 'real' && !s.startsWith('CSV'); a += step) {
    const x = Math.max(a, from), y = Math.min(a + step, to), have = get<{ n: number }>('SELECT count(*) n FROM candles WHERE symbol=? AND tf=? AND t>=? AND t<?', s, tf, x, y)!.n;
    if (have < (y - x) / ms) {
      const rows = await fetchPage(s, tf, x, y);
      tx(() => { for (const r of rows) run('INSERT OR REPLACE INTO candles VALUES(?,?,?,?,?,?,?,?)', s, tf, ...r); });
    }
    onProgress?.((y - from) / (to - from));
  }
  const rows = all('SELECT t,o,h,l,c,v FROM candles WHERE symbol=? AND tf=? AND t>=? AND t<? ORDER BY t', s, tf, from, to), b = mk(rows.length);
  rows.forEach((r, i) => { b.t[i] = r.t; b.o[i] = r.o; b.h[i] = r.h; b.l[i] = r.l; b.c[i] = r.c; b.v[i] = r.v; });
  return b;
}
export const last = (s: string, tf: string, n: number) => range(s, tf, Date.now() - (n + 1) * TF[tf], Date.now());

export type Ticker = { symbol: string; price: number; change: number; volume: number };
export async function tickers(): Promise<Ticker[]> {
  if (MODE === 'demo') return Object.keys(BASE).map(symbol => { const p = demoPrice(symbol), q = demoPrice(symbol, Date.now() - 864e5); return { symbol, price: p, change: (p / q - 1) * 100, volume: 2e8 * (.3 + u01(symbol) * 5) }; }).sort((a, b) => b.volume - a.volume);
  let j: any[];
  try { j = await spot('/api/v3/ticker/24hr'); }
  catch { const r = await getJson(`${OKX}/api/v5/market/tickers?instType=SPOT`); j = r.data.map((x: any) => ({ symbol: x.instId.replace('-', ''), lastPrice: x.last, priceChangePercent: (x.last / x.open24h - 1) * 100, quoteVolume: x.volCcy24h })); }
  return j.filter(x => x.symbol.endsWith('USDT') && !/(UP|DOWN|BULL|BEAR)USDT$/.test(x.symbol) && !/^(USDC|FDUSD|TUSD|USDP|DAI|EUR|USD1|USDE)USDT$/.test(x.symbol) && +x.quoteVolume > 0)
    .map(x => ({ symbol: x.symbol, price: +x.lastPrice, change: +x.priceChangePercent, volume: +x.quoteVolume })).sort((a, b) => b.volume - a.volume).slice(0, 500);
}
export async function price(s: string): Promise<number> { return MODE === 'demo' ? demoPrice(s) : +(await spot(`/api/v3/ticker/price?symbol=${s}`)).price; }

// ---------- funding / basis ----------
export type Funding = { ts: number; rate: number; mark: number };
const EIGHT = 288e5;
const demoRate = (s: string, k: number) => 1e-4 + 1.6e-4 * wave(`f${s}`, k / 9) + 4e-5 * (u01(`fr${s}${k}`) - .5);
export async function fundingHistory(s: string, from: number, to = Date.now()): Promise<Funding[]> {
  if (MODE === 'demo') { const r: Funding[] = []; for (let k = Math.ceil(from / EIGHT); k * EIGHT <= to; k++) r.push({ ts: k * EIGHT, rate: demoRate(s, k), mark: demoPrice(s, k * EIGHT) }); return r; }
  const st = get<{ a: number; b: number }>('SELECT min(ts) a, max(ts) b FROM funding WHERE symbol=?', s);
  let cur = st?.a && st.a <= from + EIGHT ? st.b + 1 : from;
  while (cur < to) {
    const j: any[] = await getJson(`${FUT}/fapi/v1/fundingRate?symbol=${s}&startTime=${Math.floor(cur)}&endTime=${Math.floor(to)}&limit=1000`);
    tx(() => { for (const x of j) run('INSERT OR REPLACE INTO funding VALUES(?,?,?,?)', s, +x.fundingTime, +x.fundingRate, +x.markPrice || 0); });
    if (j.length < 1000) break; cur = +j[j.length - 1].fundingTime + 1;
  }
  return all('SELECT ts, rate, mark_price mark FROM funding WHERE symbol=? AND ts>=? AND ts<=? ORDER BY ts', s, from, to);
}
export const fundingCum = (b: Bars, f: Funding[]) => { const r = new Float64Array(b.t.length); let s = 0, k = 0; for (let i = 0; i < r.length; i++) { while (k < f.length && f[k].ts <= b.t[i]) { if (i) s += f[k].rate; k++; } r[i] = s; } return r; };
export type Perp = { symbol: string; mark: number; index: number; funding: number; next: number; bybit: number | null; oi_usd: number };
export async function perps(symbols: string[]): Promise<Perp[]> {
  if (MODE === 'demo') return symbols.map(s => { const p = demoPrice(s), k = Date.now() / 6e5; return { symbol: s, index: p, mark: p * (1 + 5e-4 * wave(`b${s}`, k)), funding: demoRate(s, Math.ceil(Date.now() / EIGHT)), next: Math.ceil(Date.now() / EIGHT) * EIGHT, bybit: p * (1 + 7e-4 * wave(`y${s}`, k)), oi_usd: 1e9 * u01(`oi${s}`) }; });
  const [p, y] = await Promise.all([getJson(`${FUT}/fapi/v1/premiumIndex`), getJson(`${BYBIT}/v5/market/tickers?category=linear`).catch(() => null)]);
  const m = new Map<string, any>((y?.result?.list ?? []).map((x: any) => [x.symbol, x]));
  return p.filter((x: any) => symbols.includes(x.symbol)).map((x: any) => ({ symbol: x.symbol, mark: +x.markPrice, index: +x.indexPrice, funding: +x.lastFundingRate, next: +x.nextFundingTime, bybit: m.get(x.symbol) ? +m.get(x.symbol).markPrice : null, oi_usd: +(m.get(x.symbol)?.openInterestValue ?? 0) }));
}
/** Отклонение треугольника USDT→BTC→ETH→USDT по лучшим ценам, до комиссий. */
export async function triangle() {
  if (MODE === 'demo') { const e = 6e-4 * wave('tri', Date.now() / 3e5); return { path: 'USDT→BTC→ETH→USDT', edge: e, reverse: -e - 1e-4 }; }
  const j: any[] = await spot(`/api/v3/ticker/bookTicker?symbols=${encodeURIComponent('["BTCUSDT","ETHBTC","ETHUSDT"]')}`), g = (s: string) => j.find(x => x.symbol === s);
  return { path: 'USDT→BTC→ETH→USDT', edge: g('ETHUSDT').bidPrice / (g('BTCUSDT').askPrice * g('ETHBTC').askPrice) - 1, reverse: (g('BTCUSDT').bidPrice * g('ETHBTC').bidPrice) / g('ETHUSDT').askPrice - 1 };
}
export async function depth(s: string, limit = 100): Promise<{ bids: number[][]; asks: number[][]; lastUpdateId: number }> {
  if (MODE === 'demo') { const p = demoPrice(s), tk = p * 1e-5, r = Math.random; const lv = (g: number) => Array.from({ length: limit }, (_, i) => [p + g * tk * (i + .5), (15000 / p) * (.3 + r() * 1.4) * (1 + i / 20)]); return { bids: lv(-1), asks: lv(1), lastUpdateId: 0 }; }
  const j = await spot(`/api/v3/depth?symbol=${s}&limit=${limit}`), f = (a: string[][]) => a.map(x => x.map(Number)); return { bids: f(j.bids), asks: f(j.asks), lastUpdateId: j.lastUpdateId };
}
// ---------- опционы ----------
export type Opt = { name: string; expiry: number; strike: number; type: 'C' | 'P'; iv: number; oi: number; vol: number; mark: number; fwd: number };
const MON = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];
export async function optionChain(u: string): Promise<{ spot: number; options: Opt[] }> {
  const now = Date.now();
  if (MODE === 'demo') {
    const S = demoPrice(`${u}USDT`), st = u === 'BTC' ? 2000 : 100, options: Opt[] = [], sk = .16 * wave(`sk${u}`, now / 864e5 / 4);
    for (const d of [2, 9, 16, 30, 58, 93]) {
      const ex = Math.floor(now / 864e5 + d) * 864e5 + 288e5, T = (ex - now) / 31536e6;
      for (let k = Math.ceil((S * .7) / st) * st; k <= S * 1.35; k += st) for (const type of ['C', 'P'] as const) {
        const m = Math.log(k / S), iv = .52 + .02 * Math.sqrt(T) - sk * Math.max(-1, Math.min(1, m / Math.sqrt(T) / 1.2)) + .25 * m * m, dt = new Date(ex);
        options.push({ name: `${u}-${dt.getUTCDate()}${MON[dt.getUTCMonth()]}${String(dt.getUTCFullYear()).slice(2)}-${k}-${type}`, expiry: ex, strike: k, type, iv, oi: Math.round(3000 * u01(`${ex}${k}${type}`) * Math.exp(-8 * m * m) * (k % (st * 5) ? .3 : 1)), vol: Math.round(200 * u01(`v${ex}${k}${type}`)), mark: 0, fwd: S });
      }
    }
    return { spot: S, options };
  }
  const j = await getJson(`${DERIBIT}/api/v2/public/get_book_summary_by_currency?currency=${u}&kind=option`), options: Opt[] = [];
  for (const x of j.result) {
    const m = /^[A-Z]+-(\d+)([A-Z]{3})(\d\d)-(\d+)-([CP])$/.exec(x.instrument_name); if (!m || !x.mark_iv) continue;
    options.push({ name: x.instrument_name, expiry: Date.UTC(2000 + +m[3], MON.indexOf(m[2]), +m[1], 8), strike: +m[4], type: m[5] as 'C' | 'P', iv: x.mark_iv / 100, oi: x.open_interest, vol: x.volume ?? 0, mark: x.mark_price * x.underlying_price, fwd: x.underlying_price });
  }
  const near = options.reduce((a, b) => (a && a.expiry <= b.expiry ? a : b), null as Opt | null);
  if (!near) throw new HttpError(502, 'Deribit вернул пустую цепочку'); return { spot: near.fwd, options };
}
