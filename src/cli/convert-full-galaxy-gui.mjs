import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { convertTriggersToGalaxy } from '../conversion/index.mjs';
import { parseGalaxySource } from '../conversion/runtime-event-public-alias/galaxy-to-trigger.standard-getter.mjs';
import { assertPreparedLibraryRoots } from '../libraries/local-roots.mjs';
import { xmlTree } from '../sdk/array-values/modules/triggers/shared/trigger-document/lossless-xml.js';
import { SyntaxKind as K } from '../sdk/core/modules/galaxy/language-core/types.js';
import { auditNativeCustomScriptLayout } from '../verification/native-custom-script-layout.mjs';
import { buildFullGalaxyGui, readFullGalaxyGui } from './full-galaxy-gui.mjs';
import { readConversionJob } from './job-input.mjs';
import { mergeLibrary, mergeStringTable } from './mod-document.mjs';
import { writePackageCandidate } from './package-candidate.mjs';
import { openSc2Package, safeComponentPath, verifyComponentSource } from './sc2-package.mjs';

const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
const json = async (file) => JSON.parse(await fs.readFile(file, 'utf8'));
const writeJson = (file, value) => fs.writeFile(file, JSON.stringify(value, null, 2) + '\n');
const progress = (stage, percent) =>
  console.log(JSON.stringify({ type: 'progress', stage, percent }));
const row = await readConversionJob(process.argv[2]);
const result = { status: 'FAILED', variants: [], editorVerified: false };

