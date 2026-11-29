import { parseGalaxySource } from '../conversion/runtime-event-public-alias/galaxy-to-trigger.standard-getter.mjs';
import { SyntaxKind as K } from '../sdk/core/modules/galaxy/language-core/types.js';
import { forEachChild } from '../sdk/core/modules/galaxy/language-core/utils.js';

function binary(node, operator) {
  while (node?.kind === K.ParenthesizedExpression) node = node.expression;
  if (node?.kind === K.BinaryExpression && node.operatorToken.kind === operator) return node;
}

const nameOf = (node) => (node?.kind === K.Identifier ? node.name : undefined);
const decimal = (node) => {
  if (node?.kind === K.NumericLiteral && /^(?:0|[1-9][0-9]*)$/u.test(node.value))
    return Number(node.value);
};

function guardBound(condition, counter, step) {
  const either = binary(condition, K.BarBarToken);
  const forward = binary(either?.left, K.AmpersandAmpersandToken);
  const reverse = binary(either?.right, K.AmpersandAmpersandToken);
  const positive = binary(forward?.left, K.GreaterThanEqualsToken);
  const negative = binary(reverse?.left, K.LessThanToken);
  const atMost = binary(forward?.right, K.LessThanEqualsToken);
  const atLeast = binary(reverse?.right, K.GreaterThanEqualsToken);
  const upper = nameOf(atMost?.right);
  if (
    upper === step.slice(0, -1) + 'e' &&
    nameOf(positive?.left) === step &&
    nameOf(negative?.left) === step &&
    decimal(positive.right) === 0 &&
    decimal(negative.right) === 0 &&
    nameOf(atMost.left) === counter &&
    nameOf(atLeast?.left) === counter &&
    nameOf(atLeast.right) === upper
  )
    return upper;
}

// The GUI counted-loop template evaluates its bounds and step into constants.
// For an exclusively used positive integer step and constant end, the reverse
// branch is unreachable. Rejoin the preceding assignment and compare the
// exclusive bound in the unchanged Galaxy oracle.
export function rejoinConstantCountedLoops(text) {
  if (!/\bauto[0-9A-F]+_ai\b/u.test(text)) return;
  const ast = parseGalaxySource(text, 'RecoveredCountedLoop.galaxy');
  const [fn] = ast.statements;
  if (
    ast.parseDiagnostics.length ||
    ast.statements.length !== 1 ||
    fn?.kind !== K.FunctionDeclaration ||
    !fn.body
  )
    return;
  const declarations = new Map();
  const uses = new Map();
  const blocks = [];
  function visit(node) {
    const name = nameOf(node);
    if (name) uses.set(name, (uses.get(name) ?? 0) + 1);
    if (node.kind === K.VariableDeclaration || node.kind === K.ParameterDeclaration) {
      const name = node.name.name;
      declarations.set(name, declarations.has(name) ? null : node);
    }
    if (node.kind === K.Block) blocks.push(node.statements);
    forEachChild(node, visit);
  }
  visit(fn);
  const topLevel = new Set(fn.body.statements);
  const parameters = new Set(fn.parameters);
  const readConstant = (name, references, before) => {
    const node = declarations.get(name);
    if (
      topLevel.has(node) &&
      node.pos < before &&
      uses.get(name) === references + 1 &&
      node.type.kind === K.IntKeyword &&
      node.modifiers?.length === 1 &&
      node.modifiers[0].kind === K.ConstKeyword
    )
      return decimal(node.initializer);
  };
  const edits = [];
  const loops = [];
  for (const statements of blocks) {
    for (const [index, loop] of statements.entries()) {
      if (loop.kind !== K.ForStatement || loop.initializer || index === 0) continue;
      const update = binary(loop.incrementor, K.PlusEqualsToken);
      const counter = nameOf(update?.left);
      const step = nameOf(update?.right);
      if (!counter || !step || !/^auto[0-9A-F]+_ai$/u.test(step)) continue;
      const counterDeclaration = declarations.get(counter);
      if (
        counterDeclaration?.type.kind !== K.IntKeyword ||
        counterDeclaration.modifiers?.length ||
        counterDeclaration.pos >= loop.pos ||
        (!topLevel.has(counterDeclaration) && !parameters.has(counterDeclaration))
      )
        continue;
      const previous = statements[index - 1];
      const initialize =
        previous.kind === K.ExpressionStatement && binary(previous.expression, K.EqualsToken);
      if (nameOf(initialize?.left) !== counter) continue;
      const bound = guardBound(loop.condition, counter, step);
      const last = readConstant(bound, 2, loop.pos);
      const by = readConstant(step, 3, loop.pos);
      if (
        !Number.isInteger(last) ||
        last < 0 ||
        last >= 2147483647 ||
        !Number.isInteger(by) ||
        by < 1 ||
        by > 2147483647
      )
        continue;
      const start = text.slice(initialize.pos, initialize.end);
      edits.push(
        { start: previous.pos, end: previous.end, value: '' },
        {
          start: loop.pos,
          end: loop.statement.pos,
          value: `for (${start}; ${counter} < ${last + 1}; ${counter} += ${by}) `,
        },
      );
      for (const name of [step, bound]) {
        const declaration = declarations.get(name);
        edits.push({ start: declaration.pos, end: declaration.end, value: '' });
      }
      loops.push({ counter, exclusiveUpperBound: last + 1, step: by });
    }
  }
  if (!loops.length) return;
  for (const { start, end, value } of edits.sort((a, b) => b.start - a.start))
    text = text.slice(0, start) + value + text.slice(end);
  return { text, loops };
}

