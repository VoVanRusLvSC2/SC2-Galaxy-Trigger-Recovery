import { composeGeneratedHeader } from '../conversion/exact-function-signatures/generated-header-composition.mjs';
import { primaryLocalizedTable } from '../libraries/gui/primary-localized-table.mjs';
import {
  recoveredTriggerLabel,
  recoveredTriggerLocales,
} from '../libraries/gui/recovered-trigger-locales.mjs';
/** Explicit-library archive worker: no synthetic MapScript or startup wrappers. */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import {
  convertGalaxyToTriggers,
  convertTriggersToGalaxy,
  createTriggerConversionContext,
} from '../conversion/index.mjs';
import { openPinnedUserOracle } from '../verification/pinned-user-oracle.mjs';
import { verifyComponentSource, openSc2Package } from './sc2-package.mjs';
import { writePackageCandidate } from './package-candidate.mjs';
import { projectEmbeddedMapStartup } from './embedded-map-startup.mjs';
import { parseGalaxySource } from '../conversion/partition-declaration-identity/galaxy-to-trigger.mjs';
import {
  mergeLibrary,
  mergeStringTable,
  stringsForLibrary,
  assertNoNewRawGui,
} from './mod-document.mjs';
import { auditNativeCustomScriptLayout } from '../verification/native-custom-script-layout.mjs';
import { readConversionJob } from './job-input.mjs';
import { assertPreparedLibraryRoots } from '../libraries/local-roots.mjs';
import { xmlTree } from '../sdk/array-values/modules/triggers/shared/trigger-document/lossless-xml.js';
import { recoverEmbeddedModGui } from './embedded-mod-gui.mjs';
import { embeddedFolderStrings } from './embedded-galaxy-folders.mjs';
import { mergeLocalization } from '../utilities/merge-localization.mjs';
import { recoverLocalizedExternalGui } from '../conversion/implicit-gui-localization/localized-external-key-retention.mjs';

const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
const json = async (file) => JSON.parse(await fs.readFile(file, 'utf8'));
const save = (file, value) => fs.writeFile(file, JSON.stringify(value, null, 2) + '\n');
const hash = async (file) => sha(await fs.readFile(file));
const progress = (stage, percent) =>
  console.log(JSON.stringify({ type: 'progress', stage, percent }));
