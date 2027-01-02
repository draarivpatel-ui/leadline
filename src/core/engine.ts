/**
 * The viewer engine: everything the UI asks for, as plain async methods on data that can cross a Worker
 * boundary (numbers, strings and typed arrays). `worker.ts` exposes it inside a Web Worker; it also runs as is
 * in Node for tests.
 */
import { PowerAccumulator, POWER_SEGMENT_S, bandPowerValues, powerFmax, type PowerBandValue } from './dsp/bandpower';
import { decimateMinMax } from './dsp/decimate';
import { applyChainAll, DEFAULT_FILTERS, designChain, roundingNoise, settleSamples, type FilterSettings, type Sos } from './dsp/iir';
import { segments } from './dsp/spectrogram';
import { CACHE_BYTES, cachedSource } from './edf/cached';
import { EdfError } from './edf/errors';
import type { ParseOptions, SignalHeader, Variant } from './edf/header';
import { EdfRecording, GRID_TOLERANCE, type ReadOptions, type Segment } from './edf/recording';
import { blobSource, type ByteSource } from './edf/source';
import { BIOSEMI_STATUS_SOURCE, biosemiStatusSignal, readBiosemiStatusTriggers } from './edf/status';
import type { Annotation } from './edf/tal';
import { buildHypnogram, type Hypnogram } from './hypnogram';
import { buildMontages, EOG_MAX_HIGHPASS, parseElectrode, type ChannelKind, type Derivation, type Montage, type MontageId } from './montage';
import { nextTask } from './next-task';

export const API_VERSION = 1;

export interface SignalInfo {
  index: number;
  label: string;
  unit: string;
  sampleRate: number;
  transducer: string;
  prefiltering: string;
  physicalMin: number;
  physicalMax: number;
}

export interface MontageInfo {
  id: MontageId;
  name: string;
  count: number;
  note?: string;
}

export interface RecordingInfo {
  apiVersion: number;
  fileName: string;
  fileBytes: number;
  variant: Variant;
  /** Local wall-clock start, "YYYY-MM-DDTHH:MM:SS" (EDF stores no time zone). */
  start: string;
  startMs: number;
  /** Set when the file does not say on which day it was recorded: only the time of `start` and `startMs` counts. */
  dateUnknown?: boolean;
  /** Seconds from the header start to the end of the last record. */
  duration: number;
  recordDuration: number;
  recordCount: number;
  signals: SignalInfo[];
  segments: Segment[];
  montages: MontageInfo[];
  annotationCount: number;
  /** True when the header has the narrow BioSemi Status layout Leadline can decode. */
  hasBioSemiStatus: boolean;
  warnings: string[];
}

export interface Settings {
  montage: MontageId;
  filters: FilterSettings;
  /** Signal indices left out of the average reference. Signals outside the average set are ignored. */
  averageExcludedSignals: number[];
}

/** setSettings accepts partial filters and reference exclusions; untouched fields keep their values. */
export type SettingsPatch = { montage?: MontageId; filters?: Partial<FilterSettings>; averageExcludedSignals?: number[] };

export interface WindowRequest {
  /** Seconds after the recording start. */
  start: number;
  duration: number;
  /** Pixel columns the window is drawn into. */
  width: number;
  /** Indices into the current montage's derivations; all when omitted. */
  derivations?: number[];
}

export interface ChannelWindow {
  label: string;
  unit: string;
  sampleRate: number;
  group?: string;
  /** Which filters the row gets: 'eeg' all, 'eog' with the high-pass capped at 0.3 Hz, 'other' none. */
  kind: ChannelKind;
  mode: 'minmax' | 'raw';
  /** See Decimated in dsp/decimate.ts. */
  t0: number;
  dt: number;
  columns: number;
  data: Float32Array;
  /** Raw sample indices where a new recording segment starts, even without an intervening NaN. */
  breaks?: number[];
  /**
   * Chosen filters this row was drawn without: a cutoff at or above its Nyquist frequency, every filter on a row
   * that is not EEG ("all filters (not an EEG channel)"), or an EOG high-pass above 0.3 Hz. Empty when the row
   * shows exactly what the filter settings say.
   */
  skippedFilters: string[];
  /** Rounding noise the filters can leave on a row that never changes, in its unit. 0 for a row without filters. */
  noise: number;
  /**
   * Set when the recorded signal keeps one value for more than 98 percent of the window. The amplitude of a filtered row
   * (98 percent of its values are below it) is then what the filters spread from a signal further on or back.
   */
  still?: boolean;
}

export interface WindowResult {
  start: number;
  duration: number;
  channels: ChannelWindow[];
  /** Milliseconds spent reading, deriving, filtering and decimating. */
  elapsedMs: number;
}

export interface SpectrogramRequest {
  derivation: number;
  start: number;
  duration: number;
  /** Segment length in seconds (rounded to samples). Default 2 s. */
  segment?: number;
  /** Fraction of a segment shared with the next, 0 to 0.9. Default 0.5. */
  overlap?: number;
  /** Highest frequency returned, Hz. Default the Nyquist frequency. */
  fmax?: number;
  /** Average neighbouring segments down to at most this many time columns. */
  columns?: number;
  /** Apply the current display filters first. Default false (power of the derived signal). */
  filtered?: boolean;
}

export interface SpectrogramTile {
  label: string;
  sampleRate: number;
  /** Centre time of each column, seconds after the recording start. */
  times: Float64Array;
  freqs: Float64Array;
  /** Row-major [time][freq], 10*log10(PSD in unit^2/Hz). NaN where the recording has a gap. */
  db: Float32Array;
  ntime: number;
  nfreq: number;
  unit: string;
}

export interface BandPowerZoneRequest {
  /** Seconds after the recording start. */
  start: number;
  duration: number;
}

