import { primaryLocalizedTable } from '../src/libraries/gui/primary-localized-table.mjs';
/** Library/package boundaries: no map wrapper, no unrelated GUI or payload loss. */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { modLibraryUnits } from '../src/cli/mod-library-units.mjs';
import { buildFullGalaxyGui, readFullGalaxyGui } from '../src/cli/full-galaxy-gui.mjs';
import {
  embeddedFolderStrings,
  groupEmbeddedGalaxyFolders,
} from '../src/cli/embedded-galaxy-folders.mjs';
import {
  mergeLibrary,
  mergeStringTable,
  stringsForLibrary,
  assertNoNewRawGui,
} from '../src/cli/mod-document.mjs';
import { writePackageCandidate } from '../src/cli/package-candidate.mjs';
import { encodeFreshMpq } from '../src/vendor/@modkit/blizzard-mpq/src/mpq/fresh-writer.js';
const german = { locale: 'deDE', triggerStrings: 'Sparse table' };
const english = { locale: 'enUS', triggerStrings: 'Original compiler names' };
assert.equal(primaryLocalizedTable([german, english]), english);
assert.equal(primaryLocalizedTable([english, german]), english);
assert.equal(primaryLocalizedTable([german]), german);
assert.equal(primaryLocalizedTable([german, english], 'deDE'), german);
assert.deepEqual(primaryLocalizedTable([]), {});
assert.equal(german.triggerStrings, 'Sparse table');
const a =
  '<Library Id="A"><Root/><Element Type="Category" Id="folder"><Identifier>Keep</Identifier></Element></Library>';
const b = '<Library Id="B"><Root/></Library>';
const source = '<?xml version="1.0"?><TriggerData><!--keep-->' + a + b + '</TriggerData>';
const changed =
  '<TriggerData><Library Id="B"><Root/><Element Type="FunctionDef" Id="new"/></Library></TriggerData>';
const merged = mergeLibrary(source, changed, 'B');
assert(merged.includes(a));
assert(merged.includes('<!--keep-->'));
assert(merged.includes('Id="new"'));
assert.equal(mergeLibrary(source, source, 'A'), source);
assert(mergeLibrary('', changed, 'B').includes('Id="new"'));
assert.equal(mergeStringTable('\uFEFFx=one\r\ny=two\r\n', 'x=one'), '\uFEFFx=one\r\ny=two\r\n');
assert(mergeStringTable('x=one\ny=two\n', 'x=changed\nz=new').includes('y=two'));
assert.equal(
  stringsForLibrary(
    '\uFEFFFunctionDef/Name/lib_ABCD1234_0110=Local\r\n' +
      'Library/Name/ABCD1234=New Library\r\nLibABCD1234/Category/Name/0001=Actions\r\n' +
      'FunctionDef/Name/lib_AAAA0000_0110=Prior\r\nUI/GameTitle=Existing',
    'ABCD1234',
  ),
  'FunctionDef/Name/lib_ABCD1234_0110=Local\nLibrary/Name/ABCD1234=New Library\n' +
    'LibABCD1234/Category/Name/0001=Actions',
);
assertNoNewRawGui(source, merged);
assert.throws(
  () =>
    assertNoNewRawGui(
      source,
      '<TriggerData><Library Id="B"><Element Type="FunctionDef" Id="new"><FlagNative/></Element></Library></TriggerData>',
    ),
  /forbidden/,
);
assert.deepEqual(
  modLibraryUnits(['Base.SC2Data/LibAB12.galaxy', 'Base.SC2Data/LibAB12_h.galaxy', 'Other.galaxy']),
  [
    {
      libraryId: 'AB12',
      body: 'Base.SC2Data/LibAB12.galaxy',
      header: 'Base.SC2Data/LibAB12_h.galaxy',
    },
  ],
);
assert.equal(modLibraryUnits(['LibA.galaxy']).length, 0);
const folderFixture = `
<TriggerData><Library Id="ABCD1234">
  <Root><Item Type="Category" Library="ABCD1234" Id="00000001"/><Item Type="Preset" Library="ABCD1234" Id="00000004"/><Item Type="Category" Library="ABCD1234" Id="00000006"/></Root>
  <Element Type="Category" Id="00000001"><Identifier>Functions</Identifier><Item Type="FunctionDef" Library="ABCD1234" Id="00000002"/><Item Type="FunctionDef" Library="ABCD1234" Id="00000003"/><Item Type="Label" Library="ABCD1234" Id="00000005"/></Element>
  <Element Type="FunctionDef" Id="00000002"><Identifier>First</Identifier></Element>
  <Element Type="FunctionDef" Id="00000003"><Identifier>Second</Identifier></Element>
  <Element Type="Preset" Id="00000004"><Identifier>GeneratedPreset</Identifier></Element>
  <Element Type="Label" Id="00000005"><Identifier>ServiceLabel</Identifier></Element>
  <Element Type="Category" Id="00000006"><Identifier>EmptyFolder</Identifier></Element>
</Library></TriggerData>`;
const grouped = groupEmbeddedGalaxyFolders(
  folderFixture,
  'LibABCD1234/Category/Name/00000001=Functions\nFunctionDef/Name/lib_ABCD1234_00000002=First\n',
  'ABCD1234',
  [
    { kind: 'function', name: 'First', file: 'Scripts/Alpha.galaxy' },
    { kind: 'function', name: 'gf_Second', file: 'Scripts/Sub/Beta.galaxy' },
  ],
);
assert.deepEqual(
  grouped.folders.filter(({ kind }) => kind === 'file').map(({ source }) => source),
  ['Scripts/Alpha.galaxy', 'Scripts/Sub/Beta.galaxy'],
);
assert.match(
  grouped.triggerData,
  /<Element Type="FunctionDef" Id="00000002"><Identifier>First<\/Identifier><\/Element>/u,
);
assert(!grouped.triggerStrings.includes('LibABCD1234/Category'));
const folderNames = embeddedFolderStrings('ABCD1234', grouped.folders, 'ruRU');
assert.match(folderNames, /^Category\/Name\/lib_ABCD1234_[0-9A-F]+=Функции$/mu);
assert.match(folderNames, /^Category\/Name\/lib_ABCD1234_[0-9A-F]+=Beta\.galaxy$/mu);
assert.match(folderNames, /^Category\/Name\/lib_ABCD1234_[0-9A-F]+=Общие определения$/mu);
assert(!grouped.triggerData.includes('EmptyFolder'));
const sharedId = grouped.folders.find(({ kind }) => kind === 'shared').id;
const sharedMarkup = grouped.triggerData
  .split(`<Element Type="Category" Id="${sharedId}">`)[1]
  .split('</Element>')[0];
