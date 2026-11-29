import { parseGalaxySource } from '../conversion/runtime-event-public-alias/galaxy-to-trigger.standard-getter.mjs';
import { SyntaxKind as K } from '../sdk/core/modules/galaxy/language-core/types.js';
import { Scanner } from '../sdk/core/modules/galaxy/language-core/scanner.js';
import { forEachChild } from '../sdk/core/modules/galaxy/language-core/utils.js';
import { immutableIntegerLiteral } from '../verification/constant-and-branch-round-trip.mjs';
import { booleanArrayRank } from '../verification/boolean-condition-round-trip.mjs';

const pathKey = (name) => name.replaceAll('\\', '/').toLowerCase();
const includeKey = (name) => pathKey(name).replace(/\.galaxy$/i, '');
const gameFilterFile = /(?:^|\/)triggerlibs\/gamedata\/game\.galaxy$/u;
const gameFilterAggregate = /(?:^|\/)triggerlibs\/gamedata\/\*\.galaxy$/u;

function* disabledIncludes(text) {
  if (!/\/\/[\t ]*include[\t ]+"/u.test(text)) return;
  const scanner = new Scanner();
  scanner.setText(text);
  let depth = 0;
  for (let token = scanner.scan(); token !== K.EndOfFileToken; token = scanner.scan()) {
    if (token === K.OpenBraceToken) depth++;
    else if (token === K.CloseBraceToken) depth--;
    else if (token === K.SingleLineCommentTrivia && depth === 0) {
      const match = /^\/\/[\t ]*include[\t ]+"([^"\r\n]+)"[\t ]*$/u.exec(scanner.getTokenText());
      if (!match) continue;
      const position = scanner.tokenPos;
      const lineStart = Math.max(
        text.lastIndexOf('\r', position - 1),
        text.lastIndexOf('\n', position - 1),
      );
      if (/^[\t \uFEFF]*$/u.test(text.slice(lineStart + 1, position))) yield match[1];
    }
  }
}

const filterIntegerOperators = new Set([
  K.PlusToken,
  K.MinusToken,
  K.AmpersandToken,
  K.BarToken,
  K.CaretToken,
  K.LessThanLessThanToken,
  K.GreaterThanGreaterThanToken,
]);

function isFilterInteger(node, constants) {
  switch (node.kind) {
    case K.NumericLiteral:
      return /^\d+$/u.test(node.value) && Number(node.value) <= 2147483647;
    case K.Identifier:
      return constants.has(node.name);
    case K.ParenthesizedExpression:
      return isFilterInteger(node.expression, constants);
    case K.PrefixUnaryExpression:
      return (
        [K.PlusToken, K.MinusToken, K.TildeToken].includes(node.operator.kind) &&
        isFilterInteger(node.operand, constants)
      );
    case K.BinaryExpression:
      return (
        filterIntegerOperators.has(node.operatorToken.kind) &&
        isFilterInteger(node.left, constants) &&
        isFilterInteger(node.right, constants)
      );
    default:
      return false;
  }
}

function declarationKind(node) {
  switch (node.kind) {
    case K.FunctionDeclaration:
      return node.body ? 'function' : 'prototype';
    case K.VariableDeclaration:
      return 'global';
    case K.StructDeclaration:
      return 'structure';
    case K.TypedefDeclaration:
      return 'type';
  }
}