export interface BandPowerRequest {
  /** Indices into the current montage's derivations. */
  derivations: number[];
  /** Exactly two stretches, A and B. */
  zones: BandPowerZoneRequest[];
  /** Welch segment length in seconds. Default 4 s, four cycles of the lowest band edge. */
  segment?: number;
  /** Fraction of a segment shared with the next, 0 to 0.9. Default 0.5. */
  overlap?: number;
  /** Apply the current display filters first. Default false. */
  filtered?: boolean;
}

export interface BandPowerZoneResult {
  start: number;
  duration: number;
  /** True when no complete Welch segment fits, so the lowest band has no honest number. */
  tooShort: boolean;
  /** Complete Welch segments whose mean power went into the result. */
  validFrames: number;
  /** Complete segments left out because they touched a recording gap or another NaN. */
  gappedFrames: number;
  /** Complete segments left out because they touched the settling part of a filter run. */
  settlingFrames: number;
  /** Seconds of the requested stretch inside the settling part of a filter run. */
  settlingSeconds: number;
  /** Settling margin used at either end of a filter run, seconds. */
  settlingMarginSeconds: number;
  /** True when the uncapped filter impulse response needs longer than settlingMarginSeconds. */
  settlingMarginCapped: boolean;
  /** Seconds of the requested stretch where the recording itself has a gap. */
  gapSeconds: number;
  /** Seconds in unchanged runs of at least one second in the derived signal before filtering. */
  flatSeconds: number;
  /** Seconds where at least one input signal of the derivation sat at a digital limit. */
  clippedSeconds: number;
  /** Power in the measured 0.5 to 30 Hz range, unit^2. NaN when the range is incomplete or no frame is usable. */
  totalPower: number;
  bands: PowerBandValue[];
}

export interface BandPowerChannelResult {
  derivation: number;
  label: string;
  unit: string;
  sampleRate: number;
  kind: ChannelKind;
  skippedFilters: string[];
  nperseg: number;
  noverlap: number;
  zones: BandPowerZoneResult[];
}

export interface BandPowerResult {
  montage: MontageId;
  filters: FilterSettings;
  filtered: boolean;
  segment: number;
  overlap: number;
  channels: BandPowerChannelResult[];
}

export interface AnnotationItem extends Annotation {
  /** Original times when adjusted, relative to the recording header after aligning any added file. */
  writtenOnset?: number;
  writtenDuration?: number | null;
  /** 'recording' for the file's own annotations, the Status channel for decoded triggers, else the added annotation file's name. */
  source: string;
  /** The low 16-bit value when this mark was decoded from a BioSemi Status channel. */
  trigger?: number;
}

export interface StatusTriggerScanResult {
  /** 'none' when the layout is not certainly BioSemi, 'limited' when exactly the kept limit is known not to be all. */
  state: 'none' | 'complete' | 'limited';
  /** Trigger marks kept and returned. */
  count: number;
  /** The most trigger marks kept. */
  limit: number;
  triggers: AnnotationItem[];
}

export interface OpenOptions extends ParseOptions {
  onProgress?: (fraction: number) => void;
}

/** The longest settle margin read on each side of a window, seconds. Very low high-pass cutoffs are clipped. */
const MAX_MARGIN_S = 120;
/** Longest window one readWindow call draws, seconds, and the widest, in columns. */
export const MAX_WINDOW_S = 600;
export const MAX_WIDTH = 8192;
/** A noisy Status channel is cut off here rather than being allowed to fill the tab with marks. */
export const STATUS_TRIGGER_LIMIT = 100000;
/** Long work is cut into steps of about this many milliseconds, so that a request for a window waits no longer. */
const STEP_MS = 8;

export class Engine {
  /** Seconds of signal one spectrogram chunk reads. Tests lower it to cover several chunks in a short file. */
  static CHUNK_S = 600;
  private rec: EdfRecording;
  private name: string;
  private montages: Montage[];
  private settings: Settings;
  private extra: AnnotationItem[] = [];
  private triggers: AnnotationItem[] = [];
  private chains = new Map<string, Chain>();

  private constructor(rec: EdfRecording, name: string) {
    this.rec = rec;
    this.name = name;
    this.montages = buildMontages(rec.header.signals);
    this.settings = { montage: 'referential', filters: { ...DEFAULT_FILTERS }, averageExcludedSignals: [] };
  }

  static async open(file: Blob | ByteSource, name = file instanceof Blob && 'name' in file ? String((file as File).name) : 'recording', options: OpenOptions = {}): Promise<Engine> {
    const raw = file instanceof Blob ? blobSource(file) : file;
    const cached = cachedSource(raw);
    // A file that fits into the cache is scanned through it, so the first pages find their bytes there. A larger one
    // would only pass through and be copied on the way.
    const rec = await EdfRecording.open(cached, { ...options, bulkSource: raw.size > CACHE_BYTES ? raw : cached });
    if (rec.header.recordCount === 0) {
      throw new EdfError('NO_SIGNALS', 'The file contains no complete data records.');
    }
    if (rec.signals.length === 0 && rec.annotations.length === 0) {
      throw new EdfError('NO_SIGNALS', 'The file holds neither signals nor annotations.');
    }
    return new Engine(rec, name);
  }

  info(): RecordingInfo {
    const h = this.rec.header;
    const s = h.start;
    const p2 = (n: number) => String(n).padStart(2, '0');
    return {
      apiVersion: API_VERSION,
      fileName: this.name,
      fileBytes: this.rec.source.size,
      variant: h.variant,
      start: `${s.year}-${p2(s.month)}-${p2(s.day)}T${p2(s.hour)}:${p2(s.minute)}:${p2(s.second)}`,
      startMs: h.startMs,
      ...(s.dateUnknown ? { dateUnknown: true } : {}),
      duration: this.rec.duration,
      recordDuration: h.recordDuration,
      recordCount: h.recordCount,
      signals: this.rec.signals.map(signalInfo),
      segments: this.rec.segments,
      montages: this.montages.map((m) => ({ id: m.id, name: m.name, count: m.derivations.length, note: m.note })),
      annotationCount: this.rec.annotations.length + this.extra.length + this.triggers.length,
      hasBioSemiStatus: biosemiStatusSignal(h) !== null,
      warnings: this.rec.warnings,
    };
  }

