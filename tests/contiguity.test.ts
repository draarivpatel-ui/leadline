// EDF+ record durations that the 8-character field cannot hold exactly (1/30 s), with exact TAL onsets.
import { describe, expect, it } from 'vitest';
import { Engine } from '../src/core/engine';
import { EdfRecording } from '../src/core/edf/recording';
import { bytesSource } from '../src/core/edf/source';
import { annotationSignal, eegSignal, synthSource } from './synth';

const field = (s: string, w: number) => s.padEnd(w, ' ').slice(0, w);

/** A minimal EDF+C file: one 3-sample signal and one annotation signal per record, records 1/30 s apart. */
function edfPlus(durationField: string, records: number): Uint8Array {
  const ns = 2;
  const head =
    field('0', 8) + field('X X X X', 80) + field('Startdate 01-JAN-2020 X X X', 80) + field('01.01.20', 8) + field('00.00.00', 8) +
    field(String(256 * (ns + 1)), 8) + field('EDF+C', 44) + field(String(records), 8) + field(durationField, 8) + field(String(ns), 4);
  const sig = (vals: string[], w: number) => vals.map((v) => field(v, w)).join('');
  const sigs =
    sig(['EEG Cz', 'EDF Annotations'], 16) + sig(['', ''], 80) + sig(['uV', ''], 8) + sig(['-100', '-1'], 8) + sig(['100', '1'], 8) +
    sig(['-32768', '-32768'], 8) + sig(['32767', '32767'], 8) + sig(['', ''], 80) + sig(['3', '30'], 8) + sig(['', ''], 32);
  const header = new TextEncoder().encode(head + sigs);
  const recBytes = 3 * 2 + 30 * 2;
  const out = new Uint8Array(header.length + records * recBytes);
  out.set(header);
  for (let r = 0; r < records; r++) {
    const o = header.length + r * recBytes;
    for (let k = 0; k < 3; k++) new DataView(out.buffer).setInt16(o + 2 * k, 100 * r + k, true);
    out.set(new TextEncoder().encode(`+${(r / 30).toFixed(10)}\x14\x14\x00`), o + 6);
  }
  return out;
}

