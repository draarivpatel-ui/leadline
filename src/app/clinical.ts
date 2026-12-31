/** Arithmetic for nominal or ruler-measured screen millimetres. No display state lives here. */
export const CSS_PX_PER_MM = 96 / 25.4;
export const MEASUREMENT_KEY = 'leadline-mm-measurement';

/** True when ECG or EKG appears as its own word in a channel label. */
export function heartVoltageLabel(label: string): boolean {
  return /\b(?:ecg|ekg)\b/i.test(label);
}

/** Parses a typed ruler length. Decimal commas and a trailing mm unit are ordinary typing, not errors. */
export function parseMeasurementLength(text: string): number {
  const m = text.trim().match(/^(\d+(?:[.,]\d+)?)(?:\s*mm)?$/i);
  return m ? Number(m[1].replace(',', '.')) : Number.NaN;
}

export interface MmMeasurement {
  /** CSS pixels the measured line occupied when the ruler measurement was typed. */
  cssPx: number;
  /** Millimetres the person measured on the screen. */
  mm: number;
  /** Device pixel ratio of the zoom and display context in which the measurement was made. */
  dpr: number;
}

/** Microvolts in one unit, or null when the unit is unknown or is not a voltage we can convert honestly. */
export function microvoltsPerUnit(unit: string): number | null {
  const u = unit.trim();
  const lower = u.toLowerCase();
  if (lower === 'uv' || lower === 'µv' || lower === 'μv' || lower === 'microv' || lower === 'microvolt' || lower === 'microvolts' || lower === 'µvolt' || lower === 'μvolt') return 1;
  // MV is deliberately absent: it can mean megavolt, while mV and mv are spellings the viewer already groups.
  if (u === 'mV' || u === 'mv' || lower === 'milliv' || lower === 'millivolt' || lower === 'millivolts') return 1000;
  if (lower === 'v' || lower === 'volt' || lower === 'volts') return 1_000_000;
  return null;
}

export function parseMeasurement(text: string | null): MmMeasurement | null {
  if (!text) return null;
  try {
    const x = JSON.parse(text) as Partial<MmMeasurement>;
    if (!Number.isFinite(x.cssPx) || !Number.isFinite(x.mm) || !Number.isFinite(x.dpr)) return null;
    const m = { cssPx: Number(x.cssPx), mm: Number(x.mm), dpr: Number(x.dpr) };
    if (m.cssPx < 10 || m.cssPx > 5000 || m.mm < 1 || m.mm > 500 || m.dpr < 0.25 || m.dpr > 5) return null;
    const pxmm = m.cssPx / m.mm;
    return pxmm > 0.2 && pxmm < 100 ? m : null;
  } catch {
    return null;
  }
}

/** Browser zoom changes devicePixelRatio. Small float differences are not a context change. */
export function measurementMatches(m: MmMeasurement | null, dpr: number): boolean {
  return !!m && Math.abs(m.dpr - dpr) < 0.01;
}

/** The scale in CSS px for one screen millimetre. Without a matching ruler measurement it is only the CSS nominal size. */
export function pxPerMm(m: MmMeasurement | null, dpr: number): number {
  return measurementMatches(m, dpr) && m ? m.cssPx / m.mm : CSS_PX_PER_MM;
}

/**
 * Units per half row that make one channel unit `microPerUnit` microvolts draw at `sensitivity` microvolts
 * per millimetre. The renderer multiplies the value by half row divided by this scale, so the row height cancels.
 */
export function fixedSensitivityScale(rowH: number, pxmm: number, microPerUnit: number, sensitivity: number): number {
  if (!(rowH > 0) || !(pxmm > 0) || !(microPerUnit > 0) || !(sensitivity > 0)) return Number.NaN;
  return ((rowH / 2) * sensitivity) / (pxmm * microPerUnit);
}

/** Seconds shown across `width` CSS px at a paper speed in millimetres per second. */
export function speedWindowSeconds(width: number, pxmm: number, speed: number): number {
  if (!(width > 0) || !(pxmm > 0) || !(speed > 0)) return Number.NaN;
  return width / (pxmm * speed);
}
