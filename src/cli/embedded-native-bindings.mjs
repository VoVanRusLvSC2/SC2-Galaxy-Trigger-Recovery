import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { getActiveBuild, parseBuildInfo } from '@modkit/blizzard-casc';
import { xmlTree } from '../sdk/array-values/modules/triggers/shared/trigger-document/lossless-xml.js';
import { parseGalaxySource } from '../conversion/runtime-event-public-alias/galaxy-to-trigger.standard-getter.mjs';
import { SyntaxKind as K } from '../sdk/core/modules/galaxy/language-core/types.js';
import { foldConstantIntegerInitializer } from '../verification/constant-and-branch-round-trip.mjs';
import { declaredCarrier } from '../conversion/exact-function-signatures/galaxy-program-context.js';
import { inspectGalaxyDeclaration } from './embedded-galaxy-index.mjs';

const literalKinds = new Set([
  K.NumericLiteral,
  K.StringLiteral,
  K.TrueKeyword,
  K.FalseKeyword,
  K.NullKeyword,
]);
const scalarTypes = new Set([K.IntKeyword, K.FixedKeyword, K.StringKeyword, K.BoolKeyword]);
const supportedNullTypes = new Set([
  K.UnitKeyword,
  K.PointKeyword,
  K.AbilcmdKeyword,
  K.WaveKeyword,
  K.MarkerKeyword,
]);
const describableTypes = new Set([
  ...scalarTypes,
  K.VoidKeyword,
  K.UnitKeyword,
  K.PointKeyword,
  K.TriggerKeyword,
]);

// These ABIs were exercised through the SC2 game client on local probe maps.
// The installed engine must match the tested build. An authored prototype,
// when present, must also match. Only the entries below allow absent prototypes.
const implicitEngineSignatures = new Map([
  ['AISetFilterEnergy', ['void', 'aifilter', 'fixed', 'fixed']],
  ['AISetNukeGhost', ['void', 'int', 'string']],
  ['AISetNukeNukeEffect', ['void', 'int', 'string']],
  ['AISetNukeCloak', ['void', 'int', 'string']],
  ['AISetNukeNukeAbilLink', ['void', 'int', 'string']],
  ['AISetNukeCloakAbilLink', ['void', 'int', 'string']],
  ['AISetNukeCloakRegenRate', ['void', 'int', 'fixed']],
  ['AISetNukeCloakCost', ['void', 'int', 'fixed']],
  ['AISetNukeNukeCastTime', ['void', 'int', 'fixed']],
  ['AISetNukeDamage', ['void', 'int', 'fixed', 'fixed']],
  ['AISetNukeRadiusClose', ['void', 'int', 'fixed', 'fixed']],
  ['AISetNukeRadiusMedium', ['void', 'int', 'fixed', 'fixed']],
  ['AISetNukeRadiusFar', ['void', 'int', 'fixed', 'fixed']],
]);
const verifiedEngine = {
  version: '5.0.17.98745',
  buildKey: '7a5f5cc89bdea88ce578d43e6834dd26',
  executableSha256: '2400f6a90e082320238c01c9f812649366b6597ea528cd4c79372eade5fd5aa8',
  signatures: new Map([
    ['AISetFilterBehaviorCount', ['void', 'aifilter', 'int', 'int', 'string']],
    ['AISetFilterCanAttackEnemy', ['void', 'aifilter', 'int', 'int']],
    ['AISetFilterCanAttackAlly', ['void', 'aifilter', 'bool', 'bool']],
    ['AISetFilterValidPassenger', ['void', 'aifilter', 'unit']],
    ['AIGetBuildingGroup', ['unitgroup', 'int', 'int']],
    ['AIGetClosestUnit', ['unit', 'unit', 'unitgroup', 'bool']],
    ['AIIsFollowingUnit', ['bool', 'unit', 'string']],
    ['AIGetPlayerGroup', ['int', 'unitgroup']],
    ['AIFilterProduction', ['unitgroup', 'unitgroup', 'bool']],
    ['AIFilterPathable', ['unitgroup', 'unitgroup', 'point']],
    ['AIFilterGathering', ['unitgroup', 'unitgroup', 'int', 'fixed']],
    ['AIGetWorkers', ['unitgroup', 'int']],
    ['AIUnitGroupStrength', ['fixed', 'unitgroup']],
    ['AINearbyPlaneTest', ['bool', 'point', 'int', 'fixed', 'int', 'int']],
    ['AIUnitGroupHasRanged', ['bool', 'unitgroup']],
    ['AIUnitGroupHasMelee', ['bool', 'unitgroup']],
    ['AISetTacticalAttackTargetPoint', ['void', 'unit', 'point']],
    ...implicitEngineSignatures,
  ]),
};