  getSettings(): Settings {
    return structuredClone(this.settings);
  }

  setSettings(next: SettingsPatch): Settings {
    // Validate everything before changing anything, so a rejected call leaves the settings as they were.
    let montage: MontageId | undefined;
    if (next.montage) {
      const m = this.montages.find((x) => x.id === next.montage);
      if (!m) throw new RangeError(`Unknown montage "${next.montage}".`);
      if (m.derivations.length === 0) throw new RangeError(`${m.name} is not available for this recording. ${m.note ?? ''}`.trim());
      montage = next.montage;
    }
    let filters: FilterSettings | undefined;
    if (next.filters) {
      const f = { ...this.settings.filters, ...next.filters };
      for (const [k, v] of Object.entries(f)) {
        if (!(typeof v === 'number' && Number.isFinite(v) && v >= 0)) throw new RangeError(`Filter setting ${k} must be a number of at least 0.`);
      }
      if (f.highpass > 0 && f.lowpass > 0 && f.highpass >= f.lowpass) throw new RangeError('The high-pass cutoff must be below the low-pass cutoff.');
      if (!Number.isInteger(f.order) || f.order < 1) throw new RangeError('The filter order must be a whole number above 0.');
      if (f.notch > 0 && f.notchQ === 0) throw new RangeError('The notch quality factor must be above 0.');
      filters = f;
    }
    let averageExcludedSignals: number[] | undefined;
    if (next.averageExcludedSignals !== undefined) {
      if (!Array.isArray(next.averageExcludedSignals)) throw new RangeError('Average reference exclusions must be a list of signal indices.');
      const clean = [...new Set(next.averageExcludedSignals)].sort((a, b) => a - b);
      for (const index of clean) {
        if (!Number.isInteger(index) || index < 0 || index >= this.rec.header.signals.length) {
          throw new RangeError('Average reference exclusions must be signal indices in this recording.');
        }
      }
      averageExcludedSignals = clean;
    }
    if (montage !== undefined) this.settings.montage = montage;
    if (filters !== undefined) {
      this.settings.filters = filters;
      this.chains.clear();
    }
    if (averageExcludedSignals !== undefined) this.settings.averageExcludedSignals = averageExcludedSignals;
    return this.getSettings();
  }

  /** Derivations of the current montage as they are read, including the recorded-name form of an all-bad average. */
  channels(): Derivation[] {
    return this.readingMontage().derivations.map((d) => ({ ...d }));
  }

  /**
   * Reads the BioSemi Status channel after the recording is already open. The scan yields between short steps,
   * rejects when `signal` aborts, and keeps at most STATUS_TRIGGER_LIMIT marks. Its result carries the marks too,
   * so a caller can still tell which recording they belong to if the worker has moved on since the request.
   */
  async scanStatusTriggers(signal?: AbortSignal): Promise<StatusTriggerScanResult> {
    if (!biosemiStatusSignal(this.rec.header)) return { state: 'none', count: 0, limit: STATUS_TRIGGER_LIMIT, triggers: [] };
    const scan = await readBiosemiStatusTriggers(this.rec, { signal, limit: STATUS_TRIGGER_LIMIT });
    const triggers = scan.triggers.map((t) => ({
      onset: t.onset,
      duration: null,
      text: `Trigger ${t.value}${t.uncertain === 'initial' ? ' already on' : t.uncertain === 'gap' ? ' after a gap' : ''}`,
      source: BIOSEMI_STATUS_SOURCE,
      trigger: t.value,
    }));
    this.triggers = triggers;
    return { state: scan.truncated ? 'limited' : 'complete', count: triggers.length, limit: STATUS_TRIGGER_LIMIT, triggers };
  }

  /** Map both ends. A single duration can span many records with different clock offsets. */
  private signalMark(a: Annotation, source: string): AnnotationItem {
    const onset = this.rec.signalTime(a.onset);
    const writtenEnd = a.duration === null ? null : a.onset + a.duration;
    const end = writtenEnd === null ? null : this.rec.signalTime(writtenEnd);
    if (onset === a.onset && end === writtenEnd) return { ...a, source };
    return {
      source, text: a.text, onset, duration: end === null ? null : end - onset,
      writtenOnset: a.onset, writtenDuration: a.duration,
    };
  }

  annotations(range?: { start: number; end: number }): AnnotationItem[] {
    // Status triggers already have sample times. Only written marks need clock conversion.
    const all = [
      ...this.rec.annotations.map((a) => this.signalMark(a, 'recording')),
      ...this.extra.map((a) => this.signalMark(a, a.source)),
      ...this.triggers,
    ].sort((a, b) => a.onset - b.onset);
    if (!range) return all;
    return all.filter((a) => a.onset < range.end && a.onset + (a.duration ?? 0) >= range.start);
  }

  /**
   * Adds the annotations of a separate EDF+ file (for example a hypnogram scored apart from the recording),
   * shifted by the difference between the two files' header start times. `timeOnly` is set when neither file gives its
   * date: then the times of day are matched, and the file starts at most 12 hours before or after the recording.
   */
  async addAnnotationFile(file: Blob | ByteSource, name = 'annotations'): Promise<{ added: number; offset: number; timeOnly?: boolean; signalWarnings?: string[] }> {
    const raw = file instanceof Blob ? blobSource(file) : file;
    const other = await EdfRecording.open(raw);
    if (other.annotations.length === 0) throw new EdfError('BAD_TAL', `${name} contains no annotations.`);
    if (Boolean(other.header.start.dateUnknown) !== Boolean(this.rec.header.start.dateUnknown)) {
      throw new EdfError('BAD_FIELD', `${name} cannot be matched in time, because only one of the two files gives its start date.`);
    }
    const timeOnly = Boolean(other.header.start.dateUnknown);
    let offset = (other.header.startMs - this.rec.header.startMs) / 1000;
    if (timeOnly) offset -= 86400 * Math.round(offset / 86400);
    this.extra = this.extra.filter((a) => a.source !== name);
    for (const a of other.annotations) this.extra.push({ ...a, onset: a.onset + offset, source: name });
    const signalWarnings = [...new Set(other.header.signals.flatMap((s) => (s.unusableReason ? [s.unusableReason] : [])))];
    return { added: other.annotations.length, offset, ...(timeOnly ? { timeOnly } : {}), ...(signalWarnings.length ? { signalWarnings } : {}) };
  }

