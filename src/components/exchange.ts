// Ключи живут в localStorage. Подпись HMAC-SHA256 считается в браузере; секрет не передаётся никуда.
import { api } from './ui';
export type Creds = { env: 'testnet' | 'mainnet' | 'spot'; key: string; secret: string };
const K = 'crpt:exchange'; let offset = 0, offEnv = '';
export const getCreds = (): Creds | null => { try { return JSON.parse(localStorage.getItem(K) ?? 'null'); } catch { return null; } };
export const setCreds = (c: Creds | null) => { offEnv = ''; c ? localStorage.setItem(K, JSON.stringify(c)) : localStorage.removeItem(K); };
export async function signed(path: string, params: Record<string, string | number> = {}, extra: object = {}) {
  const c = getCreds(); if (!c) throw new Error('Сначала подключите ключи');
  if (offEnv !== c.env) { const t = await api(`/api/binance/time?env=${c.env}`); offset = t.serverTime - Date.now(); offEnv = c.env; }
  const q = new URLSearchParams({ ...Object.fromEntries(Object.entries(params).map(([k, v]) => [k, String(v)])), recvWindow: '5000', timestamp: String(Date.now() + offset) }).toString(), e = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', e.encode(c.secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']), sig = [...new Uint8Array(await crypto.subtle.sign('HMAC', key, e.encode(q)))].map(b => b.toString(16).padStart(2, '0')).join('');
  return api(`/api/binance/${path}`, { env: c.env, query: `${q}&signature=${sig}`, ...extra }, { 'x-mbx-apikey': c.key });
}
export const closeLive = (p: { symbol: string; amount: number }) => signed('close-position', { symbol: p.symbol, side: p.amount > 0 ? 'SELL' : 'BUY', type: 'MARKET', quantity: Math.abs(p.amount), reduceOnly: 'true', newOrderRespType: 'RESULT' }, { confirmed: true });
/** Kill-switch: сначала останавливаем новые входы, затем закрываем биржевые позиции подписью из браузера. */
export async function killAll(reason: string) {
  const r = await api('/api/risk/kill', { reason }); if (!getCreds() || getCreds()!.env === 'spot') return `Закрыто paper-позиций: ${r.closed}. Новые входы заблокированы.`;
  let ok = 0; const bad: string[] = []; try { const a = await signed('account'); for (const p of a.positions) try { await closeLive(p); ok++; } catch (e: any) { bad.push(`${p.symbol}: ${e.message}`); } } catch (e: any) { bad.push(e.message); }
  if (bad.length) throw new Error(`Входы заблокированы, но биржа закрыта не полностью. ${bad.join('; ')}. Проверьте позиции на бирже вручную.`); return `Закрыто paper: ${r.closed}, на бирже: ${ok}. Новые входы заблокированы.`;
}