// A Galaxy for header contains expressions only. Locals can be declared only
// before the first statement of the function, so moving the update into the
// body cannot rebind its names. A continue must run the nearest for's update.
export function expandForLoopControlFlow(text) {
  if (!/\b(?:while|for)\s*\(/u.test(text)) return;
  const ast = parseGalaxySource(text, 'RecoveredForLoop.galaxy');
  const [fn] = ast.statements;
  if (ast.parseDiagnostics.length || ast.statements.length !== 1 || !fn?.body) return;
  const edits = [];
  const loops = [];
  const source = (node) => text.slice(node.pos, node.end);
  const integers = new Set(
    [...fn.parameters, ...fn.body.statements].flatMap((node) =>
      (node.kind === K.VariableDeclaration || node.kind === K.ParameterDeclaration) &&
      node.type.kind === K.IntKeyword &&
      !node.isReference
        ? [node.name.name]
        : [],
    ),
  );

  function exclusiveBound(condition) {
    const comparison = binary(condition, K.LessThanEqualsToken);
    const counter = nameOf(comparison?.left);
    const last = decimal(comparison?.right);
    if (integers.has(counter) && Number.isInteger(last) && last < 2147483647)
      return `${counter} < ${last + 1}`;
  }

  function visit(node, current) {
    if (node.kind === K.ForStatement) {
      const { initializer, condition, incrementor, statement } = node;
      const updates = { continues: 0, step: incrementor ? `${source(incrementor)}\n;\n` : '' };
      const start = initializer ? `${source(initializer)}\n;\n` : '';
      edits.push({
        start: node.pos,
        end: statement.pos,
        value: `${start}while (${condition ? (exclusiveBound(condition) ?? source(condition)) : 'true'}\n) `,
      });
      if (updates.step)
        edits.push({
          start: statement.statements.end,
          end: statement.statements.end,
          value: `\n${updates.step}`,
        });
      loops.push(updates);
      visit(statement, updates);
      return;
    }
    if (node.kind === K.WhileStatement || node.kind === K.DoStatement) {
      current = undefined;
      const condition = node.expression;
      const value = exclusiveBound(condition);
      if (value) edits.push({ start: condition.pos, end: condition.end, value });
    }
    if (node.kind === K.ContinueStatement && current?.step) {
      edits.push({ start: node.pos, end: node.pos, value: current.step });
      current.continues++;
    }
    forEachChild(node, (child) => visit(child, current));
  }

  visit(fn.body);
  if (!edits.length) return;
  for (const { start, end, value } of edits.sort((left, right) => right.start - left.start))
    text = text.slice(0, start) + value + text.slice(end);
  return { text, continues: loops.map(({ continues }) => continues) };
}
