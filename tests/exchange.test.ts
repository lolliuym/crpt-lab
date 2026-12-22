// Сквозная проверка реального режима на фиктивной бирже: формат ответов — по документации Binance.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createHmac } from 'node:crypto';
import { spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const SECRET = 's'.repeat(64), KEY = 'k'.repeat(64), seen: any[] = []; let down = false;
const ex = http.createServer(async (q, r) => {
  const u = new URL(q.url!, 'http://x'); let body = ''; for await (const c of q) body += c; const out = (o: any, c = 200) => { r.writeHead(c, { 'content-type': 'application/json' }); r.end(JSON.stringify(o)); };
  if (down) return out({}, 503); const raw = q.method === 'POST' ? body : u.search.slice(1);
  if (raw.includes('signature=')) { const [s, g] = raw.split('&signature='); if (createHmac('sha256', SECRET).update(s).digest('hex') !== g || q.headers['x-mbx-apikey'] !== KEY) return out({ code: -1022, msg: 'bad signature' }, 400); seen.push([q.method, u.pathname, s]); }
  if (u.pathname === '/api/v3/klines') { const a = +u.searchParams.get('startTime')!, z = +u.searchParams.get('endTime')!, rows = []; for (let t = Math.ceil(a / 36e5) * 36e5; t <= z; t += 36e5) rows.push([t, '100', '101', '99', '100.5', '10', t + 36e5 - 1, '1000', 5, '1', '1', '0']); return out(rows); }
  if (u.pathname === '/fapi/v2/account') return out({ totalMarginBalance: '10000', availableBalance: '9000', totalUnrealizedProfit: '0', positions: [{ symbol: 'BTCUSDT', positionAmt: '0', leverage: '20', entryPrice: '0', unrealizedProfit: '0' }] });
  if (u.pathname === '/fapi/v1/depth') return out({ bids: [['99999', '50']], asks: [['100000', '50']] }); if (u.pathname === '/fapi/v1/leverage') return out({ symbol: 'BTCUSDT', leverage: 2 }); if (u.pathname === '/fapi/v1/order') return out({ orderId: 7, status: 'FILLED', avgPrice: '100010', executedQty: '0.01' }); out({ msg: 'nope' }, 404);
});
test('подписанный ордер проходит, лимиты и подпись проверяются, при падении биржи нет синтетики', async () => {
  await new Promise<void>(k => ex.listen(0, '127.0.0.1', k)); const X = `http://127.0.0.1:${(ex.address() as any).port}`;
  const p = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'services/app-host.ts'], { env: { ...process.env, DATA_MODE: 'real', PORT_SHIFT: '20000', DATA_DIR: mkdtempSync(join(tmpdir(), 'crpt-')), BINANCE_SPOT_URLS: X, BINANCE_FUTURES_URL: X, BINANCE_TESTNET_URL: X, OKX_URL: X, ALLOW_MAINNET: '' }, stdio: 'inherit' });
  const A = 'http://127.0.0.1:23010/api/binance', post = async (path: string, params: string, extra = {}, secret = SECRET) => { const q = `${params}${params ? '&' : ''}timestamp=1&recvWindow=5000`, query = `${q}&signature=${createHmac('sha256', secret).update(q).digest('hex')}`; const r = await fetch(`${A}/${path}`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-mbx-apikey': KEY }, body: JSON.stringify({ env: 'testnet', query, ...extra }) }); return [r.status, await r.json()] as [number, any]; };
  try {
    for (let i = 0; i < 40; i++) { try { await fetch('http://127.0.0.1:23010/health'); break; } catch { await new Promise(r => setTimeout(r, 100)); } }
    const k = await (await fetch(`${A}/klines?symbol=BTCUSDT&interval=1h&limit=50`)).json(); assert.equal(k.source, 'real'); assert.equal(k.rows.length, 50); assert.equal(k.rows[0][4], 100.5);
    const o = 'symbol=BTCUSDT&side=BUY&type=MARKET&quantity='; assert.equal((await post('place-order', `${o}0.01`))[0], 409); assert.equal((await post('account', '', {}, 'x'))[0], 422); assert.equal((await post('account', ''))[1].equity, 10000);
    assert.match((await post('place-order', `${o}0.01`))[1].error, /Плечо выше/); assert.equal((await post('leverage', 'symbol=BTCUSDT&leverage=20'))[0], 409); assert.equal((await post('leverage', 'symbol=BTCUSDT&leverage=2'))[1].leverage, 2); assert.match((await post('place-order', `${o}0.05`))[1].error, /Маржа/);
    const [c, r] = await post('place-order', `${o}0.01`); assert.equal(c, 200); assert.equal(r.avg_price, 100010); assert.ok(seen.some(s => s[0] === 'POST' && s[1] === '/fapi/v1/order')); const rec = await (await fetch('http://127.0.0.1:23010/api/live/reconciliation')).json(); assert.ok(Math.abs(rec.fills[0].slippage_delta - 1) < .01); assert.equal((await post('account', '', { env: 'mainnet' }))[0], 403);
    await fetch('http://127.0.0.1:23010/api/risk/kill', { method: 'POST' }); assert.match((await post('place-order', `${o}0.01`))[1].error, /остановлена/); assert.equal((await post('close-position', `${o}0.01`))[0], 400); assert.equal((await post('close-position', 'symbol=BTCUSDT&side=SELL&type=MARKET&quantity=0.01&reduceOnly=true'))[0], 200);
    down = true; const d = await fetch(`${A}/price?symbol=BTCUSDT`); assert.ok(d.status >= 500);
  } finally { p.kill(); ex.close(); ex.closeAllConnections(); }
});
