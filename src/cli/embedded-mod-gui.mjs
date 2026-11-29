import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  convertGalaxyToTriggers,
  convertTriggersToGalaxy,
  createTriggerConversionContext,
} from '../conversion/index.mjs';
import { parseGalaxySource } from '../conversion/runtime-event-public-alias/galaxy-to-trigger.standard-getter.mjs';
import { parseTriggerXmlSync } from '../conversion/implicit-gui-localization/sax-reader.mjs';
import { SyntaxKind as K } from '../sdk/core/modules/galaxy/language-core/types.js';
import { forEachChild } from '../sdk/core/modules/galaxy/language-core/utils.js';
import { withImplicitGlobalDefaultBindings } from '../conversion/exact-function-signatures/implicit-global-defaults.edge-counts.mjs';
import { lowerRedundantGlobalIntegerZeros } from '../conversion/exact-function-signatures/redundant-global-integer-zero.mjs';
import { withBoundConcatProofs } from '../conversion/bound-static-primary-storage/bound-source-access.concat.mjs';
import { assertNoNewRawGui, mergeStringTable } from './mod-document.mjs';
import { liftEditorStringConstants } from './editor-string-constants.mjs';
import { embeddedFolderStrings, groupEmbeddedGalaxyFolders } from './embedded-galaxy-folders.mjs';
import { indexEmbeddedGalaxy } from './embedded-galaxy-index.mjs';
import {
  functionReferenceDispatcher,
  planEmbeddedFunctionReferences,
} from './embedded-function-references.mjs';
import {
  concreteGalaxyDeclarations,
  embeddedNativeBindings,
  externalHelperReferences,
  verifiedEmbeddedEngineNatives,
} from './embedded-native-bindings.mjs';
import {
  expandForLoopControlFlow,
  rejoinConstantCountedLoops,
} from '../verification/counted-loop-round-trip.mjs';
import {
  booleanArrayRank,
  simplifyBooleanConditions,
} from '../verification/boolean-condition-round-trip.mjs';
import {
  decimalHexLiterals,
  resolveConstantIntegerInitializer,
  resolveGlobalArrayExtents,
  immutableIntegerLiteral,
  normalizeConstantsAndElseIf,
  withoutImplicitGlobalDefault,
} from '../verification/constant-and-branch-round-trip.mjs';
import { rejoinLeadingLocalInitializers } from '../verification/local-initializer-round-trip.mjs';
import { projectTypedConditions } from '../verification/typed-condition-projection.mjs';

function closeCandidates(candidates, blockers) {
  const available = new Set(candidates.map((symbol) => symbol.id));
  const dependents = new Map();
  const excluded = new Set();
  for (const symbol of candidates) {
    for (const dependency of symbol.requires) {
      if (!available.has(dependency) && !excluded.has(symbol.id)) {
        excluded.add(symbol.id);
        blockers?.set(symbol.id, dependency);
      }
      if (!dependents.has(dependency)) dependents.set(dependency, []);
      dependents.get(dependency).push(symbol.id);
    }
  }
  for (const id of excluded) {
    for (const dependent of dependents.get(id) ?? []) {
      if (excluded.has(dependent)) continue;
      excluded.add(dependent);
      if (blockers) blockers.set(dependent, blockers.get(id));
    }
  }
  for (const id of excluded) available.delete(id);
  return candidates.filter((symbol) => available.has(symbol.id));
}

const representableKinds = new Set(['function', 'global', 'structure']);

function scopedSource(
  symbol,
  source,
  index,
  nullConstants,
  referenceEdits,
  projectedNames = index.projectedNames,
  keepPrivateName = false,
) {
  const positions = index.sourceSpans.get(symbol.id);
  const edits = [];
  function add([start, end], name) {
    edits.push({ start: start - symbol.start, end: end - symbol.start, name });
  }
  for (const { start, end, text } of referenceEdits) add([start, end], text);
  const alias = projectedNames.get(symbol.id);
  if (alias) add(positions.name, alias);
  if (alias || keepPrivateName) {
    // The GUI library uses a single namespace. A private function can keep
    // its name when neither the package nor the loaded dependencies redefine it.
    for (const span of positions.visibility ?? []) add(span, '');
  }
  for (const { span, target, callback } of index.callbackArguments.get(symbol.id) ?? []) {
    const identifier = projectedNames.get(target);
    if (identifier && index.renamableCallbacks.has(callback)) add(span, JSON.stringify(identifier));
  }
  for (const [i, reference] of symbol.references.entries()) {
    const { spans } = positions.references[i];
    if (nullConstants.has(reference.name)) {
      for (const span of spans) add(span, 'null');
      continue;
    }
    if (reference.binding !== 'resolved') continue;
    const target = projectedNames.get(reference.targets[0]);
    if (target)
      for (const span of spans)
        if (!referenceEdits.some(({ start, end }) => start <= span[0] && end >= span[1]))
          add(span, target);
  }
  let text = source.slice(symbol.start, symbol.end);
  for (const edit of edits.sort((a, b) => b.start - a.start || b.end - a.end))
    text = text.slice(0, edit.start) + edit.name + text.slice(edit.end);
  return text;
}

