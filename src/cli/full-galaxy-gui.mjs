import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { parseGalaxySource } from '../conversion/runtime-event-public-alias/galaxy-to-trigger.standard-getter.mjs';
import { parseTriggerXmlSync } from '../conversion/implicit-gui-localization/sax-reader.mjs';
import {
  serializeTriggerLibraryCanonical,
  serializeTriggerStrings,
} from '../conversion/implicit-gui-localization/trigger-xml.mjs';
import { SyntaxKind as K } from '../sdk/core/modules/galaxy/language-core/types.js';
import { safeComponentPath } from './sc2-package.mjs';

const sha = (value) => createHash('sha256').update(value).digest('hex');
const endings = { n: '\n', b: '\r\n', r: '\r' };
const endingKeys = new Map(Object.entries(endings).map(([key, ending]) => [ending, key]));

function functions(text, fileName) {
  const syntax = parseGalaxySource(text.replace(/^\uFEFF/u, ' '), fileName);
  assert.equal(syntax.parseDiagnostics.length, 0, 'Invalid Galaxy source: ' + fileName);
  return syntax.statements.filter((node) => node.kind === K.FunctionDeclaration && node.body);
}

export function buildFullGalaxyGui(sources, libraryId) {
  const elements = {};
  const items = [];
  const files = [];
  const sourcePaths = new Set();
  let nextId = 0xb0000000;
  function add(type, displayName, fields) {
    const id = (nextId++).toString(16).toUpperCase();
    assert.equal(id.length, 8, 'The source catalog exhausted the trigger ID space');
    elements[id] = { type, id, displayName, ...fields };
    return { type, id };
  }
  for (const { fileName, bytes } of sources) {
    const relative = safeComponentPath(fileName);
    assert(!sourcePaths.has(relative.toLowerCase()), 'Duplicate Galaxy file: ' + relative);
    sourcePaths.add(relative.toLowerCase());
    const text = bytes.toString('utf8');
    assert(Buffer.from(text).equals(bytes), 'Galaxy source is not UTF-8: ' + relative);
    const newlineKeys = [];
    const normalized = text.replace(/\r\n|\r|\n/g, (newline) => {
      newlineKeys.push(endingKeys.get(newline));
      return '\n';
    });
    const refs = [];
    const entries = [];
    const declarations = functions(normalized, relative);
    let cursor = 0;
    function addSource(end, name, line) {
      assert(end >= cursor && end <= normalized.length, 'Invalid Galaxy source span: ' + relative);
      if (end === cursor) return;
      const scriptCode = normalized.slice(cursor, end);
      const ref = add('CustomScript', name ?? 'File declarations and includes', {
        disabled: true,
        scriptCode,
      });
      refs.push(ref);
      entries.push({ id: ref.id, ...(name === undefined ? {} : { name, line }) });
      cursor = end;
    }
    for (const node of declarations) {
      addSource(node.pos);
      addSource(node.end, node.name.name, node.line + 1);
    }
    addSource(normalized.length);
    const category = add('Category', relative, { items: refs });
    items.push(category);
    files.push({
      path: relative,
      category: category.id,
      endingKeys: newlineKeys.join(''),
      sha256: sha(bytes),
      bytes: bytes.length,
      functionCount: declarations.length,
      entries,
    });
  }
  const library = { id: libraryId, elements, items };
  const triggerData = serializeTriggerLibraryCanonical(library);
  const triggerStrings =
    `Library/Name/${libraryId}=All Galaxy Functions (Custom Script)\n` +
    serializeTriggerStrings(library) +
    '\n';
  return { triggerData, triggerStrings, manifest: { libraryId, files } };
}

export function readFullGalaxyGui(xml, { libraryId, files }) {
  const library = parseTriggerXmlSync(xml, { retainSource: false }).get(libraryId);
  assert(library, 'Source catalog library is absent');
  assert.deepEqual(
    library.items.map(({ id }) => id),
    files.map(({ category }) => category),
  );
  const elements = new Map(Object.values(library.elements).map((element) => [element.id, element]));
  const reconstructed = [];
  const visited = new Set();
  for (const file of files) {
    const category = elements.get(file.category);
    assert.equal(category?.type, 'Category');
    assert(!visited.has(category.id), 'Duplicate source catalog category');
    visited.add(category.id);
    assert.deepEqual(
      (category.items ?? []).map(({ id }) => id),
      file.entries.map(({ id }) => id),
    );
    const chunks = [];
    const functionNames = [];
    for (const record of file.entries) {
      const script = elements.get(record.id);
      assert.equal(script?.type, 'CustomScript');
      assert.equal(script.disabled, true, 'Source catalog script is enabled');
      assert.equal(script.initFunc, undefined, 'Source catalog script has an initializer');
      assert.equal(typeof script.scriptCode, 'string', 'Source catalog script was not serialized');
      assert(!visited.has(script.id), 'Duplicate source catalog script');
      visited.add(script.id);
      if (record.name !== undefined) {
        const bodies = functions(script.scriptCode, file.path);
        assert.equal(bodies.length, 1, 'A function block must contain exactly one definition');
        assert.equal(bodies[0].name.name, record.name);
        functionNames.push(record.name);
      }
      chunks.push(script.scriptCode);
    }
    const normalized = chunks.join('');
    assert.deepEqual(
      functions(normalized, file.path).map((node) => node.name.name),
      functionNames,
    );
    assert.equal(functionNames.length, file.functionCount);
    let newline = 0;
    const text = normalized.replace(/\n/g, () => {
      const ending = endings[file.endingKeys[newline++]];
      assert(ending, 'Invalid line-ending index in ' + file.path);
      return ending;
    });
    assert.equal(newline, file.endingKeys.length, 'Galaxy line count changed: ' + file.path);
    const bytes = Buffer.from(text);
    assert.equal(bytes.length, file.bytes, 'Galaxy file size changed: ' + file.path);
    assert.equal(sha(bytes), file.sha256, 'Galaxy bytes changed: ' + file.path);
    reconstructed.push({ fileName: file.path, bytes, functionCount: functionNames.length });
  }
  assert.equal(visited.size, elements.size, 'Unreferenced source catalog elements');
  return reconstructed;
}
