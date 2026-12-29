/** Decimals that still say something: 0.1 microvolt in a file that stores volts or millivolts. */
const DECIMALS: Record<string, number> = { V: 7, mV: 4 };

/** The value under the cursor. Small values get two digits as far as the unit allows, the rest is shown as zero. */
export function fmtVal(v: number, unit: string) {
  if (!Number.isFinite(v)) return '';
  const a = Math.abs(v);
  let digits = a >= 100 ? 0 : a >= 10 ? 1 : 2;
  // Own keys only: a unit spelled like an Object prototype property must not read as that property.
  if (a > 0 && a < 0.1) digits = Math.min(Object.hasOwn(DECIMALS, unit) ? DECIMALS[unit] : 2, 1 - Math.floor(Math.log10(a)));
  const s = v.toFixed(digits);
  return `${Number(s) === 0 ? '0.00' : s.replace('-', '−')} ${unit}`.trim();
}

/** A sample rate without the endless digits of one sample a minute or of a record of 0.888 s. */
export function fmtRate(hz: number) {
  return `${Number(hz.toPrecision(6))} Hz`;
}