assert.match(sharedMarkup, /<Item Type="Label" Library="ABCD1234" Id="00000005"\/>/u);
assert.doesNotMatch(sharedMarkup, /<Item Type="Category"/u);
const galaxySources = [
  {
    fileName: 'Base.SC2Data/First.galaxy',
    bytes: Buffer.from(
      '\uFEFF// source\r\nstatic bool InitCounters(int n) {\n    return n < 2;\r\n}\n',
    ),
  },
  {
    fileName: 'Base.SC2Data/Second.galaxy',
    bytes: Buffer.from('include "First"\nstatic bool InitCounters(int n) { return n > 2; }\r\n'),
  },
];
const catalog = buildFullGalaxyGui(galaxySources, 'CA7A1001');
const reconstructed = readFullGalaxyGui(catalog.triggerData, catalog.manifest);
assert.deepEqual(
  reconstructed.map(({ fileName, bytes }) => ({ fileName, bytes })),
  galaxySources,
);
assert.deepEqual(
  reconstructed.map(({ functionCount }) => functionCount),
  [1, 1],
);
assert.equal([...catalog.triggerStrings.matchAll(/=InitCounters$/gm)].length, 2);
assert.throws(
  () => readFullGalaxyGui(catalog.triggerData.replace('<Disabled/>', ''), catalog.manifest),
  /enabled/,
);
if (process.platform === 'win32') {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'recovery-mod-pack-'));
  const entries = [
    { path: 'Triggers', bytes: Buffer.from(source) },
    { path: 'Base.SC2Data/LibB.galaxy', bytes: Buffer.from('void libB_InitLib() {}') },
    { path: 'Attributes', bytes: Buffer.from('<Attributes/>') },
    { path: 'Assets/raw.bin', bytes: Buffer.from([0, 255, 17]) },
  ];
  const original = path.join(directory, 'input.SC2Mod');
  await fs.writeFile(original, encodeFreshMpq(entries));
  const bytes = await fs.readFile(original);
  const output = path.join(directory, 'output');
  await fs.mkdir(output);
  const packed = await writePackageCandidate(
    {
      archive: original,
      name: 'output.SC2Mod',
      mpq: path.resolve(import.meta.dirname, '../.runtime/tools/mpqcli.exe'),
    },
    output,
    new Map([['Triggers', Buffer.from(merged)]]),
    entries.map((entry) => ({
      path: entry.path,
      sha256: createHash('sha256').update(entry.bytes).digest('hex'),
    })),
  );
  assert.equal(packed.preservedComponents, 3);
  assert.deepEqual(await fs.readFile(original), bytes);
}
console.log(
  'Mod boundaries passed: library pairs, scoped XML, localized keys, wrapper refusal, preserved attributes/runtime/assets and original archive.',
);
