/**
 * EDF, EDF+, BDF and BDF+ header parsing.
 *
 * Written from the primary specs (see SPEC.md): edfplus.info/specs/edf.html, /edfplus.html, the BioSemi
 * file_format page and the teuniz.net BDF+ description. No code was copied from any other reader.
 */
import { EdfError } from './errors';
import type { ByteSource } from './source';

export type Variant = 'EDF' | 'EDF+C' | 'EDF+D' | 'BDF' | 'BDF+C' | 'BDF+D';

export const MAX_SAMPLE_RATE = 2_000_000;

export interface SignalHeader {
  /** Position in the file's signal list (annotation signals included). */
  index: number;
  label: string;
  transducer: string;
  unit: string;
  physicalMin: number;
  physicalMax: number;
  digitalMin: number;
  digitalMax: number;
  prefiltering: string;
  samplesPerRecord: number;
  reserved: string;
  isAnnotation: boolean;
  /** Set on an ordinary signal that cannot be drawn. It takes its place in every record but is left out of the signal list. */
  unusable?: boolean;
  unusableReason?: string;
  /** samplesPerRecord / recordDuration (0 when the record duration is 0). */
  sampleRate: number;
  /** Physical units per digital step, (pmax - pmin) / (dmax - dmin). */
  bitValue: number;
  /** EDFlib's offset, pmax / bitValue - dmax, so physical = bitValue * (offset + digital). */
  offset: number;
  /** Byte offset of this signal inside one data record. */
  byteOffset: number;
}

/** A signal that can be drawn: not an annotation signal, and with a scale. */
export function isOrdinary(s: Pick<SignalHeader, 'isAnnotation' | 'unusable'>): boolean {
  return !s.isAnnotation && !s.unusable;
}

export interface StartDateTime {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
  /** Set when the file does not say on which day it was recorded. The date is then 1 January 1985. */
  dateUnknown?: boolean;
}

export interface EdfPlusPatient {
  code: string;
  sex: string;
  birthdate: string;
  name: string;
  additional: string;
}

export interface EdfPlusRecording {
  startdate: string;
  adminCode: string;
  technician: string;
  equipment: string;
  additional: string;
}

export interface EdfHeader {
  variant: Variant;
  /** 2 for EDF, 3 for BDF. */
  bytesPerSample: 2 | 3;
  isPlus: boolean;
  discontinuous: boolean;
  patientRaw: string;
  recordingRaw: string;
  patient?: EdfPlusPatient;
  recording?: EdfPlusRecording;
  start: StartDateTime;
  /** Wall-clock start as milliseconds since 1970 in a zone-less (UTC) frame. Local time of the recording site. */
  startMs: number;
  headerBytes: number;
  reservedField: string;
  /** Number of complete data records that are actually readable. */
  recordCount: number;
  /** Value written in the header (-1 means unknown). */
  recordCountInHeader: number;
  recordDuration: number;
  recordBytes: number;
  signals: SignalHeader[];
  warnings: string[];
}

export interface ParseOptions {
  /** While choosing a recording, leave annotation data for the separate import step. */
  requireSignals?: boolean;
  /** Read only the complete records of a file that is shorter than its header claims, instead of failing. */
  allowTruncated?: boolean;
}

const latin1 = new TextDecoder('latin1');

function text(bytes: Uint8Array, start: number, length: number): string {
  // Header fields are US-ASCII padded with spaces; NUL padding occurs in the wild and is treated the same.
  return latin1.decode(bytes.subarray(start, start + length)).replace(/\0/g, ' ').trim();
}

const NUMBER = /^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/;

function num(value: string, field: string): number {
  if (!NUMBER.test(value)) {
    throw new EdfError('BAD_FIELD', `The header field "${field}" is not a number: "${value}"`);
  }
  const n = Number.parseFloat(value);
  if (!Number.isFinite(n)) {
    throw new EdfError('BAD_FIELD', `The header field "${field}" is not finite: "${value}"`);
  }
  return n;
}

function int(value: string, field: string): number {
  const n = num(value, field);
  if (!Number.isInteger(n)) throw new EdfError('BAD_FIELD', `The header field "${field}" is not a whole number: "${value}"`);
  return n;
}

