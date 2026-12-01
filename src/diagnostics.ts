/**
 * First-run diagnostics.
 *
 * The two competion profiles are not equivalent on a cold start: with the shipped
 * defaults the sBTC profile can hold its first tick on `stale_tip` while the STX
 * profile deploys a curve, and the existing log line only states the fact
 * ("quotes trail the chain"). A user following README.md/AGENTS.md therefore sees
 * one pool work and the other appear to do nothing, with no statement of whether
 * that is a fault, a misconfiguration, or simply the gate doing its job.
 *
 * Everything here is pure text: no clocks, no network, no CONFIG reads, so it can
 * be unit-tested and cannot change trading behaviour.
 */
import type { TipCheck } from './bitflow';

/**
 * Turn a failed tip check into one sentence a first-time user can act on.
 * Deliberately *not* generic advice: each known failure mode gets its own answer,
 * and only the threshold case suggests touching `BFF_MAX_TIP_LAG` — relaxing the
 * gate when the engine is not ready or cannot see the tip would hide a real fault.
 */
export const explainStaleTip = (tip: TipCheck): string => {
  const reason = tip.reason;

  // threshold exceeded: the common, benign case (default max is 0, so lag=1 holds)
  const threshold = /tip_lag=(\d+)\s*>\s*max=(\d+)/.exec(reason);
  if (threshold) {
    const [, lag, max] = threshold;
    return (
      `(${reason}) the quote engine is ${lag} block(s) behind the chain tip and BFF_MAX_TIP_LAG is ${max}, ` +
      'so the tick held instead of sizing against stale reserves. This is normal on a cold start ' +
      'and not an error: the gate is doing its job. Wait for the next tick, or set ' +
      'BFF_MAX_TIP_LAG to the lag you are willing to trade through (0 trades only on a fully ' +
      'caught-up tip).'
    );
  }

  // the engine is up but has not finished catching up
  if (/engine not ready/i.test(reason)) {
    return (
      'the quote engine reports it is not ready yet, so nothing was priced or sent. ' +
      'This is a startup condition: leave it alone and let it finish catching up.'
    );
  }

  // an unreadable tip is NOT a caught-up tip, and must never be described as one
  if (/tip_lag unknown/i.test(reason)) {
    const height = /state_height=(\d+)/.exec(reason)?.[1];
    return (
      `(${reason}) the engine cannot see the blockchain tip` +
      (height ? ` (state_height=${height})` : '') +
      ', which is not the same as being caught up, so the tick held. If this persists, ' +
      'check STACKS_NODE_URL and the BFF status route. Relaxing the freshness threshold would ' +
      'not make an unreadable tip readable, so do not reach for it here.'
    );
  }

  // unknown shape: quote it verbatim, never invent a cause
  return `the tip check failed (${reason}), so the tick held without trading.`;
};

export interface FirstTickContext {
  tickId: number;
  decision: string;
  reason: string | null;
  tipLagMax: number;
}

/**
 * One line, only on the first tick of a process, only when the first tick did not
 * deploy. Silence is the default: after the first tick the normal log is enough,
 * and a successful deploy needs no explanation.
 */
export const firstRunHint = ({ tickId, decision, reason, tipLagMax }: FirstTickContext): string => {
  if (tickId !== 1 || decision !== 'hold' || reason !== 'stale_tip') return '';
  return (
    `first tick held on stale_tip with BFF_MAX_TIP_LAG=${tipLagMax}. A first-tick hold is expected ` +
    'on a cold start and does not mean the kit is broken; the next tick will re-check the tip ' +
    'and deploy once it is caught up.'
  );
};
