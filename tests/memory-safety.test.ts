import { afterEach, describe, expect, it, vi } from 'vitest';
import { PowerAccumulator } from '../src/core/dsp/bandpower';
import { spectrogram } from '../src/core/dsp/spectrogram';
import { EdfRecording } from '../src/core/edf/recording';
import { Engine } from '../src/core/engine';
import { annotationSignal, eegSignal, synthSource } from './synth';

class CountedAllocation extends Error {
  constructor(readonly kind: string, readonly length: number) {
    super(`${kind} tried to allocate ${length} entries`);
    this.name = 'CountedAllocation';
  }
}

function guardedConstructor<T extends object>(kind: string, constructor: T, seen: { kind: string; length: number }[], limit: number, throwOnLarge: boolean): T {
  return new Proxy(constructor, {
    construct(target, args) {
      const length = typeof args[0] === 'number' ? args[0] : 0;
      if (length > limit) {
        seen.push({ kind, length });
        if (throwOnLarge) throw new CountedAllocation(kind, length);
      }
      return Reflect.construct(target as unknown as Function, args);
    },
  });
}

function guardLargeAllocations(limit = 100_000, throwOnLarge = true) {
  const seen: { kind: string; length: number }[] = [];
  vi.stubGlobal('Float32Array', guardedConstructor('Float32Array', Float32Array, seen, limit, throwOnLarge));
  vi.stubGlobal('Float64Array', guardedConstructor('Float64Array', Float64Array, seen, limit, throwOnLarge));
  vi.stubGlobal('Uint32Array', guardedConstructor('Uint32Array', Uint32Array, seen, limit, throwOnLarge));
  return { seen };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

const rateCapWords = 'In EDF+ and BDF+ files this viewer reads at most 2000000 samples a second.';
const highRateWarning = `${rateCapWords} Signal 1 (EEG Cz) claims 2000000000 samples a second and is left out. The record duration in the header is probably wrong, so the times and frequencies of the remaining signals can be wrong too. Export the file again from the recording software.`;
const highRateError = `${rateCapWords} Signal 1 (EEG Cz) claims 2000000000 samples a second. The record duration in the header is probably wrong, so no signal is left to open. Export the file again from the recording software.`;

function highRatePlusSource(bdf: boolean, withText = true) {
  return synthSource({
    format: bdf ? 'BDF' : 'EDF',
    reserved: bdf ? 'BDF+C' : 'EDF+C',
    recordDuration: '5E-10',
    signals: [eegSignal(1, [[0]]), annotationSignal([withText ? '+0.2\x14\x14x\x14\x00' : '+0.2\x14\x14\x00'], bdf)],
    recordCount: 1,
    records: 1,
  });
}

function twoSecondEngine() {
  const records = [
    Array.from({ length: 100 }, (_, k) => k),
    Array.from({ length: 100 }, (_, k) => 100 - k),
  ];
  return Engine.open(synthSource({ signals: [eegSignal(100, records)], recordCount: 2, records: 2 }));
}

describe('tiny files with extreme nominal rates', () => {
  it.each(['EDF', 'BDF'] as const)('%s+ marks the signal and keeps the annotations readable', async (format) => {
    const bdf = format === 'BDF';
    const guard = guardLargeAllocations();
    const rec = await EdfRecording.open(highRatePlusSource(bdf));
    expect(rec.header.signals[0].unusable).toBe(true);
    expect(rec.signals).toEqual([]);
    expect(rec.annotations.map((a) => a.text)).toEqual(['x']);
    expect(rec.warnings).toEqual([highRateWarning]);
    expect(guard.seen).toEqual([]);

    const engine = await Engine.open(highRatePlusSource(bdf));
    expect(engine.info().signals).toEqual([]);
    expect(engine.info().annotationCount).toBe(1);
    expect(engine.info().warnings).toEqual([highRateWarning]);
    await expect(Engine.open(highRatePlusSource(bdf), 'marked.edf', { requireSignals: true })).rejects.toMatchObject({ code: 'BAD_SIGNAL', message: highRateError });
  });

  it.each(['EDF', 'BDF'] as const)('plain %s keeps a very fast signal, as on the base', async (format) => {
    const bdf = format === 'BDF';
    const rec = await EdfRecording.open(synthSource({
      format,
      recordDuration: '0.001',
      signals: [eegSignal(2001, [[1]])],
      recordCount: 1,
      records: 1,
    }));
    expect(rec.header.signals[0].unusable).toBeUndefined();
    expect(rec.signals).toHaveLength(1);
    expect(rec.warnings).toEqual([]);
  });

  it('fails when no ordinary signal and no annotation signal is left', async () => {
    const failure = await EdfRecording.open(synthSource({
      reserved: 'EDF+C',
      recordDuration: '5E-10',
      signals: [eegSignal(1, [[0]])],
      recordCount: 1,
      records: 1,
    })).then(
      () => null,
      (e) => e,
    );
    expect(failure).toMatchObject({ name: 'EdfError', code: 'BAD_SIGNAL' });
    expect((failure as Error).message).toBe(highRateError);
  });

  it('imports the annotations of a file whose signal is marked', async () => {
    const host = await Engine.open(synthSource({ signals: [eegSignal(4, [[0, 1, 2, 3]])], recordCount: 1, records: 1 }));
    await expect(host.addAnnotationFile(highRatePlusSource(false), 'scoring')).resolves.toEqual({ added: 1, offset: 0, signalWarnings: [highRateWarning] });
    expect(host.annotations().map((a) => [a.onset, a.text, a.source])).toEqual([[0.2, 'x', 'scoring']]);
  });

  it('opens a signal exactly at the rate limit in plain EDF, EDF+ and BDF+', async () => {
    const cases = [
      { format: 'EDF', reserved: '', annotation: false },
      { format: 'EDF', reserved: 'EDF+C', annotation: true },
      { format: 'BDF', reserved: 'BDF+C', annotation: true },
    ] as const;
    for (const c of cases) {
      const rec = await EdfRecording.open(synthSource({
        format: c.format,
        reserved: c.reserved,
        recordDuration: '0.001001',
        signals: [eegSignal(2002, [[]]), ...(c.annotation ? [annotationSignal(['+0.2\x14\x14x\x14\x00'], c.format === 'BDF')] : [])],
        recordCount: 1,
        records: 1,
      }));
      expect(rec.header.signals[0].unusable).toBeUndefined();
      expect(rec.signals).toHaveLength(1);
      expect(rec.warnings).toEqual([]);
    }
  });

  it('opens 1,400,000 samples in 0.7 seconds and marks 2,003 in 0.001001 seconds', async () => {
    const exact = await EdfRecording.open(synthSource({
      reserved: 'EDF+C',
      recordDuration: '0.7',
      signals: [eegSignal(1_400_000, [[]]), annotationSignal(['+0.2\x14\x14x\x14\x00'])],
      recordCount: 1,
      records: 1,
    }));
    expect(exact.header.signals[0].unusable).toBeUndefined();
    expect(exact.signals).toHaveLength(1);
    expect(exact.warnings).toEqual([]);

    const above = await EdfRecording.open(synthSource({
      reserved: 'EDF+C',
      recordDuration: '0.001001',
      signals: [eegSignal(2003, [[]]), annotationSignal(['+0.2\x14\x14x\x14\x00'])],
      recordCount: 1,
      records: 1,
    }));
    expect(above.header.signals[0].unusable).toBe(true);
    expect(above.signals).toEqual([]);
    expect(above.warnings).toHaveLength(1);
    expect(above.warnings[0]).toContain('and is left out');
  });

  it('writes one shortened warning when many signals are marked', async () => {
    const marked = [1, 2, 3, 4].map((n) => ({ ...eegSignal(1, [[0]]), label: `EEG Fast ${n}` }));
    const rec = await EdfRecording.open(synthSource({
      reserved: 'EDF+C',
      recordDuration: '5E-10',
      signals: [...marked, annotationSignal(['+0.2\x14\x14x\x14\x00'])],
      recordCount: 1,
      records: 1,
    }));
    expect(rec.warnings).toHaveLength(1);
    expect(rec.warnings[0]).toContain('These signals claim faster rates and are left out: 1 (EEG Fast 1, 2000000000 samples a second), 2 (EEG Fast 2, 2000000000 samples a second), 3 (EEG Fast 3, 2000000000 samples a second), and 1 more.');
    expect(rec.warnings[0]).not.toContain('EEG Fast 4');
  });

  it('reads a good signal unchanged beside a marked one', async () => {
    const tals = ['+0\x14\x14\x00', '+0.001\x14\x14\x00'];
    const marked = { ...eegSignal(2001, [[7], [8]]), label: 'EEG Fast' };
    const good = { ...eegSignal(1, [[123], [45]]), label: 'EEG Cz' };
    const together = await EdfRecording.open(synthSource({
      reserved: 'EDF+C',
      recordDuration: '0.001',
      signals: [marked, good, annotationSignal(tals)],
      recordCount: 2,
      records: 2,
    }));
    expect(together.header.signals[0].unusable).toBe(true);
    expect(together.signals.map((s) => s.index)).toEqual([1]);
    expect(together.warnings).toEqual([`${rateCapWords} Signal 1 (EEG Fast) claims 2001000 samples a second and is left out. The record duration in the header is probably wrong, so the times and frequencies of the remaining signals can be wrong too. Export the file again from the recording software.`]);

    const alone = await EdfRecording.open(synthSource({
      reserved: 'EDF+C',
      recordDuration: '0.001',
      signals: [good, annotationSignal(tals)],
      recordCount: 2,
      records: 2,
    }));
    const [withMarked] = await together.readTime([1], 0, 0.002);
    const [withoutMarked] = await alone.readTime([0], 0, 0.002);
    expect({
      t0: withMarked.t0,
      sampleRate: withMarked.sampleRate,
      values: Array.from(withMarked.data),
      breaks: withMarked.breaks ?? [],
    }).toEqual({
      t0: withoutMarked.t0,
      sampleRate: withoutMarked.sampleRate,
      values: Array.from(withoutMarked.data),
      breaks: withoutMarked.breaks ?? [],
    });
  });

  it('does not prepare a spectrogram segment that cannot fit', async () => {
    const engine = await Engine.open(synthSource({
      recordDuration: '0.000002',
      signals: [eegSignal(1, [[0]])],
      recordCount: 1,
      records: 1,
    }));
    const guard = guardLargeAllocations();
    const tile = await engine.spectrogram({ derivation: 0, start: 0, duration: 1 });
    expect(tile.ntime).toBe(0);
    expect(tile.nfreq).toBe(0);
    expect(tile.times).toHaveLength(0);
    expect(tile.db).toHaveLength(0);
    expect(guard.seen).toEqual([]);
  });

  it('keeps the base frequency answer when one spectrogram loop has no complete segment', async () => {
    const engine = await twoSecondEngine();
    const tile = await engine.spectrogram({ derivation: 0, start: 0.005, duration: 1.995, segment: 2, overlap: 0.5 });
    expect(tile.ntime).toBe(0);
    expect(tile.times).toHaveLength(0);
    expect(tile.nfreq).toBe(129);
    expect(tile.freqs).toHaveLength(129);
    expect(tile.db).toHaveLength(0);
  });

  it('powerZone over a stretch with no complete segment does not build an accumulator', async () => {
    const engine = await twoSecondEngine();
    const guard = guardLargeAllocations(50, false);
    const result = await engine.bandPower({
      derivations: [0],
      zones: [
        { start: 0.005, duration: 1.995 },
        { start: 0.005, duration: 1.995 },
      ],
      segment: 2,
      overlap: 0.5,
      filtered: false,
    });
    const zone = result.channels[0].zones[0];
    expect(zone.tooShort).toBe(true);
    expect(zone.validFrames).toBe(0);
    expect(zone.gappedFrames).toBe(0);
    expect(guard.seen.filter((a) => a.kind === 'Float64Array')).toEqual([]);
  });

  it('a short direct spectrogram returns empty before preparing buffers', () => {
    const guard = guardLargeAllocations();
    const result = spectrogram(new Float64Array(8), { fs: 500_000, nperseg: 1_000_000, noverlap: 0, fmax: 30 });
    expect(result.times).toHaveLength(0);
    expect(result.psd).toHaveLength(0);
    expect(result.nfreq).toBe(63);
    expect(result.freqs).toHaveLength(63);
    expect(result.freqs[62]).toBeCloseTo((62 * 500_000) / 1_048_576, 12);
    expect(guard.seen).toEqual([]);
  });

  it('PowerAccumulator construction does not prepare an unused segment', () => {
    const guard = guardLargeAllocations();
    const acc = new PowerAccumulator({ fs: 500_000, nperseg: 1_000_000, noverlap: 0, fmax: 30 });
    expect(acc.freqs.length).toBeGreaterThan(0);
    expect(acc.mean()).toBeNull();
    expect(guard.seen).toEqual([]);
  });
});
