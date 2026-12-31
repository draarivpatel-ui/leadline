/**
 * EEG band power built on the same periodic Hann, constant-detrended, one-sided density as the spectrogram.
 * Power in a band is the mean density of the Welch segments summed over the frequency bin centres in that band,
 * times the bin width. It is never summed over the length of a stretch, so a longer stretch is not larger by itself.
 */
import { segments, type SpectrogramOptions } from './spectrogram';

export interface PowerBandDefinition {
  key: 'delta' | 'theta' | 'alpha' | 'beta';
  label: string;
  low: number;
  high: number;
}

export const POWER_BANDS: PowerBandDefinition[] = [
  { key: 'delta', label: 'Delta', low: 0.5, high: 4 },
  { key: 'theta', label: 'Theta', low: 4, high: 8 },
  { key: 'alpha', label: 'Alpha', low: 8, high: 13 },
  { key: 'beta', label: 'Beta', low: 13, high: 30 },
];

export const POWER_BAND_LOW = 0.5;
export const POWER_BAND_HIGH = 30;
/** One Welch segment is this long: four cycles of the lowest edge of the delta band. */
export const POWER_SEGMENT_S = 4;

/** The highest frequency the power calculation needs, or the channel's Nyquist frequency when that is lower. */
export function powerFmax(fs: number): number {
  return Math.min(fs / 2, POWER_BAND_HIGH);
}

export interface PowerBandValue extends PowerBandDefinition {
  /** Mean power in the band, unit^2. NaN when the band or the stretch gives no honest number. */
  absolute: number;
  /** Share of the power in the measured 0.5 to 30 Hz range, 0 to 1. NaN when that whole range is not measurable. */
  relative: number;
  /** False when the channel's Nyquist frequency cuts through the band. */
  complete: boolean;
}

/** Accumulates linear power spectral density frames one at a time; the whole stretch never has to be in memory. */
export class PowerAccumulator {
  readonly step: number;
  readonly freqs: Float64Array;
  readonly fs: number;
  validFrames = 0;
  /** Frames that touched a recording gap or another NaN and were left out of the mean. */
  badFrames = 0;
  private readonly sums: Float64Array;
  private readonly row: Float64Array;
  private readonly density: (x: ArrayLike<number>, off: number, out: Float64Array) => void;

  constructor(o: SpectrogramOptions) {
    const prepared = segments(o);
    this.step = prepared.step;
    this.freqs = prepared.freqs;
    this.fs = o.fs;
    this.density = prepared.density;
    this.sums = new Float64Array(this.freqs.length);
    this.row = new Float64Array(this.freqs.length);
  }

  /** Counts a segment that cannot be used, without reading it. */
  skip(): void {
    this.badFrames++;
  }

  /** Adds the segment starting at x[off]. Returns false when it contains a gap or another NaN. */
  add(x: ArrayLike<number>, off: number): boolean {
    this.density(x, off, this.row);
    if (Number.isNaN(this.row[0])) {
      this.badFrames++;
      return false;
    }
    for (let k = 0; k < this.row.length; k++) this.sums[k] += this.row[k];
    this.validFrames++;
    return true;
  }

  /** Mean linear density over the valid frames, or null when there are none. */
  mean(): Float64Array | null {
    if (this.validFrames === 0) return null;
    const out = new Float64Array(this.sums.length);
    for (let k = 0; k < out.length; k++) out[k] = this.sums[k] / this.validFrames;
    return out;
  }
}

function emptyBands(nyquist: number): PowerBandValue[] {
  return POWER_BANDS.map((b) => ({ ...b, absolute: Number.NaN, relative: Number.NaN, complete: nyquist + 1e-9 >= b.high }));
}

/**
 * Integrates a mean one-sided density with the rectangular rule over bin centres. A band edge belongs to the band
 * above it, matching the half-open intervals [low, high). Incomplete bands get no number rather than a quiet part-sum.
 */
export function bandPowerValues(freqs: Float64Array, psd: Float64Array | null, nyquist: number): PowerBandValue[] {
  if (!psd || freqs.length < 2 || psd.length !== freqs.length) return emptyBands(nyquist);
  const df = freqs[1] - freqs[0];
  if (!(df > 0)) return emptyBands(nyquist);
  const sumOver = (low: number, high: number) => {
    let sum = 0;
    let bins = 0;
    for (let k = 0; k < freqs.length; k++) {
      if (freqs[k] + 1e-9 >= low && freqs[k] < high - 1e-9) {
        sum += psd[k];
        bins++;
      }
    }
    return bins ? sum * df : Number.NaN;
  };
  const totalComplete = nyquist + 1e-9 >= POWER_BAND_HIGH;
  const total = totalComplete ? sumOver(POWER_BAND_LOW, POWER_BAND_HIGH) : Number.NaN;
  return POWER_BANDS.map((b) => {
    const complete = nyquist + 1e-9 >= b.high;
    const absolute = complete ? sumOver(b.low, b.high) : Number.NaN;
    const relative = Number.isFinite(absolute) && Number.isFinite(total) && total > 0 ? absolute / total : Number.NaN;
    return { ...b, absolute, relative, complete };
  });
}
