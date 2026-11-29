// The Editor needs the parameter's own text in its active locale. Fill absent
// translations from the source map's primary table before selecting GUI literals.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  Parser,
  SyntaxKind as K,
  forEachChild,
} from '../exact-function-signatures/index-alternate-3.js';
import { parseOwnedTriggerDocument } from './trigger-document-scope.mjs';
import { xmlTree } from '../../sdk/local-identifier/modules/triggers/shared/trigger-document/lossless-xml.js';
import { parseLocalizedValueTable } from '../../libraries/gui/localized-value-retention.mjs';
import { mergeLocalization } from '../../utilities/merge-localization.mjs';
import { applyDisjointXmlPatches } from '../../utilities/apply-disjoint-xml-patches.mjs';
import { recoverLocalizedExternalGui as original } from './localized-external-gui.mjs';
const sha = (s) => createHash('sha256').update(s).digest('hex');
const escape = (s) =>
  String(s)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
export function recoverLocalizedExternalGui({
  triggerXml,
  localizedTables,
  stagedGameStrings = new Map(),
  preferredLocale,
  nativeTriggerData,
  source,
}) {
  assert.equal(typeof source, 'string');
  const ast = new Parser().parseFile('localized-key-source.galaxy', source);
  assert.equal(ast.parseDiagnostics.length, 0, 'INVALID_LOCALIZED_KEY_SOURCE');
  const sourceKeys = new Set();
  const visit = (n) => {
    if (
      n.kind === K.CallExpression &&
      n.expression?.kind === K.Identifier &&
      n.expression.name === 'StringExternal' &&
      n.arguments?.length === 1 &&
      n.arguments[0].kind === K.StringLiteral
    )
      sourceKeys.add(n.arguments[0].value);
    forEachChild(n, visit);
  };
  visit(ast);
  const sourceTable = localizedTables.find((t) => t.locale === preferredLocale);
  const fallback = parseLocalizedValueTable(Buffer.from(sourceTable?.gameStrings ?? '')).values;
  const tables = localizedTables
    .filter((t) => /^[a-z]{2}[A-Z]{2}$/u.test(t.locale ?? ''))
    .map((t) => {
      const gameStrings = Buffer.from(stagedGameStrings.get(t.locale) ?? t.gameStrings ?? '');
      return {
        locale: t.locale,
        gameStrings,
        hasSourceTable: typeof t.gameStrings === 'string',
        values: parseLocalizedValueTable(gameStrings).values,
        added: new Map(),
      };
    });
  assert.equal(new Set(tables.map((t) => t.locale)).size, tables.length, 'DUPLICATE_REAL_LOCALE');
  const libs = parseOwnedTriggerDocument(triggerXml),
    tree = xmlTree(triggerXml),
    implicit = [...libs.values()].find((l) => l.implicit)?.id,
    patches = [],
    retained = [];
  const walk = (n, parent) => {
    const owner = n.tag === 'Library' ? n.attributes.Id : parent;
    if (n.tag === 'Element' && n.attributes.Type === 'Param') {
      const lib = libs.get(owner),
        id = n.attributes.Id,
        p = lib?.elementsByType.Param?.[id];
      const key = lib?.implicit ? `Param/Value/${id}` : `Param/Value/lib_${owner}_${id}`;
      const valueFields = [
        'scriptCode',
        'expressionCode',
        'functionCall',
        'variable',
        'paramRef',
        'preset',
        'valueElement',
        'valueId',
        'value',
        'array',
        'structMember',
        'localizedValue',
      ];
      if (
        p?.valueType?.type === 'text' &&
        sourceKeys.has(key) &&
        valueFields.every((k) => p[k] === undefined)
      ) {
        const missing = tables.filter((t) => {
          const v = t.values.get(key);
          return !v || v.length !== 1 || v.includes('');
        });
        const original = fallback.get(key);
        if (
          missing.length &&
          original?.length === 1 &&
          original[0] &&
          missing.every((t) => t.hasSourceTable && !t.values.has(key))
        ) {
          for (const t of missing) t.added.set(key, original[0]);
        } else if (!tables.length || missing.length) {
          assert(!n.selfClosing && Number.isInteger(n.closeStart), 'TEXT_PARAM_INSERTION_UNPROVEN');
          patches.push({
            start: n.closeStart,
            end: n.closeStart,
            text: `<ScriptCode>${escape('StringExternal(' + JSON.stringify(key) + ')')}</ScriptCode>`,
          });
          retained.push({
            library: owner,
            id,
            key,
            missingOrEmptyLocales: missing.map((t) => t.locale),
            authoredLiteralLookupVerified: true,
          });
        }
      }
    }
    for (const c of n.children) walk(c, owner);
  };
  walk(tree, implicit);
  const localizedAdditions = [];
  const updatedGameStrings = [];
  const literalTables = tables.map((t) => {
    let bytes = t.gameStrings;
    if (t.added.size) {
      const addition = [...t.added].map(([key, value]) => `${key}=${value}`).join('\n');
      const merged = mergeLocalization(bytes, addition);
      assert.equal(merged.added, t.added.size, 'LOCALIZED_GUI_FALLBACK_KEY_ALREADY_EXISTS');
      bytes = merged.bytes;
      updatedGameStrings.push({ locale: t.locale, bytes, added: merged.added });
      for (const key of t.added.keys())
        localizedAdditions.push({ key, locale: t.locale, sourceLocale: preferredLocale });
    }
    return { locale: t.locale, gameStrings: bytes.toString('utf8') };
  });
  const augmented = applyDisjointXmlPatches(triggerXml, patches),
    result = original({ triggerXml: augmented, localizedTables: literalTables, nativeTriggerData });
  const parsed = parseOwnedTriggerDocument(result.triggerXml);
  for (const r of retained) {
    const p = parsed.get(r.library)?.elementsByType.Param?.[r.id];
    assert(
      p?.functionCall && !p.scriptCode && !p.expressionCode,
      'AUTHORED_EXTERNAL_KEY_REQUIRES_ACTUAL_LOADED_GUI_FUNCTION',
    );
  }
  return {
    ...result,
    updatedGameStrings,
    localizedAdditions,
    keyRetentionProof: {
      kind: 'AUTHORED_EXTERNAL_KEYS_PRESERVED_ACROSS_PARTIAL_LOCALES',
      sourceSha256: sha(source),
      beforeSha256: sha(triggerXml),
      afterSha256: sha(result.triggerXml),
      retained,
      localesModified: updatedGameStrings.length > 0,
      newNativeDefinitions: 0,
      rawCodeRemainingForRetainedKeys: 0,
    },
  };
}
