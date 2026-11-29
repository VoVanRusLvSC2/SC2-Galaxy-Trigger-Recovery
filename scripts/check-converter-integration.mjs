import { primaryLocalizedTable } from '../src/libraries/gui/primary-localized-table.mjs';
/** End-to-end API checks against real NativeLib and the unchanged external oracle.
 * Required game data stays outside the repository; no Editor is involved. */
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import {
  convertGalaxyToTriggers,
  convertTriggersToGalaxy,
  createTriggerConversionContext,
} from '../src/conversion/index.mjs';
import { xmlTree } from '../src/sdk/array-values/modules/triggers/shared/trigger-document/lossless-xml.js';
import { openPinnedUserOracle } from '../src/verification/pinned-user-oracle.mjs';
import { recoverEmbeddedModGui } from '../src/cli/embedded-mod-gui.mjs';
import { indexEmbeddedGalaxy } from '../src/cli/embedded-galaxy-index.mjs';
import { concreteGalaxyDeclarations } from '../src/cli/embedded-native-bindings.mjs';
import {
  decimalHexLiterals,
  normalizeConstantsAndElseIf,
  resolveConstantIntegerInitializer,
  resolveGlobalArrayExtents,
} from '../src/verification/constant-and-branch-round-trip.mjs';
import {
  expandForLoopControlFlow,
  rejoinConstantCountedLoops,
} from '../src/verification/counted-loop-round-trip.mjs';
import { rejoinLeadingLocalInitializers } from '../src/verification/local-initializer-round-trip.mjs';
import { projectTypedConditions } from '../src/verification/typed-condition-projection.mjs';
import { normalizePrintableSourceStrings } from '../src/passes/printable-source-strings.shared-ast.mjs';

const escapedLiteral = String.raw`"\101"`;
const wideSyntax = { children: new Array(150000).fill(null) };
wideSyntax.children[0] = { kind: 3, text: escapedLiteral, pos: 0, end: escapedLiteral.length };
const wideLiteral = normalizePrintableSourceStrings(escapedLiteral, (source) =>
  source === escapedLiteral ? wideSyntax : {},
);
assert.equal(wideLiteral.text, '"A"');
assert.equal(wideLiteral.proof.literalEdits, 1);

const option = (name, fallback) => {
  const at = process.argv.indexOf(name);
  const value = at < 0 ? fallback : process.argv[at + 1];
  assert(typeof value === 'string' && value && !value.startsWith('--'), `${name} is required`);
  return value;
};
const nativeRoot = option('--native-root', process.env.SC2_TRIGGER_NATIVE_ROOT);
const benchmarkRoot = option('--benchmark-root', process.env.SC2_TRIGGER_BENCHMARK_ROOT);
const sha = (x) => createHash('sha256').update(x).digest('hex');
const nativeFiles = new Map(
  await Promise.all(
    ['NativeLib.TriggerLib', 'natives.galaxy', 'NativeLib_h.galaxy', 'NativeLib.galaxy'].map(
      async (name) => [name, await readFile(path.join(nativeRoot, name), 'utf8')],
    ),
  ),
);
const conversionContext = createTriggerConversionContext({
  maxDependencyCacheEntries: 0,
  maxDependencyCacheSourceBytes: 0,
});
const common = {
  dependencyLibraries: [
    {
      sourcePath: 'TriggerLibs/NativeLib.TriggerLib',
      triggerData: nativeFiles.get('NativeLib.TriggerLib'),
      triggerStrings: '',
    },
  ],
  galaxyDeclarations: [...nativeFiles]
    .filter(([name]) => name.endsWith('.galaxy'))
    .map(([name, text]) => ({ fileName: 'TriggerLibs/' + name, text })),
  strictSymbols: true,
  guiRecoveryMode: 'preserve-source',
  conversionContext,
};
const oracle = await openPinnedUserOracle({ root: benchmarkRoot });
const installedNatives = common.galaxyDeclarations.filter(({ fileName }) =>
  fileName.endsWith('/natives.galaxy'),
);
const unknownTrigger = indexEmbeddedGalaxy(
  [
    {
      fileName: 'Base.SC2Data/Unbound.galaxy',
      text: 'trigger RegisterUnknown(string callback) { return TriggerCreate(callback); }',
    },
  ],
  installedNatives,
  [],
  [],
  [],
);
assert(unknownTrigger.unboundTriggerOwners.has(unknownTrigger.symbols[0].id));
const dormant = indexEmbeddedGalaxy(
  [
    {
      fileName: 'Base.SC2Data/Root.galaxy',
      text:
        '// include "Reservoir"\n// include "Conflict"\n' +
        'int Factor() {\n// include "InsideBody"\nreturn 4; }',
    },
    { fileName: 'Base.SC2Data/Reservoir.galaxy', text: 'int ReadFactor() { return Factor(); }' },
    { fileName: 'Base.SC2Data/Conflict.galaxy', text: 'int Factor() { return 77; }' },
    { fileName: 'Base.SC2Data/InsideBody.galaxy', text: 'int Unlisted() { return Factor(); }' },
  ],
  installedNatives,
  [],
  [['Base.SC2Data/Root.galaxy']],
  [],
);
assert.deepEqual(dormant.inactiveIncludeContexts, [
  { owner: 'Base.SC2Data/Root.galaxy', file: 'Base.SC2Data/Reservoir.galaxy', contextCount: 1 },
]);
const inactiveCall = dormant.symbols.find(({ name }) => name === 'ReadFactor').references[0];
assert.equal(inactiveCall.binding, 'resolved');
assert.equal(dormant.symbols[inactiveCall.targets[0]].file, 0);
const unlistedCall = dormant.symbols.find(({ name }) => name === 'Unlisted').references[0];
assert.notEqual(unlistedCall.binding, 'resolved');
const detachedSources = [
  { fileName: 'Base.SC2Data/Live.galaxy', text: 'int Live() { return Stored(0); }' },
  {
    fileName: 'Base.SC2Data/Unused.galaxy',
    text: 'int Detached() { return Stored(0); } int WrongArity() { return Stored(); }',
  },
  {
    fileName: 'Base.SC2Data/Values.galaxy',
    text: 'int Stored(int n); int Stored(int n) { return n; }',
  },
];
const detached = indexEmbeddedGalaxy(
  detachedSources,
  installedNatives,
  [],
  [['Base.SC2Data/Live.galaxy']],
  [],
);
const detachedReference = (name) =>
  detached.symbols.find((symbol) => symbol.name === name).references[0];
