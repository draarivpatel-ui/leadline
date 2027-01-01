import { describe, expect, it } from 'vitest';
import { Engine } from '../src/core/engine';
import { EdfRecording } from '../src/core/edf/recording';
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
        const writtenSpike = written(r) + 6 / fs;
        const stamped = (i: number) => Number(written(i).toFixed(6));
        const firstAfterPause = pause ? n / 2 : 0;
        const resets = pause > 0 && step < 0;
        const signalAt = (i: number) => resets ? stamped(firstAfterPause) + (i - firstAfterPause) : i + 0.25 + pause;
        const spike = signalAt(r) + 6 / fs;
        const stageAt = signalAt;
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
        expect(Math.abs(row.t0 + row.data.indexOf(1234) * row.dt - spike)).toBeLessThanOrEqual(0.5 / fs + 1e-9);
        const event = e.annotations().find((a) => a.text === 'Spike')!;
        expect(event.onset).toBeCloseTo(spike, 9);
        expect(event.writtenOnset).toBeCloseTo(writtenSpike, 9);
        expect(e.annotations({ start: spike - 0.01, end: spike + 0.01 })).toEqual([event]);
        const [a, b] = e.hypnogram().epochs;
        expect(a.onset).toBeCloseTo(stageAt(r - 60), 9);
        expect(a.onset + a.duration).toBe(b.onset);
        expect(b.onset + b.duration).toBeCloseTo(stageAt(r), 9);
        expect(e.annotations()[0].writtenDuration).toBeCloseTo(30 * (1 + step), 9);
        expect(e.info().warnings.join(' ')).toContain(resets ? '864 ms' : '1.728 s');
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

  it('does not let alternating small stamp errors add up over an hour at 256 Hz', async () => {
    const count = 3600;
    const starts = [0];
    const deltas = [-1500, -1500, 3000];
    for (let r = 1; r < count; r++) starts.push(starts[r - 1] + 1000000 + deltas[(r - 1) % deltas.length]);
    starts[count - 1] = (count - 1) * 1000000;
    const tals = starts.map((us, r) => `+${(us / 1000000).toFixed(6)}\x14\x14\0` + (r === count - 1 ? `+${(us / 1000000).toFixed(6)}\x14End\x14\0` : ''));
    const rec = await EdfRecording.open(synthSource({ reserved: 'EDF+C', records: count, signals: [eegSignal(256), annotationSignal(tals)] }));
    expect(rec.segments).toHaveLength(count / 3);
    expect(rec.duration).toBeCloseTo(count, 10);
    expect(rec.annotations.find((a) => a.text === 'End')?.onset).toBeCloseTo(count - 1, 10);
  });

  it('takes back clock drift when a pause is within half a sample of the shift for 24 hours', async () => {
    const fs = 16;
    const run = 300;
    const count = 86400;
    const step = 0.08 / (run - 1);
    const starts = [0];
    for (let r = 1; r < count; r++) {
      if (r % run === 0) {
        const shift = (run - 1) * step;
        const jitter = (r / run) % 2 === 0 ? 0.0001 : -0.0001;
        starts.push(starts[r - 1] + 1 + shift + jitter);
      } else {
        starts.push(starts[r - 1] + 1 - step);
      }
    }
    const tals = starts.map((t) => mark(t, ''));
    tals[0] += mark(starts[count - 1], 'End');
    const rec = await EdfRecording.open(synthSource({ reserved: 'EDF+D', records: count, signals: [eegSignal(fs), annotationSignal(tals)] }));
    const lastRun = Math.floor((count - 1) / run) * run;
    const expected = starts[lastRun] + (count - 1 - lastRun);
    const end = rec.annotations.find((a) => a.text === 'End');
    expect(end?.onset).toBeCloseTo(Number(starts[count - 1].toFixed(6)), 10);
    expect(Math.abs(rec.signalTime(end?.onset ?? NaN) - expected)).toBeLessThanOrEqual(0.5 / fs + 1e-9);
  });

  it('keeps every sample once and time forward in 349 small drift and pause files', async () => {
    let state = 123456789;
    const random = () => {
      state = (state * 1664525 + 1013904223) >>> 0;
      return state / 2 ** 32;
    };
    for (let testCase = 0; testCase < 349; testCase++) {
      const fs = 16;
      const run = 5 + Math.floor(random() * 5);
      const count = run * 3 + 1;
      const early = (0.04 + random() * 0.04) / (run - 1);
      const starts = [0];
      for (let r = 1; r < count; r++) {
        if (r % run === 0) {
          const shift = (run - 1) * early;
          const jitter = random() * 0.0002 - 0.0001;
          const gap = random() < 0.75 ? shift + jitter : shift + 0.005 + random() * 0.01;
          starts.push(starts[r - 1] + 1 + gap);
        } else {
          starts.push(starts[r - 1] + 1 - early);
        }
      }
      const records = starts.map((_, r) => Array.from({ length: fs }, (_, k) => r * fs + k));
      const signal = { ...eegSignal(fs, records), pmin: -32768, pmax: 32767, dmin: -32768, dmax: 32767 };
      const tals = starts.map((t) => mark(t, ''));
      const rec = await EdfRecording.open(synthSource({
        reserved: 'EDF+D', records: count,
        signals: [signal, annotationSignal(tals)],
      }));
      const [row] = await rec.readTime([0], 0, rec.duration);
      expect(row.data.filter(Number.isFinite), `case ${testCase}`).toEqual(Float32Array.from(records.flat()));
      for (let i = 0; i < rec.segments.length; i++) {
        expect(rec.segments[i].start).toBeLessThan(rec.segments[i].end);
        if (i) expect(rec.segments[i].start).toBeGreaterThanOrEqual(rec.segments[i - 1].end);
      }
      const mapped = starts.map((t) => rec.signalTime(t));
      for (let i = 1; i < mapped.length; i++) expect(mapped[i]).toBeGreaterThanOrEqual(mapped[i - 1]);
    }
  });

  for (const step of [-0.02, 0.02]) {
    it(`handles a pause exactly as long as the drift by clock direction (${step} s per record)`, async () => {
      const small = step / 40;
      const written = Array.from({ length: 10 }, (_, r) => r * (1 + small));
      written.push(written[9] + 1 + 9 * Math.abs(small));
      const tals = annotationSignal(written.map((t) => `+${t.toFixed(7)}\x14\x14\0`));
      const rec = await EdfRecording.open(synthSource({ reserved: 'EDF+D', records: 11, signals: [eegSignal(256), tals] }));
      expect(rec.segments).toHaveLength(2);
      const carried = -9 * small;
      const expected = step < 0 ? written[10] : written[10] + carried;
      expect(rec.segments[1].start).toBeCloseTo(expected, 12);
    });

    it(`handles a pause longer than the drift by clock direction (${step} s per record)`, async () => {
      const fs = 16;
      const written = [0, 1 + step, 2 + 2 * step];
      written.push(written[2] + 1 + 4, written[2] + 1 + 4 + 1 + step, written[2] + 1 + 4 + 2 + 2 * step);
      const tals = annotationSignal(written.map((t) => mark(t, '')));
      const records = written.map((_, r) => Array.from({ length: fs }, (_, j) => r * fs + j));
      const rec = await EdfRecording.open(synthSource({
        reserved: 'EDF+D', records: written.length,
        signals: [{ ...eegSignal(fs, records), pmin: -32768, pmax: 32767, dmin: -32768, dmax: 32767 }, tals],
      }));
      expect(rec.segments).toHaveLength(2);
      const carried = -2 * step;
      const expected = step < 0 ? written[3] : written[3] + carried;
      expect(rec.segments[1].start).toBeCloseTo(expected, 12);
      expect(rec.segments[1].start).toBeGreaterThan(rec.segments[0].end);

      const times = [2.5, written[2] + 1, 4, 6, written[3], written[3] + 0.5, written[4]];
      const mapped = times.map((t) => rec.signalTime(t));
      for (let i = 1; i < mapped.length; i++) expect(mapped[i]).toBeGreaterThanOrEqual(mapped[i - 1]);
      expect(mapped[0]).toBeLessThan(mapped[2]);
      expect(mapped[2]).toBeLessThan(mapped[4]);
      expect(mapped[4]).toBeLessThan(mapped[6]);

      const [row] = await rec.readTime([0], 0, rec.duration);
      expect(row.data.filter(Number.isFinite)).toEqual(Float32Array.from(records.flat()));
    });
  }

  it('exposes written page points on the signal clock only when the correction moves them', async () => {
    const count = 120;
    const build = (ppm: number) => {
      const starts = Array.from({ length: count }, (_, r) => Number((r * (1 + ppm / 1e6)).toFixed(6)));
      return synthSource({
        reserved: 'EDF+C', records: count,
        signals: [eegSignal(16), annotationSignal(starts.map((t) => mark(t, '')))],
      });
    };
    const movedSource = build(50);
    const rec = await EdfRecording.open(movedSource);
    const e = await Engine.open(movedSource);
    const points = e.info().pagePoints;
    expect(points).not.toBeNull();
    const writtenEnd = Number((119 * 1.00005).toFixed(6)) + 1;
    expect(points).toHaveLength(Math.floor(writtenEnd / 30) + 2);
    for (let k = 0; k < points!.length; k++) expect(points![k]).toBeCloseTo(rec.signalTime(k * 30), 9);
    expect(Math.abs(points![1] - 30)).toBeGreaterThan(1e-6);

    const plain = await Engine.open(build(0));
    expect(plain.info().pagePoints).toBeNull();
  });

  it('keeps written page points in order across a pause', async () => {
    const count = 120;
    const starts = Array.from({ length: count }, (_, r) => {
      const pause = r >= 60 ? 0.1 : 0;
      return Number((r * 0.99995 + pause).toFixed(6));
    });
    const source = synthSource({
      reserved: 'EDF+D', records: count,
      signals: [eegSignal(16), annotationSignal(starts.map((t) => mark(t, '')))],
    });
    const rec = await EdfRecording.open(source);
    const e = await Engine.open(source);
    expect(rec.segments.length).toBeGreaterThan(1);
    const points = e.info().pagePoints;
    expect(points).not.toBeNull();
    for (let k = 0; k < points!.length; k++) expect(points![k]).toBeCloseTo(rec.signalTime(k * 30), 9);
    for (let k = 1; k < points!.length; k++) expect(points![k]).toBeGreaterThanOrEqual(points![k - 1] - 1e-9);
  });

});
