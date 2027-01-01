// Sample-level reads: BDF 24-bit sign extension, physical conversion, windowed time reads and gaps.
import { describe, expect, it } from 'vitest';
import { EdfRecording } from '../src/core/edf/recording';
import { annotationSignal, eegSignal, synthSource } from './synth';

describe('BDF sample decoding', () => {
  it('sign-extends 24-bit two-complement values', async () => {
    const rec = await EdfRecording.open(
      synthSource({
        format: 'BDF',
        signals: [{ label: 'Cz', unit: 'uV', spr: 4, pmin: -100, pmax: 100, dmin: -8388608, dmax: 8388607, records: [[8388607, -8388608, -1, 0]] }],
        recordCount: 1,
        records: 1,
      }),
    );
    const d = await rec.readDigital(0, 0, 1);
    expect(Array.from(d)).toEqual([8388607, -8388608, -1, 0]);
  });
});

describe('digital and physical reads', () => {
  const open = () =>
    EdfRecording.open(synthSource({ signals: [eegSignal(4, [[10, -20, 30, -40], [50, 60, 70, 80]])], recordCount: 2, records: 2 }));

  it('readDigital returns raw int32 sample values', async () => {
    const rec = await open();
    expect(Array.from(await rec.readDigital(0, 0, 2))).toEqual([10, -20, 30, -40, 50, 60, 70, 80]);
    expect(Array.from(await rec.readDigital(0, 1, 1))).toEqual([50, 60, 70, 80]);
  });

  it('readPhysical applies bitValue and offset', async () => {
    const rec = await open();
    const p = await rec.readPhysical(0, 0, 1);
    const bitValue = 200 / 65535;
    [10, -20, 30, -40].forEach((d, i) => expect(p[i]).toBeCloseTo(bitValue * (0.5 + d), 9));
  });
});

describe('readTime', () => {
  it('empty or reversed intervals return empty reads', async () => {
    const rec = await EdfRecording.open(synthSource({ signals: [eegSignal(4, [[1, 2, 3, 4]])], recordCount: 1, records: 1 }));
    for (const [a, b] of [[1, 1], [2, 1], [0.6, 0.2]] as const) {
      const [r] = await rec.readTime([0], a, b);
      expect(r.data.length, `[${a}, ${b})`).toBe(0);
    }
  });

  it('intervals outside the file come back as NaN-filled grid reads', async () => {
    const rec = await EdfRecording.open(synthSource({ signals: [eegSignal(4, [[1, 2, 3, 4]])], recordCount: 1, records: 1 }));
    const [pre] = await rec.readTime([0], -1, -0.5); // entirely before t = 0
    expect(pre.data.length).toBe(2);
    expect(pre.data.every(Number.isNaN)).toBe(true);
    const [post] = await rec.readTime([0], 5, 6); // entirely after the last record
    expect(post.data.length).toBe(4);
    expect(post.data.every(Number.isNaN)).toBe(true);
  });

  it('a discontinuous file fills the gap with NaN', async () => {
    // Two records, the second starting at t = 3 (a 2 s hole between them).
    const rec = await EdfRecording.open(
      synthSource({
        reserved: 'EDF+D',
        signals: [eegSignal(4, [[1, 2, 3, 4], [5, 6, 7, 8]]), annotationSignal(['+0\x14\x14\x00', '+3\x14\x14\x00'])],
        recordCount: 2,
        records: 2,
      }),
    );
    expect(rec.segments.length).toBe(2);
    const [r] = await rec.readTime([0], 0, 4);
    // Grid: 8 samples of signal at 4 Hz across [0, 4): [0,1) data, [1,3) NaN, [3,4) data.
    expect(r.data.length).toBe(16);
    const bitValue = 200 / 65535;
    for (let k = 0; k < 4; k++) expect(r.data[k]).toBeCloseTo(bitValue * (0.5 + (k + 1)), 5);
    for (let k = 4; k < 12; k++) expect(Number.isNaN(r.data[k]), `sample ${k}`).toBe(true);
    for (let k = 12; k < 16; k++) expect(r.data[k]).toBeCloseTo(bitValue * (0.5 + (k - 12 + 5)), 5);
  });

  it.each([
    { format: 'EDF', reserved: 'EDF+D', bdf: false },
    { format: 'BDF', reserved: 'BDF+D', bdf: true },
  ] as const)('includes a record whose rounded first sample is inside the end in $format', async ({ format, reserved, bdf }) => {
    const tals = ['+0\x14\x14\x00', '+1.02\x14\x14\x00'];
    const rec = await EdfRecording.open(synthSource({
      format,
      reserved,
      signals: [
        eegSignal(1, [[10], [20]]),
        eegSignal(100, [Array(100).fill(0), Array(100).fill(0)]),
        annotationSignal(tals, bdf),
      ],
      recordCount: 2,
      records: 2,
    }));
    const [first, second] = await Promise.all([rec.readPhysical(0, 0, 1), rec.readPhysical(0, 1, 1)]);
    const [r] = await rec.readTime([0], 0, 1.01);
    expect(r.data).toHaveLength(2);
    expect(r.data[0]).toBeCloseTo(first[0], 8);
    expect(r.data[1]).toBeCloseTo(second[0], 8);
    expect(r.breaks).toEqual([1]);
  });

  it('aligned reads keep the sample grid of the recording, not of the request', async () => {
    const rec = await EdfRecording.open(
      synthSource({
        reserved: 'EDF+C',
        signals: [eegSignal(4, [[0, 0, 0, 0], [1, 1, 1, 1], [2, 2, 2, 2]]), annotationSignal(['+0\x14\x14\x00', '+1\x14\x14\x00', '+2\x14\x14\x00'])],
        recordCount: 3,
        records: 3,
      }),
    );
    const [r] = await rec.readTime([0], 0.6, 2.4);
    // Samples land on the record grid (0.25 s steps from t = 0), so t0 snaps to 0.5 or 0.75, not 0.6.
    expect((r.t0 * 4) % 1).toBeCloseTo(0, 9);
    expect(r.data.length).toBeGreaterThan(0);
    expect(r.data.length).toBeLessThanOrEqual(Math.ceil((2.4 - r.t0) * 4));
  });
});