/** The exact decimal in a header field as coefficient * 10^exponent. The field has already passed NUMBER. */
function decimalParts(value: string) {
  const negative = value.startsWith('-');
  const body = value.replace(/^[+-]/, '');
  const sci = body.search(/[eE]/);
  const mantissa = sci >= 0 ? body.slice(0, sci) : body;
  const exponentText = sci >= 0 ? body.slice(sci + 1) : '0';
  const dot = mantissa.indexOf('.');
  const fraction = dot >= 0 ? mantissa.length - dot - 1 : 0;
  let coefficient = BigInt(mantissa.replace('.', ''));
  if (negative) coefficient = -coefficient;
  return { coefficient, exponent: Number(exponentText) - fraction };
}

/** The whole number in a header decimal field, still in the exact arithmetic of the written decimal. */
function decimalInteger(value: string): bigint {
  const { coefficient, exponent } = decimalParts(value);
  if (exponent >= 0) return coefficient * 10n ** BigInt(exponent);
  const divisor = 10n ** BigInt(-exponent);
  return coefficient / divisor;
}

/** Compare samplesPerRecord / recordDuration with the cap in the decimal arithmetic of the header, not in a rounded quotient. */
function aboveSampleRateLimit(samplesText: string, durationText: string): boolean {
  const duration = decimalParts(durationText);
  const samples = decimalInteger(samplesText);
  const cap = BigInt(MAX_SAMPLE_RATE) * duration.coefficient;
  if (duration.exponent >= 0) return samples > cap * 10n ** BigInt(duration.exponent);
  return samples * 10n ** BigInt(-duration.exponent) > cap;
}

const MONTHS = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];

function parseStart(dateField: string, timeField: string, warnings: string[], recording?: EdfPlusRecording): StartDateTime {
  const t = /^(\d{1,2})\D(\d{1,2})\D(\d{1,2})$/.exec(timeField);
  if (!t) throw new EdfError('BAD_FIELD', `The start time is not hh.mm.ss: "${timeField}"`);
  const [hour, minute, second] = [Number(t[1]), Number(t[2]), Number(t[3])];
  // 60 seconds come from rounding 59.6 up. The caller carries them over.
  if (hour > 23 || minute > 59 || second > 60) throw new EdfError('BAD_FIELD', `The start time is out of range: "${timeField}"`);

  // Years below 100 sit in Date.UTC's 1900 offset window, so shift them one
  // 400-year Gregorian cycle to keep leap-year day counts right.
  const daysIn = (year: number, month: number) => new Date(Date.UTC(year < 100 ? year + 400 : year, month, 0)).getUTCDate();

  // EDF+ item 4: "Startdate dd-MMM-yyyy" in the recording field carries the four-digit year.
  const plus = recording ? /^(\d{2})-([A-Z]{3})-(\d{4})$/.exec(recording.startdate) : null;
  if (plus) {
    if (!MONTHS.includes(plus[2])) throw new EdfError('BAD_FIELD', `The EDF+ Startdate month is not a month name: "${plus[2]}"`);
    const year = Number(plus[3]);
    const month = MONTHS.indexOf(plus[2]) + 1;
    const day = Number(plus[1]);
    if (day < 1 || day > daysIn(year, month)) throw new EdfError('BAD_FIELD', `The EDF+ Startdate day is out of range: "${plus[0]}"`);
    return { year, month, day, hour, minute, second };
  }
  const d = /^(\d{1,2})\D(\d{1,2})\D(\d{2})$/.exec(dateField);
  if (!d) throw new EdfError('BAD_FIELD', `The start date is not dd.mm.yy: "${dateField}"`);
  const yy = Number(d[3]);
  // EDF+ item 2: 1985 is the clipping year (85..99 -> 1985..1999, 00..84 -> 2000..2084).
  const year = yy >= 85 ? 1900 + yy : 2000 + yy;
  const month = Number(d[2]);
  const day = Number(d[1]);
  if (day === 0 || month === 0) {
    // Tools that remove the date leave zeros in it.
    warnings.push(`The start date in the header is "${dateField}", so the day of the recording is unknown.`);
    return { year: 1985, month: 1, day: 1, hour, minute, second, dateUnknown: true };
  }
  if (month < 1 || month > 12 || day < 1 || day > daysIn(year, month)) throw new EdfError('BAD_FIELD', `The start date is out of range: "${dateField}"`);
  return { year, month, day, hour, minute, second };
}

