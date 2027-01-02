// Engine-level validation and edge behaviour on small in-memory recordings: settings guards,
// window/spectrogram argument checks, annotation files and fail-closed opens.
import { describe, expect, it, vi } from 'vitest';
import { EdfError } from '../src/core/edf/errors';
import type { EdfRecording } from '../src/core/edf/recording';
import { Engine } from '../src/core/engine';
import { annotationSignal, eegSignal, synthSource } from './synth';

const openPlus = (sig = eegSignal(4, [[0, 1, 2, 3], [4, 5, 6, 7], [8, 9, 10, 11]])) =>
  Engine.open(synthSource({ reserved: 'EDF+C', signals: [sig, annotationSignal(['+0\x14\x14\x00', '+1\x14\x14x\x14\x00', '+2\x14\x14y\x14\x00'])], recordCount: 3, records: 3 }));
const openPlain = () => Engine.open(synthSource({ signals: [eegSignal(4, [[0, 1, 2, 3], [4, 5, 6, 7]])], recordCount: 2, records: 2 }));

describe('open guards', () => {
  it('refuses a signal header when there is no complete record to draw', async () => {
    for (const recordCount of [0, -1, 1]) {
      const src = synthSource({ signals: [eegSignal(100)], recordCount, records: 0, tail: 20 });
      await expect(Engine.open(src, 'empty.edf', { allowTruncated: true })).rejects.toMatchObject({ code: 'NO_SIGNALS' });
    }
  });

  it('refuses a file with neither signals nor annotations', async () => {
    // A complete record can contain just a time stamp without any annotation text.
    for (const tals of [[], ['+0\x14\x14\x00']]) {
      const p = Engine.open(synthSource({ reserved: 'EDF+C', signals: [annotationSignal(tals)], records: tals.length }));
      await expect(p).rejects.toMatchObject({ code: 'NO_SIGNALS' });
    }
  });

  it('opens an annotation-only EDF+ file', async () => {
    const e = await Engine.open(synthSource({ reserved: 'EDF+C', signals: [annotationSignal(['+0\x14\x14x\x14\x00'])], recordCount: 1, records: 1 }));
    expect(e.info().signals.length).toBe(0);
    expect(e.info().annotationCount).toBe(1);
  });

  it('adds the events of a file whose records have no duration', async () => {
    // As ResMed machines write them (EVE.edf): EDF+D, record duration 0, a checksum with one sample per record.
    const events = synthSource({
      reserved: 'EDF+D',
      time: '00.00.01',
      recordDuration: '0.00',
      signals: [annotationSignal(['+0\x14\x14\x00+0\x150\x14Recording starts\x14\x00', '+0\x14\x14\x00+1\x1517\x14Central Apnea\x14\x00']), { label: 'Crc16', spr: 1, records: [[-10348], [30874]] }],
      recordCount: 2,
      records: 2,
    });
    await expect(Engine.open(events, 'EVE.edf', { requireSignals: true })).rejects.toMatchObject({ code: 'ANNOTATIONS_ONLY' });
    const e = await openPlain();
    await expect(e.addAnnotationFile(events, 'EVE.edf')).resolves.toEqual({ added: 2, offset: 1 });
    expect(e.annotations().map((a) => [a.onset, a.duration, a.text])).toEqual([[1, 0, 'Recording starts'], [2, 17, 'Central Apnea']]);
    const alone = (await Engine.open(events)).info();
    expect(alone.signals).toEqual([]);
    expect(alone.warnings).toEqual(['The records of this file have no duration, so only its annotations are read, not its signals: 2 (Crc16).']);
  });

  it('truncated files stay refused unless allowTruncated is passed', async () => {
    const src = synthSource({ signals: [eegSignal(4, [[0, 1, 2, 3]])], recordCount: 4, records: 1 });
    await expect(Engine.open(src)).rejects.toMatchObject({ code: 'TRUNCATED' });
    const e = await Engine.open(src, 'cut', { allowTruncated: true });
    expect(e.info().recordCount).toBe(1);
    expect(e.info().warnings.some((w) => /truncated/.test(w))).toBe(true);
  });
});

