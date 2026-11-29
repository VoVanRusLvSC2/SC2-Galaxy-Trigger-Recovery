import { parseGalaxySource } from '../conversion/runtime-event-public-alias/galaxy-to-trigger.standard-getter.mjs';
import { SyntaxKind as K } from '../sdk/core/modules/galaxy/language-core/types.js';
import { forEachChild } from '../sdk/core/modules/galaxy/language-core/utils.js';

function unwrap(node) {
  while (node?.kind === K.ParenthesizedExpression) node = node.expression;
  return node;
}

export function booleanArrayRank(type) {
  let dimensions = 0;
  while (type?.kind === K.ArrayType) {
    dimensions++;
    type = type.elementType;
  }
  if (type?.kind === K.BoolKeyword) return dimensions;
}

// The GUI comparison template emits a comparison to true for a bare flag.
// Only erase that comparison when the visible declaration has type bool.
export function simplifyBooleanConditions(text, booleanGlobals) {
  if (!/==\s*(?:true|false)\b/u.test(text)) return;
  const ast = parseGalaxySource(text, 'RecoveredBooleanConditions.galaxy');
  const [fn] = ast.statements;
  if (ast.parseDiagnostics.length || ast.statements.length !== 1 || !fn?.body) return;
  const edits = [];
  const identities = [];
  const scopes = [
    new Map(fn.parameters.map(({ name, type }) => [name.name, booleanArrayRank(type)])),
  ];
  function visibleRank(name) {
    for (let index = scopes.length - 1; index >= 0; index--) {
      if (scopes[index].has(name)) return scopes[index].get(name);
    }
    return booleanGlobals.get(name);
  }
  function isBoolean(node) {
    let dimensions = 0;
    while (node?.kind === K.ElementAccessExpression) {
      dimensions++;
      node = unwrap(node.expression);
    }
    return node?.kind === K.Identifier && visibleRank(node.name) === dimensions;
  }
  function inspectCondition(node) {
    if (node.kind === K.BinaryExpression && node.operatorToken.kind === K.EqualsEqualsToken) {
      const left = unwrap(node.left);
      const right = unwrap(node.right);
      const literal = left?.kind === K.TrueKeyword || left?.kind === K.FalseKeyword;
      if ([K.TrueKeyword, K.FalseKeyword].includes(right?.kind) && (literal || isBoolean(left))) {
        const value = text.slice(left.pos, left.end);
        const replacement = literal
          ? String(left.kind === right.kind)
          : right.kind === K.TrueKeyword
            ? `(${value}\n)`
            : `(!(${value}\n))`;
        edits.push({ start: node.pos, end: node.end, replacement });
        identities.push(value);
        return;
      }
    }
    forEachChild(node, inspectCondition);
  }
  function walk(node) {
    if (node.kind === K.VariableDeclaration) {
      scopes.at(-1).set(node.name.name, booleanArrayRank(node.type));
      return;
    }
    if (node.kind === K.IfStatement) inspectCondition(node.expression);
    const block = node.kind === K.Block || node.kind === K.ForStatement;
    if (block) scopes.push(new Map());
    forEachChild(node, walk);
    if (block) scopes.pop();
  }
  walk(fn.body);
  if (!edits.length) return;
  for (const { start, end, replacement } of edits.sort((a, b) => b.start - a.start))
    text = text.slice(0, start) + replacement + text.slice(end);
  return { text, identities };
}