function conversionCandidates(index, sources, bindings, functionReferences, libraryId) {
  const blocked = new Map();
  const imports = new Map();
  const natives = new Set();
  const dependencyAliases = new Set();
  const projectedNames = new Map(index.projectedNames);
  const projectedIdentifiers = new Set(projectedNames.values());
  // A detached library runs next to the Editor's stock dependencies. Layers
  // shadowed by the source package may be absent from the preparation data.
  for (const [name, group] of index.byName) {
    if (group.length !== 1 || (index.literalNames.has(name) && !index.renamableCallbacks.has(name)))
      continue;
    const [symbol] = group;
    const needsPrivateStorage = symbol.kind === 'global' && symbol.private;
    if ((symbol.kind !== 'function' && !needsPrivateStorage) || projectedNames.has(symbol.id))
      continue;
    let alias = `RecoverySource_${libraryId}_${name}`;
    while (index.hasName(alias) || projectedIdentifiers.has(alias)) alias += '_';
    projectedNames.set(symbol.id, alias);
    projectedIdentifiers.add(alias);
  }
  const refuse = (symbol, reason, names = []) => {
    if (symbol.kind === 'function') blocked.set(symbol.id, { reason, names });
    return [];
  };
  function resolveExternal(name, use) {
    const binding = bindings.get(name);
    if (!binding) return;
    if (binding.kind === 'native' && use === 'call') {
      natives.add(name);
      return true;
    }
    const helper = binding.kind === 'helper' && use === 'call';
    if (!helper && !(binding.kind === 'constant' && use === 'symbol')) return;
    if (imports.has(name)) return imports.get(name).id;
    let identifier = name;
    if (helper) {
      if (index.literalNames.has(name)) return;
      const prefix = 'RecoveryDependency_' + name;
      identifier = prefix;
      let sequence = 0;
      while (index.hasName(identifier) || dependencyAliases.has(identifier))
        identifier = prefix + '_' + ++sequence;
      dependencyAliases.add(identifier);
    }
    const imported = {
      id: -1 - imports.size,
      name: identifier,
      sourceName: name,
      kind: helper ? 'function' : 'global',
      file: binding.fileName,
      text: binding.text,
      normalizedInitializer: binding.initializer,
      sourceBooleanRank: binding.type === K.BoolKeyword ? 0 : undefined,
      functionNode: helper ? binding.node : undefined,
      requires: [],
      externalDeclaration: true,
      available: true,
      usesDescription: false,
      usesExpandedBinding: binding.expandedBinding,
    };
    imports.set(name, imported);
    if (helper) {
      const edits = [
        { start: binding.node.name.pos, end: binding.node.name.end, text: identifier },
      ];
      for (const reference of externalHelperReferences(binding)) {
        const dependency = bindings.get(reference.name);
        if (dependency?.initializer && dependency.fileName !== binding.fileName) {
          imported.available = false;
          continue;
        }
        if (dependency?.kind === 'native' && !dependency.stock) imported.usesDescription = true;
        if (dependency?.expandedBinding) imported.usesExpandedBinding = true;
        const resolved = resolveExternal(reference.name, reference.kind);
        if (resolved === undefined) imported.available = false;
        if (typeof resolved === 'number') {
          imported.requires.push(resolved);
          const target = imports.get(reference.name);
          if (target.name !== reference.name)
            for (const [start, end] of reference.spans)
              edits.push({ start, end, text: target.name });
        }
      }
      for (const { start, end, text } of edits.sort((a, b) => b.start - a.start))
        imported.text =
          imported.text.slice(0, start - binding.node.pos) +
          text +
          imported.text.slice(end - binding.node.pos);
    }
    return imported.id;
  }
  const candidates = index.symbols.flatMap((symbol) => {
    if (!representableKinds.has(symbol.kind)) return [];
    if (!index.files[symbol.file].valid) return refuse(symbol, 'SOURCE_SYNTAX');
    if (functionReferences.refused.has(symbol.id))
      return refuse(symbol, 'FUNCTION_REFERENCE_SITE_UNPROVED');
    if (index.unboundTriggerOwners.has(symbol.id))
      return refuse(symbol, 'TRIGGER_CALLBACK_UNBOUND');
    if (index.byName.get(symbol.name)?.length !== 1 && !index.projectedNames.has(symbol.id))
      return refuse(symbol, 'DUPLICATE_SOURCE_NAME');
    const unsupported = [],
      requires = (index.triggerCallbacks.get(symbol.id) ?? []).map(({ target }) => target);
    const nullConstants = new Map();
    const engineNatives = [];
    const dependencyEdits = [];
    const detachedBindings = [];
    const unitFilterGlobal =
      index.unitFilterGlobals.has(symbol.id) &&
      symbol.references.every(
        ({ binding, name }) =>
          binding === 'native' && (name === 'UnitFilter' || index.nativeIntegers.has(name)),
      );
    let usesGuiDependency = false;
    let addedBinding = false;
    let usesDescription = false;
    let usesEmbeddedBinding = false;
    const receiver = functionReferences.receivers.get(symbol.id);
    const callSites = functionReferences.callers.get(symbol.id) ?? [];
    let usesExpandedBinding = receiver !== undefined || callSites.length > 0;
    for (const [position, reference] of symbol.references.entries()) {
      const { binding, kind, name, external, targets } = reference;
      if (
        receiver?.prototype === name &&
        index.sourceSpans
          .get(symbol.id)
          .references[
            position
          ].spans.every(([start, end]) => receiver.edits[0].start <= start && receiver.edits[0].end >= end)
      )
        continue;
      if (
        symbol.kind === 'global' &&
        kind === 'call' &&
        !(
          binding === 'native' &&
          ((name === 'UnitFilter' && unitFilterGlobal) ||
            (name === 'RegionEntireMap' && index.wholeMapRegionGlobals.has(symbol.id)))
        )
      ) {
        unsupported.push(name);
        continue;
      }
      if (binding === 'resolved') {
        requires.push(targets[0]);
        if (reference.detachedBinding) {
          detachedBindings.push({ name, file: index.files[index.symbols[targets[0]].file].path });
          usesExpandedBinding = true;
        }
        continue;
      }
      if (binding === 'native') continue;
      const qualified = bindings.get(name);
      if (
        kind === 'call' &&
        qualified?.kind === 'gui-function' &&
        binding === 'ambiguous' &&
        external?.length === 2 &&
        external.includes(qualified.fileName) &&
        external.includes(qualified.header)
      ) {
        const included =
          index.isIncludedFrom(symbol.file, qualified.fileName) &&
          index.isIncludedFrom(symbol.file, qualified.header);
        if (included || index.canInferDetachedBindings(symbol.file)) {
          if (!included) detachedBindings.push({ name, file: qualified.fileName });
          usesGuiDependency = true;
          usesExpandedBinding = true;
          continue;
        }
      }
      if (
        (binding === 'embedded-native' && qualified?.embedded && !qualified.implicit) ||
        (binding === 'unresolved' && kind === 'call' && qualified?.implicit)
      ) {
        resolveExternal(name, kind);
        usesEmbeddedBinding = true;
        if (qualified.engine) {
          usesDescription = true;
          engineNatives.push(name);
        }
        continue;
      }
      if (
        binding !== 'external' ||
        !qualified ||
        external?.length !== 1 ||
        external[0] !== qualified.fileName
      ) {
        unsupported.push(name);
        continue;
      }
      if (qualified.kind === 'null-constant' && kind === 'symbol') {
        const { expectedTypes } = index.sourceSpans.get(symbol.id).references[position];
        // Only an explicitly typed value position can supply the original
        // handle type. For a call, require the observed native declaration.
        if (
          index.isIncludedFrom(symbol.file, qualified.fileName) &&
          expectedTypes.every((expected) => {
            if (expected === qualified.type) return true;
            if (typeof expected !== 'object') return false;
            const sourceCall = symbol.references.find(
              (ref) =>
                ref.kind === 'call' && ref.name === expected.callee && ref.binding === 'resolved',
            );
            if (sourceCall) {
              const declaration = index.functionNodes.get(sourceCall.targets[0]);
              const parameter = declaration?.parameters[expected.argument];
              return (
                declaration?.body &&
                declaration.parameters.length === expected.arity &&
                (expected.argument === undefined
                  ? declaration.type.kind === qualified.type
                  : !parameter?.isReference && parameter?.type.kind === qualified.type)
              );
            }
            const native = bindings.get(expected.callee);
            const expectedKind =
              expected.argument === undefined
                ? native?.returnKind
                : native?.parameterKinds?.[expected.argument];
            return (
              native?.kind === 'native' &&
              native.parameterKinds?.length === expected.arity &&
              expectedKind === qualified.type &&
              index.isIncludedFrom(symbol.file, native.fileName)
            );
          })
        ) {
          nullConstants.set(name, {
            constant: name,
            declarationFile: qualified.fileName,
            uses: expectedTypes.length,
          });
          usesExpandedBinding = true;
          continue;
        }
      }
      if (qualified.initializer && !index.isIncludedFrom(symbol.file, qualified.fileName)) {
        unsupported.push(name);
        continue;
      }
      const resolved = resolveExternal(name, kind);
      if (resolved === undefined) {
        unsupported.push(name);
        continue;
      }
      addedBinding = true;
      if (qualified.expandedBinding) usesExpandedBinding = true;
      if (qualified.kind === 'native' && !qualified.stock) usesDescription = true;
      if (typeof resolved === 'number') {
        requires.push(resolved);
        const target = imports.get(name);
        if (target.name !== name)
          for (const [start, end] of index.sourceSpans.get(symbol.id).references[position].spans)
            dependencyEdits.push({ start, end, text: target.name });
      }
    }
    if (unsupported.length) return refuse(symbol, 'UNBOUND_OR_UNSUPPORTED_SYMBOL', unsupported);
    const source = sources[symbol.file].text;
    const ordinaryEdits = [...(receiver?.edits ?? []), ...callSites.map(({ edit }) => edit)];
    const scoped = scopedSource(symbol, source, index, nullConstants, ordinaryEdits);
    const keepPrivateName =
      !projectedNames.has(symbol.id) && index.canKeepPrivateFunctionName(symbol);
    const text = scopedSource(
      symbol,
      source,
      index,
      nullConstants,
      [...ordinaryEdits, ...dependencyEdits],
      projectedNames,
      keepPrivateName,
    );
    return [
      {
        ...symbol,
        sourceName: symbol.name,
        name: projectedNames.get(symbol.id) ?? symbol.name,
        file: index.files[symbol.file].path,
        text,
        usesProjection:
          symbol.kind === 'structure' ||
          (symbol.kind === 'global' && projectedNames.has(symbol.id)) ||
          keepPrivateName ||
          scoped !== source.slice(symbol.start, symbol.end),
        requires,
        addedBinding,
        usesDescription,
        usesEmbeddedBinding,
        usesExpandedBinding,
        usesGuiDependency,
        engineNatives,
        detachedBindings,
        nullConstants: [...nullConstants.values()],
      },
    ];
  });
  const blockers = new Map();
  const closed = closeCandidates(
    [...candidates, ...[...imports.values()].filter((symbol) => symbol.available)],
    blockers,
  );
  const available = new Set(closed.map((symbol) => symbol.id));
  const impact = new Map();
  for (const symbol of candidates) {
    if (available.has(symbol.id)) continue;
    refuse(symbol, 'DEPENDENCY_NOT_REPRESENTABLE');
    if (symbol.kind !== 'function') continue;
    const root = blockers.get(symbol.id);
    impact.set(root, (impact.get(root) ?? 0) + 1);
  }
  const importedById = new Map([...imports.values()].map((symbol) => [symbol.id, symbol]));
  const dependencyBlockers = [...impact]
    .sort((a, b) => b[1] - a[1] || a[0] - b[0])
    .slice(0, 30)
    .map(([id, affectedFunctions]) => {
      const target = id >= 0 ? index.symbols[id] : importedById.get(id);
      return {
        name: target.name,
        file: id >= 0 ? index.files[target.file].path : target.file,
        kind: target.kind,
        affectedFunctions,
        ...blocked.get(id),
      };
    });
  const byId = new Map(closed.map((symbol) => [symbol.id, symbol]));
  const requiredImports = new Set(
    closed
      .filter((symbol) => !symbol.externalDeclaration)
      .flatMap((symbol) => symbol.requires.filter((id) => id < 0)),
  );
  for (const id of requiredImports)
    for (const dependency of byId.get(id).requires) requiredImports.add(dependency);
  return {
    candidates: closed.filter(
      (symbol) => !symbol.externalDeclaration || requiredImports.has(symbol.id),
    ),
    blocked,
    dependencyBlockers,
    natives: [...natives].map((name) => bindings.get(name)),
  };
}

