// What a long spectrogram reads, that pages come in between, and that it stops when it is no longer wanted.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CACHE_BYTES } from '../src/core/edf/cached';
import { EdfRecording, SKIP_BYTES } from '../src/core/edf/recording';
import { bytesSource, type ByteSource } from '../src/core/edf/source';
import { Engine } from '../src/core/engine';
import type { Request, Response } from '../src/core/protocol';
import { annotationSignal, synthBytes, type SynthOpts, type SynthSignal } from './synth';

const MB = 1 << 20;

/** A file of any size that is never in memory: the header is real, and a byte of the samples follows from its place. */
function largeSource(o: SynthOpts, fails = Number.POSITIVE_INFINITY) {
  const header = synthBytes({ ...o, records: 0 });
  const size = header.length + o.recordCount! * o.signals.reduce((n, s) => n + 2 * s.spr, 0);
  const seen = { bytes: 0, reads: 0, waiting: 0, mostWaiting: 0, mostBytes: 0, bytesWaiting: 0, reached: [0, () => {}] as [number, () => void] };
  const source: ByteSource = {
    size,
    async read(offset, length) {
      const out = new Uint8Array(Math.max(0, Math.min(length, size - offset)));
      if (++seen.reads === seen.reached[0]) seen.reached[1]();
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

/** A large BioSemi BDF whose header is real and whose zero sample bytes are made on demand. */
function largeStatusSource(records = 48000, spr = 2048) {
  const signals: SynthSignal[] = [
    { label: 'EEG Cz', unit: 'uV', spr },
    { label: 'Status', unit: 'Boolean', spr },
  ];
  const header = synthBytes({ format: 'BDF', reserved: '24BIT', recordCount: records, records: 0, signals });
  const recordBytes = signals.reduce((n, s) => n + 3 * s.spr, 0);
  const size = header.length + records * recordBytes;
  const seen = { reads: 0 };
  const source: ByteSource = {
    size,
    async read(offset, length) {
      const out = new Uint8Array(Math.max(0, Math.min(length, size - offset)));
      if (offset < header.length) out.set(header.subarray(offset, Math.min(header.length, offset + out.length)));
      seen.reads++;
      await new Promise((done) => setTimeout(done));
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
  /** Resolves when the engine asks for the 40th of the 600 pieces. */
  const under = new Promise<void>((go) => (seen.reached = [40, go]));
  return { engine, seen, under };
}

afterEach(() => {
  Engine.CHUNK_S = 600;
  vi.unstubAllGlobals();
  vi.resetModules();
});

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

  it('answers a window in the middle of its arithmetic', async () => {
    const engine = await Engine.open(bytesSource(synthBytes({ recordCount: 300, signals: [{ label: 'C3', spr: 8192 }] })), 'fast.edf');
    const order: string[] = [];
    const tile = engine.spectrogram(night).then(() => order.push('spectrogram'));
    await new Promise((done) => setTimeout(done));
    await engine.readWindow({ start: 0, duration: 1, width: 100 }).then(() => order.push('window'));
    await tile;
    expect(order).toEqual(['window', 'spectrogram']);
  });

  it('leaves room for a window while it averages and turns power into dB, too', async () => {
    const engine = await Engine.open(bytesSource(synthBytes({ recordCount: 300, signals: [{ label: 'C3', spr: 64 }] })), 'slow.edf');
    // Every look at the clock finds that a step is over, so each place that can pause does.
    let ms = 0;
    let pauses = 0;
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => (ms += 10));
    const Channel = MessageChannel;
    vi.stubGlobal('MessageChannel', class extends Channel { constructor() { super(); pauses++; } });
    try {
      const tile = await engine.spectrogram({ derivation: 0, start: 0, duration: 300, segment: 2, overlap: 0.5, columns: 100 });
      expect(tile.ntime).toBe(100);
      // 299 segments, 100 averaged columns, 100 columns in dB.
      expect(pauses).toBe(499);
    } finally {
      clock.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it('reads nothing more once it is stopped', async () => {
    const { engine, seen, under } = await openWide();
    const stop = new AbortController();
    const tile = engine.spectrogram(night, stop.signal);
    await Promise.race([under, tile]);
    stop.abort();
    await expect(tile).rejects.toMatchObject({ name: 'AbortError' });
    const { reads } = seen;
    expect(reads).toBeLessThan(320);
    await later();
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

describe('the worker', () => {
  async function start() {
    const replies = new Map<number, Response>();
    const scope = { postMessage: (r: Response) => replies.set(r.id, r), onmessage: (_: { data: Request }) => {} };
    vi.stubGlobal('self', scope);
    vi.stubGlobal('PerformanceObserver', class { observe() {} });
    await import('../src/core/worker');
    const file = (o: SynthOpts, name: string) => new File([synthBytes(o).slice()], name);
    // Long enough to be still at work when the next message arrives.
    const long = file({ recordCount: 1200, signals: [{ label: 'C3', spr: 2048 }, { label: 'C4', spr: 2048 }] }, 'long.edf');
    const send = (r: Request) => scope.onmessage({ data: r });
    const reply = async (id: number) => {
      await vi.waitFor(() => expect(replies.has(id)).toBe(true), { timeout: 5000, interval: 2 });
      return replies.get(id);
    };
    const make = (id: number, derivation: number) => send({ id, type: 'call', method: 'spectrogram', args: [{ ...night, duration: 1200, derivation }] });
    send({ id: 1, type: 'open', file: long, name: 'long.edf' });
    expect(await reply(1)).toMatchObject({ ok: true });
    make(2, 0);
    return { send, reply, make, replies, file };
  }

  async function startStatus() {
    const replies = new Map<number, Response>();
    const scope = { postMessage: (r: Response) => replies.set(r.id, r), onmessage: (_: { data: Request }) => {} };
    vi.stubGlobal('self', scope);
    vi.stubGlobal('PerformanceObserver', class { observe() {} });
    await import('../src/core/worker');
    const file = (o: SynthOpts, name: string) => new File([synthBytes(o).slice()], name);
    const long = largeStatusSource();
    const send = (r: Request) => scope.onmessage({ data: r });
    const reply = async (id: number) => {
      await vi.waitFor(() => expect(replies.has(id)).toBe(true), { timeout: 5000, interval: 2 });
      return replies.get(id);
    };
    const scan = (id: number) => send({ id, type: 'call', method: 'scanStatusTriggers', args: [] });
    send({ id: 1, type: 'open', file: long.source as unknown as Blob, name: 'status.bdf' });
    expect(await reply(1)).toMatchObject({ ok: true });
    scan(2);
    return { send, reply, scan, file, seen: long.seen };
  }
  const stopped = { ok: false, error: { name: 'AbortError' } };

  it('stops a spectrogram for a newer one', async () => {
    const w = await start();
    w.make(3, 1);
    expect(await w.reply(2)).toMatchObject(stopped);
    expect(await w.reply(3)).toMatchObject({ ok: true, value: { label: 'C4' } });
  });

  it('stops a spectrogram for another file, but not for one that does not open', async () => {
    const w = await start();
    w.send({ id: 3, type: 'open', file: new File(['no recording'], 'no.edf'), name: 'no.edf' });
    expect(await w.reply(3)).toMatchObject({ ok: false });
    expect(await w.reply(2)).toMatchObject({ ok: true, value: { label: 'C3' } });
    w.make(4, 0);
    w.send({ id: 5, type: 'open', file: w.file({ recordCount: 1, signals: [{ label: 'C3', spr: 64 }] }, 'short.edf'), name: 'short.edf' });
    expect(await w.reply(5)).toMatchObject({ ok: true });
    expect(await w.reply(4)).toMatchObject(stopped);
  });

  it('stops a Status scan for another file, but not for one that does not open', async () => {
    const w = await startStatus();
    w.send({ id: 3, type: 'open', file: new File(['no recording'], 'no.edf'), name: 'no.edf' });
    expect(await w.reply(3)).toMatchObject({ ok: false });
    expect(await w.reply(2)).toMatchObject({ ok: true, value: { state: 'complete', count: 0 } });
    w.scan(4);
    w.send({ id: 5, type: 'open', file: w.file({ recordCount: 1, signals: [{ label: 'C3', spr: 64 }] }, 'short.edf'), name: 'short.edf' });
    expect(await w.reply(5)).toMatchObject({ ok: true });
    expect(await w.reply(4)).toMatchObject(stopped);
  });
});