function float32Spacing(x: number): number {
  const v = Math.abs(Math.fround(x));
  if (!Number.isFinite(v) || v === 0) return 0;
  if (v < 2 ** -126) return 2 ** -149;
  const exponent = Math.floor(Math.log2(v));
  const binade = v === 2 ** exponent ? exponent - 1 : exponent;
  return 2 ** (binade - 23);
}

function subfields(raw: string, count: number): string[] {
  const parts = raw.split(' ').filter((p) => p.length > 0);
  const head = parts.slice(0, count - 1);
  while (head.length < count - 1) head.push('');
  return [...head, parts.slice(count - 1).join(' ')];
}

function formatClaimedRate(rate: number): string {
  const rounded = Math.round(rate);
  // Division of the decimal header fields can land one floating-point step away from a whole number.
  // Never round a rate just above the cap onto the cap itself.
  if (Math.abs(rate - rounded) <= Math.max(1e-9, Math.abs(rate) * 4 * Number.EPSILON) && rounded !== MAX_SAMPLE_RATE) return String(rounded);
  return String(rate);
}

function highRateList(tooFast: SignalHeader[]): string {
  const details = tooFast.map((s) => `${s.index + 1} (${s.label || 'no label'}, ${formatClaimedRate(s.sampleRate)} samples a second)`);
  const rest = details.length - 3;
  return `${details.slice(0, 3).join(', ')}${rest > 0 ? `, and ${rest} more` : ''}`;
}

function highRateWarning(tooFast: SignalHeader[]): string {
  const claim = tooFast.length === 1
    ? `Signal ${tooFast[0].index + 1} (${tooFast[0].label || 'no label'}) claims ${formatClaimedRate(tooFast[0].sampleRate)} samples a second and is left out.`
    : `These signals claim faster rates and are left out: ${highRateList(tooFast)}.`;
  return `In EDF+ and BDF+ files this viewer reads at most ${MAX_SAMPLE_RATE} samples a second. ${claim} The record duration in the header is probably wrong, so the times and frequencies of the remaining signals can be wrong too. Export the file again from the recording software.`;
}

function highRateError(tooFast: SignalHeader[]): string {
  const claim = tooFast.length === 1
    ? `Signal ${tooFast[0].index + 1} (${tooFast[0].label || 'no label'}) claims ${formatClaimedRate(tooFast[0].sampleRate)} samples a second.`
    : `These signals claim faster rates: ${highRateList(tooFast)}.`;
  return `In EDF+ and BDF+ files this viewer reads at most ${MAX_SAMPLE_RATE} samples a second. ${claim} The record duration in the header is probably wrong, so no signal is left to open. Export the file again from the recording software.`;
}