  hypnogram(): Hypnogram {
    return buildHypnogram(this.annotations());
  }

  async readWindow(req: WindowRequest): Promise<WindowResult> {
    const t = now();
    const width = Math.max(1, Math.floor(req.width));
    if (!Number.isFinite(width)) throw new RangeError('The window width must be a finite number of columns.');
    if (!Number.isFinite(req.start)) throw new RangeError('The window start must be a finite number of seconds.');
    if (!(req.duration > 0 && req.duration <= MAX_WINDOW_S)) throw new RangeError(`The window duration must be above 0 and at most ${MAX_WINDOW_S} s.`);
    if (req.width > MAX_WIDTH) throw new RangeError(`The window width must be at most ${MAX_WIDTH} columns.`);
    const all = this.readingMontage().derivations;
    const chosen = (req.derivations ?? all.map((_, i) => i)).map((i) => {
      if (!all[i]) throw new RangeError(`There is no derivation ${i} in this montage.`);
      return all[i];
    });
    // One sample more on each side: a line comes from the sample before the window and goes on to the one after it.
    // Without them a 1 Hz row stops up to a second short of the edge, as if the signal ended there. Rows are read by
    // rate, so one very slow row does not make the fast ones read far past the window. All reads start before the
    // first await: they take the same filters.
    const m = this.readingMontage();
    const rates = [...new Set(chosen.map((d) => d.sampleRate))];
    const draw = ({ d, x, raw, t0, breaks, skipped, noise }: DerivedRow): ChannelWindow => {
      const dec = decimateMinMax(x, t0, d.sampleRate, req.start, req.duration, width);
      const channel: ChannelWindow = { label: d.label, unit: d.unit, sampleRate: d.sampleRate, group: d.group, kind: d.kind, ...dec, skippedFilters: skipped, noise };
      const from = Math.max(0, Math.ceil((req.start - t0) * d.sampleRate - GRID_TOLERANCE));
      if (isStill(raw, from, Math.min(raw.length, from + Math.round(req.duration * d.sampleRate)))) channel.still = true;
      if (dec.mode === 'raw' && breaks.length) {
        const first = Math.round((dec.t0 - t0) * d.sampleRate);
        channel.breaks = breaks.map((i) => i - first).filter((i) => i > 0 && i < dec.data.length);
      }
      return channel;
    };
    const read = await Promise.all(
      rates.map((fs) => this.derive(m, chosen.filter((d) => d.sampleRate === fs), req.start - 1 / fs, req.start + req.duration + 1 / fs, true, draw)),
    );
    const channels = chosen.map((d) => read[rates.indexOf(d.sampleRate)].shift()!);
    return { start: req.start, duration: req.duration, channels, elapsedMs: now() - t };
  }

  /**
   * Mean Welch band power of two marked stretches. Uses the same periodic Hann, constant detrend and one-sided
   * density as spectrogram(); only the time averaging and frequency-bin sums are new. Reads each stretch in pieces.
   */
  async bandPower(req: BandPowerRequest, signal?: AbortSignal): Promise<BandPowerResult> {
    const m = this.readingMontage();
    if (!Array.isArray(req.derivations) || req.derivations.length === 0) throw new RangeError('Choose at least one derivation.');
    if (!Array.isArray(req.zones) || req.zones.length !== 2) throw new RangeError('Band power compares exactly two stretches.');
    for (const z of req.zones) {
      if (!Number.isFinite(z.start) || z.start < 0) throw new RangeError('A stretch start must be a finite number of seconds at or after 0.');
      if (!Number.isFinite(z.duration) || z.duration <= 0) throw new RangeError('A stretch duration must be a finite number of seconds above 0.');
    }
    const segment = req.segment ?? POWER_SEGMENT_S;
    const overlap = req.overlap ?? 0.5;
    if (!(segment > 0)) throw new RangeError('The band power segment must be above 0 s.');
    if (!(overlap >= 0 && overlap <= 0.9)) throw new RangeError('The band power overlap must be from 0 to 0.9.');
    const filtered = req.filtered ?? false;
    // Montage, filters and chains are taken before the first await, so a settings change cannot mix two answers.
    const chosen = req.derivations.map((index) => {
      const d = m.derivations[index];
      if (!d) throw new RangeError(`There is no derivation ${index} in this montage.`);
      return { index, d, chain: filtered ? this.chain(d) : undefined };
    });
    const filters = { ...this.settings.filters };
    const channels: BandPowerChannelResult[] = [];
    for (const one of chosen) {
      const { d, chain } = one;
      const fs = d.sampleRate;
      const nperseg = Math.max(8, Math.round(segment * fs));
      const noverlap = Math.min(nperseg - 1, Math.max(0, Math.round(nperseg * Math.min(0.9, overlap))));
      const zones: BandPowerZoneResult[] = [];
      for (const z of req.zones) zones.push(await this.powerZone(m, d, z, filtered, chain, nperseg, noverlap, signal));
      channels.push({
        derivation: one.index,
        label: d.label,
        unit: d.unit,
        sampleRate: fs,
        kind: d.kind,
        skippedFilters: filtered && chain ? chain.skipped : [],
        nperseg,
        noverlap,
        zones,
      });
    }
    return { montage: m.id, filters, filtered, segment, overlap, channels };
  }

