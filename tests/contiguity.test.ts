// EDF+ record durations that the 8-character field cannot hold exactly (1/30 s), with exact TAL onsets.
import { describe, expect, it } from 'vitest';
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

  const timedFile = (duration: string, onsetText: string[], spr: number) => {
    const records = Array.from({ length: onsetText.length }, () => new Array(spr).fill(0));
    const tals = annotationSignal(onsetText.map((t) => `+${t}\x14\x14\0`));
    return synthSource({ reserved: 'EDF+D', recordCount: onsetText.length, records: onsetText.length, recordDuration: duration, signals: [eegSignal(spr, records), tals] });
  };

  it('warns once about record starts that are off by less than half a sample', async () => {
    for (const [step, overlap] of [[0.003, false], [-0.003, true]] as const) {
      const rec = await EdfRecording.open(timedFile('1', Array.from({ length: 10 }, (_, r) => (r * (1 + step)).toFixed(7)), 128));
      expect(rec.segments.length).toBe(1);
      const warnings = rec.warnings.filter((w) => w.includes('record starts are off'));
      expect(warnings.length).toBe(1);
      expect(warnings[0]).toContain('9 record starts are off by at most 0.003 s');
      expect(warnings[0]).toContain('those boundaries stay continuous.');
      expect(warnings[0].includes('Some recorded samples are not shown where starts overlap.')).toBe(overlap);
      expect(warnings[0]).not.toContain('3 recorded samples');
    }
  });

  it.each([2, 3, 6])('does not warn for duration 0.033333 with %i decimal onsets', async (decimals) => {
    const rec = await EdfRecording.open(timedFile('0.033333', Array.from({ length: 10 }, (_, r) => (r / 30).toFixed(decimals)), 4));
    expect(rec.warnings.filter((w) => w.includes('record starts are off'))).toEqual([]);
  });

  it.each([2, 3, 6])('does not warn for duration 0.996 with %i decimal onsets', async (decimals) => {
    const rec = await EdfRecording.open(timedFile('0.996', Array.from({ length: 10 }, (_, r) => (r * 0.996).toFixed(decimals)), 64));
    expect(rec.warnings.filter((w) => w.includes('record starts are off'))).toEqual([]);
  });

  it('tells a 3 ms whole-millisecond clock step but not a 1 ms step', async () => {
    for (const [step, count] of [[0.003, 1], [0.001, 0]] as const) {
      const rec = await EdfRecording.open(timedFile('1', Array.from({ length: 10 }, (_, r) => (r * (1 + step)).toFixed(3)), 128));
      expect(rec.warnings.filter((w) => w.includes('record starts are off')).length).toBe(count);
    }
  });

  it('the small-start sentence does not claim that a real gap elsewhere is continuous', async () => {
    const onsets: number[] = [];
    let t = 0;
    for (let r = 0; r < 10; r++) {
      if (r > 0) t += 1;
      if (r === 3) t += 0.003;
      if (r === 6) t += 1;
      onsets.push(t);
    }
    const rec = await EdfRecording.open(timedFile('1', onsets.map((v) => v.toFixed(7)), 128));
    expect(rec.segments.length).toBe(2);
    const warnings = rec.warnings.filter((w) => w.includes('off by at most'));
    expect(warnings.length).toBe(1);
    expect(warnings[0]).toContain('those boundaries stay continuous.');
    expect(warnings[0]).not.toContain('the records stay one continuous run');
  });

  it('does not warn about the last digits of rounded record durations', async () => {
    const rec = await EdfRecording.open(bytesSource(edfPlus('0.033333', 90)));
    expect(rec.warnings.filter((w) => w.includes('record starts are off'))).toEqual([]);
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
