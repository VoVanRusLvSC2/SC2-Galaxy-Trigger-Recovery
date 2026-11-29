import { SyntaxKind as K } from '../exact-function-signatures/index-alternate-3.js';
import { boundSourceStoragePath } from './authored-storage-boundary-path.member-tokens.mjs';

const unwrap = (node) => {
  while (node?.kind === K.ParenthesizedExpression) node = node.expression;
  return node;
};
function isValueRead(program, node, types) {
  if (node?.kind !== K.Identifier || program.getBinding(node).status !== 'BOUND') return false;
  const declaration = program.declarationAt(node);
  return (
    [K.VariableDeclaration, K.ParameterDeclaration].includes(declaration?.kind) &&
    types.has(declaration.type?.kind) &&
    !declaration.isReference &&
    Boolean(program.location(declaration)?.owner)
  );
}

const indexTypes = new Set([K.IntKeyword]);
const scalarValueTypes = new Set([
  K.StringKeyword,
  K.TextKeyword,
  K.IntKeyword,
  K.FixedKeyword,
  K.BoolKeyword,
]);

function stableAddress(program, node, allowIndexed) {
  node = unwrap(node);
  if (allowIndexed && node?.kind === K.ElementAccessExpression) {
    const index = unwrap(node.argumentExpression);
    return (
      stableAddress(program, node.expression, allowIndexed) &&
      ((index?.kind === K.NumericLiteral && /^\d+$/u.test(index.value)) ||
        isValueRead(program, index, indexTypes))
    );
  }
  return (
    node?.kind === K.Identifier ||
    (node?.kind === K.PropertyAccessExpression &&
      stableAddress(program, node.expression, allowIndexed))
  );
}
function effectFreeValue(program, node, allowValueReads) {
  node = unwrap(node);
  if ([K.StringLiteral, K.NumericLiteral, K.TrueKeyword, K.FalseKeyword].includes(node?.kind))
    return true;
  if (allowValueReads && isValueRead(program, node, scalarValueTypes)) return true;
  if (node?.kind === K.PrefixUnaryExpression)
    return (
      [K.PlusToken, K.MinusToken, K.ExclamationToken, K.TildeToken].includes(node.operator?.kind) &&
      effectFreeValue(program, node.operand, allowValueReads)
    );
  if (node?.kind === K.BinaryExpression)
    return (
      node.operatorToken?.kind === K.PlusToken &&
      effectFreeValue(program, node.left, allowValueReads) &&
      effectFreeValue(program, node.right, allowValueReads)
    );
  if (
    node?.kind === K.CallExpression &&
    node.expression?.kind === K.Identifier &&
    node.expression.name === 'IntToString' &&
    node.arguments.length === 1
  ) {
    const declaration = program.declarationAt(node.expression);
    // Recognize the engine conversion, not a same-named user function. Other
    // calls may yield, mutate the target or re-enter this write: retain fallback.
    return (
      program.getBinding(node.expression).status === 'BOUND' &&
      declaration?.kind === K.FunctionDeclaration &&
      !declaration.body &&
      declaration.modifiers?.some((modifier) => modifier.kind === K.NativeKeyword) &&
      declaration.type?.kind === K.StringKeyword &&
      declaration.parameters.length === 1 &&
      declaration.parameters[0].type?.kind === K.IntKeyword &&
      !declaration.parameters[0].isReference &&
      effectFreeValue(program, node.arguments[0], allowValueReads)
    );
  }
  return false;
}

// A fixed global/record address and an effect-free RHS need no reference helper.
// Array indexes and unknown calls stay on the existing conservative path.
export function planStableGlobalConcatAssignment(
  program,
  statement,
  { allowIndexed = false } = {},
) {
  const expression = statement?.kind === K.ExpressionStatement && statement.expression;
  if (
    expression?.kind !== K.BinaryExpression ||
    expression.operatorToken?.kind !== K.PlusEqualsToken ||
    !stableAddress(program, expression.left, allowIndexed) ||
    !effectFreeValue(program, expression.right, allowIndexed)
  )
    return;
  const storage = boundSourceStoragePath(program, expression.left, { mode: 'readwrite' });
  if (
    storage.status !== 'EXACT_BOUND_SCALAR_STORAGE' ||
    !['string', 'text'].includes(storage.elementType)
  )
    return;
  const add = {
    ...expression,
    operatorToken: { ...expression.operatorToken, kind: K.PlusToken },
    right: { kind: K.ParenthesizedExpression, expression: expression.right },
  };
  return {
    node: {
      ...statement,
      expression: {
        ...expression,
        operatorToken: { ...expression.operatorToken, kind: K.EqualsToken },
        right: add,
      },
    },
    proof: {
      kind: 'STABLE_GLOBAL_CONCAT_APPEND_TO_ASSIGNMENT',
      storage,
      targetAddressEffectFree: true,
      rhsEffectFree: true,
      localCellReadsBefore: 1,
      localCellReadsAfter: 1,
      localCellWritesBefore: 1,
      localCellWritesAfter: 1,
      newNative: 0,
      newRuntimeFunctions: 0,
      newCustomScript: 0,
      wholeProgramEquivalent: false,
    },
  };
}