// Integer ticks keep window edges exact in both the fixture and reference.
const ticksPerSecond = 128;
const rates = [1, 2, 4, 8];
const physicalOffset = 8;

function seededInt(seed: number) {
  let state = seed >>> 0;
  return (limit: number) => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return Math.floor(state * limit / 2 ** 32);
  };
}

function referenceRead(
  onsets: number[], records: number[][], rate: number, start: number, end: number,
) {
  const step = ticksPerSecond / rate;
  let anchor = onsets[0];
  for (const onset of onsets) {
    if (onset <= start) anchor = onset;
  }
  let firstTick = anchor;
  while (firstTick < start) firstTick += step;
  while (firstTick - step >= start) firstTick -= step;

  // Place every generated record on the grid, even if its actual onset falls after the window.
  const placed = onsets.map((onset) => anchor + Math.round((onset - anchor) / step) * step);
  const data: number[] = [];
  const breaks: number[] = [];
  for (let tick = firstTick; tick < end; tick += step) {
    let value = Number.NaN;
    for (const [index, onset] of placed.entries()) {
      const sample = (tick - onset) / step;
      if (sample >= 0 && sample < records[index].length) {
        value = records[index][sample] + physicalOffset;
      }
      if (sample === 0 && index > 0 && tick > firstTick &&
          onsets[index] - onsets[index - 1] > ticksPerSecond + ticksPerSecond / (2 * rates[3])) {
        breaks.push(data.length);
      }
    }
    data.push(value);
  }
  return { t0: firstTick / ticksPerSecond, sampleRate: rate, data, breaks };
}

const readCases = (['EDF', 'BDF'] as const).flatMap((format) =>
  [0x13579bdf, 0x2468ace0, 0x7ed14355, 0xf81d0ceb].map((seed) => ({ format, seed })));

describe('seeded discontinuous recordings', () => {
  it.each(readCases)('$format+D matches a linear reader (seed $seed)', async ({ format, seed }) => {
    const random = seededInt(seed);
    const count = 5 + random(4);
    const onsets = [0, ticksPerSecond + 9 + random(7)];
    const sampleTimes = [...onsets];
    while (onsets.length < count) {
      const gaps = [0, 1 + random(7), 9 + random(23), 64 + random(192)];
      const gap = gaps[random(gaps.length)];
      onsets.push(onsets[onsets.length - 1] + ticksPerSecond + gap);
      // One to seven ticks are clock jitter and do not interrupt the sample stream. At a longer pause,
      // carry it forward unless a forward shift is at least as long as the pause; then start again at the written time.
      const writtenEnd = onsets[onsets.length - 2] + ticksPerSecond;
      const signalEnd = sampleTimes[sampleTimes.length - 1] + ticksPerSecond;
      const carried = signalEnd - writtenEnd;
      const reset = gap >= 8 && carried > 0 && gap >= carried;
      sampleTimes.push(reset ? onsets[onsets.length - 1] : signalEnd + (gap >= 8 ? gap : 0));
    }
    const bdf = format === 'BDF';
    const range = bdf ? 2 ** 23 : 2 ** 15;
    const values = rates.map((rate) => Array.from({ length: count }, () =>
      Array.from({ length: rate }, () => random(2 * range) - range)));
    const rec = await EdfRecording.open(synthSource({
      format, reserved: bdf ? 'BDF+D' : 'EDF+D', recordCount: count,
      signals: [
        ...rates.map((rate, index) => ({
          ...eegSignal(rate, values[index]), label: 'Signal ' + rate,
          pmin: -range + physicalOffset, pmax: range - 1 + physicalOffset,
        })),
        annotationSignal(onsets.map((tick) => '+' + tick / ticksPerSecond + '\x14\x14\x00'), bdf),
      ],
    }));

    const picked = random(count - 1);
    const slices = [[0, count], [count - 1, 1], [picked, 1 + random(count - picked)]];
    for (const [channel, records] of values.entries()) {
      for (const [first, length] of slices) {
        const digital = await rec.readDigital(channel, first, length);
        expect(Array.from(digital), 'digital channel ' + channel + ', record ' + first)
          .toEqual(records.slice(first, first + length).flat());
      }
    }

    const end = onsets[count - 1] + ticksPerSecond;
    const windows = [[-3, end + 3], [end + 1, end + 129], [0, onsets[1] - 1]];
    for (const onset of onsets) {
      windows.push([onset - (1 + random(83)), onset + (1 + random(19))]);
      windows.push([onset + 1 + random(19), onset + ticksPerSecond - (1 + random(29))]);
    }
    const channels = rates.map((_, index) => index);
    for (const [start, stop] of windows) {
      const actual = await rec.readTime(channels, start / ticksPerSecond, stop / ticksPerSecond);
      for (const [channel, rate] of rates.entries()) {
        const { data, ...grid } = actual[channel];
        expect({ ...grid, data: Array.from(data) }, 'time channel ' + channel + ', ticks [' + start + ', ' + stop + ')')
          .toEqual(referenceRead(sampleTimes, values[channel], rate, start, stop));
      }
    }
  });
});
