import { Decision } from './strategy/strategy';

// Exit code for `--once`. Only `hold` and `rebalance` are a completed tick (the
// README pre-flight's "clean" tick). `frozen`, `no_data` and a thrown tick used
// to exit 0 too, so scripts and coding agents read a tick that never looked at
// the pool as a pass. 2, not 1: the run got past startup, and the cause (BFF or
// CoinGecko answering errors, a guardrail) is often worth one retry.
export const ONCE_TICK_INCOMPLETE = 2;

export const onceExitCode = (decision: Decision | null): number =>
  decision === 'hold' || decision === 'rebalance' ? 0 : ONCE_TICK_INCOMPLETE;