try {
  assert.equal(row.guiRecoveryMode, 'all-functions-gui');
  assert.equal(row.documentKind, 'mod', 'All functions GUI requires a .SC2Mod');
  await fs.mkdir(row.job, { recursive: true });
  assert.equal(sha(await fs.readFile(row.preparationResult)), row.preparationResultSha256);
  const [prepared, config] = await Promise.all([json(row.preparationResult), json(row.config)]);
  assert.equal(prepared.documentKind, 'mod');
  assertPreparedLibraryRoots(config, prepared);
  async function verifyOriginal() {
    await verifyComponentSource(prepared.sourcePackage);
    assert.equal(sha(await fs.readFile(row.original)), row.originalSha256);
    assert.equal(sha(await fs.readFile(row.archive)), row.archiveSha256);
  }
  await verifyOriginal();

  progress('Collecting original Galaxy files', 30);
  const original = await openSc2Package(row.archive);
  let originalXml, originalLocales, sources;
  try {
    async function checked(name) {
      const entry = original.find(name);
      if (!entry) return Buffer.alloc(0);
      const bytes = Buffer.from(await original.read(entry.id));
      const expected = config.entries.find(
        (item) => item.path.toLowerCase() === name.toLowerCase(),
      );
      assert.equal(sha(bytes), expected?.sha256, 'Unverified original component: ' + name);
      return bytes;
    }
    originalXml = (await checked('Triggers')).toString('utf8');
    sources = [];
    for (const item of config.entries) {
      if (!/\.galaxy$/iu.test(item.path)) continue;
      sources.push({ fileName: item.path, bytes: await checked(item.path) });
    }
    const locales = new Set(
      config.entries.flatMap(({ path: name }) => {
        const match = /^([a-z]{4}\.SC2Data)\/LocalizedData\/[^/]+\.txt$/iu.exec(name);
        return match ? [match[1] + '/LocalizedData/TriggerStrings.txt'] : [];
      }),
    );
    if (!locales.size) locales.add('enUS.SC2Data/LocalizedData/TriggerStrings.txt');
    originalLocales = [];
    for (const name of locales)
      originalLocales.push([name, (await checked(name)).toString('utf8')]);
  } finally {
    original.dispose();
  }
  assert(sources.length, 'The mod contains no Galaxy files');
  const prior = xmlTree(originalXml || '<TriggerData/>');
  const existingIds = new Set(prior.children.map((node) => node.attributes.Id?.toUpperCase()));
  let libraryId;
  for (let salt = 0; !libraryId || existingIds.has(libraryId); salt++)
    libraryId = sha(`full-galaxy-gui:${row.originalSha256}:${salt}`).slice(0, 8).toUpperCase();
  assert(!originalLocales.some(([, text]) => text.includes('lib_' + libraryId + '_')));

  progress('Creating one editable Custom Script per function', 48);
  const catalog = buildFullGalaxyGui(sources, libraryId);
  const layout = auditNativeCustomScriptLayout(catalog.triggerData);
  assert(layout.allCustomScriptLayoutsQualified, 'Noncanonical source catalog markup');
  const newMarkup = mergeLibrary(originalXml, catalog.triggerData, libraryId);
  const activeMarkup = xmlTree(newMarkup).children.filter(
    (node) => node.attributes.Id !== libraryId,
  );
  assert.deepEqual(
    activeMarkup.map((node) => newMarkup.slice(node.start, node.end)),
    prior.children.map((node) => originalXml.slice(node.start, node.end)),
    'Existing GUI changed',
  );
  const changes = new Map([['Triggers', Buffer.from(newMarkup)]]);
  for (const [file, strings] of originalLocales) {
    const merged = mergeStringTable(strings, catalog.triggerStrings);
    assert(
      merged
        .split(/\r?\n/u)
        .includes('Library/Name/' + libraryId + '=All Galaxy Functions (Custom Script)'),
    );
    changes.set(file, Buffer.from(merged));
  }

  const directory = path.join(row.job, 'all-functions-gui');
  await fs.mkdir(directory);
  progress('Packing a separate mod with the source catalog', 72);
  const name = path.parse(row.name).name + '-All-Functions.SC2Mod';
  const packed = await writePackageCandidate({ ...row, name }, directory, changes, config.entries);
  progress('Comparing Galaxy reconstructed from the packed GUI', 86);
  const reader = await openSc2Package(packed.candidate);
  const comparisons = [];
  let packedMarkup;
  try {
    const markupEntry = reader.find('Triggers');
    assert(markupEntry);
    packedMarkup = Buffer.from(await reader.read(markupEntry.id)).toString('utf8');
    assert.equal(packedMarkup, newMarkup);
    const rebuilt = readFullGalaxyGui(packedMarkup, catalog.manifest);
    const expectedSources = new Map(
      sources.map(({ fileName, bytes }) => [fileName.toLowerCase(), bytes]),
    );
    for (const file of rebuilt) {
      const expected = expectedSources.get(file.fileName.toLowerCase());
      const existing = reader.find(file.fileName);
      assert(existing, 'Runtime Galaxy is missing: ' + file.fileName);
      const archived = Buffer.from(await reader.read(existing.id));
      assert(file.bytes.equals(expected), 'Reconstructed Galaxy differs: ' + file.fileName);
      assert(archived.equals(expected), 'Runtime Galaxy differs: ' + file.fileName);
      const exportPath = path.join(
        directory,
        'reconstructed-galaxy',
        ...safeComponentPath(file.fileName).split('/'),
      );
      await fs.mkdir(path.dirname(exportPath), { recursive: true });
      await fs.writeFile(exportPath, file.bytes, { flag: 'wx' });
      comparisons.push({
        file: file.fileName,
        functions: file.functionCount,
        bytes: file.bytes.length,
        originalSha256: sha(expected),
        reconstructedSha256: sha(file.bytes),
        runtimeSha256: sha(archived),
      });
    }
  } finally {
    reader.dispose();
  }

  // The catalog records are for editing. The strict normal recovery route still
  // rejects raw fallback, and the catalog must never emit a second active function.
  const forward = await convertTriggersToGalaxy(packedMarkup, {
    libraryId,
    documentKind: 'library',
    strictSymbols: true,
    initialization: 'preserve',
    triggerStrings: catalog.triggerStrings,
  });
  const emitted = parseGalaxySource(
    forward.output.header + '\n' + forward.output.script,
    'catalog.galaxy',
  );
  assert.equal(emitted.parseDiagnostics.length, 0);
  assert.equal(
    emitted.statements.filter((node) => node.kind === K.FunctionDeclaration && node.body).length,
    0,
    'The catalog emitted executable code',
  );
  await verifyOriginal();

  const report = {
    mode: 'all-functions-gui',
    representation: 'disabled-custom-script',
    libraryId,
    files: comparisons.length,
    functions: comparisons.reduce((total, file) => total + file.functions, 0),
    comparedBytes: comparisons.reduce((total, file) => total + file.bytes, 0),
    differingFiles: 0,
    runtimeGalaxyByteIdentical: true,
    exportedGalaxyByteIdentical: true,
    originalGuiPreserved: true,
    inactiveCatalogEmittedFunctions: 0,
    editorVerified: false,
    comparisons,
  };
  await writeJson(path.join(directory, 'GALAXY_COMPARISON.json'), report);
  await writeJson(path.join(directory, 'GALAXY_CATALOG_MANIFEST.json'), catalog.manifest);
  await fs.writeFile(path.join(directory, 'TriggerStrings.txt'), catalog.triggerStrings, {
    flag: 'wx',
  });
  result.status = 'GENERATED';
  result.originalUnchanged = true;
  result.fullGalaxyGui = {
    libraryId,
    functions: report.functions,
    files: report.files,
    differingFiles: 0,
  };
  result.variants.push({
    mode: report.mode,
    status: 'REVIEW_REQUIRED_EDITOR_PENDING',
    reviewReasons: ['CATALOG_EDITOR_OPEN_AND_SAVE_PENDING'],
    ...packed,
  });
  progress('Galaxy files match byte for byte', 98);
} catch (error) {
  result.error = String(error.stack ?? error);
  console.error(result.error);
  process.exitCode = 1;
} finally {
  await writeJson(path.join(row.job, 'RESULT.json'), result);
  console.log(JSON.stringify({ status: result.status, ...result.fullGalaxyGui }));
}
