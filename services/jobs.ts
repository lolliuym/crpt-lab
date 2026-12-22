import { randomUUID } from 'node:crypto';
import { all, get, run } from '../lib/db.ts';
import { HttpError, every, serve } from '../lib/http.ts';
const T: Record<string, string> = { scan: '3016/api/scanner/scan', optimize: '3016/api/scanner/optimize', aggregate: '3016/api/scanner/aggregate', scanner_smm: '3016/api/scanner/smm', impulse: '3016/api/scanner/impulse', smm: '3010/api/binance/smm' };
run("UPDATE jobs SET status='queued' WHERE status='running'"); // восстановление после рестарта
const view = (j: any) => ({ ...j, params: JSON.parse(j.params), result: j.result ? JSON.parse(j.result) : null });
async function next() {
  for (let j; (j = get("SELECT * FROM jobs WHERE status='queued' ORDER BY created_at LIMIT 1")); ) {
    run("UPDATE jobs SET status='running', started_at=?, attempts=attempts+1 WHERE id=?", Date.now(), j.id);
    try { const r = await fetch(`http://127.0.0.1:${T[j.type]}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: j.params, signal: AbortSignal.timeout(28e4) }), b = await r.text(); if (!r.ok) throw Object.assign(new Error(JSON.parse(b).error), { final: r.status < 500 }); run("UPDATE jobs SET status='done', finished_at=?, result=?, error=NULL WHERE id=?", Date.now(), b, j.id); }
    catch (e: any) { const again = !e.final && j.attempts < 2; run('UPDATE jobs SET status=?, finished_at=?, error=? WHERE id=?', again ? 'queued' : 'error', Date.now(), e.message, j.id); if (again) return; }
  }
  run('DELETE FROM jobs WHERE id NOT IN (SELECT id FROM jobs ORDER BY created_at DESC LIMIT 100)');
}
serve('jobs', 3002, {
  'POST /api/jobs': ({ body }) => { if (!Object.hasOwn(T, body.type)) throw new HttpError(400, `type: ${Object.keys(T).join(', ')}`); if (get("SELECT count(*) n FROM jobs WHERE status IN('queued','running')")!.n >= 20) throw new HttpError(429, 'Очередь заполнена'); const id = randomUUID(); run("INSERT INTO jobs(id,type,params,status,created_at) VALUES(?,?,?,'queued',?)", id, body.type, JSON.stringify(body.params ?? {}), Date.now()); return { id }; },
  'GET /api/jobs': () => all('SELECT id,type,params,status,created_at,started_at,finished_at,error FROM jobs ORDER BY created_at DESC LIMIT 50').map(view),
  'GET /api/jobs/get': ({ q }) => { const j = get('SELECT * FROM jobs WHERE id=?', q.get('id') ?? ''); if (!j) throw new HttpError(404, 'Задача не найдена'); return view(j); },
});
every(1000, next);