assert.equal(detachedReference('Detached').binding, 'resolved');
assert.equal(detachedReference('Detached').detachedBinding, true);
assert.equal(detachedReference('Live').binding, 'package');
assert.equal(detachedReference('WrongArity').binding, 'package');
const hexExample = 'int Mask() { return -0x00000004; } // 0x09';
assert.equal(decimalHexLiterals(hexExample)?.text, 'int Mask() { return -4; } // 0x09');
assert(oracle.compare(hexExample, decimalHexLiterals(hexExample).text).exact);
assert.equal(decimalHexLiterals('int Unsupported() { return 0xffffffff; }'), undefined);
assert.equal(decimalHexLiterals('string Text() { return "0x0010"; }'), undefined);
const integerBindings = new Map([
  ['loops', '16'],
  ['frames', '12'],
]);
const division = 'const int delay = loops * 4 / frames;';
const divisionOptions = { allowIntegerDivision: true };
assert.equal(resolveConstantIntegerInitializer(division, integerBindings), undefined);
assert.equal(
  resolveConstantIntegerInitializer(division, integerBindings, divisionOptions).text,
  'const int delay = 5;',
);
assert.equal(
  resolveConstantIntegerInitializer(
    division.replace('loops * 4', '-(loops * 4)'),
    integerBindings,
    divisionOptions,
  ).value,
  '-5',
);
assert.equal(
  resolveConstantIntegerInitializer(
    division,
    new Map(integerBindings).set('frames', '0'),
    divisionOptions,
  ),
  undefined,
);
assert.equal(
  resolveConstantIntegerInitializer(
    'const int delay = (-2147483647 - 1) / -1;',
    new Map(),
    divisionOptions,
  ),
  undefined,
);
assert.deepEqual(resolveGlobalArrayExtents('string[frames][2] names;', integerBindings), {
  text: 'string[12][2] names;',
  extents: [{ name: 'frames', length: '12' }],
});
assert.equal(
  resolveGlobalArrayExtents('string[frames] names;', new Map([['frames', '0']])),
  undefined,
);
assert.equal(
  projectTypedConditions(
    'bool Untouched(bool flag, unit scout) { if (!scout) { return flag; } return true; }',
  ),
  undefined,
);
const defaultStringTest =
  'int ChooseDefault() { string option; if (false) { option = "x"; } ' +
  'if (!option) { return 1; } return 2; }';
