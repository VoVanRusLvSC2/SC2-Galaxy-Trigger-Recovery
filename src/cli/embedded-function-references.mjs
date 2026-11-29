import { SyntaxKind as K } from '../sdk/core/modules/galaxy/language-core/types.js';
import { forEachChild } from '../sdk/core/modules/galaxy/language-core/utils.js';

const galaxyTypes = new Map([
  [K.BoolKeyword, ['bool', 'false']],
  [K.FixedKeyword, ['fixed', '0.0']],
  [K.IntKeyword, ['int', '0']],
  [K.StringKeyword, ['string', '""']],
  [K.UnitKeyword, ['unit', 'null']],
  [K.VoidKeyword, ['void', '']],
]);

function signature(node) {
  if (!galaxyTypes.has(node.type.kind)) return;
  const params = node.parameters.map(({ type, isReference }) =>
    isReference || type.kind === K.VoidKeyword ? undefined : galaxyTypes.get(type.kind)?.[0],
  );
  if (params.some((type) => !type)) return;
  const [result, emptyResult] = galaxyTypes.get(node.type.kind);
  return { result, params, emptyResult, key: JSON.stringify([result, params]) };
}

function visit(node, callback, parent) {
  callback(node, parent);
  forEachChild(node, (child) => visit(child, callback, node));
}

function span(node, text) {
  return { start: node.pos, end: node.end, text };
}

function boundAt(index, owner, node, kind) {
  const position = owner.references.findIndex(
    (ref, i) =>
      ref.binding === 'resolved' &&
      ref.kind === kind &&
      ref.name === node.name &&
      index.sourceSpans.get(owner.id).references[i].spans.some(([start]) => start === node.pos),
  );
  if (position !== -1) return owner.references[position].targets[0];
}

