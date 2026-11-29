import fs, { type FileHandle } from 'node:fs/promises';
import { triggerPreviewLimit, type MarkupPage, type MarkupSummary } from './contracts.js';

export const previewPageBytes = 256 * 1024;

function completeWindow(buffer: Buffer) {
  if (buffer.length <= previewPageBytes) return buffer;
  const lastLf = buffer.lastIndexOf(10, previewPageBytes - 1);
  let lastCr = buffer.lastIndexOf(13, previewPageBytes - 1);
  if (lastCr === previewPageBytes - 1 && buffer[previewPageBytes] === 10)
    lastCr = buffer.lastIndexOf(13, previewPageBytes - 2);
  let bytes = Math.max(lastLf, lastCr) + 1;
  if (!bytes) {
    bytes = previewPageBytes;
    // Keep UTF-8 characters and CRLF pairs together even on an oversized line.
    while ((buffer[bytes]! & 0xc0) === 0x80) bytes--;
    if (buffer[bytes - 1] === 13 && buffer[bytes] === 10) bytes--;
  }
  return buffer.subarray(0, bytes);
}

async function readWindow(handle: FileHandle, size: number, offset: number) {
  const buffer = Buffer.allocUnsafe(Math.min(previewPageBytes + 1, size - offset));
  const { bytesRead } = await handle.read(buffer, 0, buffer.length, offset);
  return completeWindow(buffer.subarray(0, bytesRead));
}

function pageFromWindow(buffer: Buffer, size: number, offset: number): MarkupPage {
  const next = offset + buffer.length;
  return {
    text: buffer.toString('utf8'),
    offset,
    totalBytes: size,
    nextOffset: next < size && buffer.length ? next : null,
    remoteTree: size > triggerPreviewLimit,
  };
}

function checkOffset(size: number, offset: number) {
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > size)
    throw Error('Invalid preview offset.');
}

export function readBufferPage(buffer: Buffer, offset: number) {
  checkOffset(buffer.length, offset);
  return pageFromWindow(
    completeWindow(buffer.subarray(offset, offset + previewPageBytes + 1)),
    buffer.length,
    offset,
  );
}

export function readBufferSummary(buffer: Buffer): MarkupSummary {
  let totalPages = 0;
  for (let offset = 0; offset < buffer.length; totalPages++) {
    offset += completeWindow(buffer.subarray(offset, offset + previewPageBytes + 1)).length;
  }
  let lines = 0;
  for (let i = 0; i < buffer.length; i++) {
    if (buffer[i] === 13 || (buffer[i] === 10 && buffer[i - 1] !== 13)) lines++;
  }
  const last = buffer.at(-1);
  return {
    totalPages,
    totalLines: lines + Number(last !== undefined && last !== 10 && last !== 13),
  };
}

export async function readMarkupPage(file: string, offset: number): Promise<MarkupPage> {
  const handle = await fs.open(file, 'r');
  try {
    const { size } = await handle.stat();
    checkOffset(size, offset);
    return pageFromWindow(await readWindow(handle, size, offset), size, offset);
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
