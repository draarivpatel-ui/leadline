/**
 * A parsed recording: header, record start times, annotations, and windowed reads of digital or physical
 * samples. A window reads the byte ranges of its own signals, never the whole file. Opening an EDF+ or BDF+ file reads
 * the annotations of every record. Both skip the bytes between the ranges where that is faster.
 */
import { CACHE_BYTES } from './cached';
import { EdfError } from './errors';
import { isOrdinary, parseHeader, type EdfHeader, type ParseOptions, type SignalHeader } from './header';
import { nextTask } from '../next-task';
import { readAhead, type ByteSource } from './source';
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
  /** Where long reads go, when `source` keeps what it reads and they would push everything else out of it. */
  bulkSource?: ByteSource;
  onProgress?: (fraction: number) => void;
}

export interface ReadOptions {
  /** Read past a source that keeps what it reads. */
  past?: boolean;
  /** Ends the read once it aborts. */
  signal?: AbortSignal;
}

export interface ScanLow16Options {
  /** Ends the scan once it aborts. */
  signal?: AbortSignal;
  /** Most changes kept. The scan stops at the first change after this many. */
  limit?: number;
}

export interface Low16Scan {
  changes: { onset: number; value: number; uncertain?: 'initial' | 'gap' }[];
  /** True when another change exists past the kept limit. */
  truncated: boolean;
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
 * This many bytes or more that nobody needs are skipped: what is before and after them is read on its own. In Chrome
 * one more read of a File takes about as long as 256 kB more in a read that is made anyway.
 */
export const SKIP_BYTES = 256 << 10;
/** Whole records are read together up to this size. */
const READ_BYTES = 8 << 20;
/** Long scan arithmetic is cut into steps of about this many milliseconds, so that a window is answered between them. */
const SCAN_STEP_MS = 8;
/**
 * Reads of a window or spectrogram that may wait at once. More than while opening: they go on while a page is filtered,
 * so a spectrogram also gets on when page follows page.
 */
const WINDOW_READS = 256;

/**
 * In samples. A time that is hours into a file carries rounding errors above 1e-9 samples; without room for
 * them a read starts one sample late.
 */
export const GRID_TOLERANCE = 1e-6;

export const CLOCK_WARNING = 'The record times in this file drift.';

/**
 * A small mismatch need not be a pause. The 8-character duration field cannot hold every duration
 * exactly (1/30 s is written "0.033333"). Check adjacent starts, never the drift since the file began.
 */
export function contiguityTolerance(header: Pick<EdfHeader, 'signals'>): number {
  const fastest = fastestRate(header);
  return fastest > 0 ? Math.max(1e-7, 0.5 / fastest) : 1e-7;
}

function fastestRate(header: Pick<EdfHeader, 'signals'>): number {
  return Math.max(0, ...header.signals.filter(isOrdinary).map((s) => s.sampleRate));
}

export class EdfRecording {
  readonly header: EdfHeader;
  readonly source: ByteSource;
  private readonly bulk: ByteSource;
  /** Written record times, before fitting the signals to the sample grid. */
  readonly recordOnsets: Float64Array;
  /** As written in the file. Engine.annotations places these on the signal clock. */
  readonly annotations: Annotation[];
  private readonly samplePeriod: number;
  readonly segments: Segment[];
  readonly warnings: string[];

  private constructor(source: ByteSource, bulk: ByteSource, header: EdfHeader, onsets: Float64Array, annotations: Annotation[], warnings: string[]) {
    this.source = source;
    this.bulk = bulk;
    this.header = header;
    this.recordOnsets = onsets;
    this.annotations = annotations;
    this.warnings = warnings;
    const fastest = fastestRate(header);
    this.samplePeriod = fastest ? 1 / fastest : 0;
    this.segments = buildSegments(onsets, header, fastest, warnings);
  }

