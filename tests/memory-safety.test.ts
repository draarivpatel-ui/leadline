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

function guardedConstructor<T extends object>(kind: string, constructor: T, seen: { kind: string; length: number }[], limit: number): T {
  return new Proxy(constructor, {
    construct(target, args) {
      const length = typeof args[0] === 'number' ? args[0] : 0;
      if (length > limit) {
        seen.push({ kind, length });
        throw new CountedAllocation(kind, length);
      }
      return Reflect.construct(target as unknown as Function, args);
    },
  });
}

function guardLargeAllocations(limit = 100_000) {
  const seen: { kind: string; length: number }[] = [];
  vi.stubGlobal('Float32Array', guardedConstructor('Float32Array', Float32Array, seen, limit));
  vi.stubGlobal('Float64Array', guardedConstructor('Float64Array', Float64Array, seen, limit));
  vi.stubGlobal('Uint32Array', guardedConstructor('Uint32Array', Uint32Array, seen, limit));
  return { seen };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('tiny files with extreme nominal rates', () => {
  it.each(['EDF', 'BDF'] as const)('%s is refused before a dense window is allocated', async (format) => {
    const bdf = format === 'BDF';
    const guard = guardLargeAllocations();
    let failure: unknown;
    try {
      const rec = await EdfRecording.open(synthSource({
        format,
        reserved: bdf ? 'BDF+C' : 'EDF+C',
        recordDuration: '5E-10',
        signals: [eegSignal(1, [[0]]), annotationSignal(['+0.2\x14\x14\x00'], bdf)],
        recordCount: 1,
        records: 1,
      }));
      await rec.readTime([0], 0, 0.2);
    } catch (e) {
      failure = e;
    }
    expect(failure).toMatchObject({ name: 'EdfError', code: 'BAD_SIGNAL' });
    expect((failure as Error).message).toContain('2000000 Hz safety limit');
    expect(guard.seen).toEqual([]);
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
