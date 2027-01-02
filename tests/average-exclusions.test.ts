import { describe, expect, it } from 'vitest';
import { Engine } from '../src/core/engine';
import { synthSource, type SynthSignal } from './synth';

const RATE = 32;
const RECORDS = 3;

function signal(label: string, base: number, slope: number): SynthSignal {
  return {
    label,
    unit: 'uV',
    pmin: -32768,
    pmax: 32767,
    spr: RATE,
    records: Array.from({ length: RECORDS }, (_, r) =>
      Array.from({ length: RATE }, (_, k) => base + slope * (r * RATE + k)),
    ),
  };
}

async function openAverage() {
  const e = await Engine.open(synthSource({
    recordCount: RECORDS,
    signals: [
      signal('Fp1', 1000, 1),
      signal('F3', 2000, 2),
      signal('C3', 3000, 3),
      signal('P3', 4000, 4),
    ],
  }), 'average-exclusions.edf');
  e.setSettings({ montage: 'average', filters: { highpass: 0, lowpass: 0, notch: 0, order: 2, notchQ: 30 } });
  return e;
}

const rawAt = (row: number, sample: number) => (row + 1) * 1000 + (row + 1) * sample;

async function expectReference(e: Engine, excluded: number[]) {
  const w = await e.readWindow({ start: 1, duration: 0.5, width: 100 });
  expect(w.channels.map((c) => c.mode)).toEqual(['raw', 'raw', 'raw', 'raw']);
  const good = [0, 1, 2, 3].filter((row) => !excluded.includes(row));
  for (const [row, c] of w.channels.entries()) {
    for (let k = 0; k < c.data.length; k++) {
      const sample = Math.round((c.t0 + k / RATE) * RATE);
      const raw = rawAt(row, sample);
      const expected = good.length === 0 ? raw : raw - good.reduce((sum, g) => sum + rawAt(g, sample), 0) / good.length;
      expect(c.data[k], `row ${row} sample ${sample}`).toBeCloseTo(expected, 4);
    }
  }
}


const POSITIONS = 'FP1 FPZ FP2 AF7 AF3 AFZ AF4 AF8 F9 F7 F5 F3 F1 FZ F2 F4 F6 F8 F10 FT9 FT7 FC5 FC3 FC1 FCZ FC2 FC4 FC6 FT8 FT10 T9 T7 C5 C3 C1 CZ C2 C4 C6 T8 T10 TP9 TP7 CP5 CP3 CP1 CPZ CP2 CP4 CP6 TP8 TP10 P9 P7 P5 P3 P1 PZ P2 P4 P6 P8 P10 PO7 PO3 POZ PO4 PO8 O1 OZ O2 IZ NZ'.split(' ');

async function openLargeAverage(count: number, records = 300) {
  const e = await Engine.open(synthSource({
    recordCount: records,
    signals: Array.from({ length: count }, (_, index) => ({
      label: index < POSITIONS.length ? POSITIONS[index] : `X${index}`,
      unit: 'uV',
      pmin: -32768,
      pmax: 32767,
      spr: 100,
    })),
  }), `average-${count}.edf`);
  e.setSettings({ montage: 'average', filters: { highpass: 0, lowpass: 0, notch: 0, order: 2, notchQ: 30 } });
  return e;
}

async function measureWindows(e: Engine, starts: number[]) {
  const times: number[] = [];
  for (const start of starts) times.push((await e.readWindow({ start, duration: 30, width: 1600 })).elapsedMs);
  times.sort((a, b) => a - b);
  return times[Math.floor(times.length / 2)];
}