/** Reads and validates the header. Throws EdfError on anything that would make the data unreadable. */
export async function parseHeader(source: ByteSource, options: ParseOptions = {}): Promise<EdfHeader> {
  const warnings: string[] = [];
  if (source.size < 256) throw new EdfError('TOO_SHORT', `The file is ${source.size} bytes, shorter than the 256-byte EDF header.`);
  const fixed = await source.read(0, 256);

  let bytesPerSample: 2 | 3;
  if (fixed[0] === 0xff && latin1.decode(fixed.subarray(1, 8)) === 'BIOSEMI') {
    bytesPerSample = 3;
  } else if (text(fixed, 0, 8) === '0') {
    bytesPerSample = 2;
  } else {
    throw new EdfError('BAD_VERSION', 'This is not an EDF or BDF file: the version field is neither "0" nor 0xFF "BIOSEMI".');
  }

  const patientRaw = text(fixed, 8, 80);
  const recordingRaw = text(fixed, 88, 80);
  const dateField = text(fixed, 168, 8);
  const timeField = text(fixed, 176, 8);
  const headerBytes = int(text(fixed, 184, 8), 'number of bytes in header');
  const reservedField = text(fixed, 192, 44);
  const recordCountInHeader = int(text(fixed, 236, 8), 'number of data records');
  const recordDurationText = text(fixed, 244, 8);
  const recordDuration = num(recordDurationText, 'duration of a data record');
  const ns = int(text(fixed, 252, 4), 'number of signals');

  if (ns < 1) throw new EdfError('NO_SIGNALS', 'The header says the file has no signals.');
  if (headerBytes !== 256 * (ns + 1)) {
    throw new EdfError(
      'HEADER_SIZE_MISMATCH',
      `The header length field says ${headerBytes} bytes, but ${ns} signals need ${256 * (ns + 1)}.`,
    );
  }
  if (source.size < headerBytes) {
    throw new EdfError('TOO_SHORT', `The file ends inside its header (${source.size} of ${headerBytes} bytes).`);
  }

  const plusTag = reservedField.slice(0, 5);
  const plusPrefix = bytesPerSample === 2 ? 'EDF+' : 'BDF+';
  const isPlus = plusTag === `${plusPrefix}C` || plusTag === `${plusPrefix}D`;
  const discontinuous = isPlus && plusTag.endsWith('D');
  const variant = (isPlus ? plusTag : bytesPerSample === 2 ? 'EDF' : 'BDF') as Variant;

  let patient: EdfPlusPatient | undefined;
  let recording: EdfPlusRecording | undefined;
  if (isPlus) {
    const [code, sex, birthdate, name, additional] = subfields(patientRaw, 5);
    patient = { code, sex, birthdate, name, additional };
    const r = subfields(recordingRaw, 6);
    if (r[0] === 'Startdate') {
      recording = { startdate: r[1], adminCode: r[2], technician: r[3], equipment: r[4], additional: r[5] };
    } else {
      warnings.push('The EDF+ recording field does not start with "Startdate".');
    }
  }

  let start = parseStart(dateField, timeField, warnings, recording);
  const startMs = Date.UTC(start.year, start.month - 1, start.day, start.hour, start.minute, start.second);
  if (start.second === 60) {
    const d = new Date(startMs);
    start = { ...start, year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate(), hour: d.getUTCHours(), minute: d.getUTCMinutes(), second: 0 };
    warnings.push(`The start time in the header is "${timeField}"; it is read as the next full minute.`);
  }

  const sh = await source.read(256, 256 * ns);
  const field = (offset: number, width: number, i: number) => text(sh, offset * ns + width * i, width);
  // Field widths in the order they appear: label 16, transducer 80, unit 8, pmin 8, pmax 8, dmin 8, dmax 8,
  // prefiltering 80, samples per record 8, reserved 32.
  const base = { label: 0, transducer: 16, unit: 96, pmin: 104, pmax: 112, dmin: 120, dmax: 128, prefilter: 136, spr: 216, reserved: 224 };

  const annotationLabel = bytesPerSample === 2 ? 'EDF Annotations' : 'BDF Annotations';
  const signals: SignalHeader[] = [];
  const unscaled: { name: string; problem: string }[] = [];
  const reversed: string[] = [];
  const bothReversed: string[] = [];
  const unrepresentable: string[] = [];
  let byteOffset = 0;
  for (let i = 0; i < ns; i++) {
    const label = field(base.label, 16, i);
    const isAnnotation = isPlus && label === annotationLabel;
    const at = `signal ${i + 1} (${label || 'no label'})`;
    const samplesText = field(base.spr, 8, i);
    const samplesPerRecord = int(samplesText, `samples per record of ${at}`);
    let physicalMin = 0;
    let physicalMax = 1;
    let digitalMin = 0;
    let digitalMax = 1;
    let noScale = '';
    if (isAnnotation) {
      // Only label and samples per record are meaningful for an annotation signal.
    } else {
      physicalMin = num(field(base.pmin, 8, i), `physical minimum of ${at}`);
      physicalMax = num(field(base.pmax, 8, i), `physical maximum of ${at}`);
      digitalMin = int(field(base.dmin, 8, i), `digital minimum of ${at}`);
      digitalMax = int(field(base.dmax, 8, i), `digital maximum of ${at}`);
      if (digitalMax === digitalMin) noScale = `The digital maximum of ${at} is not larger than its minimum.`;
      else if (physicalMax === physicalMin) noScale = `The physical minimum and maximum of ${at} are equal.`;
      if (noScale) unscaled.push({ name: `${i + 1} (${label || 'no label'})`, problem: noScale });
      else if (digitalMax < digitalMin) (physicalMax < physicalMin ? bothReversed : reversed).push(`${i + 1} (${label || 'no label'})`);
      if (samplesPerRecord < 1) throw new EdfError('BAD_SIGNAL', `${at} has no samples in a data record.`);
      const limit = bytesPerSample === 2 ? 32768 : 8388608;
      if (Math.min(digitalMin, digitalMax) < -limit || Math.max(digitalMin, digitalMax) > limit - 1) warnings.push(`The digital range of ${at} is wider than ${bytesPerSample * 8}-bit samples allow.`);
    }
    if (samplesPerRecord < 0) throw new EdfError('BAD_SIGNAL', `${at} has a negative number of samples per record.`);
    const bitValue = isAnnotation || noScale ? 1 : (physicalMax - physicalMin) / (digitalMax - digitalMin);
    if (!isAnnotation && !Number.isFinite(bitValue)) throw new EdfError('BAD_FIELD', `The physical range of ${at} is too wide to convert.`);
    const offset = isAnnotation || noScale ? 0 : physicalMax / bitValue - digitalMax;
    if (!isAnnotation && !noScale) {
      const atMin = bitValue * (offset + digitalMin);
      const atMax = bitValue * (offset + digitalMax);
      const largest = Math.max(Math.abs(atMin), Math.abs(atMax));
      const spacing = float32Spacing(largest);
      const beyond = !Number.isFinite(Math.fround(atMin)) || !Number.isFinite(Math.fround(atMax));
      const underflow = largest > 0 && Math.fround(atMin) === 0 && Math.fround(atMax) === 0;
      if (beyond || underflow || (Math.abs(bitValue) > 0 && spacing > 0 && Math.abs(bitValue) < spacing / 2)) unrepresentable.push(`${i + 1} (${label || 'no label'})`);
    }
    signals.push({
      index: i,
      label,
      transducer: field(base.transducer, 80, i),
      unit: field(base.unit, 8, i),
      physicalMin,
      physicalMax,
      digitalMin,
      digitalMax,
      prefiltering: field(base.prefilter, 80, i),
      samplesPerRecord,
      reserved: field(base.reserved, 32, i),
      isAnnotation,
      ...(noScale ? { unusable: true } : {}),
      sampleRate: recordDuration > 0 ? samplesPerRecord / recordDuration : 0,
      bitValue,
      offset,
      byteOffset,
    });
    byteOffset += samplesPerRecord * bytesPerSample;
  }
  const recordBytes = byteOffset;
  if (recordBytes === 0) throw new EdfError('NO_SIGNALS', 'A data record holds no samples.');

  // Recorders keep unused inputs and constant channels in the file with equal limits. Such a signal has no scale, so
  // it cannot be drawn, but that says nothing about the others.
  if (unscaled.length > 0) {
    if (!signals.some(isOrdinary)) throw new EdfError('BAD_SIGNAL', unscaled[0].problem);
    const [are, their] = unscaled.length === 1 ? ['signal is', 'its'] : ['signals are', 'their'];
    warnings.push(`${unscaled.length} ${are} not shown, because the limits in the header give ${their} values no scale: ${unscaled.map((s) => s.name).join(', ')}.`);
  }

  // The two pairs of limits still give one straight line, so the values are clear: a gain below 0.
  if (reversed.length > 0) warnings.push(`The digital maximum is below the minimum for: ${reversed.join(', ')}. The values follow these limits, with a negative gain.`);
  if (bothReversed.length > 0) warnings.push(`The digital and the physical maximum are below their minimum for: ${bothReversed.join(', ')}. The values follow these limits.`);
  if (unrepresentable.length > 0) warnings.push(`The calibration of these channels is outside the range or precision of the 32 bit values used for display: ${unrepresentable.join(', ')}.`);

  const ordinary = signals.filter(isOrdinary);
  let rateLimited: SignalHeader[] = [];
  // Only a plus file can have recording gaps in which a false nominal rate becomes a huge empty grid. Marking the
  // signal keeps the other signals and the annotations readable; plain EDF and BDF have no such gaps.
  if (isPlus) {
    rateLimited = ordinary.filter((s) => recordDuration > 0 && aboveSampleRateLimit(field(base.spr, 8, s.index), recordDurationText));
    if (rateLimited.length > 0) {
      const warning = highRateWarning(rateLimited);
      warnings.push(warning);
      for (const s of rateLimited) {
        s.unusable = true;
        s.unusableReason = warning;
      }
      if (!signals.some(isOrdinary) && !signals.some((s) => s.isAnnotation)) {
        throw new EdfError('BAD_SIGNAL', highRateError(rateLimited));
      }
    }
  }
  // EDF+ 2.1.2: a discontinuous file whose ordinary signals hold one sample per record gives its records no duration.
  // ResMed machines write their events so, with a checksum as the signal. Such samples have no rate and are not drawn.
  if (recordDuration === 0 && discontinuous && signals.some((s) => s.isAnnotation) && ordinary.length > 0 && ordinary.every((s) => s.samplesPerRecord === 1)) {
    for (const s of ordinary) s.unusable = true;
    warnings.push(`The records of this file have no duration, so only its annotations are read, not its signals: ${ordinary.map((s) => `${s.index + 1} (${s.label || 'no label'})`).join(', ')}.`);
  }

  const hasOrdinary = signals.some(isOrdinary);
  if (hasOrdinary && !(recordDuration > 0)) {
    throw new EdfError('BAD_RECORD_DURATION', `The data record duration is ${recordDuration} s; it must be above 0 when the file has signals.`);
  }
  if (recordDuration < 0) throw new EdfError('BAD_RECORD_DURATION', 'The data record duration is negative.');
  if (isPlus && !signals.some((s) => s.isAnnotation)) {
    const missing = `An ${variant} file must contain an "${annotationLabel}" signal.`;
    // Without it nobody knows where the gaps of a discontinuous file are. A continuous one has none.
    // A signal with nearly the right label holds texts and times, which must not be drawn as values.
    if (discontinuous || signals.some((s) => /annotation/i.test(s.label))) throw new EdfError('NO_TIMEKEEPING', missing);
    warnings.push(`${missing} This one has none, so it is read as one continuous recording without annotations.`);
  }

  if (options.requireSignals && !hasOrdinary) {
    if (rateLimited.length > 0) throw new EdfError('BAD_SIGNAL', highRateError(rateLimited));
    throw new EdfError('ANNOTATIONS_ONLY', 'The file holds only annotations (for example a hypnogram), no signals.');
  }

  const available = Math.floor((source.size - headerBytes) / recordBytes);
  let recordCount = recordCountInHeader;
  if (recordCountInHeader === -1) {
    recordCount = available;
    warnings.push(`The header gives the record count as -1 (still recording); ${available} complete records were found.`);
  } else if (recordCountInHeader < 0) {
    throw new EdfError('BAD_FIELD', `The number of data records is ${recordCountInHeader}.`);
  } else if (available < recordCountInHeader) {
    if (!options.allowTruncated) {
      throw new EdfError(
        'TRUNCATED',
        `The file is truncated: the header promises ${recordCountInHeader} data records but only ${available} complete ${available === 1 ? 'one is' : 'ones are'} present.`,
      );
    }
    recordCount = available;
    warnings.push(`The file is truncated; only ${available} of ${recordCountInHeader} data records are read.`);
  } else {
    const extra = source.size - headerBytes - recordCountInHeader * recordBytes;
    const more = available - recordCountInHeader;
    // Nothing tells whether uncounted records belong to this recording, so they are named and not shown.
    const room = more > 0 ? `, enough for ${more} more ${more === 1 ? 'record' : 'records'} than the header counts` : '';
    if (extra > 0) warnings.push(`The file has ${extra} bytes after its last data record${room}; they are ignored.`);
  }

  return {
    variant,
    bytesPerSample,
    isPlus,
    discontinuous,
    patientRaw,
    recordingRaw,
    patient,
    recording,
    start,
    startMs,
    headerBytes,
    reservedField,
    recordCount,
    recordCountInHeader,
    recordDuration,
    recordBytes,
    signals,
    warnings,
  };
}
