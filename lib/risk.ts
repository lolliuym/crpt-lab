// Портфельный риск: чистые правила kill-switch и лимиты позиций.
export const LIMITS = { daily: -.07, weekly: -.15, drawdown: -.35, funding_drag: .025, corr_alerts: 2, corr_cap: .6, position_margin: .08, max_positions: 8, leverage_soft: 3.5, leverage_hard: 6, confluence: .8, bucket_cap: .3, venue_cap: .5, kelly: .35 };
export type RiskState = { daily: number; weekly: number; drawdown: number; funding_drag: number; corr_alerts: number };
export type Action = { type: string; value: number; threshold: number; action: 'close_all_halt_24h' | 'close_all_half_size' | 'close_all_halt_manual' | 'reduce_perp_50' | 'kill_weaker' };
export function evaluate(s: RiskState): Action[] {
  const a: Action[] = [];
  if (s.drawdown <= LIMITS.drawdown) a.push({ type: 'drawdown', value: s.drawdown, threshold: LIMITS.drawdown, action: 'close_all_halt_manual' });
  if (s.weekly <= LIMITS.weekly) a.push({ type: 'weekly', value: s.weekly, threshold: LIMITS.weekly, action: 'close_all_half_size' });
  if (s.daily <= LIMITS.daily) a.push({ type: 'daily', value: s.daily, threshold: LIMITS.daily, action: 'close_all_halt_24h' });
  if (s.funding_drag > LIMITS.funding_drag) a.push({ type: 'funding_drag', value: s.funding_drag, threshold: LIMITS.funding_drag, action: 'reduce_perp_50' });
  if (s.corr_alerts >= LIMITS.corr_alerts) a.push({ type: 'corr_alerts', value: s.corr_alerts, threshold: LIMITS.corr_alerts, action: 'kill_weaker' });
  return a;
}
/** Возвращает причину отказа или null. */
export function checkPosition(p: { margin: number; equity: number; leverage: number; open: number; bucketTaken: boolean; confluence?: number }) {
  if (p.leverage > LIMITS.leverage_hard) return `Плечо выше ${LIMITS.leverage_hard}× запрещено`;
  if (p.leverage > LIMITS.leverage_soft && (p.confluence ?? 0) < LIMITS.confluence) return `Плечо выше ${LIMITS.leverage_soft}× требует confluence ≥ ${LIMITS.confluence}`;
  if (p.margin > LIMITS.position_margin * p.equity * 1.0001) return `Маржа позиции выше ${LIMITS.position_margin * 100}% equity`;
  if (p.open >= LIMITS.max_positions) return `Уже открыто ${LIMITS.max_positions} позиций`;
  if (p.bucketTaken) return 'В корзине уже есть позиция';
  return null;
}