describe('average reference exclusions', () => {
  it('leaves chosen signals out of the average but keeps their rows in the same reference', async () => {
    const e = await openAverage();
    e.setSettings({ averageExcludedSignals: [1] });
    expect(e.getSettings().averageExcludedSignals).toEqual([1]);
    await expectReference(e, [1]);
  });

  it('uses the one good channel left without a division by zero', async () => {
    const e = await openAverage();
    e.setSettings({ averageExcludedSignals: [0, 1, 2] });
    await expectReference(e, [0, 1, 2]);
  });

  it('falls back to the recorded signals and names when every channel is excluded', async () => {
    const e = await openAverage();
    e.setSettings({ averageExcludedSignals: [0, 1, 2, 3] });
    expect(e.channels().map((c) => c.label)).toEqual(['Fp1', 'F3', 'C3', 'P3']);
    expect(e.channels().every((c) => c.minus === 'average')).toBe(true);
    const w = await e.readWindow({ start: 1, duration: 0.5, width: 100 });
    expect(w.channels.map((c) => c.label)).toEqual(['Fp1', 'F3', 'C3', 'P3']);
    await expectReference(e, [0, 1, 2, 3]);
  });

  it('keeps the average names while any good channel remains', async () => {
    const e = await openAverage();
    e.setSettings({ averageExcludedSignals: [0, 1, 2] });
    expect(e.channels().map((c) => c.label)).toEqual(['Fp1-Avg', 'F3-Avg', 'C3-Avg', 'P3-Avg']);
  });

  it('keeps a recorded AVG suffix when every channel is excluded', async () => {
    const e = await Engine.open(synthSource({
      recordCount: RECORDS,
      signals: [
        signal('Fp1-AVG', 1000, 1),
        signal('F3-AVG', 2000, 2),
        signal('C3-AVG', 3000, 3),
        signal('P3-AVG', 4000, 4),
      ],
    }), 'average-recorded-avg.edf');
    e.setSettings({ montage: 'average', filters: { highpass: 0, lowpass: 0, notch: 0, order: 2, notchQ: 30 } });
    e.setSettings({ averageExcludedSignals: [0, 1, 2, 3] });
    expect(e.channels().map((c) => c.label)).toEqual(['Fp1-AVG', 'F3-AVG', 'C3-AVG', 'P3-AVG']);
    const w = await e.readWindow({ start: 1, duration: 0.5, width: 100 });
    expect(w.channels.map((c) => c.label)).toEqual(['Fp1-AVG', 'F3-AVG', 'C3-AVG', 'P3-AVG']);
  });

  it.each([64, 256])('changing the exclusion list reads only the visible window in a %i channel file', async (count) => {
    const e = await openLargeAverage(count);
    const before = await measureWindows(e, [0, 30, 60]);
    e.setSettings({ averageExcludedSignals: [0] });
    const after = await measureWindows(e, [90, 120, 150]);
    console.log(`average exclusion ${count} channels: before median ${before.toFixed(1)} ms, after median ${after.toFixed(1)} ms`);
    expect(after).toBeLessThan(Math.max(count === 64 ? 200 : 300, before * 3));
  }, 30000);


  it.each([64, 256])('rebuilding the spectrogram after an exclusion reads one hour in a %i channel file', async (count) => {
    const e = await openLargeAverage(count, 3600);
    const request = { derivation: 1, start: 0, duration: 3600, segment: 4, overlap: 0.5, fmax: 35, columns: 1600 };
    await e.spectrogram(request);
    e.setSettings({ averageExcludedSignals: [0] });
    const elapsed: number[] = [];
    let columns = 0;
    for (let repeat = 0; repeat < 3; repeat++) {
      const started = performance.now();
      const tile = await e.spectrogram(request);
      elapsed.push(performance.now() - started);
      columns = tile.ntime;
    }
    const median = [...elapsed].sort((a, b) => a - b)[1];
    console.log(`average exclusion spectrogram ${count} channels, one hour: median ${median.toFixed(1)} ms, runs ${elapsed.map((x) => x.toFixed(1)).join('/')}, ${columns} columns`);
    expect(columns).toBeGreaterThan(0);
  }, 120000);

  it('validates the exclusion list before storing it', async () => {
    const e = await openAverage();
    const before = e.getSettings().averageExcludedSignals;
    expect(() => e.setSettings({ averageExcludedSignals: [0, -1] })).toThrow(/signal indices/);
    expect(() => e.setSettings({ averageExcludedSignals: [0, 99] })).toThrow(/signal indices/);
    expect(() => e.setSettings({ averageExcludedSignals: 1 as unknown as number[] })).toThrow(/list/);
    expect(e.getSettings().averageExcludedSignals).toEqual(before);
  });
});
