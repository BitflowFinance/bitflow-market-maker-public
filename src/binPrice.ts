// Bin prices for display. Adjacent DLMM bins differ by bin_step (10 bps on both
// competition pools), so a fixed number of decimals hides the step on low-priced
// pairs: STX/USDCx near 0.26 printed with one decimal shows every bin as 0.3.
// Six significant digits keep a 10 bps step visible at any magnitude.
export const formatBinPrice = (price: number): string => {
  if (!Number.isFinite(price) || price <= 0) return '?';
  if (price >= 1000) return price.toFixed(1);
  const decimals = Math.min(10, Math.max(0, 5 - Math.floor(Math.log10(price))));
  return price.toFixed(decimals);
};
