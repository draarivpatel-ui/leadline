import { expect, it } from 'vitest';
import { Engine, isSleepRecording } from '../src/core';
import { annotationSignal, eegSignal, synthSource } from './synth';

it('keeps sleep sensors raw at EEG rates and recognises them alongside EOG', async () => {
  for (const label of ['Submental EMG', 'Nasal Pressure', 'EEG Subment', 'Ment', 'EMGChin']) {
    const sensor = { ...eegSignal(100, [Array(100).fill(1000)]), label };
    const e = await Engine.open(synthSource({ signals: [sensor, { ...eegSignal(100), label: 'EOG' }], records: 1 }));
    const req = { start: 0, duration: 1, width: 200 };
    const raw = (await e.readWindow(req)).channels[0];
    e.setSettings({ filters: { highpass: 1 } });
    const { channels } = await e.readWindow(req);
    expect(channels[0].data[50], label).toBe(raw.data[50]);
    expect(isSleepRecording(channels, false), label).toBe(true);
  }
});

it('rejects zero quality on an active notch before it can break reads', async () => {
  const e = await Engine.open(synthSource({ signals: [eegSignal(256)], records: 1 }));
  const before = e.setSettings({ filters: { notch: 50 } });
  expect(() => e.setSettings({ filters: { notchQ: 0 } })).toThrow(RangeError);
  expect(e.getSettings()).toEqual(before);
  await e.readWindow({ start: 0, duration: 1, width: 256 });
});

it('separates filter runs and spectral frames across a gap shorter than a slow sample', async () => {
  const slow = { ...eegSignal(64, [Array(64).fill(0), Array(64).fill(100)]), dmin: -100, dmax: 100 };
  const stamps = annotationSignal(['+0\x14\x14\0', '+1.005\x14\x14\0']);
  const e = await Engine.open(synthSource({ reserved: 'EDF+D', signals: [slow, eegSignal(1000), stamps], records: 2 }));
  expect(e.info().segments).toHaveLength(2);
  e.setSettings({ filters: { highpass: 1 } });
  const { channels } = await e.readWindow({ start: 0, duration: 2, width: 256 });
  expect(channels[0].data.length).toBeGreaterThanOrEqual(128);
  expect.soft(Math.max(...channels[0].data.slice(0, 128).map(Math.abs))).toBeLessThan(1e-6);
  const tile = await e.spectrogram({ derivation: 0, start: 0, duration: 2, segment: 1 });
  expect(Array.from(tile.db.filter((_, i) => i % tile.nfreq === 0))).toEqual([-300, NaN, -300]);
  const filtered = await e.spectrogram({ derivation: 0, start: 0.5, duration: 1.5, segment: 1, filtered: true });
  expect(filtered.ntime).toBe(2);
  expect(filtered.db.slice(0, filtered.nfreq).every(Number.isNaN)).toBe(true);
  expect(filtered.db.slice(filtered.nfreq).every(Number.isFinite)).toBe(true);
});

it('keeps filtered frames on the same sample grid across chunks with a fractional EDF+ start', async () => {
  const records = Array.from({ length: 6 }, (_, r) => Array.from({ length: 100 }, (_, i) => (r * 100 + i) % 37));
  const stamps = annotationSignal(records.map((_, r) => `+${r}.008\x14\x14\0`));
  const e = await Engine.open(synthSource({ reserved: 'EDF+C', signals: [eegSignal(100, records), stamps], records: 6 }));
  e.setSettings({ filters: { highpass: 1 } });
  const req = { derivation: 0, start: 0, duration: 6, filtered: true };
  const whole = await e.spectrogram(req);
  const chunk = Engine.CHUNK_S;
  try {
    Engine.CHUNK_S = 2;
    const split = await e.spectrogram(req);
    // SciPy sosfiltfilt (order 2), then spectrogram with a 200-sample Hann, hop 100 and nfft 256.
    const bin7 = [-30.80796157, -30.82731197, -30.81409248, -30.81547627, -30.78623019];
    for (const tile of [whole, split]) {
      expect(tile.ntime).toBe(bin7.length);
      bin7.forEach((power, i) => {
        expect(tile.times[i]).toBeCloseTo(1.008 + i, 9);
        expect(tile.db[i * tile.nfreq + 7]).toBeCloseTo(power, 4);
      });
    }
  } finally {
    Engine.CHUNK_S = chunk;
  }
});

