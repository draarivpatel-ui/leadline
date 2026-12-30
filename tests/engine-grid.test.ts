import { describe, expect, it } from 'vitest';
import { Engine } from '../src/core/engine';
import { bytesSource } from '../src/core/edf/source';
import { annotationSignal, synthBytes, type SynthSignal } from './synth';

describe('window sample grid', () => {
  it('keeps an unfiltered non-EEG row on the same sample times when EEG filters are on', async () => {
    const spr = 32;
    const recordCount = 7;
    const onsets = [0, 0.25, 0.5, 5.123, 5.373, 5.623, 5.873];
    const annRecords = annotationSignal(onsets.map((onset) => `+${onset}\x14\x14\x00`));
    const signal = (label: string, add: number): SynthSignal => ({
      label,
      unit: 'uV',
      spr,
      records: Array.from({ length: recordCount }, (_, r) => Array.from({ length: spr }, (_, k) => add + r * spr + k)),
    });
    const bytes = synthBytes({
      reserved: 'EDF+D',
      recordCount,
      recordDuration: 0.25,
      signals: [signal('Cz', 1000), signal('Resp airflow', 3000), annRecords],
    });
    const open = () => Engine.open(bytesSource(bytes), 'grid.edf');
    const plain = await open();
    const req = { start: 5.4, duration: 1, width: 1000, derivations: [0, 1] };
    const before = await plain.readWindow(req);
    plain.setSettings({ filters: { highpass: 1, lowpass: 0, notch: 0, order: 2, notchQ: 30 } });
    const after = await plain.readWindow(req);
    expect(before.channels[1].t0).toBe(5.3964375);
    expect(after.channels[1].kind).toBe('other');
    expect(after.channels[1].skippedFilters).toEqual(['all filters (not an EEG channel)']);
    expect({ t0: after.channels[1].t0, dt: after.channels[1].dt, data: Array.from(after.channels[1].data) }).toEqual({
      t0: before.channels[1].t0,
      dt: before.channels[1].dt,
      data: Array.from(before.channels[1].data),
    });
  });
});