describe('record durations rounded by the 8-character field', () => {
  for (const dur of ['0.033334', '0.033333']) {
    it(`"${dur}" with exact onsets opens as one continuous segment`, async () => {
      const rec = await EdfRecording.open(bytesSource(edfPlus(dur, 90)));
      expect(rec.segments.length).toBe(1);
      expect(rec.warnings.filter((w) => /not contiguous/.test(w))).toEqual([]);
      const [r] = await rec.readTime([0], 0, 2.9);
      expect(r.data.length).toBe(Math.ceil(2.9 * rec.header.signals[0].sampleRate)); // samples in [0, 2.9)
      expect(r.data.some((v) => Number.isNaN(v))).toBe(false);
    });
  }

  it('a margin read on a later grid keeps the first sample of the file', async () => {
    for (const dur of ['0.033334', '0.033333']) {
      const rec = await EdfRecording.open(bytesSource(edfPlus(dur, 90)));
      const [plain] = await rec.readTime([0], 0, 1);
      for (let gridAt = 0.1; gridAt < 2.9; gridAt += 0.1) {
        const [r] = await rec.readTime([0], 0, 1, gridAt);
        const values = Array.from(r.data).filter((v) => !Number.isNaN(v));
        expect(values.slice(0, 80), `${dur} at ${gridAt}`).toEqual(Array.from(plain.data).slice(0, 80));
      }
    }
  });

  it('stays quiet when the total shift is below half a sample', async () => {
    for (const step of [0.0003, -0.0003]) {
      const records = Array.from({ length: 10 }, () => new Array(128).fill(0));
      const tals = annotationSignal(Array.from({ length: 10 }, (_, r) => `+${(r * (1 + step)).toFixed(7)}\x14\x14\0`));
      const rec = await EdfRecording.open(synthSource({ reserved: 'EDF+D', recordCount: 10, records: 10, recordDuration: 1, signals: [eegSignal(128, records), tals] }));
      expect(rec.segments.length).toBe(1);
      expect(rec.warnings).toEqual([]);
    }
  });

  it('treats exact half-sample ties as continuous for an hour at 250 Hz', async () => {
    const count = 3600;
    const cycle = [0, 0, 0, -1, 1, 0];
    const ms = Array.from({ length: count }, (_, r) => 1000 * r + (r === count - 1 ? 0 : cycle[r % cycle.length]));
    const tals = annotationSignal(ms.map((t) => `+${(t / 1000).toFixed(3)}\x14\x14\0`));
    const rec = await EdfRecording.open(synthSource({ reserved: 'EDF+C', records: count, signals: [eegSignal(250), tals] }));
    expect(rec.segments).toHaveLength(1);
    expect(rec.duration).toBeCloseTo(count, 10);
    expect(rec.warnings.filter((w) => /not contiguous/.test(w))).toEqual([]);
  });

  it('opens exact half-sample early starts at 500 Hz', async () => {
    const count = 60;
    const starts = Array.from({ length: count }, (_, r) => r + (r === count - 1 ? 0 : (r % 2) * 0.001));
    const tals = annotationSignal(starts.map((t) => `+${t.toFixed(6)}\x14\x14\0`));
    const rec = await EdfRecording.open(synthSource({ reserved: 'EDF+C', records: count, signals: [eegSignal(500), tals] }));
    expect(rec.segments).toHaveLength(1);
    expect(rec.duration).toBeCloseTo(count, 10);
    expect(rec.warnings.filter((w) => /clock can be off/.test(w))).toEqual([]);
  });

  it('takes the drift back across a longer pause', async () => {
    for (const shift of [-0.00001, -1 / 512, -0.003]) {
      const starts = [0, 1 + shift / 2, 7 + shift / 2, 8 + shift];
      const tals = annotationSignal(starts.map((t) => `+${t}\x14\x14\0`));
      const rec = await EdfRecording.open(synthSource({ reserved: 'EDF+D', records: 4, signals: [eegSignal(256), tals] }));
      expect(rec.segments).toHaveLength(2);
      expect(rec.segments[1].start).toBeCloseTo(starts[2], 12);
      expect(rec.warnings).toEqual([]);
    }
  });

  it('keeps a shorter pause and the drift before it', async () => {
    const starts = [0, 1.0015, 2.003, 3.005, 4.0065];
    const tals = annotationSignal(starts.map((t) => `+${t}\x14\x14\0`));
    const rec = await EdfRecording.open(synthSource({ reserved: 'EDF+D', records: 5, signals: [eegSignal(256), tals] }));
    expect(rec.segments).toHaveLength(2);
    expect(rec.segments[1].start - rec.segments[0].end).toBeCloseTo(0.002, 12);
    expect(rec.segments[1].start).toBeCloseTo(3.002, 12);
    expect(rec.warnings.join(' ')).toContain('4.5 ms');
  });

  it('a real gap of one record is still a gap', async () => {
    const bytes = edfPlus('0.033333', 90);
    // Move record 50 and later one record later: rewrite their onsets in place (same width).
    const recBytes = 66;
    const start = bytes.length - 90 * recBytes;
    for (let r = 50; r < 90; r++) bytes.set(new TextEncoder().encode(`+${((r + 1) / 30).toFixed(10)}\x14\x14\x00`), start + r * recBytes + 6);
    const rec = await EdfRecording.open(bytesSource(bytes));
    expect(rec.warnings.some((w) => /1 record boundaries are not contiguous/.test(w))).toBe(true);
    expect(rec.segments.length).toBe(2);
  });
});

