import { describe, expect, it } from 'vitest';
import { PowerAccumulator, bandPowerValues, powerFmax, POWER_BANDS } from '../src/core/dsp/bandpower';
import { Engine } from '../src/core/engine';
import { annotationSignal, eegSignal, synthSource } from './synth';

const BIT_UV = 200 / 65535;
const KEYS = ['delta', 'theta', 'alpha', 'beta'] as const;

function digitalSine(seconds: number, fs: number, ampUv: number, hz: number): number[][] {
  const digitalAmp = ampUv / BIT_UV;
  return Array.from({ length: seconds }, (_, r) =>
    Array.from({ length: fs }, (_, k) => Math.round(digitalAmp * Math.sin((2 * Math.PI * hz * (r * fs + k)) / fs))),
  );
}

async function openSine(seconds: number, fs = 256, hz = 10, ampUv = 20) {
  const records = digitalSine(seconds, fs, ampUv, hz);
  const e = await Engine.open(synthSource({ recordCount: seconds, records: seconds, signals: [{ ...eegSignal(fs, records), label: 'EEG Cz' }] }));
  e.setSettings({ filters: { highpass: 0, lowpass: 0, notch: 0 } });
  return e;
}

const band = (zone: { bands: { key: string; absolute: number; complete?: boolean }[] }, key: string) => zone.bands.find((b) => b.key === key)!;

function noise(n: number, seed = 123456789, amp = 15): number[] {
  let state = seed >>> 0;
  const out = new Array<number>(n);
  for (let i = 0; i < n; i++) {
    state = (state ^ (state << 13)) >>> 0;
    state = (state ^ (state >>> 17)) >>> 0;
    state = (state ^ (state << 5)) >>> 0;
    out[i] = (state / 2 ** 32 - 0.5) * 2 * amp;
  }
  return out;
}

function referenceCases() {
  const cases: { name: string; fs: number; x: number[]; expected: Record<(typeof KEYS)[number] | 'total', number> }[] = [];
  {
    const fs = 256;
    const x = Array.from({ length: 16 * fs }, (_, k) => 20 * Math.sin((2 * Math.PI * 10 * k) / fs));
    cases.push({ name: 'alpha-bin-256', fs, x, expected: { delta: 1.2502760758214468e-26, theta: 4.0143681303313523e-28, alpha: 199.99999999999997, beta: 1.8733843150204006e-26, total: 199.99999999999997 } });
  }
  {
    const fs = 100;
    const x = Array.from({ length: 12 * fs }, (_, k) => {
      const t = k / fs;
      return 15 * Math.sin(2 * Math.PI * 9.765625 * t) + 7 * Math.sin(2 * Math.PI * 19.53125 * t) + 30 * Math.sin(2 * Math.PI * 60 * t) + 0.08 * t + (t >= 6 ? 10 : 0);
    });
    cases.push({ name: 'mixed-100', fs, x, expected: { delta: 1.3645011222935275, theta: 0.08435190059952047, alpha: 111.89818164551266, beta: 24.670595579957247, total: 138.01763024836296 } });
  }
  {
    const fs = 160;
    const x = noise(20 * fs).map((v, k) => v + 8 * Math.sin((2 * Math.PI * 10 * k) / fs));
    cases.push({ name: 'noise-160', fs, x, expected: { delta: 3.8176722157995653, theta: 3.6010916924479703, alpha: 35.47720930937852, beta: 17.674301679863728, total: 60.57027489748978 } });
  }
  {
    const fs = 256;
    cases.push({ name: 'flat-256', fs, x: new Array(8 * fs).fill(0), expected: { delta: 0, theta: 0, alpha: 0, beta: 0, total: 0 } });
  }
  {
    const fs = 256;
    const x = Array.from({ length: 8 * fs }, (_, k) => Math.max(-100, Math.min(100, 150 * Math.sin((2 * Math.PI * 10 * k) / fs))));
    cases.push({ name: 'clipped-256', fs, x, expected: { delta: 0.0001747230068014076, theta: 0.009393706658713741, alpha: 6860.958094071125, beta: 25.804122263206125, total: 6886.771784763996 } });
  }
  {
    const fs = 64;
    const x = Array.from({ length: 16 * fs }, (_, k) => 12 * Math.sin((2 * Math.PI * 10 * k) / fs));
    cases.push({ name: 'alpha-64', fs, x, expected: { delta: 5.7320433045226806e-27, theta: 1.253043730712284e-26, alpha: 72, beta: 2.3081672838851266e-26, total: 72 } });
  }
  return cases;
}