const row = await readConversionJob(process.argv[2]);
const result = { status: 'FAILED', variants: [], editorVerified: false, libraries: [] };
const context = createTriggerConversionContext({
  maxDependencyCacheEntries: 0,
  maxDependencyCacheSourceBytes: 0,
});
let sourceProof, draft;
try {
  await fs.mkdir(row.job, { recursive: true });

  assert.equal(await hash(row.preparationResult), row.preparationResultSha256);
  const prepared = await json(row.preparationResult),
    config = await json(row.config);
  assertPreparedLibraryRoots(config, prepared);
  const snapshot = prepared.sourceKind === 'public-resource-snapshot';
  assert.equal(config.resourceSnapshot === true, snapshot, 'Resource source changed');
  assert(snapshot || prepared.sourceKind === 'installed-casc');
  assert.equal(row.documentKind, prepared.documentKind);
  const map = row.documentKind === 'map';
  assert(row.documentKind === 'mod' || (map && snapshot), 'Unexpected package worker');
  const identity = path.join(
    config.installation,
    snapshot ? 'RESOURCE_MANIFEST.json' : '.build.info',
  );
  const mapHeader =
    map &&
    config.entries.find((entry) => /^(?:Base\.SC2Data\/)?LibMap_h\.galaxy$/i.test(entry.path))
      ?.path;
  const runtimeUnits = map
    ? [{ libraryId: 'Map', body: 'MapScript.galaxy', header: mapHeader }]
    : prepared.libraryUnits;
  const documentKind = map ? 'map' : 'library';
  const mode = map ? 'snapshot-map' : 'mod-libraries';
  const fullModGui = !map && row.guiRecoveryMode === 'full-gui';
  result.sourceKind = prepared.sourceKind;
  if (snapshot) {
    assert(
      !row.attributeIndex,
      'Applying external attribute headers requires the Installed-SC2 edition.',
    );
    result.snapshotRevision = prepared.snapshotRevision;
  }
  sourceProof = prepared.sourcePackage;
  await verifyComponentSource(sourceProof);
  assert.equal(await hash(row.original), row.originalSha256);
  assert.equal(await hash(row.archive), row.archiveSha256);
  assert.equal(await hash(identity), prepared.cascBuildInfoSha256);

  const checked = async (item) => {
    const bytes = await fs.readFile(item.path);
    assert.equal(sha(bytes), item.sha256, 'Prepared input changed');
    return bytes.toString('utf8');
  };
  const component = async (name) => {
    if (!name) return '';
    const entry = config.entries.find((entry) => entry.path.toLowerCase() === name.toLowerCase());
    if (!entry) return '';
    const bytes = await fs.readFile(path.join(row.package, ...entry.path.split('/')));
    assert.equal(sha(bytes), entry.sha256, 'Extracted source changed: ' + name);
    return bytes.toString('utf8');
  };
  const originalXml = await component('Triggers');
  const originalMarkup = originalXml.trim() ? xmlTree(originalXml) : undefined;
  if (originalMarkup?.tag === 'TriggerData') draft = { xml: originalXml, entries: config.entries };
  const authoredLibraries = new Set(
    originalMarkup?.children
      .filter(
        (node) => node.tag === 'Library' && node.children.some(({ tag }) => tag === 'Element'),
      )
      .map(({ attributes }) => attributes.Id?.toUpperCase()),
  );
  // Generated library pairs still establish Galaxy visibility when their GUI is missing.
  // Send their sources through the complete graph instead of recovering them in isolation.
  const units = fullModGui
    ? runtimeUnits.filter(({ libraryId }) => authoredLibraries.has(libraryId.toUpperCase()))
    : runtimeUnits;
  const dependencies = [];
  for (const input of prepared.dependencyInputs) {
    const library = {
      sourcePath: input.triggerData.sourceLabel,
      triggerData: await checked(input.triggerData),
    };
    for (const field of ['triggerStrings', 'gameStrings'])
      if (input[field]) library[field] = await checked(input[field]);
    dependencies.push(library);
  }
  const declarations = [];
  for (const input of prepared.declarationInputs)
    declarations.push({ fileName: input.sourceLabel, text: await checked(input) });
  const owned = new Set(
    runtimeUnits
      .flatMap((unit) => [unit.body, unit.header].filter(Boolean))
      .map((name) => name.toLowerCase()),
  );
  const external = declarations.filter((input) => !owned.has(input.fileName.toLowerCase()));
  const headers = await Promise.all(
    units
      .filter((unit) => unit.header)
      .map(async (unit) => ({
        fileName: unit.header,
        text: await component(unit.header),
      })),
  );
  const localePath = fullModGui
    ? /^([a-z]{4}\.SC2Data)\//iu
    : /^([^/]+\.SC2Data)\/LocalizedData\/(?:TriggerStrings|GameStrings)\.txt$/iu;
  const folders = new Map();
  for (const { path } of config.entries) {
    const folder = localePath.exec(path)?.[1];
    if (folder && folder.toLowerCase() !== 'base.sc2data')
      folders.set(folder.toLowerCase(), folder);
  }
  const locales = [...folders.values()];
  if (!locales.length) locales.push('enUS.SC2Data');
  const tables = await Promise.all(
    locales.map(async (folder) => ({
      locale: folder.slice(0, 2).toLowerCase() + folder.slice(2, 4).toUpperCase(),
      folder,
      triggerStrings: await component(folder + '/LocalizedData/TriggerStrings.txt'),
      gameStrings: await component(folder + '/LocalizedData/GameStrings.txt'),
    })),
  );
  const authoredTables = tables.filter((table) => table.triggerStrings || table.gameStrings);
  const primary = primaryLocalizedTable(authoredTables.length ? authoredTables : tables);
  result.primaryLocale = primary.locale;
  let markup = originalXml;
  const options = new Map();
  const nativeTextGui = map
    ? dependencies.find((item) => item.sourcePath?.toLowerCase().endsWith('nativelib.triggerlib'))
    : undefined;
  const oracle = process.env.SC2_TRIGGER_BENCHMARK_ROOT ? await openPinnedUserOracle() : undefined;
  const previewEmbedded =
    fullModGui &&
    (units.length !== runtimeUnits.length ||
      config.entries.some(
        (entry) => /\.galaxy$/i.test(entry.path) && !owned.has(entry.path.toLowerCase()),
      ));
  const dependencyWarnings = prepared.dependencyWarnings;
  const incompleteDependencies =
    dependencyWarnings?.includes?.length > 0 || dependencyWarnings?.packages?.length > 0;
  if (incompleteDependencies) result.dependencyWarnings = dependencyWarnings;
  // The packed copy must keep its runtime include graph. Recover independent
  // editable functions separately when the user opts into embedded recovery.
  const guiRecoveryMode = previewEmbedded ? 'preserve-source' : row.guiRecoveryMode;
  for (const [index, unit] of units.entries()) {
    progress('Recovering library ' + unit.libraryId, 25 + Math.floor((45 * index) / units.length));
    const script = await component(unit.body);
    const header = await component(unit.header);
    const embeddedStartup =
      map &&
      !header &&
      projectEmbeddedMapStartup({
        script,
        xml: originalXml,
        parseGalaxy: parseGalaxySource,
        parseXml: xmlTree,
      });
    if (embeddedStartup) {
      result.embeddedMapStartup = embeddedStartup.proof;
      await save(path.join(row.job, 'EMBEDDED_MAP_STARTUP_PROOF.json'), embeddedStartup.proof);
    }
    const input = {
      libraryId: unit.libraryId,
      documentKind,
      script: embeddedStartup ? embeddedStartup.text : script,
      header,
      existingTriggerData: embeddedStartup ? undefined : markup || undefined,
      dependencyLibraries: dependencies,
      galaxyDeclarations: [
        ...external,
        ...headers.filter((header) => header.fileName !== unit.header),
      ],
      strictSymbols: true,
      allowTransparentConditionFunctions: map,
      guiRecoveryMode,
      conversionContext: context,
      locale: primary.locale,
      triggerStrings: primary.triggerStrings,
      gameStrings: primary.gameStrings,
      localizedStrings: tables,
      primaryGalaxyIncludeFiles: prepared.includeEvidence
        .filter((edge) => edge.from.toLowerCase() === unit.body.toLowerCase())
        .map((edge) => edge.include + '.galaxy'),
      onProgress: (event) => {
        const phases = [
          'input',
          'dependencies',
          'parse',
          'index',
          'declarations',
          'bodies',
          'initialization',
          'events',
          'finalize',
        ];
        const phase = event.phase === 'reconstruct' ? event.stage : event.phase;
        const at = phases.indexOf(phase);
        if (at < 0) return;
        const fraction =
          event.total > 0 ? Math.max(0, Math.min(1, event.completed / event.total)) : 0;
        progress(
          'Library ' + unit.libraryId + ': ' + phase,
          25 + Math.floor((45 * (index + (at + fraction) / phases.length)) / units.length),
        );
      },
    };
    // The map archive contains the source checkpoint for incremental edits.
    // Re-emission from the final packed GUI is checked independently below.
    if (
      !embeddedStartup &&
      markup &&
      (map ||
        (guiRecoveryMode !== 'full-gui' &&
          xmlTree(markup).children.some(
            (node) => node.tag === 'Library' && node.attributes.Id === unit.libraryId,
          )))
    )
      input.sourceCheckpoint = {
        xmlSha256: sha(markup),
        stringsSha256: sha(primary.triggerStrings),
        galaxySha256: sha(input.script),
        galaxy: input.script,
      };
    const recovered = await convertGalaxyToTriggers(input);
    const errors = (recovered.diagnostics ?? recovered.fidelity?.diagnostics ?? []).filter(
      (item) => item.severity === 'error',
    );
    assert.equal(errors.length, 0, JSON.stringify(errors.slice(0, 4)));
    assert(recovered.output?.triggerData, 'Library recovery returned no markup');
    markup = map
      ? recovered.output.triggerData
      : mergeLibrary(markup, recovered.output.triggerData, unit.libraryId);
    assertNoNewRawGui(originalXml, markup);
    const originalGameTables =
      nativeTextGui && markup !== originalXml
        ? tables.map(({ locale, folder, gameStrings }) => ({
            locale,
            gameStrings: config.entries.some(
              ({ path: name }) =>
                name.toLowerCase() === `${folder}/LocalizedData/GameStrings.txt`.toLowerCase(),
            )
              ? gameStrings
              : undefined,
          }))
        : undefined;
    for (const table of tables) {
      const update = recovered.output.localizedStrings?.find(
        (item) => item.locale === table.locale,
      );
      table.triggerStrings = mergeStringTable(
        table.triggerStrings,
        update?.triggerStrings ?? (table === primary ? recovered.output.triggerStrings : ''),
      );
      table.gameStrings = mergeStringTable(
        table.gameStrings,
        update?.gameStrings ?? (table === primary ? recovered.output.gameStrings : ''),
      );
    }
    if (originalGameTables) {
      const gui = recoverLocalizedExternalGui({
        triggerXml: markup,
        localizedTables: originalGameTables,
        stagedGameStrings: new Map(tables.map(({ locale, gameStrings }) => [locale, gameStrings])),
        preferredLocale: primary.locale,
        nativeTriggerData: nativeTextGui.triggerData,
        source: input.script,
      });
      markup = gui.triggerXml;
      assertNoNewRawGui(originalXml, markup);
      for (const { locale, bytes } of gui.updatedGameStrings)
        tables.find((table) => table.locale === locale).gameStrings = bytes.toString('utf8');
      result.localizedTextFallbacks = gui.localizedAdditions;
    }
    options.set(unit.libraryId, {
      ...recovered.output.generationOptions,
      primaryGalaxyIncludeFiles: input.primaryGalaxyIncludeFiles,
    });
    result.libraries.push({
      libraryId: unit.libraryId,
      incremental: recovered.incremental,
      recovered: true,
    });
  }
  let packedGuiReport;
  if (previewEmbedded) {
    progress('Recovering editable functions from embedded Galaxy', 70);
    const files = config.entries.filter((entry) => /\.galaxy$/i.test(entry.path));
    const sourcePaths = new Set(files.map((entry) => entry.path.toLowerCase()));
    const occupiedLibraries = new Set([
      ...xmlTree(markup || '<TriggerData/>').children.flatMap(({ tag, attributes }) =>
        tag === 'Library' && attributes.Id ? [attributes.Id.toUpperCase()] : [],
      ),
      ...files.flatMap(({ path: name }) => {
        const match = /(?:^|\/)Lib([0-9a-f]{8})(?:_h)?\.galaxy$/iu.exec(name);
        return match ? [match[1].toUpperCase()] : [];
      }),
    ]);
    let libraryId;
    for (let salt = 0; !libraryId || occupiedLibraries.has(libraryId); salt++) {
      const seed = 'embedded-gui:' + row.originalSha256 + (salt ? ':' + salt : '');
      libraryId = sha(seed).slice(0, 8).toUpperCase();
    }
    const sources = await Promise.all(
      files.map(async ({ path: fileName }) => ({ fileName, text: await component(fileName) })),
    );
    const preview = await recoverEmbeddedModGui({
      sources,
      includeEvidence: prepared.includeEvidence,
      runtimeRoots: runtimeUnits.map((unit) => [unit.body, unit.header].filter(Boolean)),
      externalSources: external.filter((file) => !sourcePaths.has(file.fileName.toLowerCase())),
      installedRuntime: snapshot
        ? undefined
        : { installation: config.installation, buildInfoSha256: prepared.cascBuildInfoSha256 },
      localization: {
        locale: primary.locale,
        triggerStrings: primary.triggerStrings,
        gameStrings: primary.gameStrings,
        localizedStrings: tables,
      },
      declarations: external.filter(
        (file) =>
          !sourcePaths.has(file.fileName.toLowerCase()) &&
          /(?:^|\/)triggerlibs\/natives\.galaxy$/i.test(file.fileName),
      ),
      dependencyLibraries: dependencies,
      libraryId,
      onExhaustiveProgress: (checked, total) =>
        progress(`Checking remaining GUI functions (${checked}/${total})`, 74),
      onWholeGroupProgress: (stage) => progress(stage, 74),
      oracle,
    });
    const previewDirectory = path.join(row.job, 'EMBEDDED_GUI_PREVIEW');
    await fs.mkdir(previewDirectory);
    const reportPath = path.join(previewDirectory, 'PREVIEW_REPORT.json');
    await save(reportPath, preview.report);
    await fs.writeFile(
      path.join(previewDirectory, 'GALAXY_WORKSPACE.json'),
      JSON.stringify(preview.workspace),
    );
    if (preview.output) {
      const strings = mergeStringTable(
        preview.output.triggerStrings,
        `Library/Name/${libraryId}=Recovered Galaxy\n`,
      );
      await fs.writeFile(path.join(previewDirectory, 'Triggers'), preview.output.triggerData);
      await fs.writeFile(path.join(previewDirectory, 'TriggerStrings.txt'), strings);
      if (preview.output.gameStrings)
        await fs.writeFile(
          path.join(previewDirectory, 'GameStrings.txt'),
          preview.output.gameStrings,
        );
      const libraryName = 'Lib' + libraryId;
      await Promise.all([
        fs.writeFile(
          path.join(previewDirectory, libraryName + '.galaxy'),
          preview.forwardGalaxy.script,
        ),
        fs.writeFile(
          path.join(previewDirectory, libraryName + '_h.galaxy'),
          preview.forwardGalaxy.header,
        ),
      ]);

      const approvedNative = new Set(
        preview.report.verifiedNativeDescriptions.map(({ definition }) =>
          [definition.library, definition.type, definition.id].join(':'),
        ),
      );
      const combined = mergeLibrary(markup, preview.output.triggerData, libraryId);
      assertNoNewRawGui(markup, combined, approvedNative);
      markup = combined;
      const triggerStrings = stringsForLibrary(preview.output.triggerStrings, libraryId);
      const gameStrings = stringsForLibrary(preview.output.gameStrings, libraryId);
      const translated = new Map(
        preview.output.localizedStrings?.map((table) => [table.locale, table]),
      );
      for (const table of tables) {
        const localized = translated.get(table.locale);
        const names =
          table === primary
            ? triggerStrings
            : mergeStringTable(
                triggerStrings,
                stringsForLibrary(localized?.triggerStrings, libraryId),
              );
        const label = recoveredTriggerLabel('Recovered Galaxy', table.locale);
        const folderNames = embeddedFolderStrings(libraryId, preview.report.folders, table.locale);
        const addition = mergeStringTable(
          names,
          `Library/Name/${libraryId}=${label}\n${folderNames}`,
        );
        table.triggerStrings = mergeLocalization(
          Buffer.from(table.triggerStrings),
          addition,
        ).bytes.toString('utf8');
        table.gameStrings = mergeLocalization(
          Buffer.from(table.gameStrings),
          mergeStringTable(gameStrings, stringsForLibrary(localized?.gameStrings, libraryId)),
        ).bytes.toString('utf8');
      }
      packedGuiReport = { path: reportPath, report: preview.report };
    }
    result.embeddedGui = {
      status: preview.report.status,
      recoveredFunctions: preview.report.recovered.length,
      recoveredGlobals: preview.report.recoveredGlobals.length,
      importedFunctions: preview.report.importedFunctions.length,
      functions: preview.report.functionCount,
      globals: preview.report.globalCount,
      files: preview.workspace.files.length,
      embeddedInMod: false,
    };
  }
  if (fullModGui && markup !== originalXml) {
    const present = new Set(tables.map(({ locale }) => locale));
    const fallback =
      primaryLocalizedTable(tables.filter((table) => table.triggerStrings)).triggerStrings ?? '';
    for (const locale of recoveredTriggerLocales) {
      if (present.has(locale)) continue;
      const label = recoveredTriggerLabel('Recovered Galaxy', locale);
      const recovered = packedGuiReport?.report;
      const names = recovered
        ? `Library/Name/${recovered.libraryId}=${label}\n` +
          embeddedFolderStrings(recovered.libraryId, recovered.folders, locale)
        : '';
      tables.push({
        locale,
        folder: locale + '.SC2Data',
        triggerStrings: mergeStringTable(fallback, names),
        gameStrings: '',
      });
    }
    for (const table of tables)
      table.triggerStrings = mergeLocalization(
        Buffer.from(table.triggerStrings),
        fallback,
      ).bytes.toString('utf8');
    if (result.embeddedGui) result.embeddedGui.locales = tables.map(({ locale }) => locale);
  }
  const directory = path.join(row.job, mode);
  await fs.mkdir(directory);
  const changes = new Map();
  if (markup !== originalXml) changes.set('Triggers', Buffer.from(markup));
  for (const table of tables)
    for (const [field, name] of [
      ['triggerStrings', 'TriggerStrings.txt'],
      ['gameStrings', 'GameStrings.txt'],
    ]) {
      const file = table.folder + '/LocalizedData/' + name;
      if (table[field] !== (await component(file))) changes.set(file, Buffer.from(table[field]));
    }
  progress('Packing recovered package', previewEmbedded ? 80 : 72);
  const packed = await writePackageCandidate(row, directory, changes, config.entries);
  result.packedCandidate = packed.candidate;
  const reader = await openSc2Package(packed.candidate);
  let allMatched = !!oracle && units.length > 0;
  let layoutQualified = false;
  try {
    const text = async (name) => {
      const entry = reader.find(name);
      return entry ? Buffer.from(await reader.read(entry.id)).toString('utf8') : '';
    };
    const actualMarkup = await text('Triggers');
    assert.equal(actualMarkup, markup);
    const actualTables = await Promise.all(
      tables.map(async (table) => ({
        ...table,
        triggerStrings: await text(table.folder + '/LocalizedData/TriggerStrings.txt'),
        gameStrings: await text(table.folder + '/LocalizedData/GameStrings.txt'),
      })),
    );
    const actualPrimary = primaryLocalizedTable(actualTables, primary.locale);
    for (const [index, unit] of units.entries()) {
      progress(
        'Verifying packed library ' + unit.libraryId,
        (previewEmbedded ? 84 : 80) +
          Math.floor(((previewEmbedded ? 11 : 15) * index) / units.length),
      );
      const forward = await convertTriggersToGalaxy(actualMarkup, {
        ...options.get(unit.libraryId),
        libraryId: unit.libraryId,
        documentKind,
        dependencyLibraries: dependencies,
        galaxyDeclarations: external,
        strictSymbols: true,
        conversionContext: context,
        locale: actualPrimary.locale,
        triggerStrings: actualPrimary.triggerStrings,
        gameStrings: actualPrimary.gameStrings,
        localizedStrings: actualTables,
      });
      const script = await component(unit.body),
        header = await component(unit.header);
      const comparison = map
        ? oracle?.compare(
            composeGeneratedHeader({ script, header, libraryId: unit.libraryId }).text,
            composeGeneratedHeader({ ...forward.output, libraryId: unit.libraryId }).text,
          )
        : oracle?.compare(
            header + '\n' + script,
            forward.output.header + '\n' + forward.output.script,
          );
      const passed = comparison?.syntaxValid === true && comparison.exact === true;
      allMatched &&= passed;
      const proof = {
        libraryId: unit.libraryId,
        passed,
        comparison,
        originalBodySha256: sha(await component(unit.body)),
        generatedBodySha256: sha(forward.output.script),
        editorVerified: false,
      };
      await save(path.join(directory, unit.libraryId + '-STRICT_BENCHMARK.json'), proof);
      result.libraries[index].benchmarkPassed = passed;
    }
    const layout = auditNativeCustomScriptLayout(actualMarkup || '<TriggerData/>');
    await save(path.join(directory, 'NATIVE_GUI_LAYOUT.json'), layout);
    layoutQualified = !layout.requiresNativeEvidence;
  } finally {
    reader.dispose();
  }
  if (packedGuiReport) {
    result.embeddedGui.embeddedInMod = true;
    await save(packedGuiReport.path, { ...packedGuiReport.report, embeddedInMod: true });
  }
  if (oracle) await oracle.verify();
  // Mods retain original attributes and runtime files. Missing attribute recovery
  // is not qualified by this package worker and cannot be promoted to PASS.
  const packageSources = new Set(
    config.entries
      .filter((entry) => /\.galaxy$/i.test(entry.path))
      .map((entry) => entry.path.toLowerCase()),
  );
  const attributeQueries =
    prepared.attributeUseEvidence?.calls?.some((call) =>
      packageSources.has(call.source.toLowerCase()),
    ) === true;
  const attributes = {
    status: 'ORIGINAL_COMPONENTS_PRESERVED',
    missingRecoveryQualified: false,
    queriesPresent: attributeQueries,
    recoveryRequested: row.recoverAttributes !== false,
  };
  await save(path.join(directory, 'ATTRIBUTE_SCOPE.json'), attributes);
  await verifyComponentSource(sourceProof);
  assert.equal(await hash(row.original), row.originalSha256);
  assert.equal(await hash(identity), prepared.cascBuildInfoSha256);
  const benchmark = {
    enabled: !!oracle,
    passed: allMatched,
    manifestSha256: oracle?.manifestSha256,
    assets: oracle?.assets,
  };
  await save(path.join(directory, 'STRICT_BENCHMARK.json'), {
    ...benchmark,
    libraries: result.libraries,
  });
  result.status = 'GENERATED';
  result.originalUnchanged = true;
  result.variants.push({
    mode,
    status:
      !snapshot &&
      allMatched &&
      layoutQualified &&
      !attributeQueries &&
      !previewEmbedded &&
      !incompleteDependencies
        ? 'PASS_OFFLINE_EDITOR_PENDING'
        : 'REVIEW_REQUIRED_EDITOR_PENDING',
    reviewReasons: [
      snapshot && 'PUBLIC_SNAPSHOT_EDITOR_VERSION_UNKNOWN',
      !oracle && 'STRICT_BENCHMARK_NOT_ENABLED',
      oracle &&
        !allMatched &&
        (units.length ? 'STRICT_BENCHMARK_MISMATCH' : 'NO_RUNTIME_GUI_LIBRARY_TO_COMPARE'),
      !layoutQualified && 'GUI_TEXT_LAYOUT_REQUIRES_EDITOR',
      previewEmbedded &&
        (result.embeddedGui?.embeddedInMod
          ? 'EMBEDDED_GUI_EDITOR_VALIDATION_PENDING'
          : 'EMBEDDED_GUI_NOT_PACKED'),
      incompleteDependencies && 'INCOMPLETE_DEPENDENCY_CLOSURE',
      attributeQueries &&
        (map
          ? 'SNAPSHOT_ATTRIBUTE_RECOVERY_NOT_QUALIFIED'
          : 'MOD_ATTRIBUTE_RECOVERY_NOT_QUALIFIED'),
    ].filter(Boolean),
    candidate: packed.candidate,
    benchmark,
    attributes,
    ...packed,
  });
  progress('Finalizing recovery evidence', 98);
} catch (error) {
  if (error.declarationDelta)
    await save(path.join(row.job, 'DECLARATION_DIFF.json'), error.declarationDelta);
  process.exitCode = 1;
  result.error = String(error.stack ?? error);
  if (!result.packedCandidate && draft) {
    try {
      assert.equal(await hash(row.archive), row.archiveSha256);
      await fs.writeFile(path.join(row.job, 'Triggers'), draft.xml, { flag: 'wx' });
      const directory = path.join(row.job, 'DRAFT');
      await fs.mkdir(directory);
      const packed = await writePackageCandidate(
        { ...row, name: 'DRAFT-' + row.name },
        directory,
        new Map(),
        draft.entries,
      );
      assert.equal(packed.sha256, row.archiveSha256);
      result.packedCandidate = packed.candidate;
      result.draftTriggerSource = 'original-authored';
    } catch (draftError) {
      result.draftPackingError = String(draftError.message ?? draftError);
    }
  }
  console.error(result.error);
} finally {
  context.clear();
  result.finished = new Date().toISOString();
  await save(path.join(row.job, 'RESULT.json'), result);
  console.log(
    JSON.stringify({
      status: result.status,
      error: result.error?.split('\n')[0],
      variants: result.variants.map((variant) => ({ status: variant.status })),
    }),
  );
}