  /** One derivation over one stretch. The overlap between read chunks is used for Welch frames, never counted twice. */
  private async powerZone(
    m: Montage,
    d: Derivation,
    z: BandPowerZoneRequest,
    filtered: boolean,
    chain: Chain | undefined,
    nperseg: number,
    noverlap: number,
    signal?: AbortSignal,
  ): Promise<BandPowerZoneResult> {
    const fs = d.sampleRate;
    const step = nperseg - noverlap;
    let acc: PowerAccumulator | undefined;
    const start = Math.max(0, z.start);
    const end = Math.min(this.rec.duration, z.start + z.duration);
    const quality = newQuality(fs);
    const settle = filtered && chain ? chain.margin : 0;
    let settlingFrames = 0;
    let settlingSeconds = 0;
    let changes = false;
    const framesPerChunk = Math.max(1, Math.floor((fs * Engine.CHUNK_S) / step));
    const advance = (framesPerChunk * step) / fs;
    let since = now();
    const pause = async () => {
      await nextTask();
      signal?.throwIfAborted();
      since = now();
    };
    for (let c0 = start; c0 < end - 1e-9; c0 += advance) {
      const c1 = Math.min(end, c0 + ((framesPerChunk - 1) * step + nperseg) / fs);
      const [row] = await this.derive(m, [d], c0, c1, filtered, (r) => r, chain && [chain], c0, { past: true, signal }, true);
      const { x, raw, t0, breaks } = row;
      const finiteRuns = runsOf(raw, breaks);
      const settling = filterSettlingIntervals(finiteRuns.map(([i, j]) => ({ start: t0 + i / fs, end: t0 + j / fs })), settle);
      const i0 = Math.min(x.length, Math.max(0, Math.ceil((c0 - t0) * fs - GRID_TOLERANCE)));
      const i1 = Math.min(x.length, Math.ceil((c1 - t0) * fs - GRID_TOLERANCE));
      const count = i1 - i0 < nperseg ? 0 : Math.floor((i1 - i0 - noverlap) / step);
      if (count > 0) {
        const accumulator = (acc ??= new PowerAccumulator({ fs, nperseg, noverlap, fmax: powerFmax(fs) }));
        let run = 0;
        for (let k = 0; k < count; k++) {
          const first = i0 + k * step;
          const after = first + nperseg;
          while (run < finiteRuns.length && finiteRuns[run][1] < after) run++;
          const frameStart = t0 + first / fs;
          const frameEnd = frameStart + nperseg / fs;
          // A segment has to sit inside one finite run. Anything else touches a recording gap or a bad sample.
          if (run >= finiteRuns.length || finiteRuns[run][0] > first) accumulator.skip();
          else if (touchesFilterSettling(settling, frameStart, frameEnd)) settlingFrames++;
          else if (accumulator.add(x, first)) changes ||= !isConstant(raw, first, first + nperseg);
        }
      }
      // Quality belongs to the whole marked stretch. Chunks overlap so overlapping Welch frames can finish;
      // this non-overlapping part is scanned exactly once.
      const scanEnd = Math.min(end, c0 + advance);
      settlingSeconds += filterSettlingSeconds(settling, c0, scanEnd);
      const q0 = Math.min(raw.length, Math.max(0, Math.ceil((c0 - t0) * fs - GRID_TOLERANCE)));
      const q1 = Math.min(raw.length, Math.ceil((scanEnd - t0) * fs - GRID_TOLERANCE));
      if (this.rec.segments.some((segment) => Math.abs(segment.start - c0) * fs <= 1 + GRID_TOLERANCE)) {
        quality.flatValue = Number.NaN;
        quality.flatRun = 0;
      }
      scanQuality(quality, row, q0, q1);
      if (now() - since > STEP_MS) await pause();
    }
    const mean = acc?.mean() ?? null;
    // Nothing changes in any segment used: what is left is the filters' rounding or fading tail, not recorded power.
    if (!changes) mean?.fill(0);
    const bands = bandPowerValues(acc?.freqs ?? new Float64Array(0), mean, fs / 2);
    const totalPower = bands.every((b) => b.complete && Number.isFinite(b.absolute)) ? bands.reduce((sum, b) => sum + b.absolute, 0) : Number.NaN;
    const framesTried = (acc?.validFrames ?? 0) + (acc?.badFrames ?? 0) + settlingFrames;
    return {
      start,
      duration: Math.max(0, end - start),
      tooShort: framesTried === 0,
      validFrames: acc?.validFrames ?? 0,
      gappedFrames: acc?.badFrames ?? 0,
      settlingFrames,
      settlingSeconds,
      settlingMarginSeconds: settle,
      settlingMarginCapped: !!(chain?.marginCapped),
      gapSeconds: gapSeconds(this.rec.segments, start, end),
      flatSeconds: quality.flatSamples / fs,
      clippedSeconds: quality.clippedSamples / fs,
      totalPower,
      bands,
    };
  }