export function inspectGalaxyDeclaration(node) {
  const references = new Map();
  const locals = [];
  function localType(name, scope) {
    if (!scope) return;
    return scope.names.has(name) ? scope.names.get(name) : localType(name, scope.outer);
  }
  function visibleCall(node, scope) {
    if (
      node?.kind === K.CallExpression &&
      node.expression.kind === K.Identifier &&
      localType(node.expression.name, scope) === undefined
    )
      return { callee: node.expression.name, arity: node.arguments.length };
  }
  function expectedType(child, scope, parent) {
    if (parent?.kind === K.ReturnStatement && parent.expression === child) return node.type?.kind;
    if (parent?.kind === K.VariableDeclaration && parent.initializer === child)
      return parent.type?.kind;
    if (
      parent?.kind === K.BinaryExpression &&
      [K.EqualsEqualsToken, K.ExclamationEqualsToken].includes(parent.operatorToken.kind)
    ) {
      const other = parent.left === child ? parent.right : parent.left;
      if (other.kind === K.Identifier) return localType(other.name, scope);
      const call = visibleCall(other, scope);
      if (call) return call;
    }
    const call = visibleCall(parent, scope);
    if (call) {
      const argument = parent.arguments.indexOf(child);
      if (argument !== -1) return { ...call, argument };
    }
  }
  function visit(child, scope, parent) {
    if (!child) return;
    if (child.kind === K.Block || child.kind === K.ForStatement)
      scope = { names: new Map(), outer: scope };
    if (child.kind === K.VariableDeclaration || child.kind === K.ParameterDeclaration) {
      visit(child.type, scope, child);
      if (child.initializer) visit(child.initializer, scope, child);
      if (!child.name?.name) return;
      scope.names.set(child.name.name, child.type?.kind ?? K.Unknown);
      locals.push({
        name: child.name.name,
        line: child.line + 1,
        parameter: child.kind === K.ParameterDeclaration,
      });
      return;
    }
    if (child.kind === K.Identifier && localType(child.name, scope) === undefined) {
      const kind =
        parent?.kind === K.CallExpression && child === parent.expression ? 'call' : 'symbol';
      if (!(parent?.kind === K.PropertyAccessExpression && child === parent.name)) {
        const key = kind + ':' + child.name;
        if (!references.has(key))
          references.set(key, {
            name: child.name,
            kind,
            spans: [],
            expectedTypes: [],
            arities: [],
          });
        const reference = references.get(key);
        reference.spans.push([child.pos, child.end]);
        reference.expectedTypes.push(expectedType(child, scope, parent));
        if (kind === 'call') reference.arities.push(parent.arguments.length);
      }
    }
    if (child.kind === K.PropertyDeclaration) {
      visit(child.type, scope, child);
      if (child.name?.name)
        locals.push({ name: child.name.name, line: child.line + 1, field: true });
      return;
    }
    forEachChild(child, (nested) => visit(nested, scope, child));
  }
  const scope = { names: new Map() };
  if (node.type) visit(node.type, scope, node);
  for (const parameter of node.parameters ?? []) visit(parameter, scope, node);
  if (node.body) visit(node.body, scope, node);
  if (node.initializer) visit(node.initializer, scope, node);
  for (const member of node.members ?? []) visit(member, scope, node);
  return { locals, references: [...references.values()] };
}