describe('record starts that drift by more than a sample in total', () => {
  const fs = 128;
  const records = Array.from({ length: 40 }, (_, r) => Array.from({ length: fs }, (_, j) => r * fs + j));
  const samples = { ...eegSignal(fs, records), pmin: -32768, pmax: 32767, dmin: -32768, dmax: 32767 };
  const expected = Float32Array.from(records.flat());

  for (const format of ['EDF', 'BDF'] as const) {
    for (const step of [0.003, -0.003]) {
      it(`keeps each ${format}+ sample once with a ${step} s shift per record and a one-sample pause`, async () => {
        // The boundary at record 20 is exactly one sample late. All 38 other boundaries drift.
        const starts = records.map((_, r) => (0.125 + r * (1 + step) + (r >= 20 ? 1 / fs - step : 0)).toFixed(8));
        const tals = starts.map((t, r) => `+${t}\x14\x14\0` + (r === 30 ? `+${t}\x14mark\x14\0` : ''));
        const rec = await EdfRecording.open(synthSource({
          format, reserved: format + '+D', records: records.length, signals: [samples, annotationSignal(tals, format === 'BDF')],
        }));
        const [row] = await rec.readTime([0], 0.125, rec.duration);
        expect(row.data.length).toBe(expected.length + 1);
        expect(row.breaks).toEqual([20 * fs + 1]);
        expect(row.data[20 * fs]).toBeNaN();
        expect(row.data.filter(Number.isFinite)).toEqual(expected);
        expect(rec.segments[1].start - rec.segments[0].end).toBeCloseTo(1 / fs, 12);
        expect(rec.annotations[0].onset).toBe(Number(starts[30]));
        expect(rec.recordOnsets[30]).toBe(Number(starts[30]));
        expect(rec.warnings.join(' ')).toMatch(/114 ms/);
        if (format === 'BDF') {
          const { changes } = await rec.scanLow16(0);
          expect(changes.find((c) => c.value === 30 * fs)?.onset).toBeCloseTo(30.125 + 1 / fs, 12);
        }
        const [late] = await rec.readTime([0], 32.125 + 1 / fs, rec.duration);
        expect(late.data).toEqual(expected.slice(32 * fs));
      });
    }
  }

  it('keeps filters and Welch frames running just as in a file with exact starts', async () => {
    const zone = { start: 0, duration: records.length };
    const power = async (step: number) => {
      const stamps = annotationSignal(records.map((_, r) => `+${(r * (1 + step)).toFixed(6)}\x14\x14\0`));
      const e = await Engine.open(synthSource({ reserved: 'EDF+C', records: records.length, signals: [samples, stamps] }));
      e.setSettings({ filters: { highpass: 1 } });
      return Promise.all([false, true].map(async (filtered) => {
        const result = await e.bandPower({ derivations: [0], zones: [zone, zone], filtered });
        return result.channels[0].zones[0];
      }));
    };
    const reference = await power(0);
    expect(reference[0].validFrames).toBe(19);
    for (const step of [0.003, -0.003]) expect(await power(step)).toEqual(reference);
  });

  it('places a later page on the same clock after 20 ppm of drift', async () => {
    const count = 600;
    const tals = annotationSignal(Array.from({ length: count }, (_, r) => `+${(r * 1.00002).toFixed(6)}\x14\x14\0`));
    const signal = { ...samples, spr: 256, records: Array.from({ length: count }, (_, r) => Array(256).fill(r)) };
    const rec = await EdfRecording.open(synthSource({ reserved: 'EDF+D', records: count, signals: [signal, tals] }));
    const [whole] = await rec.readTime([0], 0, 600);
    const [page] = await rec.readTime([0], 487, 499);
    expect(whole.data.some(Number.isNaN)).toBe(false);
    expect(page.t0).toBe(487);
    expect(page.data).toEqual(whole.data.slice(487 * 256, 499 * 256));
    expect(page.data[2 * 256]).toBe(489);
  });

  it('keeps the 1/30 s recording intact through both rounding crossings', async () => {
    const count = 18000;
    const tals = annotationSignal(Array.from({ length: count }, (_, r) => `+${(r / 30).toFixed(9)}\x14\x14\0`));
    const rec = await EdfRecording.open(synthSource({
      reserved: 'EDF+C', recordDuration: '0.033333', records: count, signals: [eegSignal(10), tals],
    }));
    const [row] = await rec.readTime([0], 0, rec.duration);
    expect(row.data.filter(Number.isNaN)).toHaveLength(0);
    expect(row.data).toHaveLength(180000);
    expect(rec.warnings.join(' ')).toMatch(/6 ms/);
  });
});
