import { createHash } from 'node:crypto';
import sax from '../vendor/sax/lib/sax.js';
import { readStringLiteralValue } from '../types/string-literal-value.mjs';
import {
  SyntaxKind as K,
  Printer,
  forEachChild,
} from '../sdk/array-values/modules/galaxy/language-core/index.js';

const sha = (text) => createHash('sha256').update(text).digest('hex');
const printer = new Printer();
const attributes = (node, keys) => Object.keys(node.attributes).every((key) => keys.includes(key));

function hasOnlyChildren(xml, node) {
  let at = node.openEnd;
  for (const child of node.children) {
    if (xml.slice(at, child.start).trim()) return false;
    at = child.end;
  }
  return !xml.slice(at, node.closeStart).trim();
}

function textField(xml, node) {
  if (node.children.length || !attributes(node, [])) return;
  let text = '';
  const parser = sax.parser(true);
  parser.ontext = parser.oncdata = (value) => {
    text += value;
  };
  parser.write(xml.slice(node.start, node.end)).close();
  return text;
}

function directCalls(node, name) {
  if (
    node?.kind !== K.FunctionDeclaration ||
    node.name.name !== name ||
    node.type.kind !== K.VoidKeyword ||
    node.modifiers?.length ||
    node.parameters.length ||
    !node.body
  )
    return;
  const calls = node.body.statements.map((statement) => {
    const call = statement.expression;
    return statement.kind === K.ExpressionStatement &&
      call?.kind === K.CallExpression &&
      !call.arguments.length &&
      call.expression.kind === K.Identifier
      ? call.expression
      : undefined;
  });
  if (calls.every(Boolean)) return calls;
}

/** The Editor wraps a single Custom Script initializer in two empty call frames.
 * Recognize only the complete envelope and its exact authored script. All trigger
 * logic comes from the inner source; the archive and strict reference stay original. */
export function projectEmbeddedMapStartup({ script, xml, parseGalaxy, parseXml }) {
  if (
    !xml ||
    !script.includes('InitCustomScript') ||
    !xml.includes('<InitFunc>') ||
    xml.includes('<!--')
  )
    return;
  let document;
  try {
    document = parseXml(xml);
  } catch {
    return;
  }
  const [root, custom] = document.children;
  const [item] = root?.children ?? [];
  if (
    document.tag !== 'TriggerData' ||
    document.children.length !== 2 ||
    !attributes(document, ['Version']) ||
    root?.tag !== 'Root' ||
    root.children.length !== 1 ||
    !attributes(root, []) ||
    item?.tag !== 'Item' ||
    item.children.length ||
    item.attributes.Type !== 'CustomScript' ||
    !attributes(item, ['Type', 'Id']) ||
    custom?.tag !== 'Element' ||
    custom.attributes.Type !== 'CustomScript' ||
    custom.children.length !== 2 ||
    !attributes(custom, ['Type', 'Id']) ||
    !/^[0-9a-f]{8}$/iu.test(custom.attributes.Id ?? '') ||
    custom.attributes.Id !== item.attributes.Id
  )
    return;
  if (![document, root, item, custom].every((node) => hasOnlyChildren(xml, node))) return;
  const code = custom.children.find((node) => node.tag === 'ScriptCode');
  const callback = custom.children.find((node) => node.tag === 'InitFunc');
  if (!code || !callback) return;
  const authored = textField(xml, code);
  const entry = textField(xml, callback)?.trim();
  if (
    !authored ||
    !entry ||
    !/^[A-Za-z_]\w*$/u.test(entry) ||
    ['InitMap', 'InitCustomScript', 'InitLibs', 'InitGlobals', 'InitTriggers'].includes(entry)
  )
    return;

  const source = parseGalaxy(script, 'MapScript.galaxy');
  const inner = parseGalaxy(authored, 'EmbeddedMapScript.galaxy');
  if (source.parseDiagnostics.length || inner.parseDiagnostics.length) return;
  const outer = source.statements;
  const first = outer[0];
  const nested = outer.slice(1, -2);
  const start = nested[0];
  const native = (node, name) =>
    node?.kind === K.IncludeStatement &&
    node.path.value.replace(/\.galaxy$/iu, '').toLowerCase() === name;
  if (
    !native(first, 'triggerlibs/natives') ||
    !native(start, 'triggerlibs/nativelib') ||
    nested.slice(1).some((node) => node.kind === K.IncludeStatement) ||
    nested.length !== inner.statements.length ||
    nested.some(
      (node, index) => printer.printNode(node) !== printer.printNode(inner.statements[index]),
    )
  )
    return;
  const innerEntry = nested.at(-1);
  const calls = directCalls(innerEntry, entry)
    ?.map((call) => call.name)
    .join(',');
  if (calls !== 'InitLibs,InitTriggers' && calls !== 'InitLibs,InitGlobals,InitTriggers') return;
  const customCalls = directCalls(outer.at(-2), 'InitCustomScript');
  const mapCalls = directCalls(outer.at(-1), 'InitMap');
  if (
    customCalls?.length !== 1 ||
    customCalls[0].name !== entry ||
    mapCalls?.length !== 1 ||
    mapCalls[0].name !== 'InitCustomScript'
  )
    return;

  const reserved = new Set([entry, 'InitCustomScript', 'InitMap']);
  const authorized = new Set([
    innerEntry.name,
    outer.at(-2).name,
    outer.at(-1).name,
    customCalls[0],
    mapCalls[0],
  ]);
  let exposed = false;
  const visit = (node) => {
    const literal = node.kind === K.StringLiteral ? readStringLiteralValue(node.text) : undefined;
    if (
      (node.kind === K.Identifier && reserved.has(node.name) && !authorized.has(node)) ||
      (node.kind === K.StringLiteral &&
        (!literal || literal.value.split(/[^A-Za-z0-9_]+/u).some((name) => reserved.has(name))))
    )
      exposed = true;
    if (!exposed) forEachChild(node, visit);
  };
  visit(source);
  if (exposed) return;

  const name = innerEntry.name;
  if (script.slice(name.pos, name.end) !== entry) return;
  const text =
    script.slice(start.pos, name.pos) + 'InitMap' + script.slice(name.end, innerEntry.end);
  return {
    text,
    proof: {
      kind: 'VERIFIED_EMBEDDED_MAP_STARTUP_PROJECTION',
      sourceSha256: sha(script),
      triggersSha256: sha(xml),
      projectedSha256: sha(text),
      customScriptId: custom.attributes.Id,
      originalCallChain: ['InitMap', 'InitCustomScript', entry],
      startupCalls: calls.split(','),
      originalReferenceRetained: true,
    },
  };
}