// In the detached library, a function reference whose value is used only as
// a callee can travel as an integer. Each observed direct call contributes
// exactly one typed callback to the dispatch table. Escaping references and
// unproved call sites cannot enter the same projected library.
export function planEmbeddedFunctionReferences(index, externalSources) {
  const receivers = new Map();
  const callers = new Map();
  const refused = new Set();
  if (index.triggerCreations.some(({ callback }) => callback === null))
    return { receivers, callers, refused };
  for (const receiver of index.symbols) {
    const fn = index.functionNodes.get(receiver.id);
    if (!fn?.body || !index.files[receiver.file].valid) continue;
    const pointers = fn.parameters.filter(
      ({ type }) => type.kind === K.MappedType && type.returnType.kind === K.FuncrefKeyword,
    );
    if (pointers.length !== 1) continue;
    const parameter = pointers[0];
    const [prototype] = parameter.type.typeArguments;
    const externalUse = new RegExp(`\\b${receiver.name}\\b`, 'u');
    if (
      parameter.isReference ||
      parameter.type.typeArguments.length !== 1 ||
      prototype.kind !== K.Identifier ||
      index.byName.get(receiver.name).length !== 1 ||
      index.literalNames.has(receiver.name) ||
      externalSources.some(({ text }) => externalUse.test(text))
    )
      continue;
    const prototypes = index.files[receiver.file].symbols
      .map((id) => index.symbols[id])
      .filter((symbol) => symbol.kind === 'prototype' && symbol.name === prototype.name);
    if (prototypes.length !== 1 || index.byName.has(prototype.name)) continue;
    const declared = index.functionNodes.get(prototypes[0].id);
    const abi = signature(declared);
    if (!abi || declared.modifiers?.length) continue;
    const name = 'RecoveryInvoke_' + receiver.id.toString(16) + '_' + receiver.name;
    if (index.hasName(name)) continue;
    const edits = [span(parameter.type, 'int')];
    let escape = false;
    visit(fn.body, (node, parent) => {
      if (node.kind !== K.Identifier || node.name !== parameter.name.name) return;
      if (
        parent.kind !== K.CallExpression ||
        parent.expression !== node ||
        parent.arguments.length !== abi.params.length
      ) {
        escape = true;
        return;
      }
      if (!parent.arguments.length) {
        const closingParen = parent.syntaxTokens?.findLast(
          ({ kind }) => kind === K.CloseParenToken,
        );
        if (!closingParen) {
          escape = true;
          return;
        }
        edits.push(span(node, name), {
          start: closingParen.pos,
          end: closingParen.pos,
          text: node.name,
        });
      } else {
        edits.push(span(node, name), {
          start: parent.arguments[0].pos,
          end: parent.arguments[0].pos,
          text: node.name + ', ',
        });
      }
    });
    if (escape || edits.length === 1) continue;
    const position = fn.parameters.indexOf(parameter);
    const uses = [];
    const invalid = new Set();
    for (const owner of index.symbols) {
      const refs = owner.references.filter(
        (ref) => ref.name === receiver.name && ref.targets.includes(receiver.id),
      );
      if (!refs.length) continue;
      const caller = index.functionNodes.get(owner.id);
      if (!caller?.body || refs.some((ref) => ref.kind !== 'call' || ref.binding !== 'resolved')) {
        invalid.add(owner.id);
        continue;
      }
      const byStart = new Map();
      visit(caller.body, (node) => {
        if (node.kind === K.CallExpression && node.expression.name === receiver.name)
          byStart.set(node.expression.pos, node);
      });
      const starts = index.sourceSpans.get(owner.id).references[owner.references.indexOf(refs[0])]
        .spans;
      for (const [start] of starts) {
        const call = byStart.get(start);
        const argument = call?.arguments[position];
        const target =
          argument?.kind === K.Identifier ? boundAt(index, owner, argument, 'symbol') : undefined;
        const callback = index.functionNodes.get(target);
        if (
          call?.arguments.length !== fn.parameters.length ||
          !callback?.body ||
          signature(callback)?.key !== abi.key
        ) {
          invalid.add(owner.id);
          break;
        }
        uses.push({ owner: owner.id, target, argument });
      }
    }
    const accepted = uses.filter(({ owner }) => !invalid.has(owner));
    if (!accepted.length || invalid.has(receiver.id)) continue;
    const targets = [...new Set(accepted.map(({ target }) => target))].sort((a, b) => a - b);
    const tags = new Map(targets.map((target, i) => [target, i + 1]));
    receivers.set(receiver.id, { name, abi, edits, prototype: prototype.name });
    for (const id of invalid) refused.add(id);
    for (const { owner, target, argument } of accepted) {
      if (!callers.has(owner)) callers.set(owner, []);
      const tag = tags.get(target);
      callers
        .get(owner)
        .push({ receiver: receiver.id, target, tag, edit: span(argument, String(tag)) });
    }
  }
  return { receivers, callers, refused };
}

export function functionReferenceDispatcher({ name, abi }, cases, nameOf) {
  const targetNames = new Set(cases.map(({ target }) => nameOf(target)));
  function parameterName(initial) {
    let available = initial;
    while (targetNames.has(available)) available += '_';
    return available;
  }
  const selector = parameterName('selector');
  const args = abi.params.map((_, position) => parameterName('argument' + position));
  const declaration = ['int ' + selector, ...abi.params.map((type, i) => type + ' ' + args[i])];
  const checks = [...cases]
    .sort((a, b) => a.tag - b.tag)
    .map(({ tag, target }) => {
      const call = nameOf(target) + '(' + args.join(', ') + ')';
      const body = abi.result === 'void' ? call + '; return;' : 'return ' + call + ';';
      return `    if (${selector} == ${tag}) { ${body} }`;
    });
  const fallback = abi.result === 'void' ? 'return;' : 'return ' + abi.emptyResult + ';';
  return `${abi.result} ${name}(${declaration.join(', ')}) {\n${checks.join('\n')}\n    ${fallback}\n}`;
}