function welchBands(x: ArrayLike<number>, fs: number) {
  const nperseg = Math.max(8, Math.round(4 * fs));
  const noverlap = Math.round(nperseg * 0.5);
  const step = nperseg - noverlap;
  const acc = new PowerAccumulator({ fs, nperseg, noverlap, fmax: powerFmax(fs) });
  for (let off = 0; off + nperseg <= x.length; off += step) acc.add(x, off);
  return { bands: bandPowerValues(acc.freqs, acc.mean(), fs / 2), acc };
}

describe('independent Welch references', () => {
  it('match SciPy Welch and MNE psd_array_welch on synthetic signals', () => {
    const diffs: unknown[] = [];
    for (const c of referenceCases()) {
      const { bands } = welchBands(c.x, c.fs);
      const total = bands.reduce((sum, b) => sum + b.absolute, 0);
      let maxAbs = 0;
      let maxRel = 0;
      for (const key of KEYS) {
        const actual = bands.find((b) => b.key === key)!.absolute;
        const expected = c.expected[key];
        const abs = Math.abs(actual - expected);
        const rel = abs / Math.max(Math.abs(expected), 1e-12);
        maxAbs = Math.max(maxAbs, abs);
        maxRel = Math.max(maxRel, rel);
        expect(abs, `${c.name} ${key}`).toBeLessThanOrEqual(Math.max(2e-8, Math.abs(expected) * 2e-9));
      }
      const totalDiff = Math.abs(total - c.expected.total);
      maxAbs = Math.max(maxAbs, totalDiff);
      maxRel = Math.max(maxRel, totalDiff / Math.max(c.expected.total, 1e-12));
      expect(totalDiff, `${c.name} total`).toBeLessThanOrEqual(Math.max(2e-8, c.expected.total * 2e-9));
      diffs.push({ name: c.name, scipyEqualsMne: true, leadlineMaxAbsDiff: maxAbs, leadlineMaxRelDiff: maxRel });
    }
    console.log(`BANDPOWER_REFERENCE_DIFFS ${JSON.stringify(diffs)}`);
  });

  it('keeps absolute and relative power distinct', () => {
    const { bands } = welchBands(referenceCases()[0].x, 256);
    const alpha = bands.find((b) => b.key === 'alpha')!;
    expect(alpha.absolute).toBeCloseTo(200, 8);
    expect(alpha.relative).toBeCloseTo(1, 8);
    expect(bands.map((b) => b.key)).toEqual(POWER_BANDS.map((b) => b.key));
  });
});