  /**
   * Works in short steps, and a readWindow is answered between them. After `signal` aborts it reads nothing more and
   * rejects with the reason.
   */
  async spectrogram(req: SpectrogramRequest, signal?: AbortSignal): Promise<SpectrogramTile> {
    // The montage and filters are read once, so a settings change while the night is being read cannot mix two.
    const m = this.readingMontage();
    const d = m.derivations[req.derivation];
    if (!d) throw new RangeError(`There is no derivation ${req.derivation} in this montage.`);
    const filtered = req.filtered ?? false;
    const chain = filtered ? this.chain(d) : undefined;
    const fs = d.sampleRate;
    const nperseg = Math.max(8, Math.round((req.segment ?? 2) * fs));
    const noverlap = Math.min(nperseg - 1, Math.max(0, Math.round(nperseg * Math.min(0.9, req.overlap ?? 0.5))));
    const step = nperseg - noverlap;
    const fmax = Math.min(req.fmax ?? fs / 2, fs / 2);
    if (!(fmax > 0)) throw new RangeError('The spectrogram fmax must be above 0 Hz.');
    const start = Math.max(0, req.start);
    const end = Math.min(this.rec.duration, req.start + req.duration);
    // Read in chunks so a whole night never needs to be in memory at once, and keep only the bins up to fmax.
    const framesPerChunk = Math.max(1, Math.floor((fs * Engine.CHUNK_S) / step));
    const times: number[] = [];
    let psd: Float64Array[] = [];
    let prepared: ReturnType<typeof segments> | undefined;
    let freqs: Float64Array = new Float64Array(0);
    let nfreq = 0;
    let since = now();
    const pause = async () => {
      await nextTask();
      signal?.throwIfAborted();
      since = now();
    };
    // The last sample of a frame can be in range even if the next sample falls past the end.
    for (let c0 = start; c0 + (nperseg - 1) / fs < end; c0 += (framesPerChunk * step) / fs) {
      const c1 = Math.min(end, c0 + ((framesPerChunk - 1) * step + nperseg) / fs);
      const [{ x, t0, breaks }] = await this.derive(m, [d], c0, c1, filtered, (row) => row, chain && [chain], c0, { past: true, signal });
      // A filtered read carries settle margins on both sides; the frames come from [c0, c1) only.
      // The grid sits on c0's record, so this is the sample that an unfiltered read starts with.
      const i0 = Math.min(x.length, Math.max(0, Math.ceil((c0 - t0) * fs - GRID_TOLERANCE)));
      // Like readTime, stop at the first sample at or after the exclusive end.
      const i1 = Math.min(x.length, Math.ceil((c1 - t0) * fs - GRID_TOLERANCE));
      const count = i1 - i0 < nperseg ? 0 : Math.floor((i1 - i0 - noverlap) / step);
      prepared ??= segments({ fs, nperseg, noverlap, fmax });
      const { freqs: wanted, density } = prepared;
      freqs = wanted;
      nfreq = freqs.length;
      if (count === 0) break;
      let gap = 0;
      for (let k = 0; k < count; k++) {
        times.push(t0 + i0 / fs + (k * step + nperseg / 2) / fs);
        const row = new Float64Array(nfreq);
        const first = i0 + k * step;
        density(x, first, row);
        while (gap < breaks.length && breaks[gap] <= first) gap++;
        if (gap < breaks.length && breaks[gap] < first + nperseg) row.fill(Number.NaN);
        psd.push(row);
        if (now() - since > STEP_MS) await pause();
      }
    }
    // Optional averaging of neighbouring columns (in linear power).
    let outTimes = times;
    if (req.columns && times.length > req.columns) {
      const groups = req.columns;
      const merged: Float64Array[] = [];
      const mt: number[] = [];
      for (let g = 0; g < groups; g++) {
        const a = Math.floor((g * times.length) / groups);
        const b = Math.floor(((g + 1) * times.length) / groups);
        const acc = new Float64Array(nfreq);
        let n = 0;
        for (let k = a; k < b; k++) {
          if (Number.isNaN(psd[k][0])) continue;
          for (let f = 0; f < nfreq; f++) acc[f] += psd[k][f];
          n++;
        }
        if (n === 0) acc.fill(Number.NaN);
        else for (let f = 0; f < nfreq; f++) acc[f] /= n;
        merged.push(acc);
        mt.push((times[a] + times[b - 1]) / 2);
        if (now() - since > STEP_MS) await pause();
      }
      psd = merged;
      outTimes = mt;
    }
    const db = new Float32Array(outTimes.length * nfreq);
    for (const [k, row] of psd.entries()) {
      for (let f = 0; f < nfreq; f++) db[k * nfreq + f] = 10 * Math.log10(Math.max(row[f], 1e-30));
      if (Number.isNaN(row[0])) db.fill(Number.NaN, k * nfreq, (k + 1) * nfreq);
      if (now() - since > STEP_MS) await pause();
    }
    return { label: d.label, sampleRate: fs, times: Float64Array.from(outTimes), freqs, db, ntime: outTimes.length, nfreq, unit: d.unit };
  }

  /**
   * Physical values of the given derivations over [t0, t1), montage applied and optionally filtered. All have one
   * sample rate. `use` gets each row and returns what to keep of it, so the full rows of a long window are never in
   * memory together.
   */
  private async derive<T>(m: Montage, list: Derivation[], t0: number, t1: number, filtered: boolean, use: (row: DerivedRow) => T, given?: Chain[], gridAt?: number, how?: ReadOptions, withSources = false): Promise<T[]> {
    // Chains are taken before the first await: setSettings may run while the samples are being read.
    const chains = filtered ? (given ?? list.map((d) => this.chain(d))) : [];
    const margin = Math.max(0, ...chains.map((c) => c.margin));
    const a = Math.max(0, t0 - margin);
    const b = Math.min(this.rec.duration, t1 + margin);
    const need = new Set<number>();
    for (const d of list) {
      need.add(d.plus);
      if (typeof d.minus === 'number') need.add(d.minus);
      if (d.minus === 'average') m.averageOf.forEach((i) => need.add(i));
    }
    const ids = [...need];
    const reads = await this.rec.readTime(ids, a, b, gridAt ?? t0, how);
    const byId = new Map(ids.map((id, k) => [id, reads[k]]));
    let avg: Float64Array | null = null;
    const average = (length: number) => {
      const parts = m.averageOf.map((i) => byId.get(i)!.data);
      if (parts.length === 0) return new Float64Array(length);
      if (avg) return avg;
      const n = Math.min(...parts.map((p) => p.length));
      avg = new Float64Array(n);
      for (const p of parts) for (let k = 0; k < n; k++) avg[k] += p[k];
      for (let k = 0; k < n; k++) avg[k] /= parts.length;
      return avg;
    };
    const unfiltered = (d: Derivation) => {
      const plus = byId.get(d.plus)!.data;
      const ref = typeof d.minus === 'number' ? byId.get(d.minus)!.data : d.minus === 'average' ? average(plus.length) : null;
      if (!ref) return plus;
      const x = new Float64Array(plus.length);
      for (let k = 0; k < x.length; k++) x[k] = plus[k] - (k < ref.length ? ref[k] : Number.NaN);
      return x;
    };
    const out: T[] = [];
    for (let i = 0; i < list.length; ) {
      // Rows with the same filters go through them four at a time (see sosfilt4).
      const c = chains[i];
      let end = i + 1;
      while (end < list.length && end < i + 4 && chains[end] === c) end++;
      const rows = list.slice(i, end);
      const xs = rows.map(unfiltered);
      const { t0: first, breaks = [] } = byId.get(rows[0].plus)!;
      const ys = c?.stages.length ? filterRuns(c.stages, xs, breaks) : xs;
      rows.forEach((d, k) => {
        const ids = new Set<number>([d.plus]);
        if (typeof d.minus === 'number') ids.add(d.minus);
        if (d.minus === 'average') m.averageOf.forEach((i) => ids.add(i));
        const sources = withSources
          ? [...ids].map((id) => {
              const s = this.rec.header.signals[id];
              return {
                data: byId.get(id)!.data,
                low: Math.fround(s.bitValue * (s.offset + s.digitalMin)),
                high: Math.fround(s.bitValue * (s.offset + s.digitalMax)),
              };
            })
          : [];
        out.push(use({ d, x: ys[k], raw: xs[k], t0: first, breaks, skipped: c ? c.skipped : [], noise: c?.noise ? c.noise * largestOf(xs[k]) : 0, sources }));
      });
      i = end;
    }
    return out;
  }

