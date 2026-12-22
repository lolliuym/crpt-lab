// Стакан: VWAP-исполнение, модель очереди maker-заявки, OFI, VPIN.
export type Book = { bids: number[][]; asks: number[][] };
export function vwapFill(b: Book, side: 'BUY' | 'SELL', notional: number) {
  const lv = side === 'BUY' ? b.asks : b.bids; let left = notional, qty = 0;
  for (const [p, q] of lv) { const n = Math.min(left, p * q); qty += n / p; left -= n; if (left <= 1e-9) break; }
  const filled = notional - left, mid = (b.bids[0][0] + b.asks[0][0]) / 2, px = qty ? filled / qty : mid;
  return { vwap: px, filled_ratio: filled / notional, slippage: Math.abs(px / mid - 1) };
}
export const microprice = (b: Book) => { const [bp, bq] = b.bids[0], [ap, aq] = b.asks[0]; return (bp * aq + ap * bq) / (bq + aq); };
export const depthMid = (b: Book, n = 10) => { const f = (a: number[][]) => { let s = 0, q = 0; for (const x of a.slice(0, n)) { s += x[0] * x[1]; q += x[1]; } return { p: s / q, q }; }; const x = f(b.bids), y = f(b.asks); return (x.p * y.q + y.p * x.q) / (x.q + y.q); };
/** Вклад обновления лучших цен в order flow imbalance (Cont, Kukanov, Stoikov). */
export function ofiStep(p: Book, c: Book) {
  const [pb, pq] = p.bids[0], [b, q] = c.bids[0], [pa, pz] = p.asks[0], [a, z] = c.asks[0];
  return (b >= pb ? q : 0) - (b <= pb ? pq : 0) - (a <= pa ? z : 0) + (a >= pa ? pz : 0);
}
export class Vpin {
  size: number; n: number; done: number[] = []; private buy = 0; private vol = 0;
  constructor(size: number, n = 50) { this.size = size; this.n = n; }
  add(qty: number, isBuy: boolean) { while (qty > 0) { const x = Math.min(qty, this.size - this.vol); this.vol += x; if (isBuy) this.buy += x; qty -= x; if (this.vol >= this.size - 1e-12) { this.done.push(Math.abs(2 * this.buy - this.vol) / this.vol); if (this.done.length > this.n) this.done.shift(); this.buy = this.vol = 0; } } }
  get value() { return this.done.length ? this.done.reduce((a, b) => a + b, 0) / this.done.length : null; }
}
/** Post-only заявка в очереди. Перед нами всё, что стояло на уровне; отмены съедают очередь пропорционально. */
export class QueueOrder {
  side: 'BUY' | 'SELL'; px: number; qty: number; queue: number; filled = 0; activeAt: number; level: number;
  constructor(side: 'BUY' | 'SELL', px: number, qty: number, levelQty: number, now: number, latency = 50) { this.side = side; this.px = px; this.qty = qty; this.queue = levelQty; this.level = levelQty; this.activeAt = now + latency; }
  onTrade(px: number, qty: number, takerIsBuy: boolean, now: number) {
    if (now < this.activeAt || this.filled >= this.qty) return;
    const buy = this.side === 'BUY'; if (takerIsBuy === buy) return;
    if (buy ? px < this.px : px > this.px) { this.filled = this.qty; return; } // прошли сквозь уровень
    if (px !== this.px) return;
    const ahead = Math.min(this.queue, qty); this.queue -= ahead; this.level = Math.max(0, this.level - ahead); this.filled = Math.min(this.qty, this.filled + qty - ahead);
  }
  onDepth(levelQty: number) { if (levelQty < this.level && this.level > 0) this.queue *= levelQty / this.level; this.level = levelQty; }
}