describe('A and B stretch band power', () => {
  it('compares unequal stretch lengths as mean power, never as a sum over time', async () => {
    const e = await openSine(24, 256, 10, 20);
    const result = await e.bandPower({
      derivations: [0],
      zones: [
        { start: 0, duration: 8 },
        { start: 8, duration: 16 },
      ],
      filtered: false,
    });
    const a = band(result.channels[0].zones[0], 'alpha').absolute;
    const b = band(result.channels[0].zones[1], 'alpha').absolute;
    expect(a).toBeGreaterThan(150);
    expect(b).toBeGreaterThan(150);
    expect(Math.abs(a - b) / Math.max(a, b)).toBeLessThan(0.05);
    expect(b).toBeLessThan(a * 1.2);
  });

  it('reads a long stretch in pieces without counting overlapping Welch segments twice', async () => {
    const e = await openSine(24, 256, 10, 20);
    const chunk = Engine.CHUNK_S;
    Engine.CHUNK_S = 5;
    try {
      const result = await e.bandPower({
        derivations: [0],
        zones: [
          { start: 0, duration: 16 },
          { start: 0, duration: 8 },
        ],
        filtered: false,
      });
      const z = result.channels[0].zones[0];
      expect(z.validFrames).toBe(7);
      expect(band(z, 'alpha').absolute).toBeCloseTo(200, 0);
    } finally {
      Engine.CHUNK_S = chunk;
    }
  });

  it('stops reading when cancelled', async () => {
    const e = await openSine(24);
    const stop = new AbortController();
    const answer = e.bandPower({
      derivations: [0],
      zones: [
        { start: 0, duration: 8 },
        { start: 8, duration: 16 },
      ],
      filtered: false,
    }, stop.signal);
    stop.abort();
    await expect(answer).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('says a stretch too short for the lowest band instead of giving a number', async () => {
    const e = await openSine(8);
    const result = await e.bandPower({
      derivations: [0],
      zones: [
        { start: 0, duration: 3 },
        { start: 0, duration: 8 },
      ],
      filtered: false,
    });
    const short = result.channels[0].zones[0];
    expect(short.tooShort).toBe(true);
    expect(short.bands.every((b) => !Number.isFinite(b.absolute))).toBe(true);
    expect(short.bands.every((b) => !Number.isFinite(b.relative))).toBe(true);
  });

  it('splits a filtered run at one infinite sample and counts touching Welch frames as gaps', async () => {
    const fs = 128;
    const records = digitalSine(20, fs, 20, 10);
    records[10][0] = 32767;
    const signal = { ...eegSignal(fs, records), label: 'EEG Cz', pmin: '-7E38', pmax: '7E38' };
    const e = await Engine.open(synthSource({ recordCount: 20, records: 20, signals: [signal] }));
    e.setSettings({ filters: { highpass: 0, lowpass: 0, notch: 0 } });
    const [raw] = (await e.readWindow({ start: 0, duration: 20, width: 4096, derivations: [0] })).channels;
    expect(raw.data.filter(Number.isFinite)).toHaveLength(2559);
    e.setSettings({ filters: { highpass: 1, lowpass: 35, notch: 0, order: 2 } });
    const [filtered] = (await e.readWindow({ start: 0, duration: 20, width: 4096, derivations: [0] })).channels;
    expect(Number.isFinite(filtered.data[128])).toBe(true);
    expect(Number.isFinite(filtered.data[2304])).toBe(true);
    const zone = { start: 0, duration: 20 };
    const z = (await e.bandPower({ derivations: [0], zones: [zone, zone], filtered: true })).channels[0].zones[0];
    expect(z.gappedFrames).toBe(2);
    expect(z.validFrames + z.settlingFrames).toBe(7);
  });

  it('leaves Welch segments touching a discontinuous-file gap out and counts the gap', async () => {
    const fs = 100;
    const seconds = 24;
    const records = digitalSine(seconds, fs, 20, 10);
    const stamps = annotationSignal(Array.from({ length: seconds }, (_, r) => `+${r < 12 ? r : r + 88}\x14\x14\0`));
    const e = await Engine.open(synthSource({ reserved: 'EDF+D', recordCount: seconds, records: seconds, signals: [{ ...eegSignal(fs, records), label: 'EEG Cz' }, stamps] }));
    e.setSettings({ filters: { highpass: 0, lowpass: 0, notch: 0 } });
    const result = await e.bandPower({
      derivations: [0],
      zones: [
        { start: 0, duration: 8 },
        { start: 96, duration: 8 },
      ],
      filtered: false,
    });
    const z = result.channels[0].zones[1];
    expect(z.gapSeconds).toBeCloseTo(4, 6);
    expect(z.validFrames).toBe(1);
    expect(z.gappedFrames).toBe(2);
    expect(band(z, 'alpha').absolute).toBeCloseTo(200, 0);
  });

  it('names flat seconds and input clipping', async () => {
    const fs = 100;
    const records = digitalSine(8, fs, 10, 10);
    records[2] = new Array(fs).fill(0);
    records[3] = new Array(fs).fill(32767);
    const e = await Engine.open(synthSource({ recordCount: 8, records: 8, signals: [{ ...eegSignal(fs, records), label: 'EEG Cz' }] }));
    e.setSettings({ filters: { highpass: 0, lowpass: 0, notch: 0 } });
    const result = await e.bandPower({
      derivations: [0],
      zones: [
        { start: 0, duration: 8 },
        { start: 0, duration: 8 },
      ],
      filtered: false,
    });
    const z = result.channels[0].zones[0];
    expect(z.flatSeconds).toBeGreaterThanOrEqual(1);
    expect(z.clippedSeconds).toBeCloseTo(1, 6);
  });


  it('starts the unchanged-sample count anew at a break smaller than a slow-channel sample', async () => {
    const fs = 64;
    const fast = 256;
    const seconds = 12;
    const slow = Array.from({ length: seconds }, (_, r) =>
      Array.from({ length: fs }, (_, k) => {
        const i = r * fs + k;
        return i >= 344 && i < 424 ? 0 : i % 2 ? 20 : -20;
      }),
    );
    const quick = Array.from({ length: seconds }, () => new Array(fast).fill(0));
    const open = (gap: number) => {
      const tals = annotationSignal(Array.from({ length: seconds }, (_, r) => `+${(r + (r >= 6 ? gap : 0)).toFixed(7)}\x14\x14\0`));
      return Engine.open(synthSource({ reserved: 'EDF+D', recordCount: seconds, records: seconds, signals: [{ ...eegSignal(fs, slow), label: 'EEG Cz' }, { ...eegSignal(fast, quick), label: 'EEG Fz' }, tals] }));
    };
    const measure = async (gap: number) => {
      const e = await open(gap);
      e.setSettings({ filters: { highpass: 0, lowpass: 0, notch: 0 } });
      const zone = { start: 0, duration: 12 };
      return (await e.bandPower({ derivations: [0], zones: [zone, zone], filtered: false })).channels[0].zones[0].flatSeconds;
    };
    expect(await measure(0)).toBeCloseTo(1.25, 6);
    expect(await measure(0.006)).toBe(0);
  });



  it('starts the unchanged-sample count anew at a break exactly between quality pieces', async () => {
    const fs = 64;
    const fast = 256;
    const seconds = 602;
    const slow = Array.from({ length: seconds }, (_, r) =>
      Array.from({ length: fs }, (_, k) => (r === 599 && k >= 24) || (r === 600 && k < 40) ? 0 : (r * fs + k) % 2 ? 20 : -20),
    );
    const quick = Array.from({ length: seconds }, () => new Array(fast).fill(0));
    const tals = annotationSignal(Array.from({ length: seconds }, (_, r) => `+${(r + (r >= 600 ? 0.006 : 0)).toFixed(7)}\x14\x14\0`));
    const e = await Engine.open(synthSource({ reserved: 'EDF+D', recordCount: seconds, records: seconds, signals: [{ ...eegSignal(fs, slow), label: 'EEG Cz' }, { ...eegSignal(fast, quick), label: 'EEG Fz' }, tals] }));
    e.setSettings({ filters: { highpass: 0, lowpass: 0, notch: 0 } });
    const zone = { start: 0, duration: 602 };
    const z = (await e.bandPower({ derivations: [0], zones: [zone, zone], filtered: false })).channels[0].zones[0];
    expect(z.flatSeconds).toBe(0);
  });

  it('starts the unchanged-sample count anew when a break rounds one sample past a quality-piece edge', async () => {
    const fs = 64;
    const fast = 256;
    const seconds = 602;
    const slow = Array.from({ length: seconds }, (_, r) =>
      Array.from({ length: fs }, (_, k) => (r === 599 && k >= 24) || (r === 600 && k < 40) ? 0 : (r * fs + k) % 2 ? 20 : -20),
    );
    const quick = Array.from({ length: seconds }, () => new Array(fast).fill(0));
    const onsets = Array.from({ length: seconds }, (_, r) => (r === 599 ? 598.9984375 : r >= 600 ? r + 0.0125 : r));
    const tals = annotationSignal(onsets.map((t) => `+${t.toFixed(7)}\x14\x14\0`));
    const e = await Engine.open(synthSource({ reserved: 'EDF+D', recordCount: seconds, records: seconds, signals: [{ ...eegSignal(fs, slow), label: 'EEG Cz' }, { ...eegSignal(fast, quick), label: 'EEG Fz' }, tals] }));
    e.setSettings({ filters: { highpass: 0, lowpass: 0, notch: 0 } });
    const zone = { start: 0, duration: 602 };
    const z = (await e.bandPower({ derivations: [0], zones: [zone, zone], filtered: false })).channels[0].zones[0];
    expect(z.flatSeconds).toBe(0);
  });

  it('counts a real flat stretch across a quality-piece edge when there is no gap', async () => {
    const fs = 64;
    const fast = 256;
    const seconds = 602;
    const slow = Array.from({ length: seconds }, (_, r) =>
      Array.from({ length: fs }, (_, k) => (r === 599 && k >= 24) || (r === 600 && k < 40) ? 0 : (r * fs + k) % 2 ? 20 : -20),
    );
    const quick = Array.from({ length: seconds }, () => new Array(fast).fill(0));
    const tals = annotationSignal(Array.from({ length: seconds }, (_, r) => `+${r}\x14\x14\0`));
    const e = await Engine.open(synthSource({ reserved: 'EDF+D', recordCount: seconds, records: seconds, signals: [{ ...eegSignal(fs, slow), label: 'EEG Cz' }, { ...eegSignal(fast, quick), label: 'EEG Fz' }, tals] }));
    e.setSettings({ filters: { highpass: 0, lowpass: 0, notch: 0 } });
    const zone = { start: 0, duration: 602 };
    const z = (await e.bandPower({ derivations: [0], zones: [zone, zone], filtered: false })).channels[0].zones[0];
    expect(z.flatSeconds).toBeCloseTo(1.25, 6);
  });

  it('gives a dead channel no power through the filters, instead of a share and dB of their rounding or tail', async () => {
    const fs = 256;
    for (const value of [0, 12345, 32767]) {
      const records = digitalSine(100, fs, 20, 10);
      for (let r = 40; r < 100; r++) records[r] = new Array(fs).fill(value);
      const e = await Engine.open(synthSource({ recordCount: 100, records: 100, signals: [{ ...eegSignal(fs, records), label: 'EEG Cz' }] }));
      for (const filters of [{ highpass: 1, lowpass: 70, notch: 0 }, { highpass: 0.3, lowpass: 35, notch: 50 }, { highpass: 0, lowpass: 35, notch: 0 }]) {
        e.setSettings({ filters });
        const result = await e.bandPower({ derivations: [0], zones: [{ start: 15, duration: 8 }, { start: 43, duration: 8 }], filtered: true });
        const later = await e.bandPower({ derivations: [0], zones: [{ start: 70, duration: 8 }, { start: 38, duration: 8 }], filtered: true });
        const [live, justDead] = result.channels[0].zones;
        const [longDead, partlyDead] = later.channels[0].zones;
        for (const dead of [justDead, longDead]) {
          expect(dead.validFrames).toBe(3);
          expect(dead.flatSeconds).toBeCloseTo(8, 6);
          expect(dead.bands.map((b) => b.absolute)).toEqual([0, 0, 0, 0]);
          expect(dead.bands.every((b) => Number.isNaN(b.relative))).toBe(true);
        }
        expect(band(live, 'alpha').absolute).toBeGreaterThan(150);
        expect(band(partlyDead, 'alpha').absolute).toBeGreaterThan(10);
      }
    }
  });

  it('counts a segment that runs into a gap at the gap, with filters as without', async () => {
    const fs = 100;
    const seconds = 40;
    const records = digitalSine(seconds, fs, 20, 10);
    const stamps = annotationSignal(Array.from({ length: seconds }, (_, r) => `+${r < 20 ? r : r + 60}\x14\x14\0`));
    const e = await Engine.open(synthSource({ reserved: 'EDF+D', recordCount: seconds, records: seconds, signals: [{ ...eegSignal(fs, records), label: 'EEG Cz' }, stamps] }));
    // 12 to 30 s: segments start every 2 s, the recording stops at 20 s and goes on at 80 s.
    const zone = { start: 12, duration: 18 };
    for (const highpass of [0, 1]) {
      e.setSettings({ filters: { highpass, lowpass: 0, notch: 0 } });
      const z = (await e.bandPower({ derivations: [0], zones: [zone, zone], filtered: true })).channels[0].zones[0];
      expect(z.gappedFrames).toBe(5);
      expect(z.validFrames + z.settlingFrames).toBe(3);
    }
  });

  it('leaves Welch segments in filter settling out at the start of a recording', async () => {
    const e = await openSine(48, 256, 10, 20);
    e.setSettings({ filters: { highpass: 1, lowpass: 0, notch: 0, order: 2, notchQ: 30 } });
    const result = await e.bandPower({
      derivations: [0],
      zones: [
        { start: 0, duration: 40 },
        { start: 20, duration: 8 },
      ],
      filtered: true,
    });
    const z = result.channels[0].zones[0] as { settlingFrames?: number; settlingSeconds?: number; validFrames: number; gappedFrames: number };
    expect(z.settlingFrames).toBeGreaterThan(0);
    expect(z.settlingSeconds).toBeGreaterThan(0);
    expect(z.validFrames).toBeGreaterThan(0);
    expect((result.channels[0].zones[1] as { settlingFrames?: number }).settlingFrames).toBe(0);
  });

  it('leaves Welch segments in filter settling out after a gap', async () => {
    const fs = 100;
    const seconds = 24;
    const records = digitalSine(seconds, fs, 20, 10);
    const stamps = annotationSignal(Array.from({ length: seconds }, (_, r) => `+${r < 12 ? r : r + 88}\x14\x14\0`));
    const e = await Engine.open(synthSource({ reserved: 'EDF+D', recordCount: seconds, records: seconds, signals: [{ ...eegSignal(fs, records), label: 'EEG Cz' }, stamps] }));
    e.setSettings({ filters: { highpass: 1, lowpass: 0, notch: 0, order: 2, notchQ: 30 } });
    const result = await e.bandPower({
      derivations: [0],
      zones: [
        { start: 96, duration: 8 },
        { start: 100, duration: 8 },
      ],
      filtered: true,
    });
    const z = result.channels[0].zones[0] as { settlingFrames?: number; gappedFrames: number };
    expect(z.gappedFrames).toBe(2);
    expect(z.settlingFrames).toBeGreaterThan(0);
    expect((result.channels[0].zones[1] as { settlingFrames?: number }).settlingFrames).toBeGreaterThan(0);
    const beforeGap = await e.bandPower({
      derivations: [0],
      zones: [
        { start: 4, duration: 8 },
        { start: 4, duration: 8 },
      ],
      filtered: true,
    });
    expect((beforeGap.channels[0].zones[0] as { settlingFrames?: number }).settlingFrames).toBeGreaterThan(0);
  });


  it('leaves end-settling frames out so a cut end agrees with the longer recording', async () => {
    const fs = 100;
    const makeRecords = (seconds: number) => Array.from({ length: seconds }, (_, r) =>
      Array.from({ length: fs }, (_, k) => {
        const t = (r * fs + k) / fs;
        const uv = 20 * Math.sin(2 * Math.PI * 10 * t) + 20 * Math.sin(2 * Math.PI * t) + 2 * t;
        return Math.round(uv / BIT_UV);
      }),
    );
    const open = async (seconds: number) => {
      const e = await Engine.open(synthSource({ recordCount: seconds, records: seconds, signals: [{ ...eegSignal(fs, makeRecords(seconds)), label: 'EEG Cz' }] }));
      e.setSettings({ filters: { highpass: 1, lowpass: 0, notch: 0, order: 2, notchQ: 30 } });
      return e;
    };
    const short = await open(20);
    const long = await open(32);
    const zone = { start: 8, duration: 12 };
    const req = { derivations: [0], zones: [zone, zone], filtered: true };
    const sz = (await short.bandPower(req)).channels[0].zones[0] as { settlingFrames?: number; validFrames: number; bands: { key: string; absolute: number }[] };
    const lz = (await long.bandPower(req)).channels[0].zones[0];
    expect(sz.settlingFrames).toBeGreaterThan(0);
    expect(sz.validFrames).toBe(3);
    expect(lz.validFrames).toBe(5);
    const sd = band(sz, 'delta').absolute;
    const ld = band(lz, 'delta').absolute;
    expect(Math.abs(sd - ld) / ld).toBeLessThan(1e-4);
  });

  it('does not call a backward onset jump filter settling when the filter never restarted', async () => {
    const fs = 100;
    const seconds = 24;
    const records = digitalSine(seconds, fs, 20, 10);
    const e = await Engine.open(synthSource({ recordCount: seconds, records: seconds, signals: [{ ...eegSignal(fs, records), label: 'EEG Cz' }] }));
    const rec = (e as unknown as { rec: { recordOnsets: Float64Array; segments: { firstRecord: number; endRecord: number; start: number; end: number }[] } }).rec;
    for (let r = 12; r < seconds; r++) rec.recordOnsets[r] = r - 0.5;
    rec.segments.splice(0, rec.segments.length, { firstRecord: 0, endRecord: 12, start: 0, end: 12 }, { firstRecord: 12, endRecord: seconds, start: 11.5, end: seconds - 0.5 });
    e.setSettings({ filters: { highpass: 1, lowpass: 0, notch: 0, order: 2, notchQ: 30 } });
    const zone = { start: 8, duration: 8 };
    const result = await e.bandPower({ derivations: [0], zones: [zone, zone], filtered: true });
    const z = result.channels[0].zones[0] as { settlingFrames?: number; settlingSeconds?: number };
    expect(z.settlingFrames ?? 0).toBe(0);
    expect(z.settlingSeconds ?? 0).toBe(0);
  });

  it('says when the 120 s filter-settling margin cap binds', async () => {
    const e = await openSine(8, 100, 10, 20);
    e.setSettings({ filters: { highpass: 0.01, lowpass: 0, notch: 0, order: 2, notchQ: 30 } });
    const zone = { start: 0, duration: 8 };
    const result = await e.bandPower({ derivations: [0], zones: [zone, zone], filtered: true });
    const z = result.channels[0].zones[0] as { settlingMarginCapped?: boolean; settlingMarginSeconds?: number };
    expect(z.settlingMarginCapped).toBe(true);
    expect(z.settlingMarginSeconds).toBe(120);
  });

  it('does not invent beta power when the Nyquist frequency cuts the band', async () => {
    const fs = 50;
    const records = digitalSine(8, fs, 10, 10);
    const e = await Engine.open(synthSource({ recordCount: 8, records: 8, signals: [{ ...eegSignal(fs, records), label: 'EEG Cz' }] }));
    e.setSettings({ filters: { highpass: 0, lowpass: 0, notch: 0 } });
    const result = await e.bandPower({
      derivations: [0],
      zones: [
        { start: 0, duration: 8 },
        { start: 0, duration: 8 },
      ],
      filtered: false,
    });
    const beta = band(result.channels[0].zones[0], 'beta');
    expect(beta.complete).toBe(false);
    expect(beta.absolute).toBeNaN();
    expect(band(result.channels[0].zones[0], 'alpha').absolute).toBeGreaterThan(40);
  });
});