describe('settings validation', () => {
  it('rejects an unknown montage and an unavailable one', async () => {
    const e = await openPlus();
    expect(() => e.setSettings({ montage: 'linked ears' as never })).toThrow(/Unknown montage/);
    // One signal: no bipolar pairs or average reference exist.
    expect(() => e.setSettings({ montage: 'average' })).toThrow(/not available/);
  });

  it('rejects bad filter numbers and an inverted band', async () => {
    const e = await openPlus();
    const base = { highpass: 0, lowpass: 0, notch: 0, order: 2, notchQ: 30 };
    for (const f of [
      { ...base, highpass: -1 },
      { ...base, lowpass: Number.NaN },
      { ...base, notch: Number.POSITIVE_INFINITY },
      { ...base, order: -2 },
      { ...base, notchQ: -1 },
      { ...base, highpass: 10, lowpass: 10 },
      { ...base, highpass: 40, lowpass: 30 },
    ]) {
      expect(() => e.setSettings({ filters: f }), JSON.stringify(f)).toThrow(RangeError);
    }
  });

  it('a partial settings change keeps the other fields', async () => {
    const e = await openPlus();
    e.setSettings({ filters: { highpass: 0.5, lowpass: 30, notch: 50, order: 2, notchQ: 30 } });
    const s = e.setSettings({ filters: { lowpass: 20 } });
    expect(s.filters.highpass).toBe(0.5);
    expect(s.filters.lowpass).toBe(20);
    expect(s.filters.notch).toBe(50);
  });

  it('a refused change leaves the settings as they were', async () => {
    // Two signals, so the average montage is available and would otherwise be stored before the filters are checked.
    const e = await Engine.open(
      synthSource({
        signals: [{ ...eegSignal(4, [[0, 1, 2, 3], [4, 5, 6, 7]]), label: 'EEG Fp1' }, eegSignal(4, [[8, 9, 10, 11], [12, 13, 14, 15]])],
        recordCount: 2,
        records: 2,
      }),
    );
    const before = e.getSettings();
    expect(() => e.setSettings({ montage: 'average', filters: { highpass: 40, lowpass: 30 } })).toThrow(RangeError);
    expect(e.getSettings()).toEqual(before);
  });
});

describe('readWindow validation', () => {
  it('rejects bad durations, widths and derivations', async () => {
    const e = await openPlus();
    for (const req of [
      { start: 0, duration: 0, width: 100 },
      { start: 0, duration: -5, width: 100 },
      { start: 0, duration: 601, width: 100 },
      { start: 0, duration: 1, width: 9000 },
      { start: 0, duration: 1, width: Number.NaN },
      { start: 0, duration: 1, width: Number.POSITIVE_INFINITY },
    ]) {
      await expect(e.readWindow(req), JSON.stringify(req)).rejects.toThrow(RangeError);
    }
    await expect(e.readWindow({ start: 0, duration: 1, width: 100, derivations: [9] })).rejects.toThrow(RangeError);
  });

  it('reads physical values for the window and honours the derivation list', async () => {
    const e = await openPlus();
    const w = await e.readWindow({ start: 0, duration: 3, width: 12, derivations: [0] });
    const c = w.channels[0];
    expect(c.mode).toBe('raw');
    expect(c.sampleRate).toBe(4);
    expect(c.label).toBe('EEG Cz');
    // physical = bitValue * (offset + digital): offset = pmax / bitValue - dmax = 0.5 here,
    // so the digital ramp 0..11 lands half a bit above each integer step.
    const bitValue = 200 / 65535;
    for (let k = 0; k < 12; k++) expect(c.data[k]).toBeCloseTo(bitValue * (0.5 + k), 5);
  });
});

describe('annotations and added files', () => {
  it('ranges include annotations overlapping them', async () => {
    const e = await openPlus();
    const all = e.annotations();
    expect(all.map((a) => a.text)).toEqual(['x', 'y']);
    expect(e.annotations({ start: 0, end: 1.5 }).map((a) => a.text)).toEqual(['x']);
    expect(e.annotations({ start: 1.9, end: 2.5 }).map((a) => a.text)).toEqual(['y']);
    expect(e.annotations({ start: 5, end: 9 })).toEqual([]);
  });

  it('an annotation file aligns by start-time difference and dedupes by name', async () => {
    const e = await openPlus();
    const later = synthSource({
      reserved: 'EDF+C',
      date: '01.01.20',
      time: '00.00.10', // starts 10 s after the recording
      signals: [annotationSignal(['+0\x14\x14staged\x14\x00'])],
      recordCount: 1,
      records: 1,
    });
    const r = await e.addAnnotationFile(later, 'scoring');
    expect(r.added).toBe(1);
    expect(r.offset).toBe(10);
    const a = e.annotations().find((x) => x.text === 'staged');
    expect(a?.onset).toBeCloseTo(10, 9);
    expect(a?.source).toBe('scoring');
    // Same name replaces, never doubles.
    await e.addAnnotationFile(later, 'scoring');
    expect(e.annotations().filter((x) => x.source === 'scoring').length).toBe(1);
    // A different name stacks.
    await e.addAnnotationFile(later, 'other');
    expect(e.info().annotationCount).toBe(4);
  });

  it('a file without annotations cannot be added', async () => {
    const e = await openPlain();
    const p = e.addAnnotationFile(synthSource({ signals: [eegSignal(4, [[0, 0, 0, 0]])], recordCount: 1, records: 1 }), 'empty');
    await expect(p).rejects.toMatchObject({ code: 'BAD_TAL' });
  });
});