assert.equal(projectTypedConditions(defaultStringTest), undefined);
const verifiedDefault = projectTypedConditions(defaultStringTest, undefined, {
  verifiedDefaultStrings: true,
});
assert.equal(verifiedDefault.conditions[0].negatedDefault, 'false');
assert.match(verifiedDefault.text, /if\s*\(false\)\s*\{ return 1;/u);
assert.match(
  projectTypedConditions('bool HasIndex(int index) { if (index) { return true; } return false; }')
    .text,
  /index\s*!=\s*0/u,
);
const orderTest = 'bool HasOrder(order queued) { if (queued) { return true; } return false; }';
assert.equal(projectTypedConditions(orderTest), undefined);
assert.match(
  projectTypedConditions(orderTest, undefined, { verifiedOrderTruthiness: true }).text,
  /queued\s*!=\s*null/u,
);
const inclusive = expandForLoopControlFlow(
  'void Inclusive() { int i; for (i = 0; i <= 14; i += 1) { if (i == 2) { continue; } } }',
);
assert.deepEqual(inclusive.continues, [1]);
assert(
  oracle.compare(
    inclusive.text,
    'void Inclusive() { int i; i = 0; while (i < 15) { if (i == 2) { i += 1; continue; } i += 1; } }',
  ).exact,
);
assert.equal(
  projectTypedConditions(defaultStringTest.replace('if (false)', 'if (true)'), undefined, {
    verifiedDefaultStrings: true,
  }),
  undefined,
);
const branchProof = normalizeConstantsAndElseIf(
  'int Select(int n) { if (n == 0) { return 0; } else if (n == one) { return 1; }; // branch note\n return n; }',
  new Map([['one', '1']]),
);
assert.equal(branchProof.elseIfBlocks, 1);
assert.equal(branchProof.emptyStatements, 1);
assert.deepEqual(branchProof.constants, ['one']);
assert(
  oracle.compare(
    'int Select(int n) { if (n == 0) { return 0; } else { if (n == 1) { return 1; } } return n; }',
    branchProof.text,
  ).exact,
);
const gameDeclarations = [
  { fileName: 'Base.SC2Data/TriggerLibs/GameData/Game.galaxy', text: 'const int c_known = 7;' },
  { fileName: 'Base.SC2Data/TriggerLibs/GameData/Other.galaxy', text: 'const int c_other = 1;' },
];
const combinedDeclarations = {
  fileName: 'base.sc2data/triggerlibs/gamedata/*.galaxy',
  text: gameDeclarations.map(({ text }) => text).join('\n'),
};
assert.deepEqual(
  concreteGalaxyDeclarations([combinedDeclarations, ...gameDeclarations]),
  gameDeclarations,
);
assert.deepEqual(concreteGalaxyDeclarations([combinedDeclarations, gameDeclarations[0]]), [
  combinedDeclarations,
  gameDeclarations[0],
]);
const embedded = await recoverEmbeddedModGui({
  sources: [
    {
      fileName: 'Base.SC2Data/Owned.galaxy',
      text:
        'string Editable(int n) { return IntToString(n); }\n' +
        'int runtimeGlobal = 7; int UsesGlobal() { return runtimeGlobal; } static int Ambiguous() { return 1; }',
    },
    {
      fileName: 'Base.SC2Data/Other.galaxy',
      text:
        'include "Owned"\nint Caller() { return UsesGlobal(); } static int Ambiguous() { return 2; } int UsesLocal() { return Ambiguous(); }\n' +
        'include "TriggerLibs/ai"\nunit EmptyUnit() { return c_nullUnit; }\n' +
        'point EmptyPoint() { return c_nullPoint; }\n' +
        'bool MissingHome(unit who) { return AIGetHomePosition(who) == c_nullPoint; }\n' +
        'bool EmptyCommand(abilcmd command) { return command == c_nullCmd; }\n' +
        'int CastWithoutMarker(unit who, order action) { return AICast(who, action, c_noMarker, false); }\n' +
        'bool Forecast(int player) { return AIAnyAllyNeedsDefending(player, c_nullWave); }\n' +
        'bool DelayExpired(int elapsed) { return elapsed > c_earlyTime; }\n' +
        'void BuildStock(int player) { StockHelper(player); }\n' +
        'int ReadAIState(int player) { return AIGetUserInt(player, 0); }\n' +
        'bool AllyNeedsHelp(int player, wave w) { return AIAnyAllyNeedsDefending(player, w); }\n' +
        'int NoGuiBinding() { return UndefinedAI(); }\n' +
        'int UsesUnavailableThroughCaller() { return NoGuiBinding(); }',
    },
    {
      fileName: 'Base.SC2Data/FirstFleet.galaxy',
      text:
        'struct Ship { int score; string[3] cargo; }; Ship current; int FirstScore() { return current.score; }\n' +
        'void ResetCargo() { int i; for (i = 0; i < 3; i += 1) { current.cargo[i] = ""; } }\n' +
        'int CountCargo(int limit) { int i; int j; int count = 0; ' +
        'for (i = 0; i < limit; i += 1) { if (i == 2) { continue; } j = 0; ' +
        'while (j < i) { j += 1; if (j == 1) { continue; } count += j; } } return count; }\n' +
        'Ship[2] fleet; void AppendCargo(int ship, int slot, string suffix) { fleet[ship].cargo[slot] += suffix + "!"; }',
    },
    {
      fileName: 'Base.SC2Data/SecondFleet.galaxy',
      text: 'struct Ship { int score; }; Ship current; int SecondScore() { return current.score; }',
    },
    {
      fileName: 'Base.SC2Data/TacticalRoot.galaxy',
      text:
        'include "Computer"\n' +
        '// include "Reserve"\nconst int parentSetting = 17;\n' +
        'native aifilter AIFilter(int player); native unitgroup AIGetFilterGroup(aifilter filter, unitgroup group);',
    },
    {
      fileName: 'Base.SC2Data/Reserve.galaxy',
      text: 'int ReadReserveSetting() { return parentSetting; }',
    },
    {
      fileName: 'Base.SC2Data/Computer.galaxy',
      text: 'unitgroup SelectGroup(int player, unitgroup candidates) { aifilter filter = AIFilter(player); return AIGetFilterGroup(filter, candidates); }',
    },
    {
      fileName: 'Base.SC2Data/Detached.galaxy',
      text:
        'unitgroup DetachedGroup(int player, unitgroup candidates) { return AIGetFilterGroup(AIFilter(player), candidates); }\n' +
        'unit DetachedUnit() { return c_nullUnit; }\n' +
        'fixed DetachedCatalog(string entry) { return libNtve_gf_CatalogFieldValueGetAsReal(0, entry, "Field", 0); }',
    },
    {
      fileName: 'Base.SC2Data/Catalog.galaxy',
      text:
        'include "TriggerLibs/NativeLib"\n' +
        'fixed ReadCatalog(string entry) { return libNtve_gf_CatalogFieldValueGetAsReal(0, entry, "Field", 0); }\n' +
        'const int menuMask = 0x00004000; int ReadMask() { return menuMask; }\n' +
        'const int multiMask = 0x1 | 0x4 | 0x8000; int ReadMultiMask() { return multiMask; }\n' +
        'unit ReadFirstUnit(unitgroup group) { unit first = UnitGroupUnit(group, 1); return first; }\n' +
        'bool HasScout(unit scout) { if (scout) { return true; } return false; }\n' +
        'bool HasCallSign(string callSign) { if (callSign) { return true; } return false; }\n' +
        'string ReadCallSign(int player) { return IntToString(player); }\n' +
        'bool HasResolvedCallSign(int player) { if (ReadCallSign(player)) { return true; } return false; }\n' +
        'bool HasMagnitude(fixed amount) { if (amount) { return true; } return false; }\n' +
        'int ReadHex() { return -0x00000008; }\n' +
        'string WithLineBreak() { return "first\\nsecond"; }\n' +
        'int CountWords(string target) { int count = 0; string word; ' +
        'do { count += 1; word = StringWord(target, count); } while (word); return count - 1; }\n' +
        'unitfilter Alive = UnitFilter(0, 0, (1 << c_targetFilterMissile), (1 << (c_targetFilterDead - 32)) | (1 << (c_targetFilterHidden - 32)));\n' +
        'unitfilter ReadAlive() { return Alive; }',
    },
    {
      fileName: 'Base.SC2Data/RuntimeTrigger.galaxy',
      text:
        'bool debugHook = false;\n' +
        'bool DebugCallback(bool testConds, bool runActions) { if (!runActions) { return true; } return debugHook; }\n' +
        'void RegisterDebug() { trigger localTrigger; if (!debugHook) { localTrigger = TriggerCreate("DebugCallback"); TriggerAddEventChatMessage(localTrigger, 1, "waves", false); debugHook = true; } }',
    },
    {
      fileName: 'Base.SC2Data/UnusedDebug.galaxy',
      text: 'bool DebugCallback(bool testConds, bool runActions) { return false; }',
    },
    {
      fileName: 'Base.SC2Data/DetachedRoot.galaxy',
      text: 'include "SourceSibling"\ninclude "SourceCallee"\n',
    },
    {
      fileName: 'Base.SC2Data/SourceSibling.galaxy',
      text: 'int ReadSibling() { return SiblingValue(); }',
    },
    {
      fileName: 'Base.SC2Data/SourceCallee.galaxy',
      text: 'int SiblingValue() { return 17; }',
    },
    {
      fileName: 'Base.SC2Data/Dispatch.galaxy',
      text:
        'const bool g_enabled = false;\n' +
        'bool IsEnabled(bool flag) { if (flag) { return true; } return false; }\n' +
        'bool[4] enabledForPlayer; bool IsPlayerEnabled(int player) { if (enabledForPlayer[player]) { return true; } return false; }\n' +
        'bool TryCount(int player) { int count = AIGetUserInt(player, 0); if (g_enabled) { return count > 0; } return false; }\n' +
        'int Signature(int x, int y);\n' +
        'int PickValue(int x, int y, funcref<Signature> selected) { return selected(x, y); }\n' +
        'int FirstValue(int x, int y) { return x + y; }\n' +
        'int SecondValue(int x, int y) { return x - y; }\n' +
        'int PickFirst(int x) { return PickValue(x, 3, FirstValue); }\n' +
        'int PickSecond(int x) { return PickValue(x, 3, SecondValue); }\n' +
        'int ReadOpeningMenu(int player) { int selection = PlayerBeaconBuildMenuCurrentGet(player, c_buildMenuOpening); return selection; }\n' +
        'int PickUnknown(int x, funcref<Signature> callback) { return PickValue(x, 3, callback); }',
    },
  ],
  externalSources: [
    ...common.galaxyDeclarations.filter(({ fileName }) => fileName.includes('/NativeLib')),
    {
      fileName: 'Base.SC2Data/TriggerLibs/GameData/Game.galaxy',
      text:
        'const int c_targetFilterMissile = 21; const int c_targetFilterDead = 34;' +
        'const int c_targetFilterHidden = 36;',
    },
    {
      fileName: 'Base.SC2Data/TriggerLibs/ai.galaxy',
      text:
        'const int c_targetCount = 7;\n' +
        'const unit c_nullUnit = null;\n' +
        'const point c_nullPoint = null; native point AIGetHomePosition(unit who);\n' +
        'const abilcmd c_nullCmd = null; const wave c_nullWave = null;\n' +
        'const marker c_noMarker = null;\n' +
        'native int AICast(unit who, order action, marker mark, bool retreat);\n' +
        'const int c_earlyTime = 60 * 12;\n' +
        'native void AISetStock(int player, int count, string aliasType);\n' +
        'int StockAmount() { return c_targetCount; }\n' +
        'void StockHelper(int player) { AISetStock(player, StockAmount(), "Marine"); }\n' +
        'native int AIGetUserInt(int player, int index);\n' +
        'native bool AIAnyAllyNeedsDefending(int player, wave w);',
    },
  ],
  declarations: installedNatives,
  dependencyLibraries: common.dependencyLibraries,
  libraryId: 'E0010001',
  oracle,
  localization: { locale: 'enUS', triggerStrings: '' },
  includeEvidence: [
    { from: 'Base.SC2Data/Other.galaxy', include: 'Owned', path: 'Base.SC2Data/Owned.galaxy' },
    {
      from: 'Base.SC2Data/Other.galaxy',
      include: 'TriggerLibs/ai',
      path: 'Base.SC2Data/TriggerLibs/ai.galaxy',
    },
    {
      from: 'Base.SC2Data/TacticalRoot.galaxy',
      include: 'Computer',
      path: 'Base.SC2Data/Computer.galaxy',
    },
    {
      from: 'Base.SC2Data/Catalog.galaxy',
      include: 'TriggerLibs/NativeLib',
      path: 'TriggerLibs/NativeLib.galaxy',
    },
    {
      from: 'TriggerLibs/NativeLib.galaxy',
      include: 'TriggerLibs/NativeLib_h',
      path: 'TriggerLibs/NativeLib_h.galaxy',
    },
  ],
  runtimeRoots: [['Base.SC2Data/TacticalRoot.galaxy']],
});
assert.equal(embedded.report.status, 'VERIFIED_FUNCTION_PREVIEW');
const boundConstants = await recoverEmbeddedModGui({
  sources: [
    {
      fileName: 'Base.SC2Data/Flags.galaxy',
      text: 'const int c_first = 1; const int c_second = 2;',
    },
    {
      fileName: 'Base.SC2Data/Combined.galaxy',
      text:
        'include "Flags"\nconst int c_mask = c_first | c_second;\n' +
        'static bool initialized = false; int selected = 0;\n' +
        'int ReadMask() { if (initialized) { return c_first; } return c_mask | selected; }\n' +
        'static bool CastShield() { return true; }\n' +
        'string ShieldAbility() { if (CastShield()) { return "CastShield"; } return ""; }\n' +
        'region wholeMap = RegionEntireMap();\n' +
        'region ReadWholeMap() { return wholeMap; }',
    },
  ],
  includeEvidence: [
    { from: 'Base.SC2Data/Combined.galaxy', include: 'Flags', path: 'Base.SC2Data/Flags.galaxy' },
  ],
  declarations: installedNatives,
  dependencyLibraries: common.dependencyLibraries,
  libraryId: 'E0010002',
  oracle,
});
assert.deepEqual(
  boundConstants.report.recovered.map(({ name }) => name),
  ['ReadMask', 'CastShield', 'ShieldAbility', 'ReadWholeMap'],
);
assert.deepEqual(
  boundConstants.report.recoveredGlobals.map(({ name }) => name),
  ['c_first', 'c_second', 'c_mask', 'initialized', 'selected', 'wholeMap'],
);
assert.deepEqual(boundConstants.report.normalizedConstantInitializers, [
  {
    name: 'c_mask',
    file: 'Base.SC2Data/Combined.galaxy',
    source: 'c_first | c_second',
    value: '3',
  },
]);
assert(
  boundConstants.report.sourceScopedNames.some(({ sourceName }) => sourceName === 'initialized'),
);
assert(
  boundConstants.report.implicitGlobalDefaults.some(
    ({ name, literal }) => name === 'selected' && literal === '0',
  ),
);
assert.deepEqual(boundConstants.report.retainedPrivateFunctionNames, [
  { name: 'CastShield', file: 'Base.SC2Data/Combined.galaxy', line: 5 },
]);
assert.deepEqual(embedded.report.ambiguousNames, ['Ambiguous', 'Ship', 'current', 'DebugCallback']);
assert.deepEqual(
  embedded.report.recovered.map(({ name }) => name),
  [
    'Editable',
    'UsesGlobal',
    'Ambiguous',
    'Caller',
    'Ambiguous',
    'UsesLocal',
    'EmptyUnit',
    'EmptyPoint',
    'MissingHome',
    'EmptyCommand',
    'CastWithoutMarker',
    'Forecast',
    'DelayExpired',
    'BuildStock',
    'ReadAIState',
    'AllyNeedsHelp',
    'FirstScore',
    'ResetCargo',
    'CountCargo',
    'AppendCargo',
    'SecondScore',
    'ReadReserveSetting',
    'SelectGroup',
    'DetachedCatalog',
    'ReadCatalog',
    'ReadMask',
    'ReadMultiMask',
    'ReadFirstUnit',
    'HasScout',
    'HasCallSign',
    'ReadCallSign',
    'HasResolvedCallSign',
    'HasMagnitude',
    'ReadHex',
    'WithLineBreak',
    'CountWords',
    'ReadAlive',
    'DebugCallback',
    'RegisterDebug',
    'DebugCallback',
    'ReadSibling',
    'SiblingValue',
    'IsEnabled',
    'IsPlayerEnabled',
    'TryCount',
    'PickValue',
    'FirstValue',
    'SecondValue',
    'PickFirst',
    'PickSecond',
    'ReadOpeningMenu',
  ],
);
assert.deepEqual(
  embedded.report.recoveredGlobals.map(({ name }) => name),
  [
    'runtimeGlobal',
    'current',
    'fleet',
    'current',
    'parentSetting',
    'menuMask',
    'multiMask',
    'Alive',
    'debugHook',
    'g_enabled',
    'enabledForPlayer',
  ],
);
assert.deepEqual(embedded.report.inactiveIncludeContexts, [
  {
    owner: 'Base.SC2Data/TacticalRoot.galaxy',
    file: 'Base.SC2Data/Reserve.galaxy',
    contextCount: 1,
  },
]);
assert.deepEqual(
  embedded.report.implicitGlobalDefaults.map(({ name, literal }) => [name, literal]),
  [['debugHook', 'false']],
);
assert.deepEqual(
  embedded.report.recoveredTriggerRegistrations.map(({ owner, callback }) => [owner, callback]),
  [['RegisterDebug', 'DebugCallback']],
);
assert.deepEqual(
  embedded.report.decimalIntegerLiterals.map(({ name, literals }) => [name, literals]),
  [
    ['menuMask', 1],
    ['ReadHex', 1],
  ],
);
assert.deepEqual(
  embedded.report.typedConditionProjections.map(({ name, conditions }) => [
    name,
    conditions[0].type,
  ]),
  [
    ['HasScout', 'unit'],
    ['HasCallSign', 'string'],
    ['HasResolvedCallSign', 'string'],
    ['HasMagnitude', 'fixed'],
    ['CountWords', 'string'],
  ],
);
assert.deepEqual(
  embedded.report.recoveredStructures.map(({ name, file }) => [name, file]),
  [
    ['Ship', 'Base.SC2Data/FirstFleet.galaxy'],
    ['Ship', 'Base.SC2Data/SecondFleet.galaxy'],
  ],
);
const privateDefinitions = embedded.report.sourceScopedNames.filter(
  ({ sourceName }) => sourceName === 'Ambiguous',
);
assert.equal(privateDefinitions.length, 2);
assert.notEqual(privateDefinitions[0].guiIdentifier, privateDefinitions[1].guiIdentifier);
assert.equal(embedded.report.countedLoopRoundTrips[0].name, 'ResetCargo');
assert.deepEqual(embedded.report.forLoopRoundTrips, [
  { name: 'CountCargo', file: 'Base.SC2Data/FirstFleet.galaxy', continues: [1] },
]);
assert.deepEqual(embedded.report.concatAssignmentRoundTrips, [
  {
    name: 'AppendCargo',
    file: 'Base.SC2Data/FirstFleet.galaxy',
    assignments: 1,
  },
]);
assert.equal(embedded.report.countedLoopRoundTrips[0].loops[0].exclusiveUpperBound, 3);
assert.deepEqual(
  embedded.report.booleanConditionRoundTrips.map(({ name }) => name),
  ['DebugCallback', 'RegisterDebug', 'IsEnabled', 'IsPlayerEnabled', 'TryCount'],
);
assert(embedded.report.localInitializerRoundTrips.some(({ name }) => name === 'TryCount'));
assert(
  embedded.report.localInitializerRoundTrips.some(
    ({ name, locals }) => name === 'ReadFirstUnit' && locals.length === 1,
  ),
);
assert(
  embedded.report.constantAndBranchRoundTrips.some(
    ({ name, constants }) => name === 'ReadOpeningMenu' && constants.includes('c_buildMenuOpening'),
  ),
);
const [dispatcher] = embedded.report.functionReferenceDispatchers;
assert.equal(dispatcher.receiver, 'PickValue');
assert.deepEqual(
  dispatcher.callbacks.map(({ name, tag }) => [name, tag]),
  [
    ['FirstValue', 1],
    ['SecondValue', 2],
  ],
);
assert.equal(embedded.report.functionRefusals.FUNCTION_REFERENCE_SITE_UNPROVED, 1);
assert.doesNotMatch(embedded.output.triggerData, /PickUnknown|Type="CustomScript"/u);
assert.deepEqual(
  embedded.report.resolvedNullConstants.map(({ name, bindings }) => [name, bindings[0].constant]),
  [
    ['EmptyUnit', 'c_nullUnit'],
    ['EmptyPoint', 'c_nullPoint'],
    ['MissingHome', 'c_nullPoint'],
    ['EmptyCommand', 'c_nullCmd'],
    ['CastWithoutMarker', 'c_noMarker'],
    ['Forecast', 'c_nullWave'],
  ],
);
assert(embedded.report.localInitializerRoundTrips.some(({ name }) => name === 'SelectGroup'));
assert(
  !embedded.report.verifiedNativeDescriptions.some(({ api }) =>
    ['AIFilter', 'AIGetFilterGroup'].includes(api),
  ),
);
const embeddedDefinitions = [...elements(embedded.output.triggerData)]
  .filter(([key]) => key.startsWith('FunctionDef:'))
  .map(([, xml]) => xml);
for (const { guiIdentifier } of privateDefinitions)
  assert(
    embeddedDefinitions.some((xml) => xml.includes(`<Identifier>${guiIdentifier}</Identifier>`)),
  );
const workspaceSymbols = embedded.workspace.symbols;
assert.deepEqual(
  embedded.report.importedConstants.map(({ name }) => name),
  ['c_targetCount', 'c_earlyTime'],
);
assert.deepEqual(embedded.report.normalizedConstantInitializers, [
  {
    name: 'c_earlyTime',
    file: 'Base.SC2Data/TriggerLibs/ai.galaxy',
    source: '60 * 12',
    value: '720',
  },
  {
    name: 'multiMask',
    file: 'Base.SC2Data/Catalog.galaxy',
    source: '0x1 | 0x4 | 0x8000',
    value: '32773',
  },
]);
assert.deepEqual(embedded.report.importedFunctions.map(({ name }) => name).sort(), [
  'StockAmount',
  'StockHelper',
]);
assert.match(embedded.forwardGalaxy.script, /RecoveryDependency_StockHelper\(lp_player\)/u);
assert.match(embedded.forwardGalaxy.script, /RecoveryDependency_StockAmount\(\)/u);
assert.doesNotMatch(embedded.forwardGalaxy.script, /^void StockHelper\s*\(/mu);
assert(embedded.report.mostFrequentUnboundSymbols.some(([name]) => name === 'UndefinedAI'));
assert(embedded.report.verifiedNativeDescriptions.some(({ api }) => api === 'AIGetUserInt'));
assert(
  embedded.report.verifiedNativeDescriptions.some(
    ({ api, abi }) => api === 'AIAnyAllyNeedsDefending' && abi.parameters[1] === 'wave',
  ),
);
assert.deepEqual(embedded.report.dependencyBlockers, [
  {
    name: 'NoGuiBinding',
    file: 'Base.SC2Data/Other.galaxy',
    kind: 'function',
    affectedFunctions: 1,
    reason: 'UNBOUND_OR_UNSUPPORTED_SYMBOL',
    names: ['UndefinedAI'],
  },
]);
assert.equal(workspaceSymbols.filter(({ name }) => name === 'Ambiguous').length, 2);
for (const [from, to, file] of [
  ['Caller', 'UsesGlobal', 0],
  ['UsesLocal', 'Ambiguous', 1],
]) {
  const link = workspaceSymbols
    .find(({ name }) => name === from)
    .references.find(({ name }) => name === to);
  assert.equal(link.binding, 'resolved');
  assert.equal(workspaceSymbols[link.targets[0]].file, file);
}
const sibling = workspaceSymbols.find(({ name }) => name === 'ReadSibling');
const [siblingCall] = sibling.references;
assert.equal(siblingCall.binding, 'resolved');
assert.equal(workspaceSymbols[siblingCall.targets[0]].name, 'SiblingValue');
assert.match(
  embedded.output.triggerData,
  /<Identifier>RecoverySource_E0010001_Editable<\/Identifier>/u,
);
assert.match(embedded.forwardGalaxy.script, /return RecoverySource_E0010001_UsesGlobal\(\);/u);
const callbacks = embedded.report.sourceScopedNames.filter(
  ({ sourceName }) => sourceName === 'DebugCallback',
);
assert.equal(callbacks.length, 2);
const [registeredCallback] = callbacks.filter(({ file }) => /RuntimeTrigger/u.test(file));
assert(
  embedded.forwardGalaxy.script.includes(
    'TriggerCreate("' + registeredCallback.guiIdentifier + '")',
  ),
);
assert.equal(
  embedded.report.recoveredTriggerRegistrations[0].callbackFile,
  'Base.SC2Data/RuntimeTrigger.galaxy',
);
assert.match(embedded.output.triggerData, /<Identifier>runtimeGlobal<\/Identifier>/u);
assert.deepEqual(embedded.report.editorStringConstants, { values: 1, uses: 1 });
assert.match(embedded.output.triggerData, /<BaseType Value="string"\/>/u);
assert.match(embedded.forwardGalaxy.script, /return "first\\nsecond";/u);
assert.match(embedded.forwardGalaxy.header, /unitfilter libE0010001_gv_Alive = UnitFilter\(/u);
assert.match(embedded.output.triggerData, /Library="Ntve" Id="0DD50612"/u);
assert.match(embedded.output.triggerData, /Library="Ntve" Id="A8AB1B4D"/u);
assert.match(embedded.output.triggerData, /Library="Ntve" Id="4B9AE2C2"/u);
assert.match(embedded.output.triggerData, /Library="Ntve" Id="657B90A6"/u);
assert.match(embedded.output.triggerStrings, /FunctionDef\/Name\/lib_E0010001_\w+=BuildStock/u);
assert(
  embedded.report.inferredDetachedBindings.some(
    ({ name, bindings }) =>
      name === 'DetachedCatalog' &&
      bindings.some((binding) => binding.name === 'libNtve_gf_CatalogFieldValueGetAsReal'),
  ),
);
assert.doesNotMatch(
  embedded.output.triggerData,
  /<Identifier>Ambiguous<\/Identifier>|NoGuiBinding|DetachedGroup|DetachedUnit|c_nullUnit|ScriptCode|Type="CustomScript"/u,
);

const program = (output) => output.header + '\n' + output.script;
function assertEquivalent(expected, actual) {
  const result = oracle.compare(expected, actual);
  assert(result.syntaxValid && result.exact, JSON.stringify(result));
}
const generatedLoop =
  'void Example() { int i; const int auto12_ae = 2; const int auto12_ai = 1; ' +
  'i = 0; for (; ((auto12_ai >= 0 && i <= auto12_ae) || (auto12_ai < 0 && i >= auto12_ae)); i += auto12_ai) {} }';
assertEquivalent(
  'void Example() { int i; for (i = 0; i < 3; i += 1) {} }',
  rejoinConstantCountedLoops(generatedLoop).text,
);
assert.equal(
  rejoinConstantCountedLoops(generatedLoop.replace(') {}', ') { i = auto12_ae; }')),
  undefined,
);
assert.equal(
  rejoinConstantCountedLoops(generatedLoop.replace('auto12_ae = 2', 'auto12_ae = 2147483647')),
  undefined,
);
const initializer = rejoinLeadingLocalInitializers(
  'int Example() { int value; int other; value = 4; return value; }',
);
assert.deepEqual(initializer.inlined, ['value']);
assertEquivalent('int Example() { int value = 4; int other; return value; }', initializer.text);
const arrayInitializer = rejoinLeadingLocalInitializers(
  'int Example() { int value; string[10] orders; wavetarget target; int total; value = 4; total = value; return total; }',
  new Set([0, 3]),
);
assert.deepEqual(arrayInitializer.inlined, ['value', 'total']);
assertEquivalent(
  'int Example() { int value = 4; string[10] orders; wavetarget target; int total = value; return total; }',
  arrayInitializer.text,
);
assert.equal(
  rejoinLeadingLocalInitializers(
    'int Example() { int value; string[Count()] orders; value = 4; return value; }',
    new Set([0]),
  ),
  undefined,
);
assert.equal(
  rejoinLeadingLocalInitializers(
    'int Example() { int value; int other; value = other; return value; }',
  ),
  undefined,
);
assert.equal(
  rejoinLeadingLocalInitializers('int Example() { int value; value = value + 1; return value; }'),
  undefined,
);
assert(
  !oracle.compare('int f() { return 1; }', 'int f() { return 2; }').exact,
  'Changed results must fail the oracle',
);
assert(
  !oracle.compare(
    'void InitGlobals() {} void InitMap() { InitGlobals(); }',
    'void InitGlobals() {} void InitMap() {}',
  ).exact,
  'Lost initialization must fail the oracle',
);

// A small authored GUI example, not a corpus map or a synthesized API wrapper.
// The fixture deliberately uses real standard Return/Arithmetic definitions.
function authoredXml(kind) {
  const owner = kind === 'map' ? 'Map' : 'TEST';
  const open = kind === 'map' ? '<Standard Id="Map"/>' : '<Library Id="TEST">';
  return `<TriggerData>${open}<Root><Item Type="Category" Library="${owner}" Id="C"/></Root>
<Element Type="Category" Id="C"><Identifier>Author folder</Identifier><RecoveryNote Keep="yes"/><Item Type="FunctionDef" Library="${owner}" Id="F"/></Element>
<Element Type="FunctionDef" Id="F"><Identifier>Increment</Identifier><FlagCall/><ReturnType><Type Value="int"/></ReturnType><Parameter Type="ParamDef" Library="${owner}" Id="X"/><FunctionCall Type="FunctionCall" Library="${owner}" Id="RETURN"/></Element>
<Element Type="ParamDef" Id="X"><Identifier>value</Identifier><ParameterType><Type Value="int"/></ParameterType></Element>
<Element Type="FunctionCall" Id="RETURN"><FunctionDef Type="FunctionDef" Library="Ntve" Id="00000097"/><Parameter Type="Param" Library="${owner}" Id="EXPR"/></Element>
<Element Type="Param" Id="EXPR"><ParameterDef Type="ParamDef" Library="Ntve" Id="00000488"/><FunctionCall Type="FunctionCall" Library="${owner}" Id="ADD"/></Element>
<Element Type="FunctionCall" Id="ADD"><FunctionDef Type="FunctionDef" Library="Ntve" Id="00000128"/><Parameter Type="Param" Library="${owner}" Id="LEFT"/><Parameter Type="Param" Library="${owner}" Id="OP"/><Parameter Type="Param" Library="${owner}" Id="RIGHT"/></Element>
<Element Type="Param" Id="LEFT"><ParameterDef Type="ParamDef" Library="Ntve" Id="00000205"/><Parameter Type="ParamDef" Library="${owner}" Id="X"/></Element>
<Element Type="Param" Id="OP"><ParameterDef Type="ParamDef" Library="Ntve" Id="00000206"/><Preset Type="PresetValue" Library="Ntve" Id="00000085"/></Element>
<Element Type="Param" Id="RIGHT"><ParameterDef Type="ParamDef" Library="Ntve" Id="00000207"/><ValueType Type="int"/><Value>1</Value></Element>
${kind === 'map' ? '' : '</Library>'}</TriggerData>`;
}
function elements(xml) {
  const out = new Map();
  const visit = (node) => {
    if (node.tag === 'Element')
      out.set(node.attributes.Type + ':' + node.attributes.Id, xml.slice(node.start, node.end));
    node.children.forEach(visit);
  };
  visit(xmlTree(xml));
  return out;
}
function noWrappers(xml) {
  assert(
    !/<(?:FlagNative|ScriptCode|CustomScript)\b/u.test(xml),
    'New native or raw GUI wrappers are forbidden',
  );
}
const results = [];
try {
  for (const kind of ['map', 'library']) {
    const xml = authoredXml(kind),
      libraryId = kind === 'map' ? 'Map' : 'TEST';
    const input = { ...common, libraryId, documentKind: kind };
    const baseline = await convertTriggersToGalaxy(xml, input);
    for (const mode of kind === 'map'
      ? ['fresh', 'unchanged', 'added', 'changed', 'empty-envelope']
      : ['fresh']) {
      let script = baseline.output.script;
      if (mode === 'added') script += '\nint gf_Decrement(int lp_value) { return lp_value - 1; }\n';
      if (mode === 'changed') {
        assert(script.includes('(lp_value + 1)'));
        script = script.replace('(lp_value + 1)', '(lp_value + 3)');
      }
      const started = performance.now();
      const recovered = await convertGalaxyToTriggers({
        ...input,
        script,
        header: baseline.output.header,
        ...(mode === 'fresh'
          ? {}
          : { existingTriggerData: mode === 'empty-envelope' ? '<TriggerData/>' : xml }),
      });
      const elapsedMs = performance.now() - started;
      noWrappers(recovered.output.triggerData);
      if (mode === 'unchanged') {
        assert.equal(recovered.incremental.mode, 'UNCHANGED');
        assert.equal(recovered.output.triggerData, xml);
      }
      if (['added', 'changed'].includes(mode)) {
        assert.equal(recovered.incremental.mode, 'INCREMENTAL');
        assert.equal(recovered.incremental.changes.length, 1);
        const before = elements(xml),
          after = elements(recovered.output.triggerData);
        if (mode === 'added')
          for (const [key, bytes] of before)
            if (key !== 'Category:C')
              assert.equal(after.get(key), bytes, 'Unchanged authored element was rebuilt: ' + key);
        assert(after.get('Category:C').includes('<RecoveryNote Keep="yes"/>'));
        assert(after.get('Category:C').includes('<Identifier>Author folder</Identifier>'));
        assert(after.has('FunctionDef:F'));
      }
      if (mode === 'empty-envelope') assert.equal(recovered.incremental.mode, 'FULL_REBUILD');
      if (recovered.fidelity?.verification) {
        assert.equal(recovered.fidelity.verification.sourceGalaxyValidation.status, 'passed');
        assert.equal(recovered.fidelity.verification.galaxyValidation.status, 'passed');
      }
      const actual = await convertTriggersToGalaxy(recovered.output.triggerData, {
        ...input,
        ...recovered.output.generationOptions,
        triggerStrings: recovered.output.triggerStrings ?? '',
      });
      assertEquivalent(baseline.output.header + '\n' + script, program(actual.output));
      results.push({
        kind,
        mode,
        elapsedMs: Math.round(elapsedMs),
        changes: recovered.incremental?.changes,
      });
      console.log(JSON.stringify(results.at(-1)));
    }
  }
  // Compiler-created threaded storage belongs to GUI functions, even when their
  // only name is in TriggerStrings. An alphabetically earlier sparse locale must
  // not make that function and its argument storage disappear during completion.
  const threadedXml = `<TriggerData><Library Id="AB123456"><Root><Item Type="FunctionDef" Library="AB123456" Id="F"/></Root>
<Element Type="FunctionDef" Id="F"><FlagAction/><FlagCreateThread/><FlagNoScriptPrefix/><Parameter Type="ParamDef" Library="AB123456" Id="A"/><Parameter Type="ParamDef" Library="AB123456" Id="B"/></Element>
<Element Type="ParamDef" Id="A"><Identifier>duration</Identifier><ParameterType><Type Value="fixed"/></ParameterType></Element>
<Element Type="ParamDef" Id="B"><Identifier>count</Identifier><ParameterType><Type Value="int"/></ParameterType></Element></Library></TriggerData>`;
  const locales = [
    { locale: 'deDE', triggerStrings: '', gameStrings: '' },
    {
      locale: 'enUS',
      triggerStrings: 'FunctionDef/Name/lib_AB123456_F=Delay Dispatch\n',
      gameStrings: '',
    },
  ];
  const threadedInput = {
    ...common,
    ...primaryLocalizedTable(locales),
    localizedStrings: locales,
    libraryId: 'AB123456',
    documentKind: 'library',
  };
  const threaded = await convertTriggersToGalaxy(threadedXml, threadedInput);
  assert.equal((threaded.output.script.match(/^(?:trigger|fixed|int) auto_/gm) ?? []).length, 3);
  const completeInput = {
    ...threadedInput,
    existingTriggerData: threadedXml,
    script: threaded.output.script,
    header: threaded.output.header,
  };
  await assert.rejects(
    convertGalaxyToTriggers({ ...completeInput, ...locales[0] }),
    /Changes to globals\/includes\/structures/,
    'The sparse locale must reproduce the missing threaded declarations failure',
  );
  const completed = await convertGalaxyToTriggers(completeInput);
  assert.equal(completed.incremental.mode, 'UNCHANGED');
  assert.equal(completed.output.triggerData, threadedXml);
  noWrappers(completed.output.triggerData);
  const emitted = await convertTriggersToGalaxy(completed.output.triggerData, threadedInput);
  assertEquivalent(program(threaded.output), program(emitted.output));
  await assert.rejects(
    convertGalaxyToTriggers({
      ...completeInput,
      script: threaded.output.script + '\nint newGlobal = 4;\n',
    }),
    /Changes to globals\/includes\/structures/,
  );
  results.push({ kind: 'library', mode: 'threaded-localized-unchanged', changes: [] });
  console.log(JSON.stringify(results.at(-1)));
  // GUI Constant marks a structure field as read-only in the editor. It does
  // not remove its per-instance runtime default, including a native call.
  const constantMemberXml = `<TriggerData><Library Id="AB123456"><Root><Item Type="Variable" Library="AB123456" Id="D"/></Root>
<Element Type="Structure" Id="A"><Identifier>State</Identifier><Variable Type="Variable" Library="AB123456" Id="B"/><Variable Type="Variable" Library="AB123456" Id="F"/></Element>
<Element Type="Variable" Id="F"><Identifier>disabledPlayers</Identifier><Disabled/><VariableType><Type Value="playergroup"/></VariableType><Value Type="Param" Library="AB123456" Id="C"/></Element>
<Element Type="Variable" Id="B"><Identifier>players</Identifier><VariableType><Type Value="playergroup"/><Constant/></VariableType><Value Type="Param" Library="AB123456" Id="C"/></Element>
<Element Type="Param" Id="C"><FunctionCall Type="FunctionCall" Library="AB123456" Id="E"/></Element>
<Element Type="FunctionCall" Id="E"><FunctionDef Type="FunctionDef" Library="Ntve" Id="00000056"/></Element>
<Element Type="Variable" Id="D"><Identifier>state</Identifier><VariableType><Type Value="struct"/><TypeElement Type="Structure" Library="AB123456" Id="A"/></VariableType></Element></Library></TriggerData>`;
  const constantInput = { ...common, libraryId: 'AB123456', documentKind: 'library' };
  const initialized = await convertTriggersToGalaxy(constantMemberXml, constantInput);
  assert.equal((initialized.output.script.match(/PlayerGroupEmpty\(\)/g) ?? []).length, 1);
  assert(!initialized.output.header.includes('lv_disabledPlayers'));
  assert(!initialized.output.script.includes('lv_disabledPlayers'));
  assert(
    initialized.output.script.includes('libAB123456_gv_state.lv_players = PlayerGroupEmpty();'),
  );
  const retained = await convertGalaxyToTriggers({
    ...constantInput,
    existingTriggerData: constantMemberXml,
    script: initialized.output.script,
    header: initialized.output.header,
  });
  assert.equal(retained.incremental.mode, 'UNCHANGED');
  assert.equal(retained.output.triggerData, constantMemberXml);
  noWrappers(retained.output.triggerData);
  const constantForward = await convertTriggersToGalaxy(retained.output.triggerData, constantInput);
  assertEquivalent(program(initialized.output), program(constantForward.output));
  results.push({ kind: 'library', mode: 'constant-structure-runtime-default', changes: [] });
  console.log(JSON.stringify(results.at(-1)));
  // Editor emits its bool default for an empty condition list. Empty OR is
  // therefore true here; replacing it with mathematical OR identity is unsafe.
  const emptyOrXml = `<TriggerData><Library Id="AB123456"><Root><Item Type="FunctionDef" Library="AB123456" Id="A"/></Root>
<Element Type="FunctionDef" Id="A"><Identifier>EmptyCondition</Identifier><FlagAction/><FunctionCall Type="FunctionCall" Library="AB123456" Id="B"/></Element>
<Element Type="FunctionCall" Id="B"><FunctionDef Type="FunctionDef" Library="Ntve" Id="00000137"/><FunctionCall Type="FunctionCall" Library="AB123456" Id="C"/><FunctionCall Type="FunctionCall" Library="AB123456" Id="D"/></Element>
<Element Type="FunctionCall" Id="C"><FunctionDef Type="FunctionDef" Library="Ntve" Id="00000133"/><SubFunctionType Type="SubFuncType" Library="Ntve" Id="00000003"/></Element>
<Element Type="FunctionCall" Id="D"><FunctionDef Type="FunctionDef" Library="Ntve" Id="00000139"/><SubFunctionType Type="SubFuncType" Library="Ntve" Id="00000004"/></Element></Library></TriggerData>`;
  const emptyOr = await convertTriggersToGalaxy(emptyOrXml, constantInput);
  assert(emptyOr.output.script.includes('if ((true))'));
  const emptyOrRecovered = await convertGalaxyToTriggers({
    ...constantInput,
    existingTriggerData: emptyOrXml,
    script: emptyOr.output.script,
    header: emptyOr.output.header,
  });
  assert.equal(emptyOrRecovered.incremental.mode, 'UNCHANGED');
  assert.equal(emptyOrRecovered.output.triggerData, emptyOrXml);
  noWrappers(emptyOrRecovered.output.triggerData);
  const emptyOrForward = await convertTriggersToGalaxy(
    emptyOrRecovered.output.triggerData,
    constantInput,
  );
  assertEquivalent(program(emptyOr.output), program(emptyOrForward.output));
  assert(
    !oracle.compare(
      program(emptyOr.output),
      program(emptyOr.output).replace('if ((true))', 'if ((false))'),
    ).exact,
  );
  results.push({ kind: 'library', mode: 'empty-or-editor-default', changes: [] });
  console.log(JSON.stringify(results.at(-1)));
  await oracle.verify();
} finally {
  conversionContext.clear();
}
console.log(
  JSON.stringify({
    passed: results.length,
    oracleAssets: oracle.assets,
    oracleManifest: oracle.manifestSha256,
    nativeData: Object.fromEntries([...nativeFiles].map(([name, text]) => [name, sha(text)])),
    editorVerified: false,
  }),
);
