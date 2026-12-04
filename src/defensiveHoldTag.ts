// The curve writes measurements in these reasons. Keep them out of metric labels.
export const defensiveHoldTag = (decision: string, reason?: string): string | undefined => {
  if (decision !== 'hold' || typeof reason !== 'string' || !reason.startsWith('defensive (')) return undefined;
  const stale = reason.includes('feed_stale ');
  const divergence = reason.includes('divergence ');
  if (stale && divergence) return 'defensive_feed_stale_and_divergence';
  if (stale) return 'defensive_feed_stale';
  if (divergence) return 'defensive_divergence';
  return undefined;
};
