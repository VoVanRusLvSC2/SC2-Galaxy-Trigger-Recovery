import { planStableGlobalConcatAssignment } from './stable-global-concat-assignment.mjs';
import { AsyncLocalStorage } from 'node:async_hooks';
import * as previous from './bound-source-access.authored.mjs';
import { planBoundConcatAssignment } from '../exact-function-signatures/private-frame-concat-assignment.mjs';
import { Printer, SyntaxKind as K } from '../exact-function-signatures/index-alternate-3.js';
export * from './bound-source-access.authored.mjs';
const sourceProgram = new AsyncLocalStorage();
const concatProofs = new AsyncLocalStorage();
export function withBoundSourceCallReturns(program, operation) {
  return sourceProgram.run(program, () => previous.withBoundSourceCallReturns(program, operation));
}
export function withBoundConcatProofs(records, operation) {
  return concatProofs.run(records, operation);
}
export function privateFrameConcatAssignmentRecipe(node) {
  const program = sourceProgram.getStore();
  if (!program) return;
  const existing =
    planStableGlobalConcatAssignment(program, node) ?? planBoundConcatAssignment(program, node);
  const records = concatProofs.getStore();
  if (!records) return existing;
  const plan = existing ?? planStableGlobalConcatAssignment(program, node, { allowIndexed: true });
  if (!plan) return;
  const expression = node.expression;
  const location = program.location(expression.left);
  const document = location && program.documents.get(location.sourceFile);
  if (!location?.owner || typeof document?.text !== 'string') return existing;
  const { pos: start, end } = expression;
  const owner = document.statements.find(
    (declaration) =>
      declaration.kind === K.FunctionDeclaration &&
      declaration.name.name === location.owner &&
      declaration.body?.pos <= start &&
      end <= declaration.body.end,
  );
  if (!owner) return existing;
  // Earlier lowering passes may change the length of other declarations in
  // the combined script. The proof is tied to the owning function's bytes.
  records.set([location.sourceFile, location.owner, start - owner.pos].join(':'), {
    owner: location.owner,
    start: start - owner.pos,
    end: end - owner.pos,
    input: document.text.slice(start, end),
    replacement: new Printer().printNode(plan.node.expression),
  });
  return plan;
}
