import { parseGalaxySource } from '../conversion/runtime-event-public-alias/galaxy-to-trigger.standard-getter.mjs';
import { SyntaxKind as K } from '../sdk/core/modules/galaxy/language-core/types.js';
import { forEachChild } from '../sdk/core/modules/galaxy/language-core/utils.js';
import { lowerClosedIntegerExpressions } from '../conversion/implicit-gui-localization/closed-integer-expressions.preset-aware.mjs';

export function foldConstantIntegerInitializer(text, { allowIntegerDivision = false } = {}) {
  if (!/^\s*const\b/u.test(text)) return;
  const ast = parseGalaxySource(text, 'PreviewConstant.galaxy');
  const [node] = ast.statements;
  if (
    ast.parseDiagnostics.length ||
    ast.statements.length !== 1 ||
    node?.kind !== K.VariableDeclaration ||
    node.type.kind !== K.IntKeyword ||
    node.modifiers?.length !== 1 ||
    node.modifiers[0].kind !== K.ConstKeyword ||
    !node.initializer ||
    node.initializer.kind === K.NumericLiteral
  )
    return;
  const { pos, end } = node.initializer;
  const { proof } = lowerClosedIntegerExpressions(text, undefined, { allowIntegerDivision });
  const [edit] = proof.edits;
  if (proof.edits.length !== 1 || edit.start !== pos || edit.end !== end) return;
  return {
    text: text.slice(0, pos) + edit.value + text.slice(end),
    source: edit.before,
    value: edit.value,
  };
}

export function resolveConstantIntegerInitializer(text, constants, options) {
  if (!/^\s*const\s+int\b/u.test(text)) return;
  const ast = parseGalaxySource(text, 'BoundPreviewConstant.galaxy');
  const [node] = ast.statements;
  if (
    ast.parseDiagnostics.length ||
    ast.statements.length !== 1 ||
    node?.kind !== K.VariableDeclaration ||
    node.type.kind !== K.IntKeyword ||
    node.modifiers?.length !== 1 ||
    node.modifiers[0].kind !== K.ConstKeyword ||
    !node.initializer
  )
    return;
  const { pos, end } = node.initializer;
  const source = text.slice(pos, end);
  const edits = [];
  const pending = [node.initializer];
  while (pending.length) {
    const expression = pending.pop();
    if (expression.kind === K.NumericLiteral) continue;
    if (expression.kind === K.Identifier) {
      const value = constants.get(expression.name);
      if (value === undefined) return;
      edits.push({ start: expression.pos - pos, length: expression.name.length, value });
    } else if (expression.kind === K.ParenthesizedExpression) {
      pending.push(expression.expression);
    } else if (expression.kind === K.PrefixUnaryExpression) {
      pending.push(expression.operand);
    } else if (expression.kind === K.BinaryExpression) {
      pending.push(expression.left, expression.right);
    } else {
      return;
    }
  }
  let expression = source;
  for (const { start, length, value } of edits.sort((a, b) => b.start - a.start))
    expression = expression.slice(0, start) + '(' + value + ')' + expression.slice(start + length);
  // Unary plus also proves a bare literal or a single bound constant.
  const resolved = foldConstantIntegerInitializer(
    'const int value = +(' + expression + ');',
    options,
  );
  if (!resolved) return;
  return {
    text:
      node.initializer.kind === K.NumericLiteral
        ? text
        : text.slice(0, pos) + resolved.value + text.slice(end),
    source,
    value: resolved.value,
  };
}

