'use client';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
export const TOKEN_KEY = 'crpt:admin';
export async function api<T = any>(path: string, body?: unknown, headers: Record<string, string> = {}): Promise<T> {
  const raw = typeof body === 'string'; let r: Response;
  try { r = await fetch(path, body === undefined ? { headers: { 'x-admin-token': localStorage.getItem(TOKEN_KEY) ?? '' } } : { method: 'POST', headers: { 'content-type': raw ? 'text/csv' : 'application/json', 'x-admin-token': localStorage.getItem(TOKEN_KEY) ?? '', ...headers }, body: raw ? (body as string) : JSON.stringify(body) }); } catch { throw new Error('Нет связи с сервером'); }
  const j = await r.json().catch(() => null); if (!r.ok) throw new Error(j?.error ?? `Ошибка ${r.status}`); return j;
}
export function usePoll<T = any>(path: string | null, ms: number) {
  const [data, setData] = useState<T | null>(null), [error, setError] = useState(''), seq = useRef(0);
  const reload = useCallback(async () => { if (!path) return; const n = ++seq.current; try { const d = await api<T>(path); if (n === seq.current) { setData(d); setError(''); } } catch (e: any) { if (n === seq.current) setError(e.message); } }, [path]);
  useEffect(() => { setData(null); setError(''); reload(); const t = ms ? setInterval(() => { if (!document.hidden) reload(); }, ms) : 0; return () => { clearInterval(t); seq.current++; }; }, [reload, ms]);
  return { data, error, reload };
}
export function useAction<A extends any[], T = any>(f: (...a: A) => Promise<T>) {
  const [busy, setBusy] = useState(false), [error, setError] = useState(''), [data, setData] = useState<T | null>(null);
  const run = async (...a: A) => { setBusy(true); setError(''); try { const r = await f(...a); setData(r); return r; } catch (e: any) { setError(e.message); } finally { setBusy(false); } };
  return { run, busy, error, data, setData };
}
const nf = (d: number) => new Intl.NumberFormat('ru-RU', { minimumFractionDigits: d, maximumFractionDigits: d }); const fm = [0, 1, 2, 3, 4, 5, 6, 7, 8].map(nf);
export const n = (v: any, d = 2) => (v === null || v === undefined || !Number.isFinite(+v) ? '—' : fm[d].format(Math.abs(+v) < .5 * 10 ** -d ? 0 : +v).replace('-', '−'));
export const pct = (v: any, d = 2, sign = false) => (v == null || !Number.isFinite(+v) ? '—' : `${sign && +v > 0 ? '+' : ''}${n(+v * 100, d)}%`);
export const usd = (v: any, d = 2, sign = false) => (v == null ? '—' : `${sign && v > 0 ? '+' : ''}${n(v, d)} $`);
export const px = (v: any) => n(v, !v ? 2 : Math.abs(v) >= 100 ? 2 : Math.abs(v) >= 1 ? 4 : 6);
export const cls = (v: any) => (v > 5e-5 ? 'up' : v < -5e-5 ? 'down' : '');
export const dt = (t: number) => new Date(t).toLocaleString('ru-RU', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
export const dur = (s: number | null | undefined) => (s == null ? '—' : s < 60 ? `${Math.round(s)} с` : s < 3600 ? `${Math.floor(s / 60)} мин ${Math.round(s % 60)} с` : `${Math.floor(s / 3600)} ч ${Math.floor((s % 3600) / 60)} мин`);
export const Head = ({ title, text, children }: { title: string; text?: string; children?: ReactNode }) => <div className="pagehead"><div><h1>{title}</h1>{text && <p>{text}</p>}</div>{children}</div>;
export const Panel = ({ title, aside, children }: { title?: string; aside?: ReactNode; children: ReactNode }) => <section className="panel">{title && <header><h2>{title}</h2>{aside && <div className="small mute">{aside}</div>}</header>}{children}</section>;
export const Err = ({ children }: { children?: ReactNode }) => (children ? <div className="err" role="alert">{children}</div> : null);
export const Stats = ({ items }: { items: [string, ReactNode, string?][] }) => <dl className="stats">{items.map(([k, v, c]) => <div key={k}><dt className="label">{k}</dt><dd className={c}>{v}</dd></div>)}</dl>;
export const Tag = ({ s }: { s: string }) => <span className={`tag ${s === 'ACTIVE' || s === 'LONG' || s === 'CALM' ? 'up' : s === 'REJECTED' || s === 'SHORT' || s === 'STRESS' ? 'down' : s === 'DISABLED' || s === 'NORMAL' ? 'warn' : ''}`}>{s}</span>;
export type Col<T> = { h: string; r?: boolean; v: (x: T) => ReactNode; c?: (x: T) => string };
export function Table<T>({ rows, cols, onRow, empty = 'Пока пусто', id }: { rows: T[] | undefined; cols: Col<T>[]; onRow?: (x: T) => void; empty?: string; id?: (x: T, i: number) => string | number }) {
  if (!rows?.length) return <p className="empty">{empty}</p>;
  return <div className="scroll" tabIndex={0}><table><thead><tr>{cols.map((c, i) => <th key={i} className={`label ${c.r ? 'r' : ''}`} scope="col">{c.h}</th>)}</tr></thead><tbody>{rows.map((x, i) => <tr key={id ? id(x, i) : i} className={onRow ? 'click' : ''} onClick={onRow && (() => onRow(x))}>{cols.map((c, j) => <td key={j} className={`${c.r ? 'r' : ''} ${c.c?.(x) ?? ''}`}>{onRow && !j ? <button className="link" onClick={e => { e.stopPropagation(); onRow(x); }}>{c.v(x)}</button> : c.v(x)}</td>)}</tr>)}</tbody></table></div>;
}
export function Hold({ ms, onDone, children, disabled }: { ms: number; onDone: () => void; children: ReactNode; disabled?: boolean }) {
  const [p, setP] = useState(0), raf = useRef(0), done = useRef(onDone); done.current = onDone;
  const stop = () => { cancelAnimationFrame(raf.current); raf.current = 0; setP(0); };
  const start = () => { if (raf.current || disabled) return; const t0 = performance.now(); const f = (t: number) => { const q = Math.min(1, (t - t0) / ms); setP(q); if (q >= 1) { raf.current = 0; setP(0); done.current(); } else raf.current = requestAnimationFrame(f); }; raf.current = requestAnimationFrame(f); };
  useEffect(() => stop, []);
  return <button className="hold" disabled={disabled} onPointerDown={start} onPointerUp={stop} onPointerLeave={stop} onPointerCancel={stop} onBlur={stop} onContextMenu={e => e.preventDefault()} onKeyDown={e => { if ((e.key === ' ' || e.key === 'Enter') && !e.repeat) { e.preventDefault(); start(); } }} onKeyUp={stop}><i style={{ width: `${p * 100}%` }} /><span>{children}</span></button>;
}
export function Dialog({ onClose, children, slim, label }: { onClose: () => void; children: ReactNode; slim?: boolean; label: string }) { const r = useRef<HTMLDialogElement>(null); useEffect(() => { const d = r.current; d?.show(); const k = (e: KeyboardEvent) => e.key === 'Escape' && onClose(); addEventListener('keydown', k); d?.querySelector<HTMLElement>('button,input')?.focus(); return () => removeEventListener('keydown', k); }, []); return <div style={{ position: 'fixed', inset: '0 0 var(--kill) 0', background: '#05070bd9', zIndex: 100, overflow: 'auto' }} onClick={e => e.target === e.currentTarget && onClose()}><dialog ref={r} aria-label={label} aria-modal className={slim ? 'slim' : ''} style={{ position: 'relative', maxHeight: 'none', marginBottom: 14 }}><div className="dlg">{children}</div></dialog></div>; }
export const Field = ({ label, children }: { label: string; children: ReactNode }) => <label><span className="label">{label}</span>{children}</label>;
/** Числовое поле хранит строку, чтобы пустое значение не превращалось в 0 при вводе. */
export const Num = ({ v, set, ...p }: { v: string; set: (s: string) => void; min?: number; max?: number; step?: number }) => <input type="number" inputMode="decimal" value={v} onChange={e => set(e.target.value)} {...p} />;
export const SYMS = ['BTCUSDT', 'ETHUSDT', 'SOLUSDT', 'XRPUSDT', 'ZECUSDT', 'BNBUSDT', 'DOGEUSDT', 'ADAUSDT', 'LINKUSDT', 'AVAXUSDT'];
export const SymInput = ({ v, set }: { v: string; set: (s: string) => void }) => <><input list="syms" value={v} onChange={e => set(e.target.value.toUpperCase())} style={{ width: 130 }} spellCheck={false} /><datalist id="syms">{SYMS.map(s => <option key={s} value={s} />)}</datalist></>;
export const Loading = ({ error, what }: { error?: string; what?: string }) => (error ? <Err>{error}</Err> : <p className="empty" role="status">{what ?? 'Загружаю данные…'}</p>);
