import { parseGalaxySource } from '../conversion/runtime-event-public-alias/galaxy-to-trigger.standard-getter.mjs';
import { SyntaxKind as K } from '../sdk/core/modules/galaxy/language-core/types.js';
import { forEachChild } from '../sdk/core/modules/galaxy/language-core/utils.js';

const plainLocal = new Set([
  K.IntKeyword,
  K.FixedKeyword,
  K.BoolKeyword,
  K.StringKeyword,
  K.AifilterKeyword,
  K.AbilcmdKeyword,
  K.MarkerKeyword,
  K.OrderKeyword,
  K.PointKeyword,
  K.RegionKeyword,
  K.TimerKeyword,
  K.TriggerKeyword,
  K.UnitKeyword,
  K.UnitfilterKeyword,
  K.UnitgroupKeyword,
  K.WaveKeyword,
  K.WavetargetKeyword,
]);

function fixedLocalStorage(type) {
  while (type?.kind === K.ArrayType) {
    const length = type.size;
    if (
      length?.kind !== K.NumericLiteral ||
      !/^[1-9][0-9]{0,9}$/u.test(length.text) ||
      Number(length.text) > 2147483647
    )
      return false;
    type = type.elementType;
  }
  return plainLocal.has(type?.kind);
}

// The Editor emits a local initializer as a declaration followed by an
// assignment. Uninitialized scalars, handles and fixed arrays contribute only
// local storage. Rejoin in order and refuse values that read crossed storage.
export function rejoinLeadingLocalInitializers(text, initializedPositions) {
  const ast = parseGalaxySource(text, 'RecoveredFunction.galaxy');
  const [fn] = ast.statements;
  if (
    ast.parseDiagnostics.length ||
    ast.statements.length !== 1 ||
    fn?.kind !== K.FunctionDeclaration ||
    !fn.body
  )
    return;
  const statements = fn.body.statements;
  let firstStore = 0;
  while (statements[firstStore]?.kind === K.VariableDeclaration) firstStore++;
  if (!firstStore) return;
  const declarations = statements.slice(0, firstStore);
  if (
    declarations.some(
      (node) => node.initializer || node.modifiers?.length || !fixedLocalStorage(node.type),
    )
  )
    return;
  const names = declarations.map((node) => node.name.name);
  if (new Set(names).size !== names.length) return;
  const positions = new Map(names.map((name, index) => [name, index]));
  const edits = [];
  const inlined = [];
  let previous = -1;
  for (const statement of statements.slice(firstStore)) {
    const expr = statement.expression;
    if (
      statement.kind !== K.ExpressionStatement ||
      expr?.kind !== K.BinaryExpression ||
      expr.operatorToken.kind !== K.EqualsToken ||
      expr.left.kind !== K.Identifier ||
      !positions.has(expr.left.name)
    )
      break;
    const index = positions.get(expr.left.name);
    if (
      index <= previous ||
      !plainLocal.has(declarations[index].type.kind) ||
      (initializedPositions && !initializedPositions.has(index))
    )
      break;
    let captures = false;
    function visit(node) {
      if (node.kind === K.Identifier && (positions.get(node.name) ?? -1) >= index) captures = true;
      forEachChild(node, visit);
    }
    visit(expr.right);
    if (captures) break;
    const position = declarations[index].name.end;
    edits.push({
      start: position,
      end: position,
      value: ' = ' + text.slice(expr.right.pos, expr.right.end),
    });
    edits.push({ start: statement.pos, end: statement.end, value: '' });
    inlined.push(expr.left.name);
    previous = index;
  }
  if (!inlined.length) return;
  for (const edit of edits.sort((a, b) => b.start - a.start))
    text = text.slice(0, edit.start) + edit.value + text.slice(edit.end);
  return { text, inlined };
}
