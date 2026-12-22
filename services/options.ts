import { MODE, all, run } from '../lib/db.ts';
import { HttpError, every, num, serve } from '../lib/http.ts';
import { optionChain } from '../lib/market.ts';
import type { Opt } from '../lib/market.ts';
import { greeks, gex, surface } from '../lib/options.ts';
import { closePos, equity, markPos, openPos, positions } from '../lib/paper.ts';
const cache = new Map<string, { ts: number; p: ReturnType<typeof optionChain> }>();
const chain = (u: string) => { let c = cache.get(u); if (!c || Date.now() - c.ts > 3e4) { c = { ts: Date.now(), p: optionChain(u) }; c.p.catch(() => cache.delete(u)); cache.set(u, c); } return c.p; };
const und = (v: any) => { const u = String(v || 'BTC').toUpperCase(); if (!['BTC', 'ETH'].includes(u)) throw new HttpError(400, 'underlying: BTC или ETH'); return u; };
const mine = () => positions().filter(p => p.meta.engine === 'options');
async function idea(u: string) {
  const c = await chain(u), s = surface(c.options).filter(x => x.dte >= 7 && x.dte <= 14 && x.skew25 !== null)[0]; if (!s) return null; const k = s.skew25!, kind = k > .05 ? 'put_credit' : k < -.05 ? 'call_debit' : null;
  const near = (t: 'C' | 'P', d: number) => c.options.filter(o => o.expiry === s.expiry && o.type === t).reduce((a, b) => (Math.abs(greeks(b).delta - d) < Math.abs(greeks(a).delta - d) ? b : a));
  const legs: { o: Opt; q: number }[] = kind === 'put_credit' ? [{ o: near('P', -.25), q: -1 }, { o: near('P', -.1), q: 1 }] : kind === 'call_debit' ? [{ o: near('C', .45), q: 1 }, { o: near('C', .2), q: -1 }] : [];
  if (legs.length && legs[0].o.strike === legs[1].o.strike) return { expiry: s.expiry, skew: k, kind: null, legs: [] };
  const value = legs.reduce((a, l) => a + l.q * greeks(l.o).price, 0), width = legs.length ? Math.abs(legs[0].o.strike - legs[1].o.strike) : 0;
  return { expiry: s.expiry, dte: s.dte, skew: k, kind, spot: c.spot, value, max_loss: kind === 'put_credit' ? width + value : value, legs: legs.map(l => ({ name: l.o.name, q: l.q, strike: l.o.strike, type: l.o.type, iv: l.o.iv, ...greeks(l.o) })) };
}
async function step() {
  for (const u of ['BTC', 'ETH']) { const c = await chain(u), s = surface(c.options).find(x => x.dte >= 7); if (s?.atm_iv) run('INSERT OR REPLACE INTO features VALUES(?,?,?,?)', `${u}USDT`, 'atm_iv', Date.now(), s.atm_iv); }
  for (const p of mine()) {
    const c = await chain(p.meta.u), x = p.meta; let v = 0, d = 0, miss = false; for (const l of x.legs) { const o = c.options.find(o => o.name === l.name); if (!o) { miss = true; break; } const g = greeks(o); v += l.q * g.price; d += l.q * g.delta; }
    if (Date.now() > x.expiry) { v = x.legs.reduce((s: number, l: any) => s + l.q * Math.max(0, l.type === 'C' ? c.spot - l.strike : l.strike - c.spot), 0); d = 0; } else if (miss) continue;
    x.hedge_pnl = (x.hedge_pnl ?? 0) + (x.hedge ?? 0) * (c.spot - (x.hedge_px ?? c.spot)); x.hedge_px = c.spot; x.delta = d * x.contracts;
    if (Math.abs(d) > .3) { const h = -d * x.contracts; x.hedge_pnl -= Math.abs(h - (x.hedge ?? 0)) * c.spot * 5e-4; x.hedge = h; }
    markPos(p, c.spot, (v - x.value0) * x.contracts + x.hedge_pnl - x.fees, x); if (Date.now() > x.expiry) closePos(p.id, 'EXPIRY');
  }
}
const P = '/api/options';
serve('options-engine', 3021, {
  [`GET ${P}/iv`]: async ({ q }) => { const u = und(q.get('underlying')), c = await chain(u), s = surface(c.options); return { source: MODE, underlying: u, spot: c.spot, put_call: s.reduce((a, x) => a + x.oi * ((x.put_call ?? 0) / (1 + (x.put_call ?? 0))), 0) / s.reduce((a, x) => a + x.oi / (1 + (x.put_call ?? 0)), 0), expiries: s, idea: await idea(u) }; },
  [`GET ${P}/skew`]: async ({ q }) => { const s = surface((await chain(und(q.get('underlying')))).options), e = Number(q.get('expiry')); return { source: MODE, rows: s.filter(x => !e || x.expiry === e).map(({ smile, ...x }) => x) }; },
  [`GET ${P}/gex`]: async ({ q }) => { const u = und(q.get('underlying')); return { source: MODE, underlying: u, ...gex((await chain(u)).options) }; },
  [`GET ${P}/positions`]: () => ({ open: mine(), closed: all("SELECT * FROM trades WHERE bucket='E' ORDER BY exit_ts DESC LIMIT 50") }),
  [`POST ${P}/trade`]: async ({ body }) => { const u = und(body.underlying), i: any = await idea(u); if (!i?.kind) throw new HttpError(409, 'Сигнала нет: |skew| ≤ 5% на горизонте 7–14 DTE'); if (!(i.max_loss > 0)) throw new HttpError(409, 'Спред не имеет ограниченного риска по текущим ценам'); const risk = equity() * num(body.risk, .02, .001, .02, 'risk'), n = risk / i.max_loss, id = openPos({ strategy_id: i.kind, bucket: 'E', symbol: `${u}-OPT`, side: 'SPREAD', entry_px: i.spot, margin: risk, leverage: 1, meta: { engine: 'options', u, expiry: i.expiry, legs: i.legs.map((l: any) => ({ name: l.name, q: l.q, strike: l.strike, type: l.type })), value0: i.value, contracts: n, fees: n * i.spot * 6e-4 } }); setTimeout(step, 10); return { ok: true, id, contracts: n, max_loss: risk, kind: i.kind }; },
  [`POST ${P}/close`]: ({ body }) => { const p = mine().find(x => x.id === Number(body.id)); if (!p) throw new HttpError(404, 'Позиция не найдена'); return closePos(p.id, 'MANUAL'); },
});
every(6e4, step);
