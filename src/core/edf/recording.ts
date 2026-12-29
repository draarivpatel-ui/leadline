/**
 * A parsed recording: header, record start times, annotations, and windowed reads of digital or physical
 * samples. Data records are read with one byte-range read per window, never the whole file. Opening an EDF+ or BDF+
 * file reads the annotations of every record, and skips the samples between them where that is faster.
 */
import { EdfError } from './errors';
import { isOrdinary, parseHeader, type EdfHeader, type ParseOptions, type SignalHeader } from './header';
import type { ByteSource } from './source';
import { parseTals, type Annotation } from './tal';

export interface Segment {
  /** First record of a run of contiguous records. */
  firstRecord: number;
  /** One past the last record of the run. */
  endRecord: number;
  /** Seconds after the header start. */
  start: number;
  end: number;
}

export interface OpenOptions extends ParseOptions {
  /** Bytes read per step while scanning annotations. */
  scanChunkBytes?: number;
  /** Where the scan reads, when `source` keeps what it reads and the scan would push everything else out of it. */
  scanSource?: ByteSource;
  onProgress?: (fraction: number) => void;
}

export interface TimeRead {
  /** Time of the first sample, seconds after the header start. */
  t0: number;
  sampleRate: number;
  /** Physical values on a uniform grid; NaN where the recording has no data (EDF+D gaps). */
  data: Float32Array;
  /** First sample after each discontinuity, even when the gap rounds to zero samples. */
  breaks?: number[];
}

/**
 * With this many bytes or more between the annotations of two records, each record's are read on their own. In
 * Chrome one more read of a File takes about as long as 256 kB more in a read that is made anyway.
 */
export const SCAN_SKIP_BYTES = 256 << 10;
/** Reads of the scan that may wait at once, and the bytes they may hold together. */
const SCAN_READS = 16;
const SCAN_BYTES = 32 << 20;

/**
 * In samples. A time that is hours into a file carries rounding errors above 1e-9 samples; without room for
 * them a read starts one sample late.
 */
export const GRID_TOLERANCE = 1e-6;

/**
 * Tolerance for treating record boundaries as contiguous: half a sample of the fastest signal, at least 1e-7 s.
 * The 8-character duration field cannot hold every duration exactly (1/30 s is written "0.033333"), so an exact
 * TAL onset can miss the rounded record end by far more than 1e-7 s while still being the next sample. Records
 * are placed on the sample grid by rounding anyway, so a smaller mismatch never moves a sample.
 */
export function contiguityTolerance(header: Pick<EdfHeader, 'signals'>): number {
  const fastest = Math.max(0, ...header.signals.filter(isOrdinary).map((s) => s.sampleRate));
  return fastest > 0 ? Math.max(1e-7, 0.5 / fastest) : 1e-7;
}

export class EdfRecording {
  readonly header: EdfHeader;
  readonly source: ByteSource;
  /** Start time of every data record, seconds after the header start. */
  readonly recordOnsets: Float64Array;
  readonly annotations: Annotation[];
  readonly segments: Segment[];
  readonly warnings: string[];

  private constructor(source: ByteSource, header: EdfHeader, onsets: Float64Array, annotations: Annotation[], warnings: string[]) {
    this.source = source;
    this.header = header;
    this.recordOnsets = onsets;
    this.annotations = annotations;
    this.warnings = warnings;
    this.segments = buildSegments(onsets, header.recordDuration, contiguityTolerance(header));
  }