function remapGeneratedNames(node, text, aliases, fields) {
  const edits = [];
  function visit(child, parent) {
    if (child.kind === K.Identifier) {
      const isField =
        (parent?.kind === K.PropertyAccessExpression || parent?.kind === K.PropertyDeclaration) &&
        parent.name === child;
      const name = (isField ? fields : aliases).get(child.name);
      if (name) edits.push({ start: child.pos, end: child.end, name });
    }
    forEachChild(child, (next) => visit(next, child));
  }
  visit(node);
  let output = text.slice(node.pos, node.end);
  for (const edit of edits.sort((left, right) => right.start - left.start))
    output = output.slice(0, edit.start - node.pos) + edit.name + output.slice(edit.end - node.pos);
  return output;
}

// Diagnostic output is used only to isolate retries. Every surviving group
// still passes the regular converter, the raw-GUI gate and the same oracle.
function refusedFunctions(error, libraryId) {
  const issue = error.detachedGui ?? error.context;
  if (!error.detachedGui && issue?.conversionCode !== 'GUI_BINDING_INCOMPLETE') return new Set();
  const elements = Object.values(
    (error.detachedGui?.library ?? error.unverifiedGuiSnapshot)?.elements ?? {},
  );
  const nameOf = (item) => item.identifier ?? item.name;
  const records = [...(issue.raw ?? []), ...(issue.unresolved ?? [])];
  const refused = new Set(records.filter((item) => item.type === 'FunctionDef').map(nameOf));
  const key = (item) => item.type + ':' + item.id;
  const tainted = new Set(records.filter((item) => item.id && item.type).map(key));
  for (const item of issue.guiExpressionIssues ?? []) if (item.id) tainted.add('Param:' + item.id);
  const callers = new Map();
  for (const element of elements) {
    const owner = key(element);
    const visited = new WeakSet();
    function visit(value) {
      if (!value || typeof value !== 'object' || visited.has(value)) return;
      visited.add(value);
      if (value.type && value.id) {
        if (value.library && value.library !== libraryId) return;
        const target = key(value);
        if (!callers.has(target)) callers.set(target, new Set());
        callers.get(target).add(owner);
        return;
      }
      for (const [field, child] of Object.entries(value)) if (field !== 'parent') visit(child);
    }
    for (const [field, value] of Object.entries(element))
      if (!['parent', 'xmlSource', 'rawXml'].includes(field)) visit(value);
  }
  for (const target of tainted) for (const owner of callers.get(target) ?? []) tainted.add(owner);
  for (const element of elements)
    if (element.type === 'FunctionDef' && tainted.has(key(element))) refused.add(nameOf(element));
  return refused;
}

function assertDetachedGui(markup, libraryId, proof) {
  const exactProof =
    proof?.passed === true &&
    proof.reconstructedFromSource === true &&
    proof.converterReceiptsUsed === false &&
    proof.newCustomScript === 0 &&
    proof.newRuntimeFunctions === 0 &&
    proof.outputXmlSha256 === createHash('sha256').update(markup).digest('hex');
  const approved = new Set(
    exactProof
      ? proof.records.map(({ definition }) =>
          [definition.library, definition.type, definition.id].join(':'),
        )
      : [],
  );
  try {
    assertNoNewRawGui('', markup, approved);
  } catch (error) {
    // The serializer can expose a retained macro after the converter's own
    // diagnostics have completed. Use its real XML references to split the job.
    const library = parseTriggerXmlSync(markup, { retainSource: false }).get(libraryId);
    const raw = Object.values(library?.elements ?? {}).filter(
      (element) =>
        element.type === 'CustomScript' ||
        element.flags?.includes('Native') ||
        element.scriptCode !== undefined,
    );
    const rejected = raw.filter(
      (element) => !approved.has([libraryId, element.type, element.id].join(':')),
    );
    error.detachedGui = { library, raw: rejected.length ? rejected : raw };
    throw error;
  }
}

