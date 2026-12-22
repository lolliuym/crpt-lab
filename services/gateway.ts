// Единственная публичная точка входа: маршрутизация, лимит запросов, доступ, /health.
import http from 'node:http';
import { createHash, timingSafeEqual } from 'node:crypto';
const PORT = +(process.env.GATEWAY_PORT || process.env.PORT || 81), TOKEN = process.env.ADMIN_TOKEN ?? '', RATE = +(process.env.RATE_LIMIT || 100);
const NAMES: Record<number, string> = { 3010: 'app-host', 3002: 'jobs', 3015: 'year-data', 3016: 'multi-scanner', 3017: 'mega-engine', 3018: 'sharpe-mega', 3019: 'carry-engine', 3020: 'microstructure', 3021: 'options-engine' };
const PREFIX: [string, number][] = [['/api/scanner/mega/', 3017], ['/api/scanner/sharpe/', 3018], ['/api/scanner/', 3016], ['/api/carry/', 3019], ['/api/micro/', 3020], ['/api/options/', 3021], ['/api/year/', 3015], ['/api/jobs', 3002], ['/api/', 3010]];
const hits = new Map<string, { t: number; n: number }>(); setInterval(() => hits.clear(), 6e5).unref();
const ipOf = (r: http.IncomingMessage) => (process.env.TRUST_PROXY === '1' && String(r.headers['x-forwarded-for'] ?? '').split(',').pop()!.trim()) || r.socket.remoteAddress || '?';
const same = (a: string, b: string) => { const h = (s: string) => createHash('sha256').update(s).digest(); return timingSafeEqual(h(a), h(b)); };
const probe = async (p: number) => { try { const r = await fetch(`http://127.0.0.1:${p}/health`, { signal: AbortSignal.timeout(2500) }); return r.ok ? await r.json() : null; } catch { return null; } };
let hc: { t: number; p: Promise<any> } | null = null;
const health = () => { if (!hc || Date.now() - hc.t > 5000) hc = { t: Date.now(), p: Promise.all(Object.keys(NAMES).map(async p => { const h: any = await probe(+p); return { port: +p, name: NAMES[+p], ok: !!h, uptime_s: h?.uptime_s ?? null, rss_mb: h?.rss_mb ?? null }; })).then(s => ({ ok: s.every(x => x.ok), mode: process.env.DATA_MODE === 'demo' ? 'demo' : 'real', auth: !!TOKEN, mainnet: process.env.ALLOW_MAINNET === '1', services: s })) }; return hc.p; };
const json = (res: http.ServerResponse, code: number, o: any) => { res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }); res.end(JSON.stringify(o)); };
http.createServer(async (req, res) => {
  const u = new URL(req.url ?? '/', 'http://x'); res.setHeader('x-content-type-options', 'nosniff'); res.setHeader('referrer-policy', 'same-origin');
  if (process.env.TRUST_PROXY === '1') res.setHeader('strict-transport-security', 'max-age=31536000');
  if (u.pathname === '/health') { const h = await health(); return json(res, h.ok ? 200 : 503, h); }
  let port = 3000;
  if (u.pathname.startsWith('/api/')) {
    const ip = ipOf(req), now = Date.now(), h = hits.get(ip); if (!h || now - h.t > 6e4) hits.set(ip, { t: now, n: 1 }); else if (++h.n > RATE) { res.setHeader('retry-after', String(Math.ceil((6e4 - now + h.t) / 1000))); return json(res, 429, { error: `Лимит ${RATE} запросов в минуту` }); }
    const x = u.searchParams.get('XTransformPort'); if (x && !Object.hasOwn(NAMES, x)) return json(res, 400, { error: 'XTransformPort: неизвестный порт' });
    port = x ? +x : PREFIX.find(([p]) => u.pathname.startsWith(p))![1];
    const mutates = req.method !== 'GET' || /\/(start|cancel)$/.test(u.pathname), o = req.headers.origin;
    if (mutates) { if (o && new URL(o).host !== (req.headers['x-forwarded-host'] ?? req.headers.host)) return json(res, 403, { error: 'Запрос с чужого сайта отклонён' }); if (!TOKEN && process.env.DATA_MODE !== 'demo') return json(res, 403, { error: 'Управление закрыто: на сервере не задан ADMIN_TOKEN' }); if (TOKEN && !same(String(req.headers['x-admin-token'] ?? ''), TOKEN)) return json(res, 401, { error: 'Нужен токен доступа. Введите его в меню «Доступ».' }); }
  }
  const headers = { ...req.headers }; delete headers['x-admin-token'];
  const p = http.request({ host: '127.0.0.1', port, path: req.url, method: req.method, headers, timeout: 3e5 }, r => { res.writeHead(r.statusCode ?? 502, r.headers); r.pipe(res); });
  p.on('timeout', () => p.destroy(new Error('timeout'))); p.on('error', () => { if (res.headersSent) res.destroy(); else json(res, 502, { error: `${NAMES[port] ?? 'Интерфейс'} перезапускается, повторите через несколько секунд` }); });
  res.on('close', () => { if (!res.writableEnded) p.destroy(); }); req.pipe(p);
}).listen(PORT, '0.0.0.0', () => { console.log(`gateway :${PORT}`); if (!TOKEN) console.warn(process.env.DATA_MODE === 'demo' ? 'ADMIN_TOKEN не задан: демо-стендом может управлять любой посетитель' : 'ADMIN_TOKEN не задан: доступен только просмотр'); });
// Dead-man switch: внешний монитор получает пинг, только пока живы все сервисы. Молчание → Telegram-алерт на его стороне.
if (process.env.HEALTHCHECK_URL) setInterval(async () => { if ((await health()).ok) fetch(process.env.HEALTHCHECK_URL!, { signal: AbortSignal.timeout(1e4) }).catch(() => {}); }, 3e5);
