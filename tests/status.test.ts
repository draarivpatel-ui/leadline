import { describe, expect, it } from 'vitest';
import { Engine } from '../src/core';
import { annotationSignal, eegSignal, synthSource, type SynthSignal } from './synth';

const HIGH_BITS = 0x980000;

function statusSignal(spr: number, records: number[][], patch: Partial<SynthSignal> = {}): SynthSignal {
  return {
    label: 'Status', unit: 'Boolean', pmin: -8388608, pmax: 8388607, dmin: -8388608, dmax: 8388607, spr, records, ...patch,
  };
}

function marks(e: Engine) {
  return e.annotations().map((a) => [a.onset, a.text, (a as { trigger?: number }).trigger, a.source]);
}

describe('BioSemi Status triggers', () => {
  it('lists the first sample of every new non-zero low 16-bit value', async () => {
    const low = [5, 5, 0, 7, 9, 0, 1, 0];
    const status = statusSignal(8, [low.map((v) => HIGH_BITS + v)]);
    const e = await Engine.open(synthSource({ format: 'BDF', reserved: '24BIT', recordCount: 1, records: 1, signals: [eegSignal(8), status] }));
    expect(marks(e)).toEqual([
      [0, 'Trigger 5 already on', 5, 'BioSemi Status channel'],
      [0.375, 'Trigger 7', 7, 'BioSemi Status channel'],
      [0.5, 'Trigger 9', 9, 'BioSemi Status channel'],
      [0.75, 'Trigger 1', 1, 'BioSemi Status channel'],
    ]);
  });

  it('uses the Status channel rate when it differs from the other channels', async () => {
    const status = statusSignal(4, [[HIGH_BITS, HIGH_BITS + 5, HIGH_BITS + 5, HIGH_BITS]]);
    const e = await Engine.open(synthSource({ format: 'BDF', reserved: '24BIT', recordCount: 1, records: 1, signals: [eegSignal(8), status] }));
    expect(marks(e)).toEqual([[0.25, 'Trigger 5', 5, 'BioSemi Status channel']]);
  });

  it('times BDF+D records by their own onsets and does not repeat a value that survives a gap', async () => {
    const gapped = statusSignal(4, [
      [HIGH_BITS, HIGH_BITS + 4, HIGH_BITS + 4, HIGH_BITS],
      [HIGH_BITS + 2, HIGH_BITS + 2, HIGH_BITS, HIGH_BITS],
    ]);
    const e = await Engine.open(synthSource({
      format: 'BDF', reserved: 'BDF+D', recordCount: 2, records: 2,
      signals: [eegSignal(4, [[0, 0, 0, 0], [0, 0, 0, 0]]), gapped, annotationSignal(['+0\x14\x14\0', '+3\x14\x14\0'], true)],
    }));
    expect(marks(e).filter((m) => m[3] === 'BioSemi Status channel')).toEqual([
      [0.25, 'Trigger 4', 4, 'BioSemi Status channel'],
      [3, 'Trigger 2 after a gap', 2, 'BioSemi Status channel'],
    ]);

    const survives = statusSignal(4, [
      [HIGH_BITS, HIGH_BITS + 4, HIGH_BITS + 4, HIGH_BITS + 4],
      [HIGH_BITS + 4, HIGH_BITS, HIGH_BITS, HIGH_BITS],
    ]);
    const e2 = await Engine.open(synthSource({
      format: 'BDF', reserved: 'BDF+D', recordCount: 2, records: 2,
      signals: [eegSignal(4, [[0, 0, 0, 0], [0, 0, 0, 0]]), survives, annotationSignal(['+0\x14\x14\0', '+3\x14\x14\0'], true)],
    }));
    expect(marks(e2).filter((m) => m[3] === 'BioSemi Status channel')).toEqual([[0.25, 'Trigger 4', 4, 'BioSemi Status channel']]);
  });

  it('reads 20,000 one-sample changes across record boundaries', async () => {
    const spr = 1024;
    const records = Array.from({ length: 20 }, (_, r) => Array.from({ length: spr }, (_, k) => HIGH_BITS + 1 + ((r * spr + k) % 2)));
    const e = await Engine.open(synthSource({ format: 'BDF', reserved: '24BIT', recordCount: records.length, records: records.length, signals: [eegSignal(spr), statusSignal(spr, records)] }));
    const got = e.annotations();
    expect(got).toHaveLength(20480);
    expect([got[0].onset, (got[0] as { trigger?: number }).trigger]).toEqual([0, 1]);
    expect([got.at(-1)!.onset, (got.at(-1) as { trigger?: number }).trigger]).toEqual([(20480 - 1) / spr, 2]);
  });

  it('decodes nothing when the BioSemi layout is not certain', async () => {
    const samples = [[HIGH_BITS + 5, HIGH_BITS + 5, HIGH_BITS + 5, HIGH_BITS + 5]];
    const cases: [string, Parameters<typeof synthSource>[0]][] = [
      ['a plain BDF without the 24BIT mark', { format: 'BDF', reserved: '', recordCount: 1, records: 1, signals: [eegSignal(4), statusSignal(4, samples)] }],
      ['an EDF file with a Status label', { format: 'EDF', recordCount: 1, records: 1, signals: [eegSignal(4), statusSignal(4, samples, { dmin: -32768, dmax: 32767, pmin: -32768, pmax: 32767 })] }],
      ['a lower-case status label', { format: 'BDF', reserved: '24BIT', recordCount: 1, records: 1, signals: [eegSignal(4), statusSignal(4, samples, { label: 'status' })] }],
      ['another ordinary channel after Status', { format: 'BDF', reserved: '24BIT', recordCount: 1, records: 1, signals: [eegSignal(4), statusSignal(4, samples), eegSignal(4)] }],
      ['a narrower digital range', { format: 'BDF', reserved: '24BIT', recordCount: 1, records: 1, signals: [eegSignal(4), statusSignal(4, samples, { dmin: 0, dmax: 16777215, pmin: 0, pmax: 16777215 })] }],
    ];
    for (const [name, options] of cases) {
      const e = await Engine.open(synthSource(options));
      expect(e.annotations(), name).toEqual([]);
    }
  });
});
