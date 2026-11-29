import fs from 'node:fs/promises';
import { triggerPreviewLimit, type MarkupPage } from './contracts.js';

const pageBytes = 1024 ** 2;

export async function readMarkupPage(file: string, offset: number): Promise<MarkupPage> {
  const handle = await fs.open(file, 'r');
  try {
    const { size } = await handle.stat();
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > size)
      throw Error('Invalid markup preview offset.');
    const buffer = Buffer.allocUnsafe(Math.min(pageBytes + 1, size - offset));
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, offset);
    let bytes = bytesRead;
    if (bytesRead > pageBytes) {
      bytes = buffer.lastIndexOf(10, pageBytes - 1) + 1;
      if (!bytes) {
        bytes = pageBytes;
        // A line can itself exceed the window. Keep that split on a UTF-8 boundary.
        while ((buffer[bytes]! & 0xc0) === 0x80) bytes--;
      }
    }
    return {
      text: buffer.toString('utf8', 0, bytes),
      offset,
      totalBytes: size,
      nextOffset: offset + bytes < size && bytes ? offset + bytes : null,
      remoteTree: size > triggerPreviewLimit,
    };
  } finally {
    await handle.close();
  }
}
