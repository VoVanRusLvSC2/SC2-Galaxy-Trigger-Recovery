import { parseGalaxySource } from '../conversion/runtime-event-public-alias/galaxy-to-trigger.standard-getter.mjs';
import { SyntaxKind as K } from '../sdk/core/modules/galaxy/language-core/types.js';
import { forEachChild } from '../sdk/core/modules/galaxy/language-core/utils.js';

const emptyValues = new Map([
  [K.UnitKeyword, ['unit', 'null']],
  [K.StringKeyword, ['string', 'null']],
  [K.FixedKeyword, ['fixed', '0.0']],
  [K.IntKeyword, ['int', '0']],
]);

function unwrap(node) {
  while (node?.kind === K.ParenthesizedExpression) node = node.expression;
  return node;
}

// Galaxy evaluates unary ! differently for strings. In the tested engine,
// negating an untouched default string local is false. Abandon this proof
// after any reachable reference, since a call could take the local by ref.
function negatedDefaultStrings(fn) {
  const untouched = new Set();
  const conditions = new Map();
  function forget(node) {
    if (!node || !untouched.size) return;
    if (node.kind === K.Identifier) untouched.delete(node.name);
    if (node.kind === K.IfStatement) {
      const condition = unwrap(node.expression);
      if (condition.kind === K.FalseKeyword || condition.kind === K.TrueKeyword) {
        forget(condition.kind === K.FalseKeyword ? node.elseStatement : node.thenStatement);
        return;
      }
    }
    forEachChild(node, forget);
  }
  for (const statement of fn.body.statements) {
    if (statement.kind === K.VariableDeclaration) {
      forget(statement.initializer);
      if (
        statement.type.kind === K.StringKeyword &&
        !statement.initializer &&
        !statement.modifiers?.length
      )
        untouched.add(statement.name.name);
      continue;
    }
    if (statement.kind === K.IfStatement) {
      const condition = unwrap(statement.expression);
      if (
        condition.kind === K.PrefixUnaryExpression &&
        condition.operator.kind === K.ExclamationToken
      ) {
        const operand = unwrap(condition.operand);
        if (operand.kind === K.Identifier && untouched.has(operand.name))
          conditions.set(condition, operand.name);
      }
    }
    forget(statement);
  }
  return conditions;
}

// These conversions were checked in the SC2 5.0.17.98745 engine.
// An identifier or a bound function call is evaluated exactly once.
export function projectTypedConditions(
  text,
  boundReturns,
  { verifiedDefaultStrings = false, verifiedOrderTruthiness = false } = {},
) {
  const condition = boundReturns?.size
    ? /\b(?:if|while)\s*\(/u
    : /\b(?:if|while)\s*\(\s*\(*\s*!?\s*[A-Za-z_]\w*\s*\)/u;
  if (!condition.test(text)) return;
  const ast = parseGalaxySource(text, 'PreviewTypedConditions.galaxy');
  const [fn] = ast.statements;
  if (ast.parseDiagnostics.length || ast.statements.length !== 1 || !fn?.body) return;
  const scopes = [new Map(fn.parameters.map(({ name, type }) => [name.name, type.kind]))];
  const edits = [];
  const untouched =
    verifiedDefaultStrings && /!\s*(?:\(\s*)*[A-Za-z_]/u.test(text)
      ? negatedDefaultStrings(fn)
      : new Map();
  function typeOf(name) {
    for (let index = scopes.length - 1; index >= 0; index--)
      if (scopes[index].has(name)) return scopes[index].get(name);
  }
  function conditionType(expression) {
    if (expression.kind === K.Identifier) return typeOf(expression.name);
    const callee = expression.expression;
    if (
      expression.kind === K.CallExpression &&
      callee.kind === K.Identifier &&
      typeOf(callee.name) === undefined
    ) {
      const declaration = boundReturns?.get(callee.name);
      if (declaration?.arity === expression.arguments.length) return declaration.type;
    }
  }
  function visit(node) {
    if (node.kind === K.VariableDeclaration) {
      scopes.at(-1).set(node.name.name, node.type.kind);
      return;
    }
    if ([K.IfStatement, K.WhileStatement, K.DoStatement].includes(node.kind)) {
      const expression = unwrap(node.expression);
      const kind = conditionType(expression);
      const neutral =
        kind === K.OrderKeyword && verifiedOrderTruthiness
          ? ['order', 'null']
          : emptyValues.get(kind);
      if (untouched.has(expression)) {
        edits.push({
          start: expression.pos,
          end: expression.end,
          name: untouched.get(expression),
          type: 'string',
          value: 'null',
          replacement: 'false',
        });
      } else if (neutral) {
        const [type, value] = neutral;
        const name =
          expression.kind === K.Identifier
            ? expression.name
            : text.slice(expression.pos, expression.end);
        edits.push({ start: expression.pos, end: expression.end, name, type, value });
      }
    }
    const block = node.kind === K.Block || node.kind === K.ForStatement;
    if (block) scopes.push(new Map());
    forEachChild(node, visit);
    if (block) scopes.pop();
  }
  visit(fn.body);
  if (!edits.length) return;
  edits.sort((a, b) => a.start - b.start);
  let projected = text;
  for (const { start, end, name, value, replacement } of edits.toReversed())
    projected =
      projected.slice(0, start) + (replacement ?? `(${name}\n != ${value})`) + projected.slice(end);
  return {
    text: projected,
    conditions: edits.map(({ name, type, value, replacement }) => ({
      name,
      type,
      value,
      ...(replacement ? { negatedDefault: replacement } : {}),
    })),
  };
}