  static async open(source: ByteSource, options: OpenOptions = {}): Promise<EdfRecording> {
    const header = await parseHeader(source, options);
    const warnings = [...header.warnings];
    const n = header.recordCount;
    const onsets = new Float64Array(n);
    const annotations: Annotation[] = [];
    const annSignals = header.signals.filter((s) => s.isAnnotation);

    if (annSignals.length === 0) {
      for (let r = 0; r < n; r++) onsets[r] = r * header.recordDuration;
    } else {
      const scan = options.scanSource ?? source;
      const size = header.recordBytes;
      const ends = annSignals.map((s) => s.byteOffset + s.samplesPerRecord * header.bytesPerSample);
      // The part of a record from its first annotation signal to the end of its last one.
      const from = annSignals[0].byteOffset;
      const length = ends[ends.length - 1] - from;
      const perRead = size - length >= SCAN_SKIP_BYTES ? 1 : Math.max(1, Math.floor((options.scanChunkBytes ?? 8 << 20) / size));
      const readBytes = (perRead - 1) * size + length;
      const waiting = Math.min(SCAN_READS, Math.max(1, Math.floor(SCAN_BYTES / Math.max(1, readBytes))));
      const reads: Promise<Uint8Array>[] = [];
      let missing = 0;
      let next = 0;
      let percent = 0;
      const problemSet = new Set<string>();
      for (let r0 = 0; r0 < n; r0 += perRead) {
        for (; next < n && reads.length < waiting; next += perRead) {
          const count = Math.min(perRead, n - next);
          const read = scan.read(header.headerBytes + next * size + from, (count - 1) * size + length);
          // A failure is reported when its turn comes. Without this, one behind it would count as unhandled.
          read.catch(() => {});
          reads.push(read);
        }
        const bytes = await reads.shift()!;
        const count = Math.min(perRead, n - r0);
        for (let k = 0; k < count; k++) {
          let onset: number | null = null;
          annSignals.forEach((s, si) => {
            const res = parseTals(bytes.subarray(k * size + s.byteOffset - from, k * size + ends[si] - from), si === 0);
            if (si === 0) onset = res.recordOnset;
            for (const a of res.annotations) annotations.push(a);
            for (const p of res.problems) problemSet.add(p);
          });
          if (onset === null) {
            missing++;
            onsets[r0 + k] = r0 + k === 0 ? 0 : onsets[r0 + k - 1] + header.recordDuration;
          } else {
            onsets[r0 + k] = onset;
          }
        }
        const done = Math.floor(((r0 + count) / n) * 100);
        if (done > percent) {
          percent = done;
          options.onProgress?.((r0 + count) / n);
        }
      }
      for (const p of problemSet) warnings.push(p);
      if (missing > 0) {
        if (header.discontinuous) {
          throw new EdfError('NO_TIMEKEEPING', `${missing} data records of this ${header.variant} file have no time-keeping annotation, so their start times are unknown.`);
        }
        warnings.push(`${missing} data records have no time-keeping annotation; contiguous timing was assumed for them.`);
      }
      const eps = contiguityTolerance(header);
      if (!header.discontinuous && header.recordDuration > 0) {
        let gaps = 0;
        for (let r = 1; r < n; r++) {
          if (Math.abs(onsets[r] - onsets[r - 1] - header.recordDuration) > eps) gaps++;
        }
        if (gaps > 0) warnings.push(`The file is marked continuous (${header.variant}) but ${gaps} record boundaries are not contiguous; the recorded start times are used.`);
      }
      for (let r = 1; r < n; r++) {
        if (onsets[r] < onsets[r - 1] + header.recordDuration - eps) {
          throw new EdfError('BAD_TAL', `Data record ${r + 1} starts before the previous record ends; records must follow in time.`);
        }
      }
    }
    annotations.sort((a, b) => a.onset - b.onset);
    return new EdfRecording(source, header, onsets, annotations, warnings);
  }

  /** The signals that can be drawn: no annotation signals, and none without a scale. */
  get signals(): SignalHeader[] {
    return this.header.signals.filter(isOrdinary);
  }

  /** Seconds from the header start to the end of the last record. */
  get duration(): number {
    const n = this.header.recordCount;
    return n === 0 ? 0 : this.recordOnsets[n - 1] + this.header.recordDuration;
  }

  /** Reads raw bytes of records [first, first + count). */
  async readRecords(first: number, count: number): Promise<Uint8Array> {
    const h = this.header;
    if (first < 0 || count < 0 || first + count > h.recordCount) throw new RangeError(`Records ${first}..${first + count} are outside 0..${h.recordCount}.`);
    return this.source.read(h.headerBytes + first * h.recordBytes, count * h.recordBytes);
  }

  /** Digital sample values of one signal for records [first, first + count). */
  async readDigital(signal: number, first: number, count: number): Promise<Int32Array> {
    const bytes = await this.readRecords(first, count);
    return decodeDigital(bytes, this.header, this.header.signals[signal], count);
  }

  /** Physical values in float64, computed the way EDFlib (and so pyEDFlib) does: bitValue * (offset + digital). */
  async readPhysical(signal: number, first: number, count: number): Promise<Float64Array> {
    const s = this.header.signals[signal];
    const d = await this.readDigital(signal, first, count);
    const out = new Float64Array(d.length);
    for (let i = 0; i < d.length; i++) out[i] = s.bitValue * (s.offset + d[i]);
    return out;
  }