  /** The filter chain one derivation gets, by its rate and kind (see ChannelKind). */
  private chain(d: Derivation): Chain {
    const key = `${d.sampleRate}|${d.kind}`;
    let c = this.chains.get(key);
    if (!c) {
      const f = this.settings.filters;
      const fs = d.sampleRate;
      if (d.kind === 'other') {
        const any = f.highpass > 0 || f.lowpass > 0 || f.notch > 0;
        c = { stages: [], skipped: any ? ['all filters (not an EEG channel)'] : [], margin: 0, marginCapped: false, noise: 0 };
      } else {
        const capped = d.kind === 'eog' && f.highpass > EOG_MAX_HIGHPASS;
        const used = capped ? { ...f, highpass: EOG_MAX_HIGHPASS } : f;
        const { stages, skipped } = designChain(used, fs);
        if (capped) skipped.unshift(`high-pass ${f.highpass} Hz (EOG keeps ${EOG_MAX_HIGHPASS} Hz)`);
        const samples = Math.max(0, ...stages.map((s) => settleSamples(s, 1e-6)));
        const marginSeconds = samples / fs;
        c = { stages, skipped, margin: Math.min(MAX_MARGIN_S, marginSeconds), marginCapped: marginSeconds > MAX_MARGIN_S, noise: stages.length ? roundingNoise(used, fs) : 0 };
      }
      this.chains.set(key, c);
    }
    return c;
  }

  private montage(): Montage {
    return this.montages.find((m) => m.id === this.settings.montage)!;
  }

  /** The current montage with the caller's bad signals left out of its average, captured as one consistent object. */
  private readingMontage(): Montage {
    const m = this.montage();
    if (m.id !== 'average' || this.settings.averageExcludedSignals.length === 0) return m;
    const excluded = new Set(this.settings.averageExcludedSignals);
    const averageOf = m.averageOf.filter((index) => !excluded.has(index));
    if (averageOf.length) return { ...m, averageOf };
    const recordedAverage = new Map<number, string>();
    for (const s of this.rec.header.signals) {
      if (parseElectrode(s.label)?.reference !== 'AVG') continue;
      const cleaned = s.label.trim().replace(/^EEG\s+/i, '').replace(/\.+$/, '').trim().replace(/\s*([-_])\s*/g, '$1');
      recordedAverage.set(s.index, /([-_ ]AVG)$/i.exec(cleaned)?.[1] ?? '-AVG');
    }
    return {
      ...m,
      averageOf,
      derivations: m.derivations.map((d) => {
        if (d.minus !== 'average') return d;
        const suffix = recordedAverage.get(d.plus);
        return { ...d, label: suffix ? d.label.replace(/-Avg$/, suffix) : d.label.replace(/-Avg$/, '') };
      }),
    };
  }
}

/** One derivation over a stretch of time. */
interface DerivedRow {
  d: Derivation;
  x: Float32Array | Float64Array;
  /** The same before the filters. */
  raw: Float32Array | Float64Array;
  /** Time of the first sample. */
  t0: number;
  breaks: number[];
  skipped: string[];
  noise: number;
  /** Unfiltered input signals behind this derivation, aligned with raw, for clipping checks. */
  sources: { data: Float32Array; low: number; high: number }[];
}

interface Chain {
  stages: Sos[];
  skipped: string[];
  margin: number;
  marginCapped: boolean;
  /** See roundingNoise. */
  noise: number;
}

/** Filters each NaN-free run separately, so no filter ever runs across a recording gap. */
function filterRuns(stages: Sos[], xs: (Float32Array | Float64Array)[], breaks: number[]): Float64Array[] {
  const runs = xs.map((x) => runsOf(x, breaks));
  // Rows of one rate have their gaps in the same places. Should they ever differ, each row is filtered alone.
  if (runs.some((r) => String(r) !== String(runs[0]))) return xs.flatMap((x) => filterRuns(stages, [x], breaks));
  if (runs[0].length === 1 && runs[0][0][0] === 0 && runs[0][0][1] === xs[0].length) return applyChainAll(stages, xs);
  const ys = xs.map((x) => new Float64Array(x.length).fill(Number.NaN));
  for (const [i, j] of runs[0]) applyChainAll(stages, xs.map((x) => x.subarray(i, j))).forEach((y, k) => ys[k].set(y, i));
  return ys;
}