  static async open(source: ByteSource, options: OpenOptions = {}): Promise<EdfRecording> {
    const bulk = options.bulkSource ?? source;
    const header = await parseHeader(source, options);
    const warnings = [...header.warnings];
    const n = header.recordCount;
    const onsets = new Float64Array(n);
    const annotations: Annotation[] = [];
    const annSignals = header.signals.filter((s) => s.isAnnotation);

    if (annSignals.length === 0) {
      for (let r = 0; r < n; r++) onsets[r] = r * header.recordDuration;
    } else {
      const size = header.recordBytes;
      const ends = annSignals.map((s) => s.byteOffset + s.samplesPerRecord * header.bytesPerSample);
      // The part of a record from its first annotation signal to the end of its last one.
      const from = annSignals[0].byteOffset;
      const length = ends[ends.length - 1] - from;
      const perRead = size - length >= SKIP_BYTES ? 1 : Math.max(1, Math.floor((options.scanChunkBytes ?? READ_BYTES) / size));
      const ranges = recordRanges(header, 0, n, perRead, [{ from, end: from + length }]);
      let missing = 0;
      let percent = 0;
      const problemSet = new Set<string>();
      let r0 = 0;
      for await (const bytes of readAhead(bulk, ranges)) {
        const count = Math.min(perRead, n - r0);
        for (let k = 0; k < count; k++) {
          let onset: number | null = null;
          for (let si = 0; si < annSignals.length; si++) {
            const s = annSignals[si];
            const res = parseTals(bytes.subarray(k * size + s.byteOffset - from, k * size + ends[si] - from), si === 0);
            if (si === 0) onset = res.recordOnset;
            for (const a of res.annotations) annotations.push(a);
            for (const p of res.problems) problemSet.add(p);
          }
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
        r0 += count;
      }
      for (const p of problemSet) warnings.push(p);
      if (missing > 0) {
        if (header.discontinuous) {
          throw new EdfError('NO_TIMEKEEPING', `${missing} data records of this ${header.variant} file have no time-keeping annotation, so their start times are unknown.`);
        }
        warnings.push(`${missing} data records have no time-keeping annotation; contiguous timing was assumed for them.`);
      }
    }
    annotations.sort((a, b) => a.onset - b.onset);
    return new EdfRecording(source, bulk, header, onsets, annotations, warnings);
  }

  /** The signals that can be drawn: no annotation signals, and none without a scale. */
  get signals(): SignalHeader[] {
    return this.header.signals.filter(isOrdinary);
  }

  /** Seconds from the header start to the end of the last record. */
  get duration(): number {
    return this.segments.at(-1)?.end ?? 0;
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

  /**
   * Scans one 24-bit signal in file order without keeping its samples and returns every change of its low 16 bits
   * to a non-zero value. The time is the first sample with that value on the signal's own grid. A zero value is
   * only the end of the old value, never a mark. An initial non-zero value and the first value after a gap are
   * marked uncertain, because the recording cannot prove when they began. Gaps are not filled: only recorded
   * samples are compared.
   */
  async scanLow16(signal: number, options: ScanLow16Options = {}): Promise<Low16Scan> {
    const h = this.header;
    const s = h.signals[signal];
    if (!s) throw new RangeError(`There is no signal ${signal}.`);
    if (h.bytesPerSample !== 3) throw new RangeError('Only a 24-bit BDF signal can be scanned for trigger bits.');
    const changes: Low16Scan['changes'] = [];
    const empty = { changes, truncated: false };
    const n = h.recordCount;
    if (n === 0 || s.samplesPerRecord === 0 || !(s.sampleRate > 0)) return empty;
    const limit = options.limit ?? Number.POSITIVE_INFINITY;
    const abort = options.signal;
    const from = s.byteOffset;
    const end = from + s.samplesPerRecord * h.bytesPerSample;
    const between = h.recordBytes - end + from;
    const perRead = between >= SKIP_BYTES ? 1 : Math.max(1, Math.floor(READ_BYTES / h.recordBytes));
    const ranges = recordRanges(h, 0, n, perRead, [{ from, end }]);
    let run = 0;
    let truncated = false;
    let previous = 0;
    let r0 = 0;
    let since = scanNow();
    const pause = async () => {
      await nextTask();
      abort?.throwIfAborted();
      since = scanNow();
    };
    outer: for await (const bytes of readAhead(this.bulk, ranges, 16, 32 << 20, abort)) {
      abort?.throwIfAborted();
      const count = Math.min(perRead, n - r0);
      for (let k = 0; k < count; k++) {
        const r = r0 + k;
        if (r === this.segments[run].endRecord) run++;
        const segment = this.segments[run];
        const base = k * h.recordBytes + s.byteOffset - from;
        for (let j = 0; j < s.samplesPerRecord; j++) {
          const p = base + 3 * j;
          const value = bytes[p] | (bytes[p + 1] << 8);
          if (value !== previous) {
            if (value !== 0) {
              if (changes.length >= limit) {
                truncated = true;
                break outer;
              }
              const uncertain = r === 0 && j === 0 ? 'initial' : j === 0 && r === segment.firstRecord ? 'gap' : undefined;
              const start = segment.start + (r - segment.firstRecord) * h.recordDuration;
              changes.push({ onset: start + j / s.sampleRate, value, ...(uncertain ? { uncertain } : {}) });
            }
            previous = value;
          }
          if ((j & 4095) === 4095 && scanNow() - since > SCAN_STEP_MS) await pause();
        }
        if (scanNow() - since > SCAN_STEP_MS) await pause();
      }
      r0 += count;
    }
    return { changes, truncated };
  }

  /** Index of the last record whose written onset is <= t (or 0). */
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

  private runAt(value: number, key: 'start' | 'firstRecord'): number {
    let lo = 0;
    let hi = this.segments.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (this.segments[mid][key] <= value) lo = mid;
      else hi = mid - 1;
    }
    return lo;
  }

  /** Convert a written time to the signal clock, including times from a separate scoring file. */
  signalTime(t: number): number {
    if (!this.header.isPlus || !this.samplePeriod || !this.recordOnsets.length) return t;
    const r = this.recordAt(t);
    const run = this.runAt(r, 'firstRecord');
    const segment = this.segments[run];
    const dur = this.header.recordDuration;
    const start = segment.start + (r - segment.firstRecord) * dur;
    const written = this.recordOnsets[r];
    // Adding a decimal duration can put a shared stage boundary one floating point step
    // to either side of the same written record start.
    const rounding = 2 * Number.EPSILON * Math.abs(t);
    if (t - written <= rounding && t >= written) return start;
    // A real pause has the same length on both clocks unless it is long enough to take back
    // the drift before it. Join the two clocks continuously either way: a sudden change of
    // offset here could put the end of a short mark before its start.
    const last = written + dur - this.samplePeriod;
    if (r + 1 < segment.endRecord && t > last) {
      // Between the last sample and the next contiguous record, interpolate the clock correction.
      const next = this.recordOnsets[r + 1];
      if (next - t <= rounding) return segment.start + (r + 1 - segment.firstRecord) * dur;
      if (next !== written + dur) return start + dur - this.samplePeriod * ((next - t) / (next - last));
    }
    if (r + 1 === segment.endRecord && r + 1 < this.recordOnsets.length) {
      // Across a pause, interpolate between the end of this run and the start of the next one.
      // When the next run starts at its written time, the drift correction is taken back over
      // the pause rather than in one backward step at its end.
      const writtenEnd = written + dur;
      const nextWritten = this.recordOnsets[r + 1];
      if (t > writtenEnd && nextWritten > writtenEnd) {
        if (nextWritten - t <= rounding) return this.segments[run + 1].start;
        const signalEnd = start + dur;
        const part = (t - writtenEnd) / (nextWritten - writtenEnd);
        return signalEnd + (this.segments[run + 1].start - signalEnd) * part;
      }
    }
    return t + (start - written);
  }

  /** Locate a sample on the signal clock. In a pause, use the last record before it. */
  private samplePosition(t: number) {
    if (!this.header.isPlus) {
      const record = this.recordAt(t);
      return { run: 0, record, anchor: this.recordOnsets[record] };
    }
    const run = this.runAt(t, 'start');
    const s = this.segments[run];
    const offset = Math.max(0, Math.floor((t - s.start) / this.header.recordDuration));
    return { run, record: Math.min(s.endRecord - 1, s.firstRecord + offset), anchor: s.start };
  }

  /**
   * Physical values of several signals over [t0, t1) seconds, each on its own uniform sample grid. Samples that
   * fall in a recording gap are NaN. Only the bytes of these signals are read, and what lies between them where that
   * is less than SKIP_BYTES. The bytes are decoded as they come, so a long read never has all of them in memory.
   *
   * The grid sits on the sample times of the run at `gridAt`. Only run starts are rounded to it, so a read with a
   * margin before `gridAt` gives the same samples from there on as a read that starts at `gridAt`.
   */
  async readTime(signals: number[], t0: number, t1: number, gridAt = t0, { past = false, signal }: ReadOptions = {}): Promise<TimeRead[]> {
    const h = this.header;
    const dur = h.recordDuration;
    const empty = () => signals.map((i) => ({ t0, sampleRate: h.signals[i].sampleRate, data: new Float32Array(0) }));
    if (h.recordCount === 0 || t1 <= t0 || dur <= 0 || signals.length === 0) return empty();
    const { record: first, run: firstRun } = this.samplePosition(t0);
    const { anchor } = this.samplePosition(gridAt);
    // The first record after t1 can round onto a sample inside the requested interval. Read it and let the
    // per-sample bounds below decide whether it contributes; records further away cannot round back into range.
    const last = Math.min(h.recordCount - 1, this.samplePosition(t1).record + 1);
    const rows = signals.map((i) => {
      const s = h.signals[i];
      const fs = s.sampleRate;
      // A margin before gridAt may start a fraction of a sample early, so that rounding never drops its first sample.
      const startIdx = t0 < gridAt ? Math.floor((t0 - anchor) * fs + GRID_TOLERANCE) : Math.ceil((t0 - anchor) * fs - GRID_TOLERANCE);
      const gridT0 = anchor + startIdx / fs;
      const len = Math.max(0, Math.ceil((t1 - gridT0) * fs - GRID_TOLERANCE));
      const breaks: number[] = [];
      const runStart = (run: number) => Math.round((this.segments[run].start - anchor) * fs) - startIdx;
      for (let run = firstRun + 1; run < this.segments.length && this.segments[run].firstRecord <= last; run++) {
        const k0 = runStart(run);
        if (k0 > 0 && k0 < len && this.segments[run].start > this.segments[run - 1].end) breaks.push(k0);
      }
      return { s, t0: gridT0, sampleRate: fs, data: new Float32Array(len).fill(Number.NaN), breaks, runStart };
    });
    let run = firstRun;
    const decode = ({ s, t0: gridT0, sampleRate: fs, data: out, runStart }: (typeof rows)[0], bytes: Uint8Array, r: number, at: number) => {
      const { bitValue, offset } = s;
      // Integer offsets prevent even a half-sample tie at a gap from splitting a later record.
      const k0 = h.isPlus
        ? runStart(run) + (r - this.segments[run].firstRecord) * s.samplesPerRecord
        : Math.round((this.recordOnsets[r] - gridT0) * fs);
      // Straight from the bytes: a page can hold tens of millions of samples, and a DataView for each record is slow.
      const k1 = Math.min(out.length, k0 + s.samplesPerRecord);
      let k = Math.max(0, k0);
      let p = at + (k - k0) * h.bytesPerSample;
      if (h.bytesPerSample === 2) {
        for (; k < k1; k++, p += 2) out[k] = bitValue * (offset + (((bytes[p] | (bytes[p + 1] << 8)) << 16) >> 16));
      } else {
        for (; k < k1; k++, p += 3) out[k] = bitValue * (offset + (((bytes[p] | (bytes[p + 1] << 8) | (bytes[p + 2] << 16)) << 8) >> 8));
      }
    };
    // Signals with little between them share a range.
    const parts: { from: number; end: number; rows: typeof rows }[] = [];
    for (const row of [...rows].sort((a, b) => a.s.byteOffset - b.s.byteOffset)) {
      const from = row.s.byteOffset;
      const end = from + row.s.samplesPerRecord * h.bytesPerSample;
      const part = parts.at(-1);
      if (part && from - part.end < SKIP_BYTES) {
        part.end = Math.max(part.end, end);
        part.rows.push(row);
      } else {
        parts.push({ from, end, rows: [row] });
      }
    }
    // The bytes from the last range of a record to the first one of the next.
    const between = h.recordBytes - parts[parts.length - 1].end + parts[0].from;
    const perRead = parts.length > 1 || between >= SKIP_BYTES ? 1 : Math.max(1, Math.floor(READ_BYTES / h.recordBytes));
    // Parts of a record are consecutive, so all rows advance through the same runs.
    let r0 = first;
    let turn = 0;
    const source = past || (last - first + 1) * h.recordBytes > CACHE_BYTES / 2 ? this.bulk : this.source;
    for await (const bytes of readAhead(source, recordRanges(h, first, last + 1, perRead, parts), WINDOW_READS, 32 << 20, signal)) {
      const { from, rows: here } = parts[turn];
      const end = Math.min(last + 1, r0 + perRead);
      for (let r = r0; r < end; r++) {
        if (r === this.segments[run].endRecord) run++;
        for (const row of here) decode(row, bytes, r, (r - r0) * h.recordBytes + row.s.byteOffset - from);
      }
      if (++turn === parts.length) {
        turn = 0;
        r0 = end;
      }
      signal?.throwIfAborted();
    }
    return rows.map(({ t0, sampleRate, data, breaks }) => ({ t0, sampleRate, data, breaks }));
  }
}

/** The bytes to read for `parts` of the records from `first` to before `end`, with `perRead` records in a range. */
function* recordRanges(h: EdfHeader, first: number, end: number, perRead: number, parts: { from: number; end: number }[]) {
  for (let r = first; r < end; r += perRead) {
    const others = (Math.min(perRead, end - r) - 1) * h.recordBytes;
    for (const part of parts) yield { offset: h.headerBytes + r * h.recordBytes + part.from, length: others + part.end - part.from };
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

function scanNow(): number {
  return typeof performance !== 'undefined' ? performance.now() : Date.now();
}

/**
 * Keep the header rate and every sample. A signal clock ahead of the written end can eat into
 * the next pause. Carry a pause more than half a sample shorter forward. When one is longer or no
 * more than half a sample shorter, there is room to start the next run at its written start without
 * hiding a sample or making the pause negative. A signal clock behind the written end does not eat into the pause, so it is carried.
 * TALs stay untouched.
 */
function buildSegments(onsets: Float64Array, header: EdfHeader, fastest: number, warnings: string[]): Segment[] {
  const n = onsets.length;
  if (n === 0) return [];
  const dur = header.recordDuration;
  if (!header.isPlus) return [{ firstRecord: 0, endRecord: n, start: 0, end: onsets[n - 1] + dur }];

  const segments: Segment[] = [];
  const eps = contiguityTolerance(header);
  // The 100 ns tolerance floor must not swallow a whole sample at very high rates. A decimal
  // subtraction may land a hair either side of an exact half-sample tie; allow one nanosecond.
  const tie = 1e-9;
  const pauseLimit = Math.min(eps, (1 - GRID_TOLERANCE) / fastest);
  const earlyLimit = eps + tie;
  const lateLimit = pauseLimit + tie;
  let first = 0;
  let start = onsets[0];
  let drift = 0;
  for (let r = 1; r < n; r++) {
    const previousEnd = onsets[r - 1] + dur;
    if (onsets[r] < previousEnd - earlyLimit) {
      throw new EdfError('BAD_TAL', `Data record ${r + 1} starts before the previous record ends; records must follow in time.`);
    }
    const gap = onsets[r] - previousEnd;
    if (gap > lateLimit) {
      const end = fastest ? start + (r - first) * dur : previousEnd;
      segments.push({ firstRecord: first, endRecord: r, start, end });
      const carried = end - previousEnd;
      const reset = carried > 0 && gap + eps >= carried;
      start = reset ? Math.max(onsets[r], end) : onsets[r] + carried;
      first = r;
    }
    drift = Math.max(drift, Math.abs(start + (r - first) * dur - onsets[r]));
  }
  const end = fastest ? start + (n - first) * dur : onsets[n - 1] + dur;
  segments.push({ firstRecord: first, endRecord: n, start, end });
  if (!header.discontinuous && dur > 0 && segments.length > 1) {
    warnings.push(`The file is marked continuous (${header.variant}) but ${segments.length - 1} record boundaries are not contiguous. The recorded pauses are shown.`);
  }
  if (fastest && drift > 0.5 / fastest + tie) {
    const amount = drift >= 1 ? `${Number(drift.toPrecision(4))} s` : `${Number((drift * 1000).toPrecision(4))} ms`;
    warnings.push(`${CLOCK_WARNING} Traces and marks follow the sample rate in the header. The page clock can be off by up to about ${amount}.`);
  }
  return segments;
}
