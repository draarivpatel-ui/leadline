// What a long spectrogram reads.
import { describe, expect, it } from 'vitest';
import { CACHE_BYTES } from '../src/core/edf/cached';
import { EdfRecording, SKIP_BYTES } from '../src/core/edf/recording';
import { bytesSource, type ByteSource } from '../src/core/edf/source';
import { Engine } from '../src/core/engine';
import { annotationSignal, synthBytes, type SynthOpts, type SynthSignal } from './synth';

const MB = 1 << 20;

/** A file of any size that is never in memory: the header is real, and a byte of the samples follows from its place. */
function largeSource(o: SynthOpts, fails = Number.POSITIVE_INFINITY) {
  const header = synthBytes({ ...o, records: 0 });
  const size = header.length + o.recordCount! * o.signals.reduce((n, s) => n + 2 * s.spr, 0);
  const seen = { bytes: 0, reads: 0, waiting: 0, mostWaiting: 0, mostBytes: 0, bytesWaiting: 0 };
  const source: ByteSource = {
    size,
    async read(offset, length) {
      const out = new Uint8Array(Math.max(0, Math.min(length, size - offset)));
      seen.reads++;
      seen.bytes += out.length;
      seen.mostWaiting = Math.max(seen.mostWaiting, ++seen.waiting);
      seen.mostBytes = Math.max(seen.mostBytes, (seen.bytesWaiting += out.length));
      if (offset < header.length) out.set(header.subarray(offset, offset + out.length));
      else if (out.length < 5000) for (let i = 0; i < out.length; i++) out[i] = ((offset + i) * 2654435761) >>> 27;
      await new Promise((done) => setTimeout(done));
      seen.waiting--;
      seen.bytesWaiting -= out.length;
      if (offset > fails) throw new Error('The drive is gone.');
      return out;
    },
  };
  return { source, seen };
}
/** 600 records of 1 s and 1 MB. The first signal takes 200 bytes of each. */
const wide: SynthOpts = { recordCount: 600, signals: [{ label: 'C3', spr: 100 }, { label: 'C4', spr: MB / 2 }] };
const night = { derivation: 0, start: 0, duration: 600, segment: 4, fmax: 35, columns: 60 };
const later = () => new Promise((done) => setTimeout(done, 20));

async function openWide(fails?: number) {
  const { source, seen } = largeSource(wide, fails);
  expect(source.size).toBeGreaterThan(2 * CACHE_BYTES);
  const engine = await Engine.open(source, 'wide.edf');
  Object.assign(seen, { bytes: 0, reads: 0 });
  return { engine, seen };
}

describe('a spectrogram of a large file', () => {
  it('reads only its own signal when the records are large', async () => {
    const { engine, seen } = await openWide();
    const tile = await engine.spectrogram(night);
    expect(tile.ntime).toBe(60);
    expect(seen.bytes).toBe(600 * 200);
    expect(seen.mostWaiting).toBeGreaterThan(1);
    expect(seen.mostWaiting).toBeLessThanOrEqual(256);
  });

  it('holds a fixed number of bytes when the records are small', async () => {
    // One chunk of 600 s is 200 MB here.
    const { source, seen } = largeSource({ recordCount: 6000, recordDuration: '0.1', signals: [{ label: 'C3', spr: 10 }, { label: 'C4', spr: 17000 }] });
    const engine = await Engine.open(source, 'fast.edf');
    await engine.spectrogram(night);
    expect(seen.mostWaiting).toBeGreaterThan(1);
    expect(seen.mostBytes).toBeLessThanOrEqual(32 * MB);
  });

  it('leaves the pages that are in memory where they are', async () => {
    const { source, seen } = largeSource({ recordCount: 20000, signals: [{ label: 'C3', spr: 100 }, { label: 'C4', spr: 4000 }] });
    const engine = await Engine.open(source, 'long.edf');
    await engine.readWindow({ start: 0, duration: 30, width: 500 });
    await engine.spectrogram({ ...night, duration: 20000 });
    const { reads } = seen;
    await engine.readWindow({ start: 0, duration: 30, width: 500 });
    expect(seen.reads).toBe(reads);
  });

  it('reports a read that fails, and stops there', async () => {
    const { engine, seen } = await openWide(40 * MB);
    await expect(engine.spectrogram(night)).rejects.toThrow('The drive is gone.');
    const { reads } = seen;
    expect(reads).toBeLessThan(320);
    await later();
    expect(seen.reads).toBe(reads);
  });
});

it.each(['EDF', 'BDF'] as const)('reads the same samples from %s+D records with and without skipping', async (format) => {
  const bdf = format === 'BDF';
  const limit = Math.ceil(SKIP_BYTES / (bdf ? 3 : 2));
  const small = (k: number): SynthSignal => ({ label: `S${k}`, spr: 8, records: [0, 1, 2, 3].map((r) => Array.from({ length: 8 }, (_, i) => 1000 * k + 100 * r + i - 1500)) });
  const between = (spr: number): SynthSignal => ({ label: 'between', spr, records: [0, 1, 2, 3].map(() => [7]) });
  for (const spr of [1, limit - 1, limit]) {
    const rec = await EdfRecording.open(bytesSource(synthBytes({
      format, reserved: `${format}+D`, recordCount: 4,
      signals: [small(0), between(spr), small(1), annotationSignal(['+0\x14\x14\0', '+1\x14\x14\0', '+3\x14\x14\0', '+4\x14\x14\0'], bdf), between(spr), small(2)],
    })));
    // In the order they were asked for, whatever their order in the file.
    const reads = await rec.readTime([5, 0, 2], 0, 5);
    for (const [k, signal] of [5, 0, 2].entries()) {
      const want = Array.from(await rec.readPhysical(signal, 0, 4), Math.fround);
      expect(Array.from(reads[k].data)).toEqual([...want.slice(0, 16), ...Array(8).fill(Number.NaN), ...want.slice(16)]);
      expect(reads[k].breaks).toEqual([24]);
    }
  }
});