  /** Index of the last record whose onset is <= t (or 0). */
  recordAt(t: number): number {
    const o = this.recordOnsets;
    let lo = 0;
    let hi = o.length - 1;
    if (hi < 0 || t <= o[0]) return 0;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (o[mid] <= t) lo = mid;
      else hi = mid - 1;
    }
    return lo;
  }

  /**
   * Physical values of several signals over [t0, t1) seconds, each on its own uniform sample grid. Samples that
   * fall in a recording gap are NaN. One byte-range read covers all requested signals.
   *
   * The grid sits on the sample times of the record at `gridAt`. Record starts are rounded to it, so a read with a
   * margin before `gridAt` gives the same samples from there on as a read that starts at `gridAt`.
   */
  async readTime(signals: number[], t0: number, t1: number, gridAt = t0): Promise<TimeRead[]> {
    const h = this.header;
    const dur = h.recordDuration;
    const empty = () => signals.map((i) => ({ t0, sampleRate: h.signals[i].sampleRate, data: new Float32Array(0) }));
    if (h.recordCount === 0 || t1 <= t0 || dur <= 0) return empty();
    const first = this.recordAt(t0);
    const anchor = this.recordOnsets[this.recordAt(gridAt)];
    // The first record after t1 can round onto a sample inside the requested interval. Read it and let the
    // per-sample bounds below decide whether it contributes; records further away cannot round back into range.
    const last = Math.min(h.recordCount - 1, this.recordAt(t1) + 1);
    const eps = contiguityTolerance(h);
    const bytes = await this.readRecords(first, last - first + 1);
    return signals.map((i) => {
      const s = h.signals[i];
      const fs = s.sampleRate;
      const spr = s.samplesPerRecord;
      const { bitValue, offset } = s;
      // A margin before gridAt may start a fraction of a sample early, so that rounding never drops its first sample.
      const startIdx = t0 < gridAt ? Math.floor((t0 - anchor) * fs + GRID_TOLERANCE) : Math.ceil((t0 - anchor) * fs - GRID_TOLERANCE);
      const gridT0 = anchor + startIdx / fs;
      const len = Math.max(0, Math.ceil((t1 - gridT0) * fs - GRID_TOLERANCE));
      const out = new Float32Array(len).fill(Number.NaN);
      const breaks: number[] = [];
      for (let r = first; r <= last; r++) {
        const k0 = Math.round((this.recordOnsets[r] - gridT0) * fs);
        if (r > first && k0 > 0 && k0 < len && this.recordOnsets[r] - (this.recordOnsets[r - 1] + dur) > eps) {
          breaks.push(k0);
        }
        // Straight from the bytes: a page can hold tens of millions of samples, and a DataView for each record is slow.
        const k1 = Math.min(len, k0 + spr);
        let k = Math.max(0, k0);
        let p = (r - first) * h.recordBytes + s.byteOffset + (k - k0) * h.bytesPerSample;
        if (h.bytesPerSample === 2) {
          for (; k < k1; k++, p += 2) out[k] = bitValue * (offset + (((bytes[p] | (bytes[p + 1] << 8)) << 16) >> 16));
        } else {
          for (; k < k1; k++, p += 3) out[k] = bitValue * (offset + (((bytes[p] | (bytes[p + 1] << 8) | (bytes[p + 2] << 16)) << 8) >> 8));
        }
      }
      return { t0: gridT0, sampleRate: fs, data: out, breaks };
    });
  }
}

function sampleAt(view: DataView, j: number, bps: 2 | 3): number {
  if (bps === 2) return view.getInt16(j * 2, true);
  const o = j * 3;
  const v = view.getUint8(o) | (view.getUint8(o + 1) << 8) | (view.getUint8(o + 2) << 16);
  return (v << 8) >> 8;
}

export function decodeDigital(bytes: Uint8Array, h: EdfHeader, s: SignalHeader, count: number): Int32Array {
  const spr = s.samplesPerRecord;
  const out = new Int32Array(spr * count);
  for (let r = 0; r < count; r++) {
    const view = new DataView(bytes.buffer, bytes.byteOffset + r * h.recordBytes + s.byteOffset, spr * h.bytesPerSample);
    for (let j = 0; j < spr; j++) out[r * spr + j] = sampleAt(view, j, h.bytesPerSample);
  }
  return out;
}

function buildSegments(onsets: Float64Array, dur: number, eps: number): Segment[] {
  const segments: Segment[] = [];
  const n = onsets.length;
  if (n === 0) return segments;
  let first = 0;
  for (let r = 1; r <= n; r++) {
    if (r === n || Math.abs(onsets[r] - (onsets[r - 1] + dur)) > eps) {
      segments.push({ firstRecord: first, endRecord: r, start: onsets[first], end: onsets[r - 1] + dur });
      first = r;
    }
  }
  return segments;
}