describe('spectrogram validation', () => {
  it('keeps every frame when the chunks start between two samples', async () => {
    const records = Array.from({ length: 40 }, (_, r) => Array.from({ length: 256 }, (_, k) => (r * 7919 + k * 104729) % 2000));
    const tals = records.map((_, r) => `+${(r + 0.1234).toFixed(4)}\x14\x14\0`);
    const e = await Engine.open(synthSource({ reserved: 'EDF+C', recordCount: 40, recordDuration: 1, signals: [eegSignal(256, records), annotationSignal(tals)] }));
    const chunk = Engine.CHUNK_S;
    Engine.CHUNK_S = 10;
    try {
      const { times } = await e.spectrogram({ derivation: 0, start: 0, duration: 40 });
      expect(times.length).toBe(39);
      for (let i = 1; i < times.length; i++) expect(times[i] - times[i - 1]).toBeCloseTo(1, 6);
      expect((await e.spectrogram({ derivation: 0, start: 10, duration: 2 })).ntime).toBe(1);
    } finally {
      Engine.CHUNK_S = chunk;
    }
  });

  it('rejects a bad derivation and a non-positive fmax', async () => {
    const e = await openPlus();
    await expect(e.spectrogram({ derivation: 9, start: 0, duration: 1 })).rejects.toThrow(RangeError);
    await expect(e.spectrogram({ derivation: 0, start: 0, duration: 1, fmax: 0 })).rejects.toThrow(RangeError);
    await expect(e.spectrogram({ derivation: 0, start: 0, duration: 1, fmax: -5 })).rejects.toThrow(RangeError);
  });
});

describe('EdfError', () => {
  it('carries a stable code and a human message', () => {
    const err = new EdfError('TOO_SHORT', 'small');
    expect(err.code).toBe('TOO_SHORT');
    expect(err.name).toBe('EdfError');
    expect(err.message).toBe('small');
    expect(err).toBeInstanceOf(Error);
  });
});

describe('rows with few samples a second', () => {
  // 60 s of one sample a second (value = its second) next to a fast row, one record a second.
  const open = (reserved = '', tals?: string[]) => {
    const n = 60;
    const slow = { label: 'Resp nasal', unit: '', pmin: -100, pmax: 100, dmin: -100, dmax: 100, spr: 1, records: Array.from({ length: n }, (_, r) => [r]) };
    const fast = eegSignal(100, Array.from({ length: n }, () => new Array(100).fill(0)));
    return Engine.open(synthSource({ reserved, signals: [slow, fast, ...(tals ? [annotationSignal(tals)] : [])], recordCount: n, records: n }));
  };

  it('hold the sample before the window and the one after it, so the line reaches both edges', async () => {
    const e = await open();
    for (const [start, duration] of [[10, 10], [10.5, 5], [10.2, 0.5]]) {
      const [c] = (await e.readWindow({ start, duration, width: 1000 })).channels;
      const last = c.t0 + (c.data.length - 1) * c.dt;
      expect(c.t0, `first sample at ${start}`).toBeLessThanOrEqual(start);
      expect(last, `last sample at ${start}`).toBeGreaterThanOrEqual(start + duration);
      expect(Array.from(c.data)).toEqual(Array.from(c.data, (_, i) => c.t0 + i));
    }
  });

  it('do not make the fast rows read further', async () => {
    const fast = eegSignal(3000, Array.from({ length: 4 }, () => new Array(3000).fill(0)));
    const slow = { label: 'Temp rectal', unit: '', pmin: -100, pmax: 100, dmin: -100, dmax: 100, spr: 1, records: [[0], [1], [2], [3]] };
    const e = await Engine.open(synthSource({ signals: [fast, slow, { ...fast, label: 'EEG Pz' }], recordCount: 4, records: 4, recordDuration: 30 }));
    e.setSettings({ filters: { highpass: 0, lowpass: 0, notch: 0 } });
    const { rec } = e as unknown as { rec: EdfRecording };
    const reads = vi.spyOn(rec, 'readTime');
    const { channels } = await e.readWindow({ start: 50, duration: 5, width: 1000 });
    expect(channels.map((c) => c.label)).toEqual(['EEG Cz', 'Temp rectal', 'EEG Pz']);
    for (const [signals, t0, t1] of reads.mock.calls) if (signals.includes(0) || signals.includes(2)) expect(t1 - t0).toBeCloseTo(5.02, 6);
    expect(Array.from(channels[1].data)).toEqual([1, 2]);
  });

  it('stop at the ends of the recording', async () => {
    const e = await open();
    const [first] = (await e.readWindow({ start: 0, duration: 5, width: 1000 })).channels;
    expect(first.t0).toBe(0);
    const [end] = (await e.readWindow({ start: 55, duration: 5, width: 1000 })).channels;
    expect(end.data.at(-1)).toBe(59);
  });

  it('do not reach across a gap', async () => {
    // Records 0 to 29, then a gap of 100 s.
    const e = await open('EDF+D', Array.from({ length: 60 }, (_, r) => `+${r < 30 ? r : r + 100}\x14\x14\x00`));
    const [c] = (await e.readWindow({ start: 25, duration: 10, width: 1000 })).channels;
    expect(c.data.slice(0, 5)).toEqual(Float32Array.of(25, 26, 27, 28, 29));
    expect(c.data.slice(5).every(Number.isNaN)).toBe(true);
  });
});

