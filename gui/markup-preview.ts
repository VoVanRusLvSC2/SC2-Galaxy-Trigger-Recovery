import fs, { type FileHandle } from 'node:fs/promises';
import { triggerPreviewLimit, type MarkupPage, type MarkupSummary } from './contracts.js';

const pageBytes = 1024 ** 2;

async function readWindow(handle: FileHandle, size: number, offset: number) {
  const buffer = Buffer.allocUnsafe(Math.min(pageBytes + 1, size - offset));
  const { bytesRead } = await handle.read(buffer, 0, buffer.length, offset);
  if (bytesRead <= pageBytes) return buffer.subarray(0, bytesRead);

  const lastLf = buffer.lastIndexOf(10, pageBytes - 1);
  let lastCr = buffer.lastIndexOf(13, pageBytes - 1);
  if (lastCr === pageBytes - 1 && buffer[pageBytes] === 10)
    lastCr = buffer.lastIndexOf(13, pageBytes - 2);
  let bytes = Math.max(lastLf, lastCr) + 1;
  if (!bytes) {
    bytes = pageBytes;
    // Keep UTF-8 characters and CRLF pairs together even on an oversized line.
    while ((buffer[bytes]! & 0xc0) === 0x80) bytes--;
    if (buffer[bytes - 1] === 13 && buffer[bytes] === 10) bytes--;
  }
  return buffer.subarray(0, bytes);
}

export async function readMarkupPage(file: string, offset: number): Promise<MarkupPage> {
  const handle = await fs.open(file, 'r');
  try {
    const { size } = await handle.stat();
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > size)
      throw Error('Invalid markup preview offset.');
    const buffer = await readWindow(handle, size, offset);
    const next = offset + buffer.length;
    return {
      text: buffer.toString('utf8'),
      offset,
      totalBytes: size,
      nextOffset: next < size && buffer.length ? next : null,
      remoteTree: size > triggerPreviewLimit,
    };
  } finally {
    await handle.close();
  }
}

export async function readMarkupSummary(file: string): Promise<MarkupSummary> {
  const handle = await fs.open(file, 'r');
  try {
    const { size } = await handle.stat();
    let offset = 0,
      totalPages = 0,
      breaks = 0,
      previous = 0;
    while (offset < size) {
      const window = await readWindow(handle, size, offset);
      if (!window.length) throw Error('Markup changed while reading the preview.');
      for (let i = 0; i < window.length; i++) {
        const byte = window[i]!;
        if (byte === 13 || (byte === 10 && previous !== 13)) breaks++;
        previous = byte;
      }
      offset += window.length;
      totalPages++;
    }
    return {
      totalLines: breaks + Number(size > 0 && previous !== 10 && previous !== 13),
      totalPages,
    };
  } finally {
    await handle.close();
  }
}
