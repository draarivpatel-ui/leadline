/**
 * Short-time power spectral density, matching scipy.signal.spectrogram(x, fs, window='hann', nperseg,
 * noverlap, nfft, detrend='constant', scaling='density', mode='psd'): periodic Hann window, segment mean removed,
 * one-sided density in units^2/Hz.
 */
import { fft, isPowerOfTwo, nextPowerOfTwo } from './fft';

export interface SpectrogramOptions {
  fs: number;
  nperseg: number;
  noverlap: number;
  /** FFT length, a power of two >= nperseg. Defaults to the next power of two. */
  nfft?: number;
  /** Highest frequency to work out, Hz. Defaults to all. */
  fmax?: number;
}

export interface SpectrogramResult {
  /** Segment centres, seconds from the start of x. */
  times: Float64Array;
  freqs: Float64Array;
  /** Row-major [time][freq] power spectral density. NaN for segments that contain NaN (recording gaps). */
  psd: Float64Array;
  nfreq: number;
}

export function hann(n: number): Float64Array {
  const w = new Float64Array(n);
  for (let i = 0; i < n; i++) w[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / n);
  return w;
}

function checkedOptions(o: SpectrogramOptions): { step: number; nfft: number } {
  const { nperseg, noverlap } = o;
  if (!(nperseg >= 2) || noverlap < 0 || noverlap >= nperseg) throw new RangeError('Need nperseg >= 2 and 0 <= noverlap < nperseg.');
  const nfft = o.nfft ?? nextPowerOfTwo(nperseg);
  if (!isPowerOfTwo(nfft) || nfft < nperseg) throw new RangeError('nfft must be a power of two and at least nperseg.');
  return { step: nperseg - noverlap, nfft };
}

export function spectrogram(x: ArrayLike<number>, o: SpectrogramOptions): SpectrogramResult {
  const { step } = checkedOptions(o);
  const count = x.length < o.nperseg ? 0 : Math.floor((x.length - o.noverlap) / step);
  const { freqs, density } = segments(o);
  const nfreq = freqs.length;
  const psd = new Float64Array(count * nfreq);
  const times = new Float64Array(count);
  for (let s = 0; s < count; s++) {
    times[s] = (s * step + o.nperseg / 2) / o.fs;
    density(x, s * step, psd.subarray(s * nfreq, (s + 1) * nfreq));
  }
  return { times, freqs, psd, nfreq };
}

/** What one segment needs, set up once. `density` fills `out` with the density of the segment that starts at x[off]. */
export function segments(o: SpectrogramOptions) {
  const { fs, nperseg } = o;
  const { step, nfft } = checkedOptions(o);
  const fmax = o.fmax ?? fs;
  let nfreq = 0;
  for (let k = 0; k <= nfft / 2 && (k * fs) / nfft <= fmax + 1e-9; k++) nfreq = k + 1;
  const freqs = new Float64Array(nfreq);
  for (let k = 0; k < nfreq; k++) freqs[k] = (k * fs) / nfft;
  let prepared: { w: Float64Array; re: Float64Array; im: Float64Array; scale: number } | undefined;
  const prepare = () => {
    if (!prepared) {
      const w = hann(nperseg);
      let wss = 0;
      for (let i = 0; i < nperseg; i++) wss += w[i] * w[i];
      prepared = { w, re: new Float64Array(nfft), im: new Float64Array(nfft), scale: 1 / (fs * wss) };
    }
    return prepared;
  };
  const density = (x: ArrayLike<number>, off: number, out: Float64Array) => {
    let mean = 0;
    let bad = false;
    for (let i = 0; i < nperseg; i++) {
      const v = x[off + i];
      if (Number.isNaN(v)) bad = true;
      mean += v;
    }
    if (bad) {
      out.fill(Number.NaN);
      return;
    }
    const { w, re, im, scale } = prepare();
    mean /= nperseg;
    re.fill(0);
    im.fill(0);
    for (let i = 0; i < nperseg; i++) re[i] = (x[off + i] - mean) * w[i];
    fft(re, im, nfreq);
    for (let k = 0; k < nfreq; k++) {
      let p = (re[k] * re[k] + im[k] * im[k]) * scale;
      if (k !== 0 && !(k === nfft / 2)) p *= 2;
      out[k] = p;
    }
  };
  return { step, freqs, density };
}