describe('duplicate electrode montages', () => {
  const lead = (label: string, value: number, extra: Partial<{ unit: string; spr: number }> = {}) => ({
    label,
    unit: 'uV',
    pmin: -100,
    pmax: 100,
    dmin: -100,
    dmax: 100,
    spr: extra.spr ?? 128,
    records: [new Array(extra.spr ?? 128).fill(value)],
    ...extra,
  });

  it('the fitting duplicate gives the same bipolar and average values as before', async () => {
    const open = async (extra: boolean) => {
      const signals = [lead('Fp1-LE', 7, { unit: 'microvol' }), lead('Fp1-REF', 40), lead('F7-REF', 5), lead('C3-REF', 15)];
      if (extra) signals.push(lead('P3-REF', 60));
      const e = await Engine.open(synthSource({ signals, recordCount: 1, records: 1 }));
      e.setSettings({ filters: { highpass: 0, lowpass: 0, notch: 0 } });
      return e;
    };
    for (const [extra, average] of [
      [false, [20, -15, -5]],
      [true, [10, -25, -15, 30]],
    ] as const) {
      const e = await open(extra);
      e.setSettings({ montage: 'bipolar' });
      const bipolar = (await e.readWindow({ start: 0, duration: 1, width: 128 })).channels;
      expect(bipolar[0].label).toBe('Fp1-F7');
      expect(bipolar[0].data[0]).toBeCloseTo(35, 6);
      e.setSettings({ montage: 'average' });
      const rows = (await e.readWindow({ start: 0, duration: 1, width: 128 })).channels;
      expect(rows.map((c) => c.data[0])).toEqual(expect.arrayContaining(average.map((v) => expect.closeTo(v, 6))));
      expect(rows.length).toBe(average.length);
      expect(e.info().montages.find((m) => m.id === 'average')?.note).toContain('Fp1-LE');
    }
  });

  it('the first old-style duplicate keeps the v0.1.10 second-amplifier values', async () => {
    const signals = [
      lead('Fp1-REF', 40, { spr: 64 }),
      lead('F7-REF', 5, { spr: 256 }),
      lead('C3-REF', 15, { spr: 256 }),
      lead('P3-REF', 60, { spr: 256 }),
      lead('Fp1-REF', 7, { spr: 256 }),
    ];
    const e = await Engine.open(synthSource({ signals, recordCount: 1, records: 1 }));
    e.setSettings({ filters: { highpass: 0, lowpass: 0, notch: 0 }, montage: 'bipolar' });
    const bipolar = (await e.readWindow({ start: 0, duration: 1, width: 128 })).channels;
    expect(bipolar.length).toBe(1);
    expect(bipolar[0].label).toBe('C3-P3');
    expect(bipolar[0].data[0]).toBeCloseTo(-45, 6);
    e.setSettings({ montage: 'average' });
    const rows = (await e.readWindow({ start: 0, duration: 1, width: 128 })).channels;
    expect(rows.map((c) => c.data[0])).toEqual(expect.arrayContaining([
      expect.closeTo(-21.6667, 3),
      expect.closeTo(-11.6667, 3),
      expect.closeTo(33.3333, 3),
    ]));
    expect(rows.length).toBe(3);
    expect(e.info().montages.find((m) => m.id === 'average')?.note).toContain('5 (Fp1-REF)');
  });
});
