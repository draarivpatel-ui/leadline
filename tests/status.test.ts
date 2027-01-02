import { describe, expect, it, vi } from 'vitest';
import { bytesSource, Engine } from '../src/core';
import { CACHE_BYTES } from '../src/core/edf/cached';
import type { ByteSource } from '../src/core/edf/source';
import { annotationSignal, eegSignal, synthBytes, synthSource, type SynthOpts, type SynthSignal } from './synth';

const HIGH_BITS = 0x980000;
const HEADER_BYTES = 256 * 3;

function statusSignal(spr: number, records: number[][], patch: Partial<SynthSignal> = {}): SynthSignal {
  return {
    label: 'Status', unit: 'Boolean', pmin: -8388608, pmax: 8388607, dmin: -8388608, dmax: 8388607, spr, records, ...patch,
  };
}

async function openScanned(options: SynthOpts) {
  const e = await Engine.open(synthSource(options), 'test.bdf');
  const scan = await e.scanStatusTriggers();
  return { e, scan };
}

function marks(e: Engine) {
  return e.annotations().map((a) => [a.onset, a.text, (a as { trigger?: number }).trigger, a.source]);
}

/** The header answers at once; bytes of the data records wait until `release` unless `fail` is set. */
function gatedData(bytes: Uint8Array, fail = false) {
  let open = false;
  const waiting: (() => void)[] = [];
  let sawData: () => void = () => {};
  const dataRead = new Promise<void>((done) => {
    sawData = done;
  });
  const source: ByteSource = {
    // Larger than the read cache, so the scan reads through this controlled source rather than bytes cached with the header.
    size: bytes.byteLength + CACHE_BYTES,
    async read(offset, length) {
      const end = Math.min(bytes.byteLength, offset + length);
      if (offset >= HEADER_BYTES) {
        sawData();
        if (fail) throw new Error('The drive is gone.');
        if (!open) await new Promise<void>((done) => waiting.push(done));
      }
      return bytes.slice(offset, end);
    },
  };
  return {
    source,
    dataRead,
    release() {
      open = true;
      for (const done of waiting.splice(0)) done();
    },
  };
}

function fewBytes() {
  const low = [5, 5, 0, 7, 9, 0, 1, 0];
  const status = statusSignal(8, [low.map((v) => HIGH_BITS + v)]);
  return synthBytes({ format: 'BDF', reserved: '24BIT', recordCount: 1, records: 1, signals: [eegSignal(8), status] });
}