export async function verifiedEmbeddedEngineNatives(
  installation,
  buildInfoSha256,
  prototypes,
  undeclaredCalls = new Set(),
  requireProfile = false,
) {
  const inferred = [...implicitEngineSignatures]
    .filter(([name]) => undeclaredCalls.has(name))
    .map(([name, [returns, ...args]]) => {
      const parameters = args.map((type, index) => `${type} argument${index}`).join(', ');
      return {
        name,
        fileName: 'InstalledSC2/VerifiedEngineNatives.galaxy',
        text: `native ${returns} ${name}(${parameters});`,
        implicit: true,
      };
    });
  const recognized = [...prototypes, ...inferred].flatMap((prototype) => {
    const carriers = verifiedEngine.signatures.get(prototype.name);
    if (!carriers) return [];
    const ast = parseGalaxySource(prototype.text, prototype.fileName);
    const [node] = ast.statements;
    if (
      ast.parseDiagnostics.length ||
      ast.statements.length !== 1 ||
      node.kind !== K.FunctionDeclaration ||
      node.name.name !== prototype.name ||
      node.body ||
      node.modifiers?.length !== 1 ||
      node.modifiers[0].kind !== K.NativeKeyword ||
      node.parameters.length !== carriers.length - 1 ||
      declaredCarrier(node.type) !== carriers[0] ||
      node.parameters.some(
        (parameter, index) =>
          parameter.isReference || declaredCarrier(parameter.type) !== carriers[index + 1],
      )
    )
      return [];
    return [
      {
        prototype,
        carriers,
        returnKind: node.type.kind,
        parameterKinds: node.parameters.map(({ type }) => type.kind),
      },
    ];
  });
  const unavailable = { bindings: [], verified: false };
  if (!installation || !buildInfoSha256 || (!recognized.length && !requireProfile))
    return unavailable;

  const { version, buildKey, executableSha256 } = verifiedEngine;
  try {
    const info = await readFile(path.join(installation, '.build.info'));
    if (createHash('sha256').update(info).digest('hex') !== buildInfoSha256) return unavailable;
    const records = parseBuildInfo(info.toString('utf8'));
    if (records.filter(({ active }) => active).length !== 1) return unavailable;
    const active = getActiveBuild(records);
    if (active.version !== version || active.buildKey !== buildKey) return unavailable;
    const executable = path.join(
      installation,
      'Versions',
      `Base${version.split('.').at(-1)}`,
      'SC2_x64.exe',
    );
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(executable)) hash.update(chunk);
    if (hash.digest('hex') !== executableSha256) return unavailable;
  } catch {
    return unavailable;
  }

  return {
    verified: true,
    bindings: recognized.map(({ prototype, carriers, returnKind, parameterKinds }) => ({
      ...prototype,
      kind: 'native',
      stock: false,
      embedded: true,
      returnKind,
      parameterKinds,
      engine: {
        version,
        buildKey,
        executableSha256,
        carriers,
        declarationOrigin: prototype.implicit ? 'installed-engine' : 'source-prototype',
      },
    })),
  };
}

export function concreteGalaxyDeclarations(sources, duplicateSymbols) {
  const pathKey = (fileName) => fileName.replaceAll('\\', '/').toLowerCase();
  const concrete = sources.filter(({ fileName }) => !pathKey(fileName).endsWith('/*.galaxy'));
  return sources.filter(({ fileName, text }) => {
    const label = pathKey(fileName);
    if (!label.endsWith('/*.galaxy')) return true;
    const directory = label.slice(0, -'*.galaxy'.length);
    const ranges = [];
    for (const file of concrete) {
      const path = pathKey(file.fileName);
      if (!file.text || !path.startsWith(directory) || path.slice(directory.length).includes('/'))
        continue;
      const start = text.indexOf(file.text);
      if (start !== -1) ranges.push([start, start + file.text.length]);
    }
    if (!ranges.length) return true;
    let end = 0;
    for (const [start, finish] of ranges.sort((a, b) => a[0] - b[0])) {
      if (text.slice(end, start).trim()) return true;
      end = Math.max(end, finish);
    }
    // A generated concatenation contributes no declaration of its own if
    // concrete files already account for every byte of source in it.
    if (text.slice(end).trim()) return true;
    if (duplicateSymbols)
      for (const node of parseGalaxySource(text, fileName).statements)
        if (node.name?.name) duplicateSymbols.add(node.name.name);
    return false;
  });
}

