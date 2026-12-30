import { EdfError } from './errors';

/**
 * Random access to bytes. A browser File or Blob is read with Blob.slice, so a large recording is never loaded
 * whole: only the byte ranges a window needs are read.
 */
export interface ByteSource {
  readonly size: number;
  read(offset: number, length: number): Promise<Uint8Array>;
}

/** The start of a file tells whether it is still the same one: its header, and its first samples. */
const START_BYTES = 128 << 10;
/** The record count, in the header. A recorder that is still writing sets it at the end. */
const COUNT_FIELD = [236, 244] as const;

/**
 * A File is only a reference to what is on the disk. Chrome and WebKit refuse to read one that was changed after it was
 * chosen. Firefox reads whatever is there now, so a recording saved over the open one would be drawn under the name and
 * times of the first, and what was cut off as a flat line. Every read is therefore followed by a look at the start.
 */
export function blobSource(blob: Blob): ByteSource {
  const get = async (offset: number, end: number) => {
    let bytes: Uint8Array;
    try {
      bytes = new Uint8Array(await blob.slice(offset, end).arrayBuffer());
    } catch {
      // The browsers' own words speak of permissions, of an aborted operation or of an object.
      throw unreadable();
    }
    if (bytes.length !== end - offset) throw unreadable();
    return bytes;
  };
  const startEnd = Math.min(blob.size, START_BYTES);
  let first: Promise<Uint8Array> | undefined;
  const look = async () => {
    const [before, now] = [await first!, await get(0, startEnd)];
    for (let i = 0; i < startEnd; i++) {
      if (now[i] !== before[i] && !(i >= COUNT_FIELD[0] && i < COUNT_FIELD[1])) throw unreadable();
    }
  };
  // Reads that end while a look is under way share the next one, which starts after all of them.
  let running: Promise<void> = Promise.resolve();
  let next: Promise<void> | undefined;
  const unchanged = () =>
    (next ??= running.catch(() => {}).then(() => {
      next = undefined;
      return (running = look());
    }));
  return {
    size: blob.size,
    async read(offset, length) {
      const end = Math.min(blob.size, offset + length);
      if (offset >= end) return new Uint8Array(0);
      first ??= get(0, startEnd);
      first.catch(() => (first = undefined));
      await first;
      const bytes = await get(offset, end);
      await unchanged();
      return bytes;
    },
  };
}

function unreadable() {
  return new EdfError('UNREADABLE', 'The browser cannot read the file. It may have been changed, moved or deleted, or its drive is not connected.');
}

export function bytesSource(bytes: Uint8Array): ByteSource {
  return {
    size: bytes.byteLength,
    async read(offset, length) {
      const end = Math.min(bytes.byteLength, offset + length);
      if (offset >= end) return new Uint8Array(0);
      return bytes.subarray(offset, end);
    },
  };
}

/**
 * Reads the ranges in their order, a few ahead of the one in use: at most `most` at once, which hold at most `bytes`
 * together unless a single one is larger. After a failed read, or when the caller stops, nothing more is read.
 */
export async function* readAhead(source: ByteSource, ranges: Iterable<{ offset: number; length: number }>, most = 16, bytes = 32 << 20, signal?: AbortSignal): AsyncGenerator<Uint8Array, void, void> {
  const waiting: { read: Promise<Uint8Array>; length: number }[] = [];
  let held = 0;
  const rest = ranges[Symbol.iterator]();
  let next = rest.next();
  while (!next.done || waiting.length > 0) {
    signal?.throwIfAborted();
    while (!next.done && (waiting.length === 0 || (waiting.length < most && held + next.value.length <= bytes))) {
      const { offset, length } = next.value;
      const read = source.read(offset, length);
      // A failure is reported when its turn comes. Without this, one behind it would count as unhandled.
      read.catch(() => {});
      waiting.push({ read, length });
      held += length;
      next = rest.next();
    }
    const first = waiting.shift()!;
    const got = await abortable(first.read, signal);
    held -= first.length;
    yield got;
  }
}

/** Rejects as soon as `signal` aborts, even while the underlying read is still waiting for its drive. */
function abortable<T>(read: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return read;
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise((resolve, reject) => {
    const stop = () => reject(signal.reason);
    signal.addEventListener('abort', stop, { once: true });
    read.then(
      (value) => {
        signal.removeEventListener('abort', stop);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener('abort', stop);
        reject(error);
      },
    );
  });
}
