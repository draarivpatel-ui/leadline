export function fmtVal(v: number, unit: string) {
  if (!Number.isFinite(v)) return '';
  const a = Math.abs(v);
  const s = a > 0 && a < 0.1 ? v.toPrecision(2) : a >= 100 ? v.toFixed(0) : a >= 10 ? v.toFixed(1) : v.toFixed(2);
  return `${s.replace('-', '−')} ${unit}`.trim();
}
