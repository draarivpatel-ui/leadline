// What opening an EDF+ or BDF+ file reads to find its annotations, and that every way of reading gives the same.
import { describe, expect, it } from 'vitest';
import { CACHE_BYTES } from '../src/core/edf/cached';
import { EdfRecording, SCAN_SKIP_BYTES } from '../src/core/edf/recording';
import { bytesSource, type ByteSource } from '../src/core/edf/source';
import { Engine } from '../src/core/engine';
import { annotationSignal, eegSignal, synthBytes, type SynthOpts } from './synth';

const MB = 1 << 20;

/** A file of any size that is never in memory: the header and one annotation signal are real, the samples are 0. */
function largeSource(samples: number, records: number) {
  const make = (count: number, tals: string[]) => synthBytes({ reserved: 'EDF+C', recordCount: records, records: count, signals: [eegSignal(samples), annotationSignal(tals)] });
  const header = make(0, []);
  const size = 2 * samples + 60;
  const tal = (r: number) => new TextEncoder().encode(`+${r}\x14\x14\0+${r}.5\x14event ${r}\x14\0`);
  const seen = { bytes: 0, reads: 0, waiting: 0, mostWaiting: 0, mostBytes: 0, bytesWaiting: 0 };
  const source: ByteSource = {
    size: header.length + records * size,
    async read(offset, length) {
      const out = new Uint8Array(Math.max(0, Math.min(length, this.size - offset)));
      seen.reads++;
      seen.bytes += out.length;
      seen.mostWaiting = Math.max(seen.mostWaiting, ++seen.waiting);
      seen.mostBytes = Math.max(seen.mostBytes, (seen.bytesWaiting += out.length));
      if (offset < header.length) out.set(header.subarray(offset, offset + out.length));
      const first = Math.max(0, Math.floor((offset - header.length) / size));
      for (let r = first; r < records && header.length + r * size < offset + out.length; r++) {
        const at = header.length + r * size + 2 * samples - offset;
        tal(r).forEach((b, i) => { if (at + i >= 0 && at + i < out.length) out[at + i] = b; });
      }
      await new Promise((done) => setTimeout(done));
      seen.waiting--;
      seen.bytesWaiting -= out.length;
      return out;
    },
  };
  return { source, seen };
}

describe('the scan for annotations', () => {
  it('leaves out the samples of large records', async () => {
    const { source, seen } = largeSource(MB, 100);
    expect(source.size).toBeGreaterThan(2 * CACHE_BYTES);
    const engine = await Engine.open(source, 'large.edf');
    expect(engine.info().segments).toEqual([{ firstRecord: 0, endRecord: 100, start: 0, end: 100 }]);
    expect(engine.annotations().map((a) => [a.onset, a.text])).toEqual(Array.from({ length: 100 }, (_, r) => [r + 0.5, `event ${r}`]));
    // One block of the cache for the header, and 60 bytes for each record.
    expect(seen.bytes).toBe(MB + 100 * 60);
    expect(seen.mostWaiting).toBeGreaterThan(1);
    expect(seen.mostWaiting).toBeLessThanOrEqual(16);
  });

  it('reads small records together, a few pieces at once', async () => {
    const { source, seen } = largeSource(8 << 10, 10000);
    expect(source.size).toBeGreaterThan(2 * CACHE_BYTES);
    const engine = await Engine.open(source, 'small records.edf');
    expect(engine.info().annotationCount).toBe(10000);
    expect(seen.reads).toBeLessThan(30);
    expect(seen.bytes).toBeLessThan(source.size + MB);
    expect(seen.mostWaiting).toBeGreaterThan(1);
    expect(seen.mostBytes).toBeLessThanOrEqual(32 * MB);
  });

  it.each(['EDF', 'BDF'] as const)('finds the same in %s+D records just below and just above the limit', async (format) => {
    const bdf = format === 'BDF';
    const width = bdf ? 3 : 2;
    const file = (skipped: number, order: (ordinary: SynthOpts['signals'][0], a: SynthOpts['signals'][0], b: SynthOpts['signals'][0]) => SynthOpts['signals']) =>
      synthBytes({
        format, reserved: `${format}+D`, recordCount: 4, tail: 7,
        signals: order(
          eegSignal(skipped),
          annotationSignal(['+0\x14\x14\0+0.5\x151\x14one\x14\0', '+1\x14\x14\0+1.2\x14no separator', '+5\x14\x14\0x\x14bad onset\x14\0', '+6\x14\x14\0+0.1\x14early\x14\0'], bdf),
          annotationSignal(['+0.5\x14also one\x14\0', '', '+5.5\x15abc\x14bad duration\x14\0', '+6.5\x14last\x14\0'], bdf),
        ),
      });
    const limit = Math.ceil(SCAN_SKIP_BYTES / width);
    for (const order of [(o, a, b) => [o, a, b], (o, a, b) => [a, b, o], (o, a, b) => [a, o, b]] as Parameters<typeof file>[1][]) {
      for (const samples of [10, limit - 1, limit]) {
        const rec = await EdfRecording.open(bytesSource(file(samples, order)));
        expect(Array.from(rec.recordOnsets)).toEqual([0, 1, 5, 6]);
        expect(rec.segments.map((s) => [s.start, s.end])).toEqual([[0, 2], [5, 7]]);
        expect(rec.annotations).toEqual([
          { onset: 0.1, duration: null, text: 'early' },
          { onset: 0.5, duration: 1, text: 'one' },
          { onset: 0.5, duration: null, text: 'also one' },
          { onset: 6.5, duration: null, text: 'last' },
        ]);
        expect(rec.warnings).toEqual([
          expect.stringMatching(/7 bytes after its last data record/),
          'A TAL does not end with the 0x14 separator.',
          'A TAL onset is malformed: "x".',
          'A TAL duration is malformed: "abc".',
        ]);
      }
    }
  });

  it('stops at a read that fails', async () => {
    const { source, seen } = largeSource(MB, 200);
    const failing: ByteSource = {
      size: source.size,
      // From the 21st record on the file cannot be read, as when a drive is unplugged.
      read: (offset, length) => (offset > 40 * MB + 2000 ? (seen.reads++, Promise.reject(new Error('The drive is gone.'))) : source.read(offset, length)),
    };
    await expect(EdfRecording.open(failing)).rejects.toThrow('The drive is gone.');
    const { reads } = seen;
    expect(reads).toBeLessThan(50);
    await new Promise((done) => setTimeout(done, 20));
    expect(seen.reads).toBe(reads);
  });

  it('reports its progress in rising steps up to 1', async () => {
    for (const [samples, records] of [[MB, 300], [8 << 10, 10000], [10, 3]]) {
      const steps: number[] = [];
      await EdfRecording.open(largeSource(samples, records).source, { onProgress: (p) => steps.push(p) });
      expect(steps.at(-1)).toBe(1);
      expect(steps.length).toBeLessThanOrEqual(100);
      expect(steps.every((p, i) => i === 0 || p > steps[i - 1])).toBe(true);
    }
  });
});