type SettlingInterval = { start: number; end: number };

/** Joined settling intervals at both ends of every contiguous filtered run. */
function filterSettlingIntervals(runs: readonly Pick<Segment, 'start' | 'end'>[], settle: number): SettlingInterval[] {
  if (!(settle > 0)) return [];
  const raw: SettlingInterval[] = [];
  for (const r of runs) {
    raw.push({ start: r.start, end: Math.min(r.end, r.start + settle) });
    raw.push({ start: Math.max(r.start, r.end - settle), end: r.end });
  }
  raw.sort((a, b) => a.start - b.start);
  const out: SettlingInterval[] = [];
  for (const z of raw) {
    if (!(z.end > z.start)) continue;
    const last = out.at(-1);
    if (last && z.start <= last.end + 1e-9) last.end = Math.max(last.end, z.end);
    else out.push({ ...z });
  }
  return out;
}

/** True when a Welch frame touches the settling part at either end of a contiguous filtered run. */
function touchesFilterSettling(intervals: readonly SettlingInterval[], frameStart: number, frameEnd: number): boolean {
  return intervals.some((z) => frameStart < z.end - 1e-9 && frameEnd > z.start + 1e-9);
}

/** Seconds of [start, end) inside the settling part at either end of a contiguous filtered run. */
function filterSettlingSeconds(intervals: readonly SettlingInterval[], start: number, end: number): number {
  let seconds = 0;
  for (const z of intervals) seconds += Math.max(0, Math.min(end, z.end) - Math.max(start, z.start));
  return seconds;
}

/** First and one past the last sample of each finite run without a gap. */
function runsOf(x: Float32Array | Float64Array, breaks: number[]): [number, number][] {
  const runs: [number, number][] = [];
  let i = 0;
  let gap = 0;
  while (i < x.length) {
    while (i < x.length && !Number.isFinite(x[i])) i++;
    while (gap < breaks.length && breaks[gap] <= i) gap++;
    const end = breaks[gap] ?? x.length;
    let j = i;
    while (j < end && Number.isFinite(x[j])) j++;
    if (j > i) runs.push([i, j]);
    i = j;
  }
  return runs;
}

/** Whether one value fills more than 98 percent of the samples from `from` to before `end`; those in a gap do not count. */
function isStill(x: Float32Array | Float64Array, from: number, end: number): boolean {
  // Majority vote: a value with more than half of the votes is the one that is left.
  let value = Number.NaN;
  let votes = 0;
  for (let k = from; k < end; k++) {
    if (Number.isNaN(x[k])) continue;
    if (votes === 0) value = x[k];
    votes += x[k] === value ? 1 : -1;
  }
  if (votes <= 0) return false;
  let same = 0;
  let all = 0;
  for (let k = from; k < end; k++) {
    if (Number.isNaN(x[k])) continue;
    all++;
    if (x[k] === value) same++;
  }
  return same > 0.98 * all;
}

function isConstant(x: Float32Array | Float64Array, from: number, end: number): boolean {
  for (let k = from + 1; k < end; k++) if (x[k] !== x[from]) return false;
  return true;
}

interface QualityState {
  minFlatRun: number;
  flatSamples: number;
  clippedSamples: number;
  flatValue: number;
  flatRun: number;
}

function newQuality(fs: number): QualityState {
  return { minFlatRun: Math.max(2, Math.round(fs)), flatSamples: 0, clippedSamples: 0, flatValue: Number.NaN, flatRun: 0 };
}

/** Adds one aligned piece of a stretch to the flat and clipping counts. Runs may continue across pieces. */
function scanQuality(q: QualityState, row: DerivedRow, from: number, to: number): void {
  let nextBreak = 0;
  while (nextBreak < row.breaks.length && row.breaks[nextBreak] < from) nextBreak++;
  for (let k = from; k < to; k++) {
    while (nextBreak < row.breaks.length && row.breaks[nextBreak] === k) {
      q.flatValue = Number.NaN;
      q.flatRun = 0;
      nextBreak++;
    }
    const v = row.raw[k];
    if (Number.isNaN(v)) {
      q.flatValue = Number.NaN;
      q.flatRun = 0;
    } else {
      if (q.flatRun > 0 && v === q.flatValue) q.flatRun++;
      else {
        q.flatValue = v;
        q.flatRun = 1;
      }
      if (q.flatRun === q.minFlatRun) q.flatSamples += q.minFlatRun;
      else if (q.flatRun > q.minFlatRun) q.flatSamples++;
    }
    let clipped = false;
    for (const source of row.sources) {
      const sv = source.data[k];
      if (sv === source.low || sv === source.high) {
        clipped = true;
        break;
      }
    }
    if (clipped) q.clippedSamples++;
  }
}

/** Seconds inside [start, end) where the recording has no data, from its segment list. */
function gapSeconds(segments: Segment[], start: number, end: number): number {
  if (end <= start) return 0;
  let recorded = 0;
  for (const s of segments) recorded += Math.max(0, Math.min(end, s.end) - Math.max(start, s.start));
  return Math.max(0, end - start - recorded);
}

function largestOf(x: Float32Array | Float64Array): number {
  let largest = 0;
  for (let k = 0; k < x.length; k++) {
    const size = Math.abs(x[k]);
    if (size > largest && size < Infinity) largest = size;
  }
  return largest;
}

function signalInfo(s: SignalHeader): SignalInfo {
  return {
    index: s.index,
    label: s.label,
    unit: s.unit,
    sampleRate: s.sampleRate,
    transducer: s.transducer,
    prefiltering: s.prefiltering,
    physicalMin: s.physicalMin,
    physicalMax: s.physicalMax,
  };
}

function now(): number {
  return typeof performance !== 'undefined' ? performance.now() : Date.now();
}
