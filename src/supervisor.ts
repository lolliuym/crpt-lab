import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
const SERVICES: [string, number][] = [['app-host', 3010], ['jobs', 3002], ['year', 3015], ['scanner', 3016], ['mega', 3017], ['sharpe', 3018], ['carry', 3019], ['micro', 3020], ['options', 3021], ['gateway', +(process.env.GATEWAY_PORT || process.env.PORT || 81)]];
type St = { child?: ChildProcess; fails: number; alerted?: boolean; since: number };
const g = globalThis as unknown as { __sup?: Map<string, St> };
async function alert(text: string) {
  console.warn('[supervisor]', text); const t = process.env.TELEGRAM_BOT_TOKEN, c = process.env.TELEGRAM_CHAT_ID;
  if (t && c) await fetch(`https://api.telegram.org/bot${t}/sendMessage`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ chat_id: c, text: `CRPT Lab: ${text}` }), signal: AbortSignal.timeout(8000) }).catch(() => {});
}
// Для gateway достаточно любого ответа: его /health отдаёт 503, если упал другой сервис.
const alive = async (name: string, port: number) => { try { const r = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(3000) }); return name === 'gateway' || r.ok; } catch { return false; } };
async function check() {
  await Promise.all(SERVICES.map(async ([name, port]) => {
    const s = g.__sup!.get(name)!;
    if (await alive(name, port)) { if (s.alerted) { s.alerted = false; await alert(`${name} снова работает`); } s.fails = 0; return; }
    s.fails++; const running = s.child && s.child.exitCode === null && s.child.signalCode === null;
    if (running && s.fails < 6) return; // процесс жив, но занят расчётом: ждём до 60 с
    if (running) { s.child!.kill('SIGKILL'); await new Promise(r => setTimeout(r, 300)); }
    if (s.child) { s.alerted = true; void alert(`${name} (:${port}) не отвечает, перезапускаю`); }
    s.fails = 0; s.child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', `services/${name}.ts`], { cwd: process.cwd(), stdio: 'inherit', env: process.env });
    s.child.on('error', e => console.error(name, e.message));
  }));
}
export function start() {
  if (g.__sup) return; g.__sup = new Map(SERVICES.map(([n]) => [n, { fails: 0, since: Date.now() }])); let busy = false;
  const tick = async () => { if (busy) return; busy = true; try { await check(); } finally { busy = false; } };
  void tick(); setInterval(tick, 10_000);
  const stop = () => { for (const s of g.__sup!.values()) s.child?.kill('SIGTERM'); }; process.once('exit', stop); for (const s of ['SIGINT', 'SIGTERM'] as const) process.once(s, () => { stop(); process.exit(0); });
}
