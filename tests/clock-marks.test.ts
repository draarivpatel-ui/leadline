import { describe, expect, it } from 'vitest';
import { Engine } from '../src/core/engine';
import { annotationSignal, eegSignal, synthSource } from './synth';

const stamp = (t: number) => (t < 0 ? '' : '+') + t.toFixed(6);
const mark = (t: number, text: string, duration?: number) =>
  stamp(t) + (duration === undefined ? '' : '\x15' + duration.toFixed(6)) + '\x14' + text + '\x14\0';

describe('marks on the signal clock', () => {
  for (const step of [-0.00002, 0.00002]) {
    for (const pause of [0, 8]) {
      it(`keeps a spike and adjacent sleep stages aligned after 24 hours at ${step * 1e6} ppm with ${pause} s of pause`, async () => {
        const n = 86400;
        const fs = 16;
        const r = n - 1;
        const after = (i: number) => pause > 0 && i >= n / 2;
        // A pause replaces one drifting boundary. The signal starts a quarter second into the header second.
        const written = (i: number) => 0.25 + i + (after(i) ? pause - step : 0) + i * step;
        const spike = r + 0.25 + pause + 6 / fs;
        const writtenSpike = written(r) + 6 / fs;
        const samples: number[][] = [];
        samples[r] = Array(fs).fill(0);
        samples[r][6] = 1234;
        const tals = Array.from({ length: n }, (_, i) => mark(written(i), ''));
        tals[r] += mark(writtenSpike, 'Spike');
        tals[r - 60] += mark(written(r - 60), 'Sleep stage W', 30 * (1 + step));
        tals[r - 30] += mark(written(r - 30), 'Sleep stage R', 30 * (1 + step));
        const e = await Engine.open(synthSource({
          reserved: pause ? 'EDF+D' : 'EDF+C', records: n,
          signals: [{ ...eegSignal(fs, samples), pmin: -32768, pmax: 32767 }, annotationSignal(tals)],
        }));
        const [row] = (await e.readWindow({ start: spike - 0.5, duration: 1, width: 1000, derivations: [0] })).channels;
        expect(row.t0 + row.data.indexOf(1234) * row.dt).toBeCloseTo(spike, 9);
        const event = e.annotations().find((a) => a.text === 'Spike')!;
        expect(event.onset).toBeCloseTo(spike, 9);
        expect(event.writtenOnset).toBeCloseTo(writtenSpike, 9);
        expect(e.annotations({ start: spike - 0.01, end: spike + 0.01 })).toEqual([event]);
        const [a, b] = e.hypnogram().epochs;
        expect(a.onset).toBeCloseTo(r - 60 + 0.25 + pause, 9);
        expect(a.onset + a.duration).toBe(b.onset);
        expect(b.onset + b.duration).toBeCloseTo(r + 0.25 + pause, 9);
        expect(e.annotations()[0].writtenDuration).toBeCloseTo(30 * (1 + step), 9);
        expect(e.info().warnings.join(' ')).toContain('1.728 s');
        expect(e.info().segments).toHaveLength(pause ? 2 : 1);
      });
    }
  }

  it('keeps a mark between the last sample and a late next record in time order', async () => {
    // At 8 Hz the last sample is at 0.875. The next written start is 1.05.
    const tals = annotationSignal([mark(0, '') + mark(1.025, 'Pulse', 0.025), mark(1.05, '') + mark(1.05, 'Next')]);
    const e = await Engine.open(synthSource({ reserved: 'EDF+C', records: 2, signals: [eegSignal(8), tals] }));
    const [pulse, next] = e.annotations();
    expect(pulse.onset).toBeGreaterThan(0.875);
    expect(pulse.duration).toBeGreaterThan(0);
    expect(pulse.onset + pulse.duration!).toBe(next.onset);
    expect(next.onset).toBe(1);
  });

  it('leaves BDF Status triggers on their samples beside the adjusted written marks', async () => {
    const status = { label: 'Status', spr: 8, records: [[0], [0], [0, 0, 7]] };
    const tals = annotationSignal([mark(0, ''), mark(1.04, ''), mark(2.08, '') + mark(2.33, 'Pulse')], true);
    const e = await Engine.open(synthSource({ format: 'BDF', reserved: 'BDF+C', records: 3, signals: [eegSignal(8), status, tals] }));
    await e.scanStatusTriggers();
    const marks = e.annotations();
    expect(marks.find((m) => m.trigger === 7)?.onset).toBe(2.25);
    expect(marks.find((m) => m.text === 'Pulse')?.onset).toBe(2.25);
  });

  it('aligns an imported mark once, preserving distances outside the recording and on both sides of a pause', async () => {
    const starts = [0.25, 1.253, 2.256, 7.256, 8.259];
    const tals = annotationSignal(starts.map((t) => mark(t, '')));
    const e = await Engine.open(synthSource({ reserved: 'EDF+D', records: starts.length, signals: [eegSignal(128), tals] }));
    const events = [
      mark(-0.75, 'Before'), mark(3.356, 'Left'), mark(7.156, 'Right'), mark(8.634, 'Inside'), mark(10.259, 'After'),
    ];
    const added = annotationSignal(events.map((text, i) => mark(i, '') + text));
    await e.addAnnotationFile(synthSource({
      reserved: 'EDF+C', records: events.length, time: '00.00.00', signals: [added],
    }), 'notes');
    const expected = [-0.75, 3.35, 7.15, 8.625, 10.25];
    for (const [i, a] of e.annotations().entries()) expect(a.onset).toBeCloseTo(expected[i], 10);
  });

  it('applies the header offset before mapping an imported interval that crosses a pause', async () => {
    const tals = annotationSignal([0, 1.003, 4.003, 5.006].map((t) => mark(t, '')));
    const e = await Engine.open(synthSource({ reserved: 'EDF+D', records: 4, signals: [eegSignal(128), tals] }));
    const added = annotationSignal([mark(0, '') + mark(0.253, 'Sleep stage N2', 4.003)]);
    await e.addAnnotationFile(synthSource({ reserved: 'EDF+C', records: 1, time: '00.00.01', signals: [added] }), 'stages');
    const [stage] = e.hypnogram().epochs;
    expect(stage.onset).toBeCloseTo(1.25, 10);
    expect(stage.duration).toBeCloseTo(4, 10);
  });
});
