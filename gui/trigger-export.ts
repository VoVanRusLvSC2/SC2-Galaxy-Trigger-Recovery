import fs from 'node:fs/promises';
import path from 'node:path';
import { zip } from 'fflate';

const exportLimit = 256 * 1024 ** 2;
const localeFolder = /^[a-z]{4}\.SC2Data$/iu;
const namesFile = 'LocalizedData/TriggerStrings.txt';
const localizedNames = /^[a-z]{4}\.SC2Data\/LocalizedData\/TriggerStrings\.txt$/iu;

export async function readExportFile(file: string) {
  const info = await fs.stat(file);
  if (!info.isFile() || info.size > exportLimit)
    throw Error('Triggers export file exceeds 256 MiB.');
  const bytes = await fs.readFile(file);
  if (bytes.length > exportLimit) throw Error('Triggers export file exceeds 256 MiB.');
  return bytes;
}

type TriggerFiles = Record<string, Uint8Array>;

export async function triggerFilesFromPackage(file: string, expectedMarkup?: Buffer) {
  const { openSc2Package } = await import(
    new URL('../../src/cli/sc2-package.mjs', import.meta.url).href
  );
  const reader = await openSc2Package(file, { maxEntryBytes: exportLimit });
  try {
    const entry = reader.find('Triggers');
    if (!entry) return undefined;
    const xml = Buffer.from(await reader.read(entry.id));
    if (expectedMarkup && !xml.equals(expectedMarkup)) return undefined;
    const files: TriggerFiles = { Triggers: xml };
    let bytes = xml.length;
    for (const item of reader.entries as { id: string; path: string }[]) {
      const name = item.path.replaceAll('\\', '/');
      if (!localizedNames.test(name)) continue;
      const strings = await reader.read(item.id);
      bytes += strings.length;
      if (bytes > exportLimit) throw Error('Combined Triggers export exceeds 256 MiB.');
      files[name] = strings;
    }
    return files;
  } finally {
    reader.dispose();
  }
}

export async function triggerFilesFromOutput(markupFile: string, markup: Buffer) {
  const directory = path.dirname(markupFile);
  const files: TriggerFiles = { Triggers: markup };
  let bytes = markup.length;
  async function add(name: string) {
    const file = path.join(directory, name);
    let actual: string;
    try {
      actual = await fs.realpath(file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw error;
    }
    const relative = path.relative(directory, actual);
    if (!relative || relative.startsWith('..') || path.isAbsolute(relative))
      throw Error('Trigger labels escaped their output folder.');
    const content = await readExportFile(actual);
    bytes += content.length;
    if (bytes > exportLimit) throw Error('Combined Triggers export exceeds 256 MiB.');
    files[name] = content;
  }
  for (const item of await fs.readdir(directory, { withFileTypes: true })) {
    if (item.isDirectory() && localeFolder.test(item.name)) await add(`${item.name}/${namesFile}`);
  }
  if (Object.keys(files).length === 1) await add('TriggerStrings.txt');
  return files;
}

export async function zipTriggerFiles(files: TriggerFiles | undefined) {
  if (!files) throw Error('This package has no Triggers XML.');
  if (Object.keys(files).length === 1)
    throw Error('No matching TriggerStrings.txt is available. Use Export XML Only.');
  return new Promise<Uint8Array>((resolve, reject) => {
    zip(files, { level: 3 }, (error, data) => (error ? reject(error) : resolve(data)));
  });
}
