import http from 'node:http';
export class HttpError extends Error { status: number; constructor(status: number, m: string) { super(m); this.status = status; } }
export type Req = { method: string; path: string; q: URLSearchParams; body: any; headers: http.IncomingHttpHeaders };
export type Routes = Record<string, (r: Req) => any>;
export class Raw { body: string; type: string; constructor(body: string, type = 'text/csv; charset=utf-8') { this.body = body; this.type = type; } }
export async function readBody(req: http.IncomingMessage, max = 25e6) {
  const parts: Buffer[] = []; let n = 0;
  for await (const p of req) { n += p.length; if (n > max) throw new HttpError(413, 'Слишком большой запрос'); parts.push(p); }
  return Buffer.concat(parts);
}
export function serve(name: string, port: number, routes: Routes) {
  const started = Date.now();
  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url ?? '/', 'http://x'); let status = 200, out: any;
    try {
      if (u.pathname === '/health') out = { ok: true, service: name, uptime_s: Math.round((Date.now() - started) / 1000), rss_mb: Math.round(process.memoryUsage().rss / 1048576) };
      else {
        const fn = routes[`${req.method} ${u.pathname}`];
        if (!fn) throw new HttpError(404, `${name}: нет маршрута ${req.method} ${u.pathname}`);
        const raw = req.method === 'POST' ? await readBody(req) : null; let body: any = {};
        if (raw?.length) { const s = raw.toString('utf8'); if ((req.headers['content-type'] ?? '').includes('json')) { try { body = JSON.parse(s); } catch { throw new HttpError(400, 'Некорректный JSON'); } } else body = s; }
        out = await fn({ method: req.method!, path: u.pathname, q: u.searchParams, body: body ?? {}, headers: req.headers });
      }
    } catch (e: any) { status = e instanceof HttpError ? e.status : 500; if (status === 500) console.error(name, e); out = { error: status === 500 ? 'Внутренняя ошибка сервиса' : e.message }; }
    const raw = out instanceof Raw;
    res.writeHead(status, { 'content-type': raw ? out.type : 'application/json; charset=utf-8', ...(raw ? { 'content-disposition': 'attachment; filename="export.csv"' } : {}) });
    res.end(raw ? out.body : JSON.stringify(out ?? null));
  });
  server.on('error', e => { console.error(name, e); process.exit(1); });
  port += +(process.env.PORT_SHIFT || 0); // сдвиг портов для тестов рядом с работающим стендом
  server.listen(port, '127.0.0.1', () => console.log(`${name} :${port}`));
  return server;
}
export const num = (v: any, d: number, lo: number, hi: number, name = 'параметр') => {
  if (v === undefined || v === null || v === '') return d;
  const x = Number(v); if (!Number.isFinite(x) || x < lo || x > hi) throw new HttpError(400, `${name}: ожидается число от ${lo} до ${hi}`); return x;
};
export const sym = (v: any, d = 'BTCUSDT') => { const s = String(v || d).toUpperCase(); if (!/^[A-Z0-9]{3,20}$/.test(s)) throw new HttpError(400, 'Некорректный символ'); return s; };
export const tick = () => new Promise<void>(r => setImmediate(r));
/** Повторяющаяся задача без наложения запусков. */
export function every(ms: number, f: () => any, now = true) { let busy = false; const g = async () => { if (busy) return; busy = true; try { await f(); } catch (e: any) { console.error('tick:', e.message); } finally { busy = false; } }; if (now) setTimeout(g, 300); setInterval(g, ms); }
