// The open file changes on the disk. A File is only a reference: Firefox reads what is there now, not what was chosen.
import { describe, expect, it } from 'vitest';
import { Engine } from '../src/core/engine';
import { blobSource } from '../src/core/edf/source';
import { eegSignal, synthBytes } from './synth';

/** A File the way Firefox reads it: its size stays, its bytes are those that are on the disk now. */
class DiskFile extends Blob {
  constructor(public disk: Uint8Array) {
    super([disk as BlobPart]);
  }
  override slice(start = 0, end = this.size): Blob {
    return { arrayBuffer: async () => this.disk.slice(start, end).buffer } as Blob;
  }
}

const RECORDS = 2500;
/** 2.5 MB with records of 1 s, one value from end to end. */
const recording = (value: number, o: { time?: string; recordCount?: number; records?: number } = {}) => {
  const records = o.records ?? RECORDS;
  return synthBytes({
    signals: [eegSignal(500, Array.from({ length: records }, () => new Array<number>(500).fill(value)))],
    recordCount: o.recordCount ?? records,
    records,
    time: o.time,
  });
};
const lastPage = { start: RECORDS - 30, duration: 30, width: 100 };
const open = async (file: Blob) => {
  const engine = await Engine.open(file, 'night.edf');
  engine.setSettings({ filters: { highpass: 0, lowpass: 0, notch: 0 } });
  await engine.readWindow({ start: 0, duration: 30, width: 100 });
  return engine;
};

describe('a file that changes while it is open', () => {
  it('is not drawn when another recording was saved over it', async () => {
    const file = new DiskFile(recording(100, { time: '22.00.00' }));
    const engine = await open(file);
    file.disk = recording(-100, { time: '08.00.00' });
    await expect(engine.readWindow(lastPage)).rejects.toMatchObject({ code: 'UNREADABLE' });
    await expect(engine.spectrogram({ derivation: 0, start: 0, duration: RECORDS })).rejects.toMatchObject({ code: 'UNREADABLE' });
    // What was read is not kept: it fails again, and works once the first file is back.
    await expect(engine.readWindow(lastPage)).rejects.toMatchObject({ code: 'UNREADABLE' });
    file.disk = recording(100, { time: '22.00.00' });
    const back = await engine.readWindow(lastPage);
    expect(back.channels[0].data[0]).toBeGreaterThan(0);
  });

  it('is not drawn when only its samples are others', async () => {
    const file = new DiskFile(recording(100));
    const engine = await open(file);
    file.disk = recording(-100);
    await expect(engine.readWindow(lastPage)).rejects.toMatchObject({ code: 'UNREADABLE' });
  });

  it('is not drawn as a flat line where it was cut off', async () => {
    const file = new DiskFile(recording(100));
    const engine = await open(file);
    file.disk = file.disk.slice(0, 1_200_000);
    await expect(engine.readWindow(lastPage)).rejects.toMatchObject({ code: 'UNREADABLE' });
  });

  it('goes on when a recorder writes more records and then their number', async () => {
    const file = new DiskFile(recording(100, { recordCount: -1 }));
    const engine = await open(file);
    file.disk = recording(100, { records: RECORDS + 60, recordCount: -1 });
    const page = await engine.readWindow({ ...lastPage, start: 1100 });
    expect(page.channels[0].data[0]).toBeGreaterThan(0);
    file.disk = recording(100, { records: RECORDS + 60 });
    const last = await engine.readWindow(lastPage);
    expect(last.channels[0].data[0]).toBeGreaterThan(0);
  });

  it('says so in plain words when the browser refuses to read it', async () => {
    const file = new DiskFile(recording(100));
    const source = blobSource(file);
    await source.read(0, 256);
    file.slice = () => ({ arrayBuffer: () => Promise.reject(new DOMException('The operation was aborted.', 'AbortError')) }) as unknown as Blob;
    await expect(source.read(0, 256)).rejects.toMatchObject({ name: 'EdfError', code: 'UNREADABLE', message: expect.stringContaining('changed, moved or deleted') });
  });
});