function literal(node) {
  return (
    node &&
    (literalKinds.has(node.kind) ||
      (node.kind === K.PrefixUnaryExpression &&
        node.operator.kind === K.MinusToken &&
        node.operand.kind === K.NumericLiteral))
  );
}

/** Match stock GUI bindings and collect exact source for callable Galaxy helpers. */
export function embeddedNativeBindings(
  libraries,
  externalSources,
  ownedNames,
  embeddedPrototypes,
  duplicateSymbols = new Set(),
) {
  const nativeDefinitions = new Set();
  const guiDefinitions = new Map();
  const parameterCarriers = new Set();
  const returnCarriers = new Set();
  for (const { triggerData } of libraries) {
    const root = xmlTree(triggerData);
    if (!root.children.some((node) => node.tag === 'Standard' && node.attributes.Id === 'Ntve'))
      continue;
    for (const node of root.children) {
      if (node.tag !== 'Element') continue;
      const type = node.attributes.Type;
      if (type === 'ParamDef' || type === 'FunctionDef') {
        const field = type === 'ParamDef' ? 'ParameterType' : 'ReturnType';
        const carrier = node.children
          .find((child) => child.tag === field)
          ?.children.find((child) => child.tag === 'Type')?.attributes.Value;
        if (carrier) (type === 'ParamDef' ? parameterCarriers : returnCarriers).add(carrier);
      }
      if (type !== 'FunctionDef') continue;
      const identifier = node.children.find((child) => child.tag === 'Identifier');
      if (!identifier) continue;
      const name = triggerData.slice(identifier.openEnd, identifier.closeStart).trim();
      if (node.children.some((child) => child.tag === 'FlagNative')) {
        nativeDefinitions.add(name);
      } else if (
        /^[A-Za-z_][A-Za-z_0-9]*$/.test(name) &&
        node.children.some((child) => child.tag === 'FlagCall') &&
        !node.children.some((child) =>
          ['FlagEvent', 'FlagSubFunctions', 'FlagNoScriptPrefix', 'ScriptCode'].includes(child.tag),
        )
      ) {
        const generated = 'libNtve_gf_' + name;
        const parameters = node.children.filter((child) => child.tag === 'Parameter').length;
        guiDefinitions.set(generated, guiDefinitions.has(generated) ? null : parameters);
      }
    }
  }
  // These are only candidate carriers. The converter still independently
  // verifies the exact call ABI and role before emitting a GUI description.
  const supported = (type, carriers) =>
    describableTypes.has(type?.kind) || carriers.has(declaredCarrier(type));
  const bindings = new Map();
  const guiDeclarations = new Map();
  const nativeDeclarationFile = /(?:^|\/)triggerlibs\/natives\.galaxy$/iu;
  const nativeGuiFile = /(?:^|\/)triggerlibs\/nativelib(_h)?\.galaxy$/iu;
  const record = (name, entry) => {
    if (duplicateSymbols.has(name)) entry.expandedBinding = true;
    if (!bindings.has(name)) {
      bindings.set(name, entry);
      return;
    }
    const previous = bindings.get(name);
    if (previous?.abi && previous.abi === entry.abi) {
      // The engine and AI library can repeat the same native prototype.
      // Prefer the installed native declaration already passed to the converter.
      const preferred = nativeDeclarationFile.test(entry.fileName) ? entry : previous;
      bindings.set(name, { ...preferred, expandedBinding: true });
      return;
    }
    bindings.set(name, null);
  };
  for (const source of externalSources) {
    const { text, fileName } = source;
    const ast = parseGalaxySource(text, fileName);
    if (ast.parseDiagnostics.length) continue;
    for (const node of ast.statements) {
      const name = node.name?.name;
      if (!name || ownedNames.has(name)) continue;
      const modifiers = node.modifiers?.map((item) => item.kind) ?? [];
      if (modifiers.includes(K.StaticKeyword)) continue;
      const nativeGuiPath = nativeGuiFile.exec(fileName);
      if (
        nativeGuiPath &&
        guiDefinitions.get(name) === node.parameters?.length &&
        node.kind === K.FunctionDeclaration &&
        !modifiers.length &&
        Boolean(nativeGuiPath[1]) === !node.body
      ) {
        const signature = [
          declaredCarrier(node.type),
          ...node.parameters.map((parameter) =>
            parameter.isReference ? undefined : declaredCarrier(parameter.type),
          ),
        ];
        if (signature.every(Boolean)) {
          if (!guiDeclarations.has(name)) guiDeclarations.set(name, []);
          guiDeclarations.get(name).push({
            fileName,
            signature: JSON.stringify(signature),
            body: !!node.body,
          });
        }
      }
      if (
        node.kind === K.FunctionDeclaration &&
        !node.body &&
        modifiers.includes(K.NativeKeyword)
      ) {
        const stock = nativeDefinitions.has(name);
        const expandedCarrier =
          !describableTypes.has(node.type?.kind) ||
          node.parameters.some((parameter) => !describableTypes.has(parameter.type?.kind));
        if (
          stock ||
          (supported(node.type, returnCarriers) &&
            node.parameters.every((parameter) => supported(parameter.type, parameterCarriers)))
        ) {
          const carriers = [
            declaredCarrier(node.type),
            ...node.parameters.map((parameter) => declaredCarrier(parameter.type)),
          ];
          record(name, {
            kind: 'native',
            stock,
            expandedBinding: !stock && expandedCarrier,
            fileName,
            text: text.slice(node.pos, node.end),
            returnKind: node.type.kind,
            parameterKinds: node.parameters.map((parameter) => parameter.type.kind),
            abi: carriers.every(Boolean)
              ? JSON.stringify([carriers, node.parameters.map(({ isReference }) => !!isReference)])
              : undefined,
          });
        }
      }
      if (node.kind === K.FunctionDeclaration && node.body) {
        record(name, { kind: 'helper', fileName, text: text.slice(node.pos, node.end), node });
      }
      if (
        node.kind === K.VariableDeclaration &&
        modifiers.includes(K.ConstKeyword) &&
        scalarTypes.has(node.type?.kind) &&
        literal(node.initializer)
      )
        record(name, {
          kind: 'constant',
          fileName,
          text: text.slice(node.pos, node.end),
          type: node.type.kind,
        });
      if (
        node.kind === K.VariableDeclaration &&
        modifiers.length === 1 &&
        modifiers[0] === K.ConstKeyword &&
        node.type?.kind === K.IntKeyword &&
        node.initializer &&
        !literal(node.initializer)
      ) {
        const folded = foldConstantIntegerInitializer(text.slice(node.pos, node.end));
        if (folded) {
          record(name, {
            kind: 'constant',
            fileName,
            text: folded.text,
            initializer: { source: folded.source, value: folded.value },
            expandedBinding: true,
          });
        }
      }
      if (
        node.kind === K.VariableDeclaration &&
        modifiers.length === 1 &&
        modifiers[0] === K.ConstKeyword &&
        supportedNullTypes.has(node.type?.kind) &&
        node.initializer?.kind === K.NullKeyword
      )
        record(name, { kind: 'null-constant', fileName, type: node.type.kind });
    }
  }
  for (const { name, fileName, text } of embeddedPrototypes) {
    if (nativeDefinitions.has(name) && !bindings.has(name) && !ownedNames.has(name))
      bindings.set(name, { kind: 'native', stock: true, embedded: true, fileName, text });
  }
  for (const [name, declarations] of guiDeclarations) {
    if (declarations.length !== 2) continue;
    const [body, header] = declarations[0].body ? declarations : declarations.toReversed();
    if (
      !body.body ||
      header.body ||
      body.signature !== header.signature ||
      header.fileName.toLowerCase().replace(/_h\.galaxy$/u, '.galaxy') !==
        body.fileName.toLowerCase()
    )
      continue;
    bindings.set(name, {
      kind: 'gui-function',
      fileName: body.fileName,
      header: header.fileName,
    });
  }
  return new Map([...bindings].filter(([, binding]) => binding));
}

export function externalHelperReferences(binding) {
  return inspectGalaxyDeclaration(binding.node).references;
}