it('keeps filtered and raw frames on the same samples hours into a recording', async () => {
  const count = 43;
  const records = Array.from({ length: count }, (_, r) => Array.from({ length: 1000 }, (_, i) => (r * 1000 + i) % 37));
  const stamps = annotationSignal(records.map((_, r) => `+${r === 0 ? 0 : 20000 + r}\x14\x14\0`));
  const e = await Engine.open(synthSource({ reserved: 'EDF+D', signals: [eegSignal(1000, records), stamps], records: count }));
  const chunk = Engine.CHUNK_S;
  try {
    Engine.CHUNK_S = 2;
    const raw = await e.spectrogram({ derivation: 0, start: 20001, duration: 40, filtered: false });
    // Each filter reads another margin before a chunk, so its first sample lands on another rounding error.
    for (const highpass of [0.3, 0.5, 0.7, 1, 1.6, 2.2, 3.1]) {
      e.setSettings({ filters: { highpass } });
      const filtered = await e.spectrogram({ derivation: 0, start: 20001, duration: 40, filtered: true });
      expect(filtered.ntime).toBe(raw.ntime);
      const late = Array.from(filtered.times).filter((time, i) => Math.abs(time - raw.times[i]) > 1e-4);
      expect(late, `highpass ${highpass}`).toEqual([]);
    }
  } finally {
    Engine.CHUNK_S = chunk;
  }
});

it('gives filtered and raw spectrograms the same frames across records that fall between samples', async () => {
  const gap = [
    eegSignal(64, [Array.from({ length: 64 }, (_, i) => i % 7), Array.from({ length: 64 }, (_, i) => i % 5)]),
    eegSignal(1000, [Array(1000).fill(0), Array(1000).fill(100)]),
  ];
  const afterGap = synthSource({ reserved: 'EDF+D', signals: [...gap, annotationSignal(['+0\x14\x14\0', '+1.005\x14\x14\0'])], records: 2 });
  const count = 300;
  const third = eegSignal(3, Array.from({ length: count }, (_, r) => [r % 5, r % 3, r % 7]));
  const stamps = annotationSignal(Array.from({ length: count }, (_, r) => `+${(r / 30).toFixed(6)}\x14\x14\0`));
  const rounded = synthSource({ reserved: 'EDF+C', recordDuration: '0.033333', signals: [third, stamps], records: count });
  for (const [source, request] of [
    [afterGap, { derivation: 0, start: 1.005, duration: 1, segment: 1 }],
    [rounded, { derivation: 0, start: 5, duration: 5, segment: 1 }],
  ] as const) {
    const e = await Engine.open(source);
    e.setSettings({ filters: { highpass: 1 } });
    const raw = await e.spectrogram({ ...request, filtered: false });
    const filtered = await e.spectrogram({ ...request, filtered: true });
    expect(filtered.ntime).toBe(raw.ntime);
    raw.times.forEach((time, i) => expect(filtered.times[i]).toBeCloseTo(time, 9));
    expect(Array.from(filtered.db).every(Number.isFinite)).toBe(true);
  }
});

it('keeps the last full spectrogram frame when the request ends between samples', async () => {
  const e = await Engine.open(synthSource({ signals: [eegSignal(64)], records: 3 }));
  e.setSettings({ filters: { highpass: 1 } });
  // The final sample is at 2.984375 s. A cut at 2.99 s still contains all 192 samples.
  const req = { derivation: 0, start: 0, duration: 2.99, segment: 2 };
  const chunk = Engine.CHUNK_S;
  try {
    for (const seconds of [chunk, 1]) {
      Engine.CHUNK_S = seconds;
      for (const filtered of [false, true]) {
        const tile = await e.spectrogram({ ...req, filtered });
        expect(Array.from(tile.times)).toEqual([1, 2]);
        const shorter = await e.spectrogram({ ...req, filtered, duration: 2.984375 });
        expect(Array.from(shorter.times)).toEqual([1]);
      }
    }
  } finally {
    Engine.CHUNK_S = chunk;
  }
});