describe('BioSemi Status triggers', () => {
  it('lists the first sample of every new non-zero low 16-bit value', async () => {
    const low = [5, 5, 0, 7, 9, 0, 1, 0];
    const status = statusSignal(8, [low.map((v) => HIGH_BITS + v)]);
    const { e } = await openScanned({ format: 'BDF', reserved: '24BIT', recordCount: 1, records: 1, signals: [eegSignal(8), status] });
    expect(marks(e)).toEqual([
      [0, 'Trigger 5 already on', 5, 'BioSemi Status channel'],
      [0.375, 'Trigger 7', 7, 'BioSemi Status channel'],
      [0.5, 'Trigger 9', 9, 'BioSemi Status channel'],
      [0.75, 'Trigger 1', 1, 'BioSemi Status channel'],
    ]);
  });

  it('uses the Status channel rate when it differs from the other channels', async () => {
    const status = statusSignal(4, [[HIGH_BITS, HIGH_BITS + 5, HIGH_BITS + 5, HIGH_BITS]]);
    const { e } = await openScanned({ format: 'BDF', reserved: '24BIT', recordCount: 1, records: 1, signals: [eegSignal(8), status] });
    expect(marks(e)).toEqual([[0.25, 'Trigger 5', 5, 'BioSemi Status channel']]);
  });

  it('times BDF+D records by their own onsets and does not repeat a value that survives a gap', async () => {
    const gapped = statusSignal(4, [
      [HIGH_BITS, HIGH_BITS + 4, HIGH_BITS + 4, HIGH_BITS],
      [HIGH_BITS + 2, HIGH_BITS + 2, HIGH_BITS, HIGH_BITS],
    ]);
    const { e } = await openScanned({
      format: 'BDF', reserved: 'BDF+D', recordCount: 2, records: 2,
      signals: [eegSignal(4, [[0, 0, 0, 0], [0, 0, 0, 0]]), gapped, annotationSignal(['+0\x14\x14\0', '+3\x14\x14\0'], true)],
    });
    expect(marks(e).filter((m) => m[3] === 'BioSemi Status channel')).toEqual([
      [0.25, 'Trigger 4', 4, 'BioSemi Status channel'],
      [3, 'Trigger 2 after a gap', 2, 'BioSemi Status channel'],
    ]);

    const survives = statusSignal(4, [
      [HIGH_BITS, HIGH_BITS + 4, HIGH_BITS + 4, HIGH_BITS + 4],
      [HIGH_BITS + 4, HIGH_BITS, HIGH_BITS, HIGH_BITS],
    ]);
    const { e: e2 } = await openScanned({
      format: 'BDF', reserved: 'BDF+D', recordCount: 2, records: 2,
      signals: [eegSignal(4, [[0, 0, 0, 0], [0, 0, 0, 0]]), survives, annotationSignal(['+0\x14\x14\0', '+3\x14\x14\0'], true)],
    });
    expect(marks(e2).filter((m) => m[3] === 'BioSemi Status channel')).toEqual([[0.25, 'Trigger 4', 4, 'BioSemi Status channel']]);
  });

  it('reads 20,000 one-sample changes across record boundaries', async () => {
    const spr = 1024;
    const records = Array.from({ length: 20 }, (_, r) => Array.from({ length: spr }, (_, k) => HIGH_BITS + 1 + ((r * spr + k) % 2)));
    const { e } = await openScanned({ format: 'BDF', reserved: '24BIT', recordCount: records.length, records: records.length, signals: [eegSignal(spr), statusSignal(spr, records)] });
    const got = e.annotations();
    expect(got).toHaveLength(20480);
    expect([got[0].onset, (got[0] as { trigger?: number }).trigger]).toEqual([0, 1]);
    expect([got.at(-1)!.onset, (got.at(-1) as { trigger?: number }).trigger]).toEqual([(20480 - 1) / spr, 2]);
  });

  it('decodes nothing when the BioSemi layout is not certain', async () => {
    const samples = [[HIGH_BITS + 5, HIGH_BITS + 5, HIGH_BITS + 5, HIGH_BITS + 5]];
    const cases: [string, SynthOpts][] = [
      ['a plain BDF without the 24BIT mark', { format: 'BDF', reserved: '', recordCount: 1, records: 1, signals: [eegSignal(4), statusSignal(4, samples)] }],
      ['an EDF file with a Status label', { format: 'EDF', recordCount: 1, records: 1, signals: [eegSignal(4), statusSignal(4, samples, { dmin: -32768, dmax: 32767, pmin: -32768, pmax: 32767 })] }],
      ['a lower-case status label', { format: 'BDF', reserved: '24BIT', recordCount: 1, records: 1, signals: [eegSignal(4), statusSignal(4, samples, { label: 'status' })] }],
      ['another ordinary channel after Status', { format: 'BDF', reserved: '24BIT', recordCount: 1, records: 1, signals: [eegSignal(4), statusSignal(4, samples), eegSignal(4)] }],
      ['a narrower digital range', { format: 'BDF', reserved: '24BIT', recordCount: 1, records: 1, signals: [eegSignal(4), statusSignal(4, samples, { dmin: 0, dmax: 16777215, pmin: 0, pmax: 16777215 })] }],
    ];
    for (const [name, options] of cases) {
      const { e, scan } = await openScanned(options);
      expect(scan.state, name).toBe('none');
      expect(e.annotations(), name).toEqual([]);
    }
  });

  it('judges the Status place and count over the non-annotation rows in the file', async () => {
    const statusRows = [
      [HIGH_BITS, HIGH_BITS + 17, HIGH_BITS + 17, HIGH_BITS],
      [HIGH_BITS, HIGH_BITS + 17, HIGH_BITS + 17, HIGH_BITS],
    ];
    const validStatus = () => statusSignal(4, statusRows);
    const fastStatus = () => statusSignal(2003, statusRows.map((row) => Array(2003).fill(row[0])));
    const fastAux = () => ({ ...eegSignal(2003, [[0], [0]]), label: 'Aux' });
    const open = async (signals: SynthSignal[]) => openScanned({
      format: 'BDF',
      reserved: 'BDF+C',
      recordDuration: '0.001001',
      recordCount: 2,
      records: 2,
      signals: [...signals, annotationSignal(['+0\x14\x14\0', '+0.001001\x14\x14\0'], true)],
    });

    const cases: [string, SynthSignal[], 'none' | 'complete'][] = [
      ['a fast row after Status', [eegSignal(4, [[0], [0]]), validStatus(), fastAux()], 'none'],
      ['a fast second Status', [eegSignal(4, [[0], [0]]), validStatus(), fastStatus()], 'none'],
      ['a fast first Status', [eegSignal(4, [[0], [0]]), fastStatus(), validStatus()], 'none'],
      ['Status last after a fast row', [eegSignal(4, [[0], [0]]), fastAux(), validStatus()], 'complete'],
    ];
    for (const [name, signals, state] of cases) {
      const { scan } = await open(signals);
      expect(scan.state, name).toBe(state);
    }
  });

  it.each(['24BIT', 'BDF+C'])('still decodes Status beside unused inputs with equal limits (%s)', async (reserved) => {
    const status = statusSignal(4, [[HIGH_BITS, HIGH_BITS + 17, HIGH_BITS + 17, HIGH_BITS]]);
    const flat = (label: string, patch: Partial<SynthSignal>) => ({ ...eegSignal(4), label, ...patch });
    const rows: SynthSignal[][] = [
      [eegSignal(4), status, flat('Unused', { pmin: 0, pmax: 0 })],
      [eegSignal(4), status, flat('Unused', { dmin: 0, dmax: 0 })],
      [eegSignal(4), flat('Status', { pmin: 0, pmax: 0 }), status],
    ];
    for (const signals of rows) {
      const plus = reserved === 'BDF+C' ? [annotationSignal(['+0\x14\x14\0'], true)] : [];
      const { scan } = await openScanned({ format: 'BDF', reserved, recordCount: 1, records: 1, signals: [...signals, ...plus] });
      expect([scan.state, scan.count], signals.map((x) => x.label).join()).toEqual(['complete', 1]);
    }
  });

  it('opens before the Status scan has finished', async () => {
    const gate = gatedData(fewBytes());
    let openDone = false;
    const opening = Engine.open(gate.source, 'slow.bdf').then((e) => {
      openDone = true;
      return e;
    });
    try {
      for (let i = 0; i < 5; i++) await new Promise((done) => setTimeout(done));
      expect(openDone).toBe(true);
    } finally {
      gate.release();
    }
    await opening;
  });

  it('leaves the recording open when the Status scan cannot be read', async () => {
    const gate = gatedData(fewBytes(), true);
    const e = await Engine.open(gate.source, 'broken-drive.bdf');
    await expect(e.scanStatusTriggers()).rejects.toThrow('The drive is gone.');
    expect(e.annotations()).toEqual([]);
    expect(e.info().fileName).toBe('broken-drive.bdf');
  });

  it('stops a pending scan read when it is cancelled', async () => {
    const gate = gatedData(fewBytes());
    const e = await Engine.open(gate.source, 'cancel.bdf');
    const stop = new AbortController();
    const scan = e.scanStatusTriggers(stop.signal);
    await gate.dataRead;
    stop.abort();
    try {
      await expect(scan).rejects.toMatchObject({ name: 'AbortError' });
    } finally {
      gate.release();
    }
  });

  it('answers a window in the middle of the scan arithmetic', async () => {
    const spr = 2048;
    const records = 1200;
    const bytes = synthBytes({
      format: 'BDF', reserved: '24BIT', recordCount: records, records,
      signals: [eegSignal(spr), statusSignal(spr, Array.from({ length: records }, () => Array(spr).fill(HIGH_BITS)))],
    });
    const e = await Engine.open(bytesSource(bytes), 'fast.bdf');
    let ms = 0;
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => (ms += 10));
    try {
      const order: string[] = [];
      const scan = e.scanStatusTriggers().then(() => order.push('scan'));
      await new Promise((done) => setTimeout(done));
      await e.readWindow({ start: 0, duration: 1, width: 100 }).then(() => order.push('window'));
      await scan;
      expect(order).toEqual(['window', 'scan']);
    } finally {
      clock.mockRestore();
    }
  });

  it.each([
    [100, 'complete'],
    [101, 'limited'],
  ] as const)('keeps at most 100,000 triggers and says whether more exist (%s records)', async (records, state) => {
    const spr = 1000;
    const rows = Array.from({ length: records }, (_, r) => Array.from({ length: spr }, (_, k) => HIGH_BITS + 1 + ((r * spr + k) % 2)));
    const { e, scan } = await openScanned({ format: 'BDF', reserved: '24BIT', recordCount: records, records, signals: [eegSignal(spr), statusSignal(spr, rows)] });
    expect(scan.state).toBe(state);
    expect(scan.count).toBe(100000);
    expect(scan.triggers).toHaveLength(100000);
    expect(e.annotations()).toHaveLength(100000);
  });
});