export function indexEmbeddedGalaxy(
  sources,
  declarations,
  includeEvidence,
  runtimeRoots,
  externalSources,
) {
  const nativeNames = new Set();
  const nativeIntegers = new Map();
  const duplicateNativeNames = new Set();
  let nativeWholeMapRegion = false;
  let nativeTriggerConstructor = false;
  let nativeUnitFilter = false;
  for (const file of declarations) {
    for (const node of parseGalaxySource(file.text, file.fileName).statements) {
      if (
        node.kind !== K.VariableDeclaration &&
        !(node.kind === K.FunctionDeclaration && !node.body)
      )
        continue;
      const name = node.name.name;
      if (nativeNames.has(name)) duplicateNativeNames.add(name);
      nativeNames.add(name);
      if (name === 'TriggerCreate' && node.kind === K.FunctionDeclaration) {
        const [callbackName] = node.parameters;
        nativeTriggerConstructor =
          node.type.kind === K.TriggerKeyword &&
          node.modifiers?.some(({ kind }) => kind === K.NativeKeyword) &&
          node.parameters.length === 1 &&
          callbackName.type.kind === K.StringKeyword &&
          !callbackName.isReference;
      }
      if (name === 'UnitFilter' && node.kind === K.FunctionDeclaration) {
        nativeUnitFilter =
          node.type.kind === K.UnitfilterKeyword &&
          node.modifiers?.some(({ kind }) => kind === K.NativeKeyword) &&
          node.parameters.length === 4 &&
          node.parameters.every(
            ({ type, isReference }) => type.kind === K.IntKeyword && !isReference,
          );
      }
      if (name === 'RegionEntireMap' && node.kind === K.FunctionDeclaration) {
        nativeWholeMapRegion =
          node.type.kind === K.RegionKeyword &&
          node.modifiers?.length === 1 &&
          node.modifiers[0].kind === K.NativeKeyword &&
          !node.parameters.length;
      }
      const value = immutableIntegerLiteral(node);
      if (value !== undefined) nativeIntegers.set(name, value);
    }
  }
  for (const name of duplicateNativeNames) nativeIntegers.delete(name);
  const evidence = new Map(
    includeEvidence.map((edge) => [pathKey(edge.from) + ':' + includeKey(edge.include), edge.path]),
  );
  const dependencies = new Map();
  for (const edge of includeEvidence) {
    const from = pathKey(edge.from);
    if (!dependencies.has(from)) dependencies.set(from, []);
    dependencies.get(from).push(pathKey(edge.path));
  }
  const byPath = new Map(sources.map((file, id) => [pathKey(file.fileName), id]));
  const externalNames = new Map();
  const gameFilterConstants = new Map();
  for (const file of externalSources) {
    const ast = parseGalaxySource(file.text, file.fileName);
    const filePath = pathKey(file.fileName);
    for (const node of ast.statements) {
      const name = node.name?.name;
      if (
        !name ||
        !declarationKind(node) ||
        node.modifiers?.some((item) => item.kind === K.StaticKeyword)
      )
        continue;
      if (!externalNames.has(name)) externalNames.set(name, new Set());
      externalNames.get(name).add(file.fileName);
      if (!ast.parseDiagnostics.length && /^c_targetFilter[A-Za-z0-9_]+$/u.test(name)) {
        if (!gameFilterConstants.has(name)) gameFilterConstants.set(name, []);
        gameFilterConstants.get(name).push({
          concrete: gameFilterFile.test(filePath),
          stockPath: gameFilterFile.test(filePath) || gameFilterAggregate.test(filePath),
          fileName: file.fileName,
          value: immutableIntegerLiteral(node),
        });
      }
    }
  }
  // The editor's UnitFilter preset emits these engine constants rather
  // than owning another copy. An aggregate must agree with the real file.
  const gameFilterDeclarations = new Map();
  for (const [name, definitions] of gameFilterConstants) {
    const concrete = definitions.filter(({ concrete }) => concrete);
    if (
      concrete.length === 1 &&
      concrete[0].value !== undefined &&
      definitions.every(({ stockPath, value }) => stockPath && value === concrete[0].value) &&
      !nativeNames.has(name)
    ) {
      nativeNames.add(name);
      nativeIntegers.set(name, concrete[0].value);
      const { fileName, value } = concrete[0];
      if (!gameFilterDeclarations.has(fileName)) gameFilterDeclarations.set(fileName, []);
      gameFilterDeclarations.get(fileName).push(`const int ${name} = ${value};`);
    }
  }
  const byName = new Map();
  const nativePrototypes = new Map();
  const inactiveIncludes = [];
  const otherPrototypes = new Set();
  const symbols = [];
  const triggerCreations = [];
  const registrationSites = [];
  const sourceSpans = new Map();
  const functionNodes = new Map();
  const wholeMapRegionGlobals = new Set();
  const booleanGlobals = new Map();
  const unitFilterGlobals = new Set();
  const literalCounts = new Map();
  const files = sources.map((file, id) => {
    const ast = parseGalaxySource(file.text, file.fileName);
    const record = {
      path: file.fileName,
      valid: !ast.parseDiagnostics.length,
      includes: [],
      symbols: [],
    };
    if (record.valid)
      for (const path of disabledIncludes(file.text)) inactiveIncludes.push({ owner: id, path });
    for (const node of ast.statements) {
      if (node.kind === K.IncludeStatement) {
        const name = node.path.value;
        const key = includeKey(name) + '.galaxy';
        const resolved = evidence.get(pathKey(file.fileName) + ':' + includeKey(name));
        const targets = resolved
          ? [byPath.get(pathKey(resolved))]
          : [byPath.get(key), byPath.get('base.sc2data/' + key)];
        const owned = [...new Set(targets.filter((target) => target !== undefined))];
        record.includes.push({
          name,
          line: node.line + 1,
          targets: owned,
          external: resolved ?? null,
        });
        continue;
      }
      const kind = declarationKind(node);
      if (!kind || !node.name?.name) continue;
      const name = node.name.name;
      const { locals, references } = inspectGalaxyDeclaration(node);
      const symbol = {
        id: symbols.length,
        file: id,
        name,
        kind,
        line: node.line + 1,
        start: node.pos,
        end: node.end,
        private: node.modifiers?.some((modifier) => modifier.kind === K.StaticKeyword) ?? false,
        locals,
        references: references.map(({ name, kind }) => ({ name, kind })),
      };
      sourceSpans.set(symbol.id, {
        name: [node.name.pos, node.name.end],
        visibility: node.modifiers
          ?.filter((modifier) => modifier.kind === K.StaticKeyword)
          .map((modifier) => [modifier.pos, modifier.end]),
        references: references.map(({ spans, expectedTypes, arities }) => ({
          spans,
          expectedTypes,
          arities,
        })),
      });
      record.symbols.push(symbol.id);
      symbols.push(symbol);
      if (node.kind === K.FunctionDeclaration) functionNodes.set(symbol.id, node);
      if (kind === 'global') {
        const rank = booleanArrayRank(node.type);
        if (rank !== undefined) booleanGlobals.set(symbol.id, rank);
        if (
          nativeWholeMapRegion &&
          !duplicateNativeNames.has('RegionEntireMap') &&
          node.type.kind === K.RegionKeyword &&
          !node.modifiers?.length &&
          node.initializer?.kind === K.CallExpression &&
          node.initializer.expression.name === 'RegionEntireMap' &&
          !node.initializer.arguments.length
        )
          wholeMapRegionGlobals.add(symbol.id);
      }
      if (
        nativeUnitFilter &&
        !duplicateNativeNames.has('UnitFilter') &&
        node.kind === K.VariableDeclaration &&
        node.type.kind === K.UnitfilterKeyword &&
        !node.modifiers?.length &&
        node.initializer?.kind === K.CallExpression &&
        node.initializer.expression.name === 'UnitFilter' &&
        node.initializer.arguments.length === 4 &&
        node.initializer.arguments.every((argument) => isFilterInteger(argument, nativeIntegers))
      )
        unitFilterGlobals.add(symbol.id);
      if (kind === 'prototype') {
        if (
          !symbol.private &&
          node.modifiers?.some((modifier) => modifier.kind === K.NativeKeyword)
        ) {
          if (!nativePrototypes.has(name)) nativePrototypes.set(name, []);
          nativePrototypes.get(name).push(symbol);
        } else otherPrototypes.add(name);
        continue;
      }
      function inspectLiterals(child) {
        if (child.kind === K.StringLiteral && /^[a-z_][a-z_0-9]*$/iu.test(child.value))
          literalCounts.set(child.value, (literalCounts.get(child.value) ?? 0) + 1);
        if (child.kind === K.CallExpression && child.expression?.name === 'TriggerCreate') {
          const callback = child.arguments?.[0];
          triggerCreations.push({
            file: file.fileName,
            line: child.line + 1,
            owner: name,
            callback: callback?.kind === K.StringLiteral ? callback.value : null,
          });
          registrationSites.push({
            owner: symbol.id,
            calleeStart: child.expression.pos,
            arity: child.arguments.length,
            argument: callback?.kind === K.StringLiteral ? [callback.pos, callback.end] : null,
          });
        }
        forEachChild(child, inspectLiterals);
      }
      forEachChild(node, inspectLiterals);
      if (!byName.has(name)) byName.set(name, []);
      byName.get(name).push(symbol);
    }
    return record;
  });
  for (const name of otherPrototypes) nativePrototypes.delete(name);
  const forwardDeclarations = new Map();
  for (const declaration of symbols) {
    if (declaration.kind !== 'prototype' || !otherPrototypes.has(declaration.name)) continue;
    if (!forwardDeclarations.has(declaration.name)) forwardDeclarations.set(declaration.name, []);
    forwardDeclarations.get(declaration.name).push(declaration);
  }
  function hasOnlyMatchingForwardDeclaration(symbol) {
    const declarations = forwardDeclarations.get(symbol.name);
    if (!declarations) return true;
    if (declarations.length !== 1 || declarations[0].file !== symbol.file) return false;
    const declaration = functionNodes.get(declarations[0].id);
    const implementation = functionNodes.get(symbol.id);
    if (
      declaration?.modifiers?.length ||
      implementation?.modifiers?.length ||
      !implementation?.body
    )
      return false;
    const text = sources[symbol.file].text;
    const typeText = ({ pos, end }) => text.slice(pos, end).trim();
    return (
      typeText(declaration.type) === typeText(implementation.type) &&
      declaration.parameters.length === implementation.parameters.length &&
      declaration.parameters.every(({ type, isReference }, index) => {
        const parameter = implementation.parameters[index];
        return (
          !isReference && !parameter.isReference && typeText(type) === typeText(parameter.type)
        );
      })
    );
  }
  const visibleFiles = files.map((_, root) => {
    const seen = new Set([root]);
    for (const id of seen)
      for (const edge of files[id].includes)
        if (edge.targets.length === 1) seen.add(edge.targets[0]);
    return seen;
  });
  // Galaxy also sees public declarations in other files loaded by the same
  // library. Use the prepared include closure, including intermediate files
  // from dependencies, to distinguish it from an unrelated package entry.
  function preparedClosure(roots) {
    const visited = new Set(roots.map(pathKey));
    for (const file of visited)
      for (const include of dependencies.get(file) ?? []) visited.add(include);
    return visited;
  }
  const runtimeScope = files.map(() => []);
  const runtimePaths = files.map(() => []);
  for (const roots of runtimeRoots) {
    const visited = preparedClosure(roots);
    const members = new Set(
      [...visited].map((file) => byPath.get(file)).filter((id) => id !== undefined),
    );
    for (const id of members) {
      runtimeScope[id].push(members);
      runtimePaths[id].push(visited);
    }
  }
  // A source-only unit can have a root that includes several sibling files.
  // Their visible declarations come from those actual include edges, without
  // choosing an arbitrary public definition from the rest of the package.
  const includedFiles = new Set(
    files.flatMap(({ includes }) =>
      includes.flatMap(({ targets }) => (targets.length === 1 ? targets : [])),
    ),
  );
  const detachedScopes = files.map(() => []);
  const detachedPaths = files.map(() => []);
  for (const [id, file] of files.entries()) {
    if (includedFiles.has(id) || runtimeScope[id].length || !file.valid) continue;
    const paths = preparedClosure([...visibleFiles[id]].map((member) => files[member].path));
    const members = new Set(
      [...paths].map((name) => byPath.get(name)).filter((member) => member !== undefined),
    );
    if (members.size < 2 || [...members].some((member) => !files[member].valid)) continue;
    for (const member of members) {
      if (runtimeScope[member].length) continue;
      detachedScopes[member].push(members);
      detachedPaths[member].push(paths);
    }
  }
  const scopesFor = (id) => (runtimeScope[id].length ? runtimeScope[id] : detachedScopes[id]);
  const inactiveIncludeContexts = [];
  const anchoredInactiveFiles = new Set();
  // An explicitly disabled include identifies the environment for a detached
  // source file. It remains inactive in the original script. Only the GUI
  // library can use that environment, and it must still pass its round trip.
  for (const { owner, path } of inactiveIncludes) {
    if (!runtimeScope[owner].length) continue;
    const key = includeKey(path) + '.galaxy';
    const targets = new Set([byPath.get(key), byPath.get('base.sc2data/' + key)]);
    targets.delete(undefined);
    if (targets.size !== 1) continue;
    const [root] = targets;
    if (runtimeScope[root].length || !files[root].valid) continue;
    const branch = preparedClosure([...visibleFiles[root]].map((id) => files[id].path));
    const detached = [...branch].map((name) => byPath.get(name)).filter((id) => id !== undefined);
    if (detached.some((id) => !files[id].valid)) continue;
    const dormant = detached.filter((id) => !runtimeScope[id].length);
    let contextCount = 0;
    for (const context of runtimePaths[owner]) {
      const paths = new Set([...context, ...branch]);
      const members = new Set([...paths].map((name) => byPath.get(name)));
      members.delete(undefined);
      const conflicts = dormant.some((id) =>
        files[id].symbols.some((symbolId) => {
          const symbol = symbols[symbolId];
          return (
            !symbol.private &&
            symbol.kind !== 'prototype' &&
            byName
              .get(symbol.name)
              ?.some(
                (target) => target.id !== symbolId && members.has(target.file) && !target.private,
              )
          );
        }),
      );
      if (conflicts) continue;
      for (const id of dormant) {
        detachedScopes[id].push(members);
        detachedPaths[id].push(paths);
        anchoredInactiveFiles.add(id);
      }
      contextCount++;
    }
    if (contextCount)
      inactiveIncludeContexts.push({
        owner: files[owner].path,
        file: files[root].path,
        contextCount,
      });
  }
  const localPaths = new Map();
  const hasRuntimeRoots = runtimeScope.some((contexts) => contexts.length > 0);
  const canInferDetachedBindings = (id) =>
    hasRuntimeRoots &&
    files[id].valid &&
    !runtimeScope[id].length &&
    !anchoredInactiveFiles.has(id);
  function isIncludedFrom(owner, target) {
    const key = pathKey(target);
    if (!localPaths.has(owner)) localPaths.set(owner, preparedClosure([files[owner].path]));
    const contexts = runtimePaths[owner].length ? runtimePaths[owner] : detachedPaths[owner];
    return (
      localPaths.get(owner).has(key) ||
      (contexts.length > 0 && contexts.every((paths) => paths.has(key)))
    );
  }
  for (const symbol of symbols) {
    const contexts = scopesFor(symbol.file);
    for (const [position, reference] of symbol.references.entries()) {
      const candidates = byName.get(reference.name) ?? [];
      const local = candidates.filter((target) => target.file === symbol.file);
      const included = candidates.filter(
        (target) => !target.private && visibleFiles[symbol.file].has(target.file),
      );
      const inherited = candidates.filter(
        (target) => !target.private && contexts.some((scope) => scope.has(target.file)),
      );
      const external = [...(externalNames.get(reference.name) ?? [])];
      const runtime = runtimeScope[symbol.file].length
        ? inherited
        : inherited.length === 1 &&
            contexts.every((scope) => scope.has(inherited[0].file)) &&
            !external.some((name) =>
              detachedPaths[symbol.file].some((paths) => paths.has(pathKey(name))),
            )
          ? inherited
          : [];
      const visible = local.length ? local : included.length ? included : runtime;
      const targets = visible.length ? visible : candidates.filter((target) => !target.private);
      reference.targets = targets.map((target) => target.id);
      reference.binding =
        visible.length === 1 && (!nativeNames.has(reference.name) || local.length)
          ? 'resolved'
          : targets.length > 1
            ? 'ambiguous'
            : nativeNames.has(reference.name) && !targets.length
              ? 'native'
              : targets.length
                ? 'package'
                : external.length > 1
                  ? 'ambiguous'
                  : external.length
                    ? 'external'
                    : 'unresolved';
      if (external.length && ['external', 'ambiguous'].includes(reference.binding))
        reference.external = external;
      if (
        reference.binding === 'package' &&
        targets.length === 1 &&
        canInferDetachedBindings(symbol.file) &&
        files[targets[0].file].valid &&
        !external.length &&
        !nativeNames.has(reference.name) &&
        !nativePrototypes.has(reference.name) &&
        hasOnlyMatchingForwardDeclaration(targets[0]) &&
        (reference.kind !== 'call' ||
          (targets[0].kind === 'function' &&
            sourceSpans
              .get(symbol.id)
              .references[
                position
              ].arities.every((arity) => arity === functionNodes.get(targets[0].id).parameters.length)))
      ) {
        // A source-only file has no loaded runtime namespace. Reconstruct
        // its missing import only when the package owns one public target.
        reference.binding = 'resolved';
        reference.detachedBinding = true;
      }
      if (reference.kind === 'call' && reference.binding === 'unresolved') {
        const prototypes = nativePrototypes.get(reference.name);
        if (prototypes?.length !== 1) continue;
        const [prototype] = prototypes;
        if (
          files[prototype.file].valid &&
          (visibleFiles[symbol.file].has(prototype.file) ||
            (contexts.length && contexts.every((context) => context.has(prototype.file))))
        ) {
          reference.binding = 'embedded-native';
          reference.targets = [prototype.id];
        }
      }
    }
    if (symbol.kind === 'global')
      for (const { targets } of symbol.references)
        for (const target of targets) unitFilterGlobals.delete(target);
  }
  const triggerCallbacks = new Map();
  const unboundTriggerOwners = new Set();
  const callbackCounts = new Map();
  const callbackArguments = new Map();
  for (const [i, site] of registrationSites.entries()) {
    const owner = symbols[site.owner];
    const position = owner.references.findIndex(
      (reference) => reference.name === 'TriggerCreate' && reference.kind === 'call',
    );
    const reference = owner.references[position];
    if (
      reference?.binding !== 'native' ||
      !sourceSpans
        .get(owner.id)
        .references[position].spans.some(([start]) => start === site.calleeStart)
    )
      continue;
    const { callback } = triggerCreations[i];
    const targets = (byName.get(callback) ?? []).filter(({ private: local }) => !local);
    const direct = visibleFiles[owner.file];
    const available = scopesFor(owner.file);
    const contexts = available.length ? available : [direct];
    let symbol;
    for (const context of contexts) {
      const visible = targets.filter(({ file }) => direct.has(file) || context.has(file));
      if (visible.length !== 1 || (symbol && visible[0] !== symbol)) {
        symbol = undefined;
        break;
      }
      [symbol] = visible;
    }
    const declaration = symbol && functionNodes.get(symbol.id);
    if (
      !nativeTriggerConstructor ||
      duplicateNativeNames.has('TriggerCreate') ||
      site.arity !== 1 ||
      !site.argument ||
      externalNames.has(callback) ||
      symbol?.kind !== 'function' ||
      !files[symbol.file].valid ||
      declaration.type.kind !== K.BoolKeyword ||
      declaration.parameters.length !== 2 ||
      declaration.parameters.some(
        ({ type, isReference }) => type.kind !== K.BoolKeyword || isReference,
      )
    ) {
      unboundTriggerOwners.add(owner.id);
      continue;
    }
    if (!triggerCallbacks.has(owner.id)) triggerCallbacks.set(owner.id, []);
    triggerCallbacks.get(owner.id).push({ target: symbol.id, ...triggerCreations[i] });
    callbackCounts.set(callback, (callbackCounts.get(callback) ?? 0) + 1);
    if (!callbackArguments.has(owner.id)) callbackArguments.set(owner.id, []);
    callbackArguments.get(owner.id).push({
      span: site.argument,
      target: symbol.id,
      callback,
    });
  }
  const computedCallback = triggerCreations.some(({ callback }) => callback === null);
  // An identifier can change only when we own every literal use of its name.
  const renamableCallbacks = new Set(
    computedCallback
      ? []
      : [...callbackCounts]
          .filter(([name, count]) => count === literalCounts.get(name))
          .filter(([name]) => {
            const use = new RegExp(`\\b${name}\\b`, 'u');
            return !externalSources.some(({ text }) => use.test(text));
          })
          .map(([name]) => name),
  );
  const projectedNames = new Map();
  const contexts = new Set([...visibleFiles, ...runtimeScope.flat(), ...detachedScopes.flat()]);
  const namesInSource = new Set(symbols.map(({ name }) => name));
  for (const symbol of symbols) {
    for (const { name } of symbol.locals) namesInSource.add(name);
    for (const { name } of symbol.references) namesInSource.add(name);
  }
  if (!computedCallback) {
    for (const [name, group] of byName) {
      if (
        group.length < 2 ||
        (literalCounts.has(name) && !renamableCallbacks.has(name)) ||
        new Set(group.map((symbol) => symbol.file)).size !== group.length ||
        group.some((symbol) => symbol.kind !== group[0].kind)
      )
        continue;
      const publicOwners = group.filter((symbol) => !symbol.private).map((symbol) => symbol.file);
      if (
        publicOwners.length > 1 &&
        [...contexts].some(
          (context) => publicOwners.filter((owner) => context.has(owner)).length > 1,
        )
      )
        continue;
      for (const symbol of group) {
        const alias = `RecoveryScope_${symbol.id.toString(16)}_${name}`;
        if (!namesInSource.has(alias) && !nativeNames.has(alias) && !externalNames.has(alias))
          projectedNames.set(symbol.id, alias);
      }
    }
  }
  return {
    files,
    symbols,
    byName,
    triggerCreations,
    inactiveIncludeContexts,
    triggerCallbacks,
    callbackArguments,
    renamableCallbacks,
    unboundTriggerOwners,
    sourceSpans,
    projectedNames,
    nativePrototypes,
    otherPrototypes,
    isIncludedFrom,
    canInferDetachedBindings,
    functionNodes,
    booleanGlobals,
    unitFilterGlobals,
    wholeMapRegionGlobals,
    literalNames: literalCounts,
    nativeIntegers,
    gameFilterDeclarations,
    canKeepPrivateFunctionName: (symbol) =>
      symbol.private &&
      symbol.kind === 'function' &&
      byName.get(symbol.name)?.length === 1 &&
      !nativeNames.has(symbol.name) &&
      !nativePrototypes.has(symbol.name) &&
      !otherPrototypes.has(symbol.name) &&
      !externalNames.has(symbol.name),
    hasName: (name) => namesInSource.has(name) || nativeNames.has(name) || externalNames.has(name),
  };
}
