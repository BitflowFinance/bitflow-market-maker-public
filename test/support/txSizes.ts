/**
 * Serialized transaction sizes, measured locally with `makeUnsignedContractCall`
 * (no key, no network, no broadcast) from the same builders the kit uses.
 *
 * They matter because a Stacks tx's fee rate is fee / size: a hundred-percent
 * withdrawal of every bin the wallet owns packs one position tuple plus one
 * NFT post-condition per bin, so the same absolute fee buys a much lower fee
 * rate than a single-bin withdrawal. `withdrawTxSize.test.ts` re-measures these
 * against the real builders and fails if they drift.
 */
export const WITHDRAW_SINGLE_BIN_BYTES = 1_902;
export const WITHDRAW_TWENTY_ONE_BIN_BYTES = 15_022;
export const ADD_SINGLE_POSITION_BYTES = 1_802;
export const ADD_ELEVEN_POSITION_BYTES = 8_682;
export const SWAP_BYTES = 558;

export const withdrawBytes = (positions: number): number => {
  const n = Math.max(1, positions);
  const perBin = (WITHDRAW_TWENTY_ONE_BIN_BYTES - WITHDRAW_SINGLE_BIN_BYTES) / 20;
  return Math.round(WITHDRAW_SINGLE_BIN_BYTES + perBin * (n - 1));
};

export const addBytes = (positions: number): number => {
  const n = Math.max(1, positions);
  const perPosition = (ADD_ELEVEN_POSITION_BYTES - ADD_SINGLE_POSITION_BYTES) / 10;
  return Math.round(ADD_SINGLE_POSITION_BYTES + perPosition * (n - 1));
};