export async function recoverEmbeddedModGui({
  sources,
  declarations,
  dependencyLibraries,
  libraryId,
  oracle,
  includeEvidence = [],
  runtimeRoots = [],
  externalSources = [],
  installedRuntime,
  localization = {},
  onExhaustiveProgress,
  onWholeGroupProgress,
}) {
  const duplicateSymbols = new Set();
  externalSources = concreteGalaxyDeclarations(externalSources, duplicateSymbols);
  const index = indexEmbeddedGalaxy(
    sources,
    declarations,
    includeEvidence,
    runtimeRoots,
    externalSources,
  );
  const embeddedPrototypes = [];
  for (const [name, group] of index.nativePrototypes) {
    if (group.length !== 1) continue;
    const [{ file, start, end }] = group;
    const source = sources[file];
    embeddedPrototypes.push({
      name,
      fileName: source.fileName,
      text: source.text.slice(start, end),
    });
  }
  const bindings = embeddedNativeBindings(
    dependencyLibraries,
    externalSources,
    index.byName,
    embeddedPrototypes,
    duplicateSymbols,
  );
  let verifiedEngineProfile = false;
  if (installedRuntime) {
    const undeclaredCalls = new Set();
    for (const symbol of index.symbols) {
      for (const { name, binding, kind } of symbol.references) {
        if (
          binding === 'unresolved' &&
          kind === 'call' &&
          !bindings.has(name) &&
          !index.nativePrototypes.has(name) &&
          !index.otherPrototypes.has(name)
        )
          undeclaredCalls.add(name);
      }
    }
    const engine = await verifiedEmbeddedEngineNatives(
      installedRuntime.installation,
      installedRuntime.buildInfoSha256,
      embeddedPrototypes.filter(({ name }) => !bindings.has(name) && !index.byName.has(name)),
      undeclaredCalls,
      sources.some(
        ({ text }) =>
          /\border\b/u.test(text) ||
          /\bconst\s+int\s+[A-Za-z_]\w*\s*=[^;]*\//u.test(text) ||
          (/\bstring\s+[A-Za-z_]\w*\s*;/u.test(text) && /\bif\s*\(\s*!/u.test(text)),
      ),
    );
    verifiedEngineProfile = engine.verified;
    for (const binding of engine.bindings) bindings.set(binding.name, binding);
  }
  const functionReferences = planEmbeddedFunctionReferences(index, [
    ...externalSources,
    ...declarations,
  ]);
  const { candidates, blocked, dependencyBlockers, natives } = conversionCandidates(
    index,
    sources,
    bindings,
    functionReferences,
    libraryId,
  );
  const functions = index.symbols.filter((symbol) => symbol.kind === 'function');
  const globals = index.symbols.filter((symbol) => symbol.kind === 'global');
  const report = {
    status: oracle ? 'NO_VERIFIED_FUNCTIONS' : 'STRICT_BENCHMARK_NOT_ENABLED',
    libraryId,
    sources: sources.map((file) => file.fileName),
    functionCount: functions.length,
    globalCount: globals.length,
    ambiguousNames: [...index.byName]
      .filter(([, entries]) => entries.length > 1)
      .map(([name]) => name),
    invalidSources: index.files.filter((file) => !file.valid).map((file) => file.path),
    conversionCandidates: candidates.length,
    dependencyBlockers,
    roundTripDependencyBlockers: [],
    functionCandidates: candidates.filter(
      (symbol) => symbol.kind === 'function' && !symbol.externalDeclaration,
    ).length,
    qualifiedAdditionalNatives: natives.length,
    recovered: [],
    recoveredGlobals: [],
    recoveredStructures: [],
    sourceScopedNames: [],
    retainedPrivateFunctionNames: [],
    inferredDetachedBindings: [],
    importedConstants: [],
    normalizedConstantInitializers: [],
    normalizedArrayExtents: [],
    importedFunctions: [],
    verifiedNativeDescriptions: [],
    verifiedEngineNatives: [],
    sourceTriggerCreations: index.triggerCreations,
    inactiveIncludeContexts: index.inactiveIncludeContexts,
    recoveredTriggerRegistrations: [],
    localInitializerRoundTrips: [],
    countedLoopRoundTrips: [],
    forLoopRoundTrips: [],
    booleanConditionRoundTrips: [],
    constantAndBranchRoundTrips: [],
    decimalIntegerLiterals: [],
    implicitGlobalDefaults: [],
    typedConditionProjections: [],
    functionReferenceDispatchers: [],
    functionReferencePlans: [...functionReferences.receivers].map(([id, plan]) => ({
      receiver: index.symbols[id].name,
      file: index.files[index.symbols[id].file].path,
      dispatcher: plan.name,
      callSites: [...functionReferences.callers.values()]
        .flat()
        .filter(({ receiver }) => receiver === id).length,
    })),
    resolvedNullConstants: [],
    embeddedInMod: false,
    editorVerified: false,
  };
  const workspace = { files: index.files, symbols: index.symbols };
  const roundTripFailures = new Map();
  const roundTripCauses = new Map();
  const note = (symbol, reason) => {
    if (symbol.kind === 'function' && !blocked.has(symbol.id))
      blocked.set(symbol.id, { reason, names: [] });
  };
  function reportFailures() {
    const counts = {},
      symbols = new Map();
    const impact = new Map();
    for (const source of functions) {
      if (source.recovered) continue;
      const { reason, names } = blocked.get(source.id) ?? {
        reason: 'BATCH_NOT_VERIFIED',
        names: [],
      };
      counts[reason] = (counts[reason] ?? 0) + 1;
      for (const name of names) symbols.set(name, (symbols.get(name) ?? 0) + 1);
      const cause = roundTripCauses.get(source.id);
      if (cause !== undefined && !workspace.symbols[cause]?.recovered)
        impact.set(cause, (impact.get(cause) ?? 0) + 1);
    }
    report.functionRefusals = counts;
    report.mostFrequentUnboundSymbols = [...symbols].sort((a, b) => b[1] - a[1]).slice(0, 50);
    report.roundTripDependencyBlockers = [...impact]
      .sort((left, right) => right[1] - left[1])
      .slice(0, 50)
      .map(([id, affectedFunctions]) => ({ ...roundTripFailures.get(id), affectedFunctions }));
  }
  reportFailures();
  if (!oracle || !candidates.length) return { report, workspace };

  const conversionContext = createTriggerConversionContext();
  const signatures = new Map();
  const declaredFiles = new Set(declarations.map((file) => file.fileName.toLowerCase()));
  for (const native of natives) {
    if (declaredFiles.has(native.fileName.toLowerCase())) continue;
    if (!signatures.has(native.fileName)) signatures.set(native.fileName, []);
    signatures.get(native.fileName).push(native.text);
  }
  const options = {
    libraryId,
    documentKind: 'library',
    guiRecoveryMode: 'full-gui',
    dependencyLibraries,
    galaxyDeclarations: [
      ...declarations,
      ...[...index.gameFilterDeclarations].flatMap(([fileName, parts]) =>
        declaredFiles.has(fileName.toLowerCase()) ? [] : [{ fileName, text: parts.join('\n') }],
      ),
      ...[...signatures].map(([fileName, parts]) => ({ fileName, text: parts.join('\n') })),
    ],
    strictSymbols: true,
    conversionContext,
  };
  const guiDeclarationFiles = new Set(
    [...bindings.values()]
      .filter(({ kind }) => kind === 'gui-function')
      .flatMap(({ fileName, header }) => [fileName, header]),
  );
  const guiDeclarations = externalSources.filter(
    ({ fileName }) =>
      guiDeclarationFiles.has(fileName) && !declaredFiles.has(fileName.toLowerCase()),
  );
  const conditionSources = new Map();
  const decimalSources = new Map();
  const definitions = new Map(candidates.map((symbol) => [symbol.id, symbol]));
  const constantSources = new Map();
  const arraySources = new Map();
  const integerValues = new Map();
  const globalDependencies = new Map();
  const remainingGlobals = new Map();
  const orderedGlobals = [];
  for (const symbol of candidates) {
    if (symbol.kind !== 'global') continue;
    const dependencies = new Set(
      symbol.requires.filter((id) => definitions.get(id)?.kind === 'global'),
    );
    remainingGlobals.set(symbol.id, dependencies.size);
    if (!dependencies.size) orderedGlobals.push(symbol);
    for (const id of dependencies) {
      if (!globalDependencies.has(id)) globalDependencies.set(id, []);
      globalDependencies.get(id).push(symbol);
    }
  }
  // Follow the already resolved declaration edges, including those crossing
  // files. A cycle never contributes a compile-time value.
  for (const { id, text, requires, references } of orderedGlobals) {
    const constants = new Map();
    for (const dependency of requires) {
      const value = integerValues.get(dependency);
      if (value !== undefined) constants.set(definitions.get(dependency).name, value);
    }
    for (const { kind, name, binding } of references ?? []) {
      if (kind === 'symbol' && binding === 'native' && index.nativeIntegers.has(name))
        constants.set(name, index.nativeIntegers.get(name));
    }
    const resolved = resolveConstantIntegerInitializer(text, constants, {
      allowIntegerDivision: verifiedEngineProfile,
    });
    if (resolved) {
      integerValues.set(id, resolved.value);
      if (resolved.text !== text) constantSources.set(id, resolved);
    } else {
      const extent = resolveGlobalArrayExtents(text, constants);
      if (extent) arraySources.set(id, extent);
    }
    for (const dependent of globalDependencies.get(id) ?? []) {
      const pending = remainingGlobals.get(dependent.id) - 1;
      remainingGlobals.set(dependent.id, pending);
      if (!pending) orderedGlobals.push(dependent);
    }
  }
  for (const { id, kind, text, requires } of candidates) {
    const boundReturns = new Map();
    if (kind === 'function') {
      for (const dependencyId of requires) {
        const dependency = definitions.get(dependencyId);
        const node = index.functionNodes.get(dependencyId) ?? dependency?.functionNode;
        if (node?.body) {
          boundReturns.set(dependency.name, {
            type: node.type.kind,
            arity: node.parameters.length,
          });
        }
      }
    }
    const conditions = projectTypedConditions(text, boundReturns, {
      verifiedDefaultStrings: verifiedEngineProfile,
      verifiedOrderTruthiness: verifiedEngineProfile,
    });
    if (conditions) conditionSources.set(id, conditions);
    if (constantSources.has(id)) continue;
    const decimal = decimalHexLiterals(arraySources.get(id)?.text ?? conditions?.text ?? text);
    if (decimal) decimalSources.set(id, decimal);
  }
  const exactRoundTrips = new Map();
  async function convert(input, forEditor = false, progress) {
    const byId = new Map(input.map((symbol) => [symbol.id, symbol]));
    const cases = new Map();
    for (const owner of input) {
      for (const call of functionReferences.callers.get(owner.id) ?? []) {
        if (!cases.has(call.receiver)) cases.set(call.receiver, new Map());
        cases.get(call.receiver).set(call.tag, call);
      }
    }
    const dispatchers = new Map();
    for (const [id, byTag] of cases) {
      const receiver = functionReferences.receivers.get(id);
      const arms = [...byTag.values()].sort((a, b) => a.tag - b.tag);
      const text = functionReferenceDispatcher(receiver, arms, (target) => byId.get(target).name);
      dispatchers.set(id, {
        id: index.symbols.length + id,
        kind: 'function',
        name: receiver.name,
        text,
        arms,
        requires: arms.map(({ target }) => target),
      });
    }
    const group = closeCandidates([
      ...input.flatMap((symbol) => {
        if (!functionReferences.receivers.has(symbol.id)) return [symbol];
        const dispatcher = dispatchers.get(symbol.id);
        return dispatcher ? [{ ...symbol, requires: [...symbol.requires, dispatcher.id] }] : [];
      }),
      ...dispatchers.values(),
    ]);
    if (!group.length) return { verified: [] };
    const linkedOptions = group.some(({ usesGuiDependency }) => usesGuiDependency)
      ? { ...options, galaxyDeclarations: [...options.galaxyDeclarations, ...guiDeclarations] }
      : options;
    const sourceInputs = new Map();
    const script = group
      .map(({ id, name, text }) => {
        const source =
          constantSources.get(id)?.text ??
          decimalSources.get(id)?.text ??
          arraySources.get(id)?.text ??
          conditionSources.get(id)?.text ??
          text;
        sourceInputs.set(name, { source, id });
        return source;
      })
      .join('\n');
    const defaultRecords = [];
    const concatProofs = new Map();
    progress?.('Building editable GUI elements');
    const { output, diagnostics, fidelity, guiRecovery } = await withImplicitGlobalDefaultBindings(
      defaultRecords,
      () =>
        withBoundConcatProofs(concatProofs, () =>
          convertGalaxyToTriggers({
            ...linkedOptions,
            ...localization,
            script,
            header: '',
          }),
        ),
    );
    assert(
      !(diagnostics ?? fidelity?.diagnostics)?.some((item) => item.severity === 'error'),
      'GUI recovery diagnostics',
    );
    const nativeProof = guiRecovery?.gui?.authorizedNativeDescriptions;
    progress?.('Verifying GUI bindings');
    assert(
      !nativeProof?.records.some(({ api, abi }) => {
        const binding = bindings.get(api);
        if (!binding?.embedded) return false;
        const carriers = [abi.returnType, ...abi.parameters];
        return (
          !binding.engine ||
          carriers.length !== binding.engine.carriers.length ||
          carriers.some((carrier, index) => carrier !== binding.engine.carriers[index])
        );
      }),
      'Embedded native declarations require a verified installed engine signature',
    );
    assertDetachedGui(output.triggerData, libraryId, nativeProof);
    const concatSources = new Map();
    for (const proof of [...concatProofs.values()].sort((a, b) => b.start - a.start)) {
      const input = sourceInputs.get(proof.owner);
      assert(input, 'String assignment proof has no matching source function');
      const { source, id } = input;
      if (input.declarationStart === undefined) {
        const declaration = parseGalaxySource(source, 'BoundConcat.galaxy').statements[0];
        assert(
          declaration?.kind === K.FunctionDeclaration && declaration.name.name === proof.owner,
          'String assignment proof has no matching source declaration',
        );
        input.declarationStart = declaration.pos;
      }
      const begin = input.declarationStart + proof.start;
      const end = input.declarationStart + proof.end;
      assert(
        begin >= input.declarationStart && end <= source.length,
        'String assignment proof is outside its function',
      );
      assert.equal(source.slice(begin, end), proof.input, 'String assignment source changed');
      const current = concatSources.get(id) ?? { text: source, assignments: 0 };
      current.text = current.text.slice(0, begin) + proof.replacement + current.text.slice(end);
      current.assignments++;
      concatSources.set(id, current);
    }
    const editorStrings = forEditor && liftEditorStringConstants(output.triggerData, libraryId);
    if (editorStrings) {
      output.triggerData = editorStrings.triggerData;
      output.triggerStrings = output.triggerStrings.trimEnd() + '\n' + editorStrings.triggerStrings;
    }
    const folderLayout =
      forEditor &&
      groupEmbeddedGalaxyFolders(output.triggerData, output.triggerStrings, libraryId, group);
    if (folderLayout) {
      output.triggerData = folderLayout.triggerData;
      output.triggerStrings = mergeStringTable(
        folderLayout.triggerStrings,
        embeddedFolderStrings(libraryId, folderLayout.folders, output.locale ?? 'enUS'),
      );
    }
    progress?.('Regenerating Galaxy from GUI');
    const forward = await convertTriggersToGalaxy(output.triggerData, {
      ...linkedOptions,
      ...output.generationOptions,
      triggerStrings: output.triggerStrings,
      gameStrings: output.gameStrings,
      locale: output.locale,
      localizedStrings: output.localizedStrings,
    });
    const generated = forward.output.header + '\n' + forward.output.script;
    const ast = parseGalaxySource(generated, 'Recovered.galaxy');
    assert.equal(ast.parseDiagnostics.length, 0, 'Recovered Galaxy syntax');
    const bodies = ast.statements.filter(
      (node) =>
        (node.kind === K.FunctionDeclaration && node.body) ||
        node.kind === K.VariableDeclaration ||
        node.kind === K.StructDeclaration,
    );
    const emitted = new Map(bodies.map((node) => [node.name.name, node]));
    assert.equal(emitted.size, bodies.length, 'Duplicate recovered Galaxy definitions');
    const generatedName = ({ kind, name }) =>
      emitted.has(name) || kind === 'function'
        ? name
        : `lib${libraryId}_${kind === 'structure' ? 'gs' : 'gv'}_${name}`;
    const aliases = new Map(
      group
        .map((symbol) => [generatedName(symbol), symbol.name])
        .filter(([actual, name]) => actual !== name),
    );
    const fields = new Map();
    for (const symbol of group.filter((item) => item.kind === 'structure')) {
      const structure = emitted.get(generatedName(symbol));
      const originals = symbol.locals.filter((item) => item.field).map(({ name }) => name);
      const generated = structure?.members?.map((member) => member.name.name);
      if (!generated || generated.length !== originals.length) continue;
      for (const [i, name] of originals.entries()) {
        const field = generated[i];
        if (field !== name && field !== 'lv_' + name) continue;
        if (!fields.has(field)) fields.set(field, name);
        else if (fields.get(field) !== name) fields.set(field, null);
      }
    }
    const initializerProofs = new Map();
    const countedLoopProofs = new Map();
    const forLoopProofs = new Map();
    const booleanConditionProofs = new Map();
    const constantAndBranchProofs = new Map();
    const implicitGlobalDefaults = new Map();
    const defaultsByName = new Map(
      defaultRecords.filter((record) => record.library === libraryId).map((r) => [r.name, r]),
    );
    const booleanGlobals = new Map();
    const immutableGlobals = new Map();
    for (const symbol of group) {
      if (symbol.kind !== 'global') continue;
      const node = emitted.get(generatedName(symbol));
      if (node?.kind !== K.VariableDeclaration) continue;
      const rank = booleanArrayRank(node.type);
      const sourceRank = symbol.sourceBooleanRank ?? index.booleanGlobals.get(symbol.id);
      if (rank !== undefined && sourceRank === rank) booleanGlobals.set(symbol.name, rank);
      const value = immutableIntegerLiteral(node);
      if (value !== undefined) immutableGlobals.set(symbol.name, value);
    }
    let checkedFunctions = 0;
    progress?.(`Comparing recovered Galaxy (0/${report.functionCount})`);
    const matched = group.filter((symbol) => {
      const { kind } = symbol;
      if (progress && kind === 'function' && !symbol.externalDeclaration && symbol.sourceName) {
        checkedFunctions++;
        if (checkedFunctions % 128 === 0)
          progress(`Comparing recovered Galaxy (${checkedFunctions}/${report.functionCount})`);
      }
      const text =
        concatSources.get(symbol.id)?.text ??
        constantSources.get(symbol.id)?.text ??
        arraySources.get(symbol.id)?.text ??
        conditionSources.get(symbol.id)?.text ??
        symbol.text;
      const node = emitted.get(generatedName(symbol));
      if (
        !node ||
        node.kind !==
          (kind === 'structure'
            ? K.StructDeclaration
            : kind === 'global'
              ? K.VariableDeclaration
              : K.FunctionDeclaration)
      ) {
        note(symbol, 'DECLARATION_NOT_REEMITTED');
        roundTripFailures.set(symbol.id, {
          name: symbol.sourceName ?? symbol.name,
          file: symbol.file,
          kind,
          reason: 'DECLARATION_NOT_REEMITTED',
        });
        return false;
      }
      const reconstructed = remapGeneratedNames(node, generated, aliases, fields);
      const previous = exactRoundTrips.get(symbol.id);
      if (previous?.source === text && previous.generated === reconstructed) return true;
      const comparison = oracle.compare(text, reconstructed);
      if (comparison.syntaxValid && comparison.exact) {
        // The same dependencies recur in many batches. Reuse only a proof
        // for these exact declaration bytes, including their resolved names.
        exactRoundTrips.set(symbol.id, { source: text, generated: reconstructed });
        return true;
      }
      if (kind === 'global' && !node.initializer) {
        const proof = defaultsByName.get(symbol.name);
        const implicit = withoutImplicitGlobalDefault(text, proof);
        // The converter removes redundant integer defaults before GUI lowering.
        // Replay that same checked source transformation for the comparison.
        const integerDefault =
          !implicit && node.type.kind === K.IntKeyword
            ? lowerRedundantGlobalIntegerZeros(text)
            : undefined;
        const normalized =
          implicit ?? (integerDefault?.proof.changed ? integerDefault.text : undefined);
        if (normalized) {
          const result = oracle.compare(normalized, reconstructed);
          if (result.syntaxValid && result.exact) {
            implicitGlobalDefaults.set(symbol.id, proof?.literal ?? '0');
            return true;
          }
        }
      }
      if (comparison.syntaxValid && kind === 'function') {
        const originalFn = index.functionNodes.get(symbol.id) ?? symbol.functionNode;
        const initializedPositions =
          originalFn?.body &&
          new Set(
            originalFn.body.statements.flatMap((statement, position) =>
              statement.kind === K.VariableDeclaration && statement.initializer ? [position] : [],
            ),
          );
        function* alternatives(base, includeBase = false) {
          if (includeBase) yield { text: base };
          const initializers = rejoinLeadingLocalInitializers(base, initializedPositions);
          if (initializers) yield initializers;
          const loops = rejoinConstantCountedLoops(base);
          if (!loops) return;
          yield loops;
          const combined = rejoinLeadingLocalInitializers(loops.text, initializedPositions);
          if (combined) yield { ...combined, loops: loops.loops };
        }
        function verify(alternatives, expected = text, identities) {
          let projected;
          for (const candidate of alternatives) {
            let result = oracle.compare(expected, candidate.text);
            if (
              result.syntaxValid &&
              !result.exact &&
              /\b(?:while|for)\s*\(/u.test(candidate.text)
            ) {
              projected ??= expandForLoopControlFlow(expected) ?? false;
              if (projected) {
                const actual = expandForLoopControlFlow(candidate.text)?.text ?? candidate.text;
                result = oracle.compare(projected.text, actual);
                if (result.syntaxValid && result.exact)
                  forLoopProofs.set(symbol.id, projected.continues);
              }
            }
            if (!result.syntaxValid || !result.exact) continue;
            if (candidate.inlined) initializerProofs.set(symbol.id, candidate.inlined);
            if (candidate.loops) countedLoopProofs.set(symbol.id, candidate.loops);
            if (identities) booleanConditionProofs.set(symbol.id, identities);
            return true;
          }
          return false;
        }
        const loweredFor = /\bfor\s*\(/u.test(text) && /\bwhile\s*\(/u.test(reconstructed);
        if (verify(alternatives(reconstructed, loweredFor))) return true;
        const conditions = simplifyBooleanConditions(reconstructed, booleanGlobals);
        if (conditions) {
          const original = simplifyBooleanConditions(text, booleanGlobals)?.text ?? text;
          if (verify(alternatives(conditions.text, true), original, conditions.identities))
            return true;
        }
        const integers = new Map(immutableGlobals);
        for (const { binding, kind, name } of symbol.references ?? []) {
          if (binding === 'native' && kind === 'symbol' && index.nativeIntegers.has(name))
            integers.set(name, index.nativeIntegers.get(name));
        }
        const original = normalizeConstantsAndElseIf(text, integers);
        const emitted = normalizeConstantsAndElseIf(reconstructed, integers);
        if (original || emitted) {
          const expected = original?.text ?? text;
          const candidate = emitted?.text ?? reconstructed;
          const normalized = simplifyBooleanConditions(candidate, booleanGlobals);
          const expectedFlags = simplifyBooleanConditions(expected, booleanGlobals);
          if (
            verify(alternatives(candidate, true), expected) ||
            (normalized &&
              verify(
                alternatives(normalized.text, true),
                expectedFlags?.text ?? expected,
                normalized.identities,
              ))
          ) {
            constantAndBranchProofs.set(symbol.id, {
              constants: [
                ...new Set([...(original?.constants ?? []), ...(emitted?.constants ?? [])]),
              ],
              elseIfBlocks: [original?.elseIfBlocks ?? 0, emitted?.elseIfBlocks ?? 0],
              emptyStatements: [original?.emptyStatements ?? 0, emitted?.emptyStatements ?? 0],
            });
            return true;
          }
        }
      }
      note(symbol, 'GALAXY_ROUND_TRIP_MISMATCH');
      roundTripFailures.set(symbol.id, {
        name: symbol.sourceName ?? symbol.name,
        file: symbol.file,
        kind,
        reason: 'GALAXY_ROUND_TRIP_MISMATCH',
      });
      return false;
    });
    const dependencyCauses = new Map();
    const verifiedIds = new Set(
      closeCandidates(matched, dependencyCauses).map((symbol) => symbol.id),
    );
    const verified = input.filter((symbol) => verifiedIds.has(symbol.id));
    for (const symbol of matched) {
      const root = dependencyCauses.get(symbol.id);
      if (roundTripFailures.has(root)) roundTripCauses.set(symbol.id, root);
      if (!verifiedIds.has(symbol.id)) note(symbol, 'DEPENDENCY_ROUND_TRIP_NOT_VERIFIED');
    }
    return {
      output,
      folders: folderLayout?.folders ?? [],
      forwardGalaxy: { header: forward.output.header, script: forward.output.script },
      verified,
      initializerProofs,
      countedLoopProofs,
      forLoopProofs,
      booleanConditionProofs,
      constantAndBranchProofs,
      concatSources,
      implicitGlobalDefaults,
      functionReferenceDispatchers: [...dispatchers].map(([receiver, dispatcher]) => ({
        receiver: byId.get(receiver).sourceName,
        file: byId.get(receiver).file,
        dispatcher: dispatcher.name,
        callbacks: dispatcher.arms.map(({ tag, target }) => ({
          tag,
          name: byId.get(target).sourceName,
          file: byId.get(target).file,
        })),
      })),
      nativeProof,
      editorStringConstants: editorStrings && {
        values: editorStrings.values,
        uses: editorStrings.uses,
      },
    };
  }
  const failures = new Set();
  const checkedGroups = new Map();
  const rejectedGroups = new Map();
  function closure(seeds) {
    const ids = new Set(seeds.map((symbol) => symbol.id));
    for (const id of ids)
      for (const dependency of definitions.get(id).requires) ids.add(dependency);
    return [...ids].sort((left, right) => left - right).map((id) => definitions.get(id));
  }
  // Split failures by starting declaration while keeping its dependencies in
  // every retry. Constants cannot consume the retry budget for function bodies.
  async function findVerified(seeds, budget, excluded = new Set()) {
    if (!seeds.length || budget.remaining-- <= 0) return [];
    const group = closeCandidates(closure(seeds).filter((symbol) => !excluded.has(symbol.id)));
    if (!group.length) return [];
    const key = group.map(({ id }) => id).join(',');
    if (checkedGroups.has(key)) return checkedGroups.get(key);
    const refusalKey = key + (budget.trace ? ':traced' : ':direct');
    let rejected = rejectedGroups.get(refusalKey);
    if (!rejected) {
      try {
        const { verified } = await convert(group);
        checkedGroups.set(key, verified);
        return verified;
      } catch (error) {
        failures.add(String(error.message ?? error).slice(0, 240));
        const refused = budget.trace
          ? refusedFunctions(error, libraryId)
          : new Set(
              error.context?.raw
                ?.filter((item) => item.type === 'FunctionDef')
                .map((item) => item.name),
            );
        rejected = group.filter((symbol) => refused.has(symbol.name));
        if (rejected.length) rejectedGroups.set(refusalKey, rejected);
      }
    }
    for (const symbol of rejected) note(symbol, 'GUI_LOWERING_REFUSED');
    if (rejected.length)
      return findVerified(seeds, budget, new Set([...excluded, ...rejected.map(({ id }) => id)]));
    if (seeds.length === 1) {
      note(seeds[0], 'CONVERSION_ERROR');
      return [];
    }
    const middle = Math.ceil(seeds.length / 2);
    const left = await findVerified(seeds.slice(0, middle), budget, excluded);
    const right = await findVerified(seeds.slice(middle), budget, excluded);
    return [...left, ...right];
  }
  async function verifyRemaining(found) {
    const seeds = candidates
      .filter(
        ({ id, kind, externalDeclaration }) =>
          kind === 'function' && !externalDeclaration && !found.has(id) && !blocked.has(id),
      )
      .sort(
        (a, b) =>
          Number(conditionSources.has(b.id)) - Number(conditionSources.has(a.id)) || a.id - b.id,
      );
    async function verifyBatch(batch) {
      const pending = batch.filter(({ id }) => !found.has(id) && !blocked.has(id));
      if (!pending.length) return;
      for (const symbol of await findVerified(pending, { remaining: 1, trace: true }))
        found.set(symbol.id, symbol);
      if (pending.length === 1) {
        const symbol = pending[0];
        if (!found.has(symbol.id))
          note(
            symbol,
            functionReferences.receivers.has(symbol.id)
              ? 'FUNCTION_REFERENCE_CALL_SITE_REQUIRED'
              : 'DEPENDENCY_ROUND_TRIP_NOT_VERIFIED',
          );
        return;
      }
      const unresolved = pending.filter(({ id }) => !found.has(id) && !blocked.has(id));
      const middle = Math.ceil(unresolved.length / 2);
      await verifyBatch(unresolved.slice(0, middle));
      await verifyBatch(unresolved.slice(middle));
    }
    // All candidates left by the fast passes receive a proof or a refusal.
    // Keep related declarations together on the first attempt.
    if (seeds.length) onExhaustiveProgress?.(0, seeds.length);
    for (let offset = 0; offset < seeds.length; offset += 24) {
      await verifyBatch(seeds.slice(offset, offset + 24));
      onExhaustiveProgress?.(Math.min(offset + 24, seeds.length), seeds.length);
    }
  }
  async function scanGroups(found) {
    const alreadyProved = new Set(found.keys());
    // A successful round trip from the combined attempt is reusable. Closures
    // still pull in these declarations when an unresolved seed needs them.
    const pendingSeeds = (seeds) =>
      alreadyProved.size ? seeds.filter(({ id }) => !alreadyProved.has(id)) : seeds;
    const originalBindings = closeCandidates(
      candidates.filter((symbol) => !symbol.usesExpandedBinding),
    );
    const previous = closeCandidates(
      originalBindings.filter((symbol) => !symbol.usesProjection && !symbol.usesEmbeddedBinding),
    );
    const previousIds = new Set(previous.map((symbol) => symbol.id));
    const stockBound = closeCandidates(previous.filter((symbol) => !symbol.usesDescription));
    const stockIds = new Set(stockBound.map((symbol) => symbol.id));
    const baseline = closeCandidates(
      stockBound.filter((symbol) => !symbol.addedBinding && !symbol.externalDeclaration),
    );
    const baselineIds = new Set(baseline.map((symbol) => symbol.id));
    const knownNativeCalls = new Set(
      closeCandidates(
        stockBound.filter((symbol) => !symbol.externalDeclaration || symbol.kind !== 'function'),
      ).map((symbol) => symbol.id),
    );
    const expandedFunctions = stockBound
      .filter(
        (symbol) =>
          symbol.kind === 'function' && !symbol.externalDeclaration && !baselineIds.has(symbol.id),
      )
      .sort((a, b) => a.text.length - b.text.length || a.id - b.id);
    const groups = [
      [
        baseline.filter((symbol) => symbol.kind === 'function' && !symbol.requires.length),
        { remaining: 20 },
      ],
      [
        baseline.filter((symbol) => symbol.kind === 'function' && symbol.requires.length),
        { remaining: 16 },
      ],
      [
        expandedFunctions.filter((symbol) => knownNativeCalls.has(symbol.id)),
        { remaining: 32, trace: true },
      ],
      [
        expandedFunctions.filter((symbol) => !knownNativeCalls.has(symbol.id)),
        { remaining: 24, trace: true },
      ],
      [
        baseline.filter((symbol) => symbol.kind === 'global' || symbol.kind === 'structure'),
        { remaining: 10 },
      ],
    ];
    for (const [seeds, budget] of groups)
      for (const symbol of await findVerified(pendingSeeds(seeds), budget))
        found.set(symbol.id, symbol);
    const described = pendingSeeds(previous)
      .filter(
        (symbol) =>
          symbol.kind === 'function' && !symbol.externalDeclaration && !stockIds.has(symbol.id),
      )
      .sort((a, b) => a.text.length - b.text.length || a.id - b.id);
    const descriptionBudget = { remaining: 32, trace: true };
    for (let offset = 0; offset < described.length && descriptionBudget.remaining > 0; offset += 36)
      for (const symbol of await findVerified(
        described.slice(offset, offset + 36),
        descriptionBudget,
      ))
        found.set(symbol.id, symbol);
    const scoped = originalBindings.filter(
      (symbol) =>
        !previousIds.has(symbol.id) && !symbol.externalDeclaration && symbol.kind !== 'global',
    );
    async function scanBatches(seeds, attempts) {
      seeds = pendingSeeds(seeds);
      const budget = { remaining: attempts, trace: true };
      // Give every batch its first attempt before splitting any failures.
      const batchSize = Math.max(18, Math.ceil(seeds.length / 10));
      for (let offset = 0; offset < seeds.length; offset += batchSize) {
        for (const symbol of await findVerified(seeds.slice(offset, offset + batchSize), {
          remaining: 1,
          trace: true,
        }))
          found.set(symbol.id, symbol);
        budget.remaining--;
      }
      const remaining = seeds.filter((symbol) => !found.has(symbol.id));
      for (let offset = 0; offset < remaining.length && budget.remaining > 0; offset += 12)
        for (const symbol of await findVerified(remaining.slice(offset, offset + 12), budget))
          found.set(symbol.id, symbol);
    }
    await scanBatches(scoped, 20);
    const baselineVerified = [...found.values()].sort((a, b) => a.id - b.id);
    const originalIds = new Set(originalBindings.map((symbol) => symbol.id));
    const extended = candidates.filter(
      (symbol) =>
        !originalIds.has(symbol.id) && !symbol.externalDeclaration && symbol.kind !== 'global',
    );
    const referenceSeeds = extended
      .filter((symbol) => functionReferences.callers.has(symbol.id))
      .map((symbol) => ({ symbol, dependencyCount: closure([symbol]).length }))
      .sort(
        (a, b) =>
          a.dependencyCount - b.dependencyCount || a.symbol.text.length - b.symbol.text.length,
      );
    const referenceBudget = { remaining: 10, trace: true };
    for (const { symbol } of referenceSeeds) {
      if (referenceBudget.remaining <= 0) break;
      if (found.has(symbol.id)) continue;
      for (const item of await findVerified([symbol], referenceBudget)) found.set(item.id, item);
    }
    const guiSeeds = pendingSeeds(extended)
      .filter(({ usesGuiDependency }) => usesGuiDependency)
      .sort((a, b) => a.requires.length - b.requires.length || a.text.length - b.text.length);
    const guiBudget = { remaining: 8, trace: true };
    for (let offset = 0; offset < guiSeeds.length && guiBudget.remaining > 0; offset += 8)
      for (const symbol of await findVerified(guiSeeds.slice(offset, offset + 8), guiBudget))
        found.set(symbol.id, symbol);
    await scanBatches(extended, 34);
    await scanBatches(
      candidates.filter(({ id }) => index.triggerCallbacks.has(id) && !found.has(id)),
      24,
    );
    const fastVerified = [...found.values()].sort((a, b) => a.id - b.id);
    await verifyRemaining(found);
    return { baselineVerified, fastVerified };
  }
  try {
    const found = new Map();
    let final;
    if (report.functionCount > 0 && report.functionCandidates === report.functionCount) {
      const sourceRefusals = new Map(blocked);
      onExhaustiveProgress?.(0, report.functionCount);
      try {
        const whole = await convert(candidates, true, onWholeGroupProgress);
        for (const symbol of whole.verified) found.set(symbol.id, symbol);
        if (whole.verified.length === candidates.length) {
          final = whole;
          onExhaustiveProgress?.(report.functionCount, report.functionCount);
        }
      } catch (error) {
        failures.add(String(error.message ?? error).slice(0, 240));
      }
      // A failed combined attempt cannot disqualify a smaller source scope.
      if (!final) {
        blocked.clear();
        for (const [id, reason] of sourceRefusals) blocked.set(id, reason);
      }
    }
    const { baselineVerified, fastVerified } = final
      ? { baselineVerified: [], fastVerified: [] }
      : await scanGroups(found);
    let verified = [...found.values()].sort((a, b) => a.id - b.id);
    if (!verified.length) {
      reportFailures();
      return { report: { ...report, failures: [...failures] }, workspace };
    }
    if (!final) {
      const pending = [];
      const scheduled = new Set();
      function schedule(group) {
        if (!group.length) return;
        const key = group.map(({ id }) => id).join(',');
        if (scheduled.has(key)) return;
        scheduled.add(key);
        const functions = group.filter(
          ({ kind, externalDeclaration }) => kind === 'function' && !externalDeclaration,
        ).length;
        pending.push({ group, functions });
      }
      for (const group of [verified, fastVerified, baselineVerified]) schedule(group);
      while (pending.length && !final) {
        pending.sort((a, b) => b.functions - a.functions || b.group.length - a.group.length);
        const { group } = pending.shift();
        let retained;
        try {
          const checked = await convert(group, true);
          if (checked.verified.length === group.length) {
            final = checked;
            verified = group;
            break;
          }
          retained = checked.verified;
        } catch (error) {
          failures.add(String(error.message ?? error).slice(0, 240));
          const refused = refusedFunctions(error, libraryId);
          if (refused.size)
            retained = closeCandidates(group.filter(({ name }) => !refused.has(name)));
        }
        // The rejected candidate still contains unverified elements. Build
        // the remaining closure afresh and subject it to the same checks.
        if (retained?.length < group.length) schedule(retained);
      }
    }
    if (!final) {
      for (const symbol of found.values()) note(symbol, 'COMBINED_ROUND_TRIP_NOT_VERIFIED');
      reportFailures();
      return { report: { ...report, failures: [...failures] }, workspace };
    }
    const verifiedIds = new Set(verified.map(({ id }) => id));
    for (const symbol of found.values())
      if (!verifiedIds.has(symbol.id)) note(symbol, 'COMBINED_ROUND_TRIP_NOT_VERIFIED');
    report.status = 'VERIFIED_FUNCTION_PREVIEW';
    for (const symbol of workspace.symbols) symbol.recovered = verifiedIds.has(symbol.id);
    const records = (kind) =>
      verified
        .filter((symbol) => symbol.kind === kind && !symbol.externalDeclaration)
        .map(({ sourceName, file, line }) => ({ name: sourceName, file, line }));
    report.recovered = records('function');
    report.recoveredGlobals = records('global');
    report.recoveredStructures = records('structure');
    report.folders = final.folders;
    report.sourceScopedNames = verified
      .filter((symbol) => symbol.sourceName && symbol.name !== symbol.sourceName)
      .map(({ sourceName, name, file, line }) => ({ sourceName, guiIdentifier: name, file, line }));
    report.retainedPrivateFunctionNames = verified.flatMap(
      ({ id, kind, private: local, name, sourceName, file, line }) =>
        id >= 0 && kind === 'function' && local && name === sourceName
          ? [{ name, file, line }]
          : [],
    );
    report.inferredDetachedBindings = verified.flatMap(
      ({ sourceName, file, line, detachedBindings }) =>
        detachedBindings?.length
          ? [{ name: sourceName, file, line, bindings: detachedBindings }]
          : [],
    );
    const functionNames = new Map(
      verified
        .filter((symbol) => symbol.kind === 'function' && symbol.sourceName !== symbol.name)
        .map(({ name, sourceName }) => [name, sourceName]),
    );
    final.output.triggerStrings = final.output.triggerStrings.replace(
      /^(\uFEFF?FunctionDef\/Name\/lib_[0-9a-f]{8}_[0-9a-f]{8}=)([a-z_][a-z_0-9]*)$/gimu,
      (line, key, identifier) => {
        const name = functionNames.get(identifier);
        return name ? key + name : line;
      },
    );
    report.importedConstants = verified
      .filter((symbol) => symbol.kind === 'global' && symbol.externalDeclaration)
      .map(({ name, file }) => ({ name, file }));
    report.normalizedConstantInitializers = verified.flatMap(
      ({ id, name, sourceName, file, normalizedInitializer }) => {
        const initializer = normalizedInitializer ?? constantSources.get(id);
        return initializer
          ? [
              {
                name: sourceName ?? name,
                file,
                source: initializer.source,
                value: initializer.value,
              },
            ]
          : [];
      },
    );
    report.normalizedArrayExtents = verified.flatMap(({ id, sourceName, file, line }) => {
      const alignment = arraySources.get(id);
      return alignment ? [{ name: sourceName, file, line, extents: alignment.extents }] : [];
    });
    report.importedFunctions = verified
      .filter((symbol) => symbol.kind === 'function' && symbol.externalDeclaration)
      .map(({ sourceName, file }) => ({ name: sourceName, file }));
    report.verifiedNativeDescriptions = final.nativeProof?.records ?? [];
    const usedEngineNatives = new Set(verified.flatMap(({ engineNatives }) => engineNatives ?? []));
    report.verifiedEngineNatives = [...usedEngineNatives].map((api) => {
      const binding = bindings.get(api);
      return { api, declarationFile: binding.fileName, ...binding.engine };
    });
    if (final.editorStringConstants) report.editorStringConstants = final.editorStringConstants;
    report.localInitializerRoundTrips = verified.flatMap((symbol) => {
      const locals = final.initializerProofs.get(symbol.id);
      return locals ? [{ name: symbol.sourceName ?? symbol.name, file: symbol.file, locals }] : [];
    });
    report.countedLoopRoundTrips = verified.flatMap((symbol) => {
      const loops = final.countedLoopProofs.get(symbol.id);
      return loops ? [{ name: symbol.sourceName, file: symbol.file, loops }] : [];
    });
    report.forLoopRoundTrips = verified.flatMap(({ id, sourceName, file }) => {
      const continues = final.forLoopProofs.get(id);
      return continues ? [{ name: sourceName, file, continues }] : [];
    });
    report.booleanConditionRoundTrips = verified.flatMap((symbol) => {
      const conditions = final.booleanConditionProofs.get(symbol.id);
      return conditions
        ? [{ name: symbol.sourceName ?? symbol.name, file: symbol.file, conditions }]
        : [];
    });
    report.constantAndBranchRoundTrips = verified.flatMap((symbol) => {
      const proof = final.constantAndBranchProofs.get(symbol.id);
      return proof ? [{ name: symbol.sourceName ?? symbol.name, file: symbol.file, ...proof }] : [];
    });
    report.functionReferenceDispatchers = final.functionReferenceDispatchers;
    report.concatAssignmentRoundTrips = verified.flatMap(({ id, sourceName, file }) =>
      final.concatSources.has(id)
        ? [{ name: sourceName, file, assignments: final.concatSources.get(id).assignments }]
        : [],
    );
    report.recoveredTriggerRegistrations = verified.flatMap(({ id }) =>
      (index.triggerCallbacks.get(id) ?? []).map(({ target, ...site }) => ({
        ...site,
        callbackFile: index.files[index.symbols[target].file].path,
      })),
    );
    report.implicitGlobalDefaults = verified.flatMap(({ id, sourceName, name, file }) =>
      final.implicitGlobalDefaults.has(id)
        ? [{ name: sourceName ?? name, file, literal: final.implicitGlobalDefaults.get(id) }]
        : [],
    );
    report.typedConditionProjections = verified.flatMap(({ id, name, sourceName, file }) => {
      const projection = conditionSources.get(id);
      return projection
        ? [{ name: sourceName ?? name, file, conditions: projection.conditions }]
        : [];
    });
    report.decimalIntegerLiterals = verified.flatMap((symbol) => {
      const normalized = decimalSources.get(symbol.id);
      return normalized
        ? [
            {
              name: symbol.sourceName ?? symbol.name,
              file: symbol.file,
              literals: normalized.literals,
            },
          ]
        : [];
    });
    report.resolvedNullConstants = verified
      .filter((symbol) => symbol.nullConstants?.length)
      .map((symbol) => ({
        name: symbol.sourceName,
        file: symbol.file,
        bindings: symbol.nullConstants,
      }));
    reportFailures();
    report.failures = [...failures];
    return { report, workspace, output: final.output, forwardGalaxy: final.forwardGalaxy };
  } finally {
    conversionContext.clear();
  }
}