export function resolveGlobalArrayExtents(text, constants) {
  if (!constants.size || !/\[\s*[a-z_]/iu.test(text)) return;
  const ast = parseGalaxySource(text, 'BoundArrayExtents.galaxy');
  const [declaration] = ast.statements;
  if (
    ast.parseDiagnostics.length ||
    ast.statements.length !== 1 ||
    declaration?.kind !== K.VariableDeclaration
  )
    return;
  const edits = [];
  for (let type = declaration.type; type.kind === K.ArrayType; type = type.elementType) {
    const size = type.size;
    if (size.kind !== K.Identifier) continue;
    const bound = constants.get(size.name);
    if (!/^[1-9][0-9]{0,9}$/u.test(bound) || Number(bound) > 2147483647) continue;
    const end = size.pos + size.name.length;
    if (text.slice(size.pos, end) === size.name)
      edits.push({ start: size.pos, end, name: size.name, length: bound });
  }
  if (!edits.length) return;
  let normalized = text;
  for (const { start, end, length } of edits.sort((a, b) => b.start - a.start))
    normalized = normalized.slice(0, start) + length + normalized.slice(end);
  return { text: normalized, extents: edits.map(({ name, length }) => ({ name, length })) };
}

export function decimalHexLiterals(text) {
  if (!/0[xX][0-9a-f]/iu.test(text)) return;
  const ast = parseGalaxySource(text, 'PreviewIntegers.galaxy');
  if (ast.parseDiagnostics.length) return;
  const edits = [];
  function visit(node) {
    if (
      node.kind === K.NumericLiteral &&
      /^0[xX][0-9a-fA-F]{1,8}$/u.test(node.text) &&
      /^(?:0|[1-9][0-9]{0,9})$/u.test(node.value) &&
      Number(node.value) <= 2147483647 &&
      Number(node.text) === Number(node.value) &&
      text.slice(node.pos, node.end) === node.text
    )
      edits.push({ start: node.pos, end: node.end, value: node.value });
    forEachChild(node, visit);
  }
  visit(ast);
  if (!edits.length) return;
  let output = text;
  for (const { start, end, value } of edits.toReversed())
    output = output.slice(0, start) + value + output.slice(end);
  return { text: output, literals: edits.length };
}

export function immutableIntegerLiteral(node) {
  if (
    node.kind !== K.VariableDeclaration ||
    node.type.kind !== K.IntKeyword ||
    node.modifiers?.length !== 1 ||
    node.modifiers[0].kind !== K.ConstKeyword ||
    node.initializer?.kind !== K.NumericLiteral
  )
    return;
  const literal = node.initializer.value;
  if (/^(0|[1-9][0-9]{0,9})$/u.test(literal) && Number(literal) <= 2147483647)
    return String(literal);
}

export function withoutImplicitGlobalDefault(text, proof) {
  if (
    !proof?.guiVariableRetained ||
    !proof.noRuntimeResetIntroduced ||
    !(
      (proof.type === 'bool' && proof.literal === 'false') ||
      (proof.type === 'trigger' && proof.literal === 'null')
    )
  )
    return;
  const ast = parseGalaxySource(text, 'DefaultGlobal.galaxy');
  const [node] = ast.statements;
  if (
    ast.parseDiagnostics.length ||
    ast.statements.length !== 1 ||
    node.kind !== K.VariableDeclaration ||
    node.name.name !== proof.name ||
    node.modifiers?.length ||
    node.type.kind !== (proof.type === 'bool' ? K.BoolKeyword : K.TriggerKeyword) ||
    node.initializer?.kind !== (proof.literal === 'false' ? K.FalseKeyword : K.NullKeyword)
  )
    return;
  return text.slice(0, node.name.end) + text.slice(node.initializer.end);
}

// Normalize no-op statements, the Editor's else-if block, and declared
// constants in value positions. The full normalized source still round-trips.
export function normalizeConstantsAndElseIf(text, constants) {
  const ast = parseGalaxySource(text, 'RecoveredControlFlow.galaxy');
  const [fn] = ast.statements;
  if (ast.parseDiagnostics.length || ast.statements.length !== 1 || !fn?.body) return;
  const edits = [];
  const replaced = new Set();
  let elseIfBlocks = 0;
  let emptyStatements = 0;
  const scopes = [new Set(fn.parameters.map(({ name }) => name.name))];
  const shadowed = (name) => scopes.some((scope) => scope.has(name));
  const writeOperators = new Set([
    K.EqualsToken,
    K.PlusEqualsToken,
    K.MinusEqualsToken,
    K.AsteriskEqualsToken,
    K.SlashEqualsToken,
    K.PercentEqualsToken,
    K.AmpersandEqualsToken,
    K.BarEqualsToken,
    K.CaretEqualsToken,
    K.LessThanLessThanEqualsToken,
    K.GreaterThanGreaterThanEqualsToken,
  ]);
  function walk(node, parent, writable = false) {
    if (node.kind === K.EmptyStatement && parent?.kind === K.Block && text[node.pos] === ';') {
      edits.push({ start: node.pos, end: node.pos + 1, value: '' });
      emptyStatements++;
      return;
    }
    if (node.kind === K.VariableDeclaration) {
      if (node.initializer) walk(node.initializer, node);
      scopes.at(-1).add(node.name.name);
      return;
    }
    if (node.kind === K.IfStatement && node.elseStatement?.kind === K.IfStatement) {
      const branch = node.elseStatement;
      edits.push({ start: branch.pos, end: branch.pos, value: '{ ' });
      // The scanner's end offset can include a trailing line comment.
      edits.push({ start: branch.end, end: branch.end, value: '\n}' });
      elseIfBlocks++;
    }
    if (
      node.kind === K.Identifier &&
      !writable &&
      constants.has(node.name) &&
      !shadowed(node.name) &&
      !(parent?.kind === K.PropertyAccessExpression && parent.name === node) &&
      !(parent?.kind === K.CallExpression && parent.expression === node)
    ) {
      edits.push({
        start: node.pos,
        end: node.pos + node.name.length,
        value: constants.get(node.name),
      });
      replaced.add(node.name);
    }
    const block = node.kind === K.Block || node.kind === K.ForStatement;
    if (block) scopes.push(new Set());
    forEachChild(node, (child) => {
      const mutatedOperand =
        (node.kind === K.PrefixUnaryExpression || node.kind === K.PostfixUnaryExpression) &&
        (node.operator.kind === K.PlusPlusToken || node.operator.kind === K.MinusMinusToken);
      walk(
        child,
        node,
        writable ||
          mutatedOperand ||
          (node.kind === K.BinaryExpression &&
            node.left === child &&
            writeOperators.has(node.operatorToken.kind)),
      );
    });
    if (block) scopes.pop();
  }
  walk(fn.body);
  if (!edits.length) return;
  for (const { start, end, value } of edits.sort((a, b) => b.start - a.start || b.end - a.end))
    text = text.slice(0, start) + value + text.slice(end);
  return { text, constants: [...replaced], elseIfBlocks, emptyStatements };
}
