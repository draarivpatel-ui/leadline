/**
 * Random access to bytes. A browser File or Blob is read with Blob.slice, so a large recording is never loaded
 * whole: only the byte ranges a window needs are read.
 */
export interface ByteSource {
  readonly size: number;
  read(offset: number, length: number): Promise<Uint8Array>;
}

export function blobSource(blob: Blob): ByteSource {
  return {
    size: blob.size,
    async read(offset, length) {
      const end = Math.min(blob.size, offset + length);
      if (offset >= end) return new Uint8Array(0);
      return new Uint8Array(await blob.slice(offset, end).arrayBuffer());
    },
  };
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
export async function* readAhead(source: ByteSource, ranges: Iterable<{ offset: number; length: number }>, most = 16, bytes = 32 << 20): AsyncGenerator<Uint8Array, void, void> {
  const waiting: { read: Promise<Uint8Array>; length: number }[] = [];
  let held = 0;
  const rest = ranges[Symbol.iterator]();
  let next = rest.next();
  while (!next.done || waiting.length > 0) {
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
    const got = await first.read;
    held -= first.length;
    yield got;
  }
}
