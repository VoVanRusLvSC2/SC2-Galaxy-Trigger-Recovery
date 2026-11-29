import assert from 'node:assert/strict';
import { xmlTree } from '../sdk/array-values/modules/triggers/shared/trigger-document/lossless-xml.js';
import { recoveredTriggerLabel } from '../libraries/gui/recovered-trigger-locales.mjs';
import { safeComponentPath } from './sc2-package.mjs';

const definitionTypes = new Map([
  ['function', 'FunctionDef'],
  ['global', 'Variable'],
  ['structure', 'Structure'],
]);
const escapeText = (text) =>
  text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
const nodeKey = ({ Type, Id }) => `${Type}:${Id}`;
const folderKey = (libraryId, id) => `Category/Name/lib_${libraryId}_${id}`;

export function embeddedFolderStrings(libraryId, folders, locale) {
  return folders
    .map(({ id, label, kind }) => {
      const name =
        kind === 'section' || kind === 'shared' ? recoveredTriggerLabel(label, locale) : label;
      return `${folderKey(libraryId, id)}=${name}\n`;
    })
    .join('');
}

/** Rebuild only generated folders. Keep each declaration and its scoped reference verbatim. */
export function groupEmbeddedGalaxyFolders(markup, strings, libraryId, symbols) {
  const library = xmlTree(markup).children.find(
    (node) => node.tag === 'Library' && node.attributes.Id === libraryId,
  );
  const root = library?.children.find((node) => node.tag === 'Root');
  assert(root, 'Recovered library has no GUI root');
  if (root.selfClosing) return { triggerData: markup, triggerStrings: strings, folders: [] };

  const definitions = new Map(
    library.children
      .filter((node) => node.tag === 'Element')
      .map((node) => [nodeKey(node.attributes), node]),
  );
  const usedIds = new Set(library.children.map(({ attributes }) => attributes.Id));
  const exact = new Map();
  const aliases = new Map();
  const strippedIdentifier = new RegExp(`^(?:lib${libraryId}_)?g[fvs]_`, 'u');
  function record(index, key, file) {
    const previous = index.get(key);
    index.set(key, previous === undefined || previous === file ? file : null);
  }
  for (const { kind, name, file, externalDeclaration } of symbols) {
    const type = definitionTypes.get(kind);
    if (!type || !file || externalDeclaration) continue;
    record(exact, `${type}:${name}`, file);
    const stripped = name.replace(strippedIdentifier, '');
    if (stripped !== name) record(aliases, `${type}:${stripped}`, file);
  }
  const innerText = (node) => markup.slice(node.openEnd, node.closeStart);
  const identifier = (node) => {
    const child = node?.children.find((item) => item.tag === 'Identifier');
    return child ? innerText(child) : '';
  };
  const oldLabels = new Map();
  for (const line of strings.replace(/^\uFEFF/u, '').split(/\r\n|\n|\r/u)) {
    const match =
      /^(?:Category\/Name\/lib_([0-9A-F]+)_|Lib([0-9A-F]+)\/Category\/Name\/)([0-9A-F]+)=(.*)$/iu.exec(
        line,
      );
    if (match && (match[1] ?? match[2]) === libraryId) oldLabels.set(match[3], match[4]);
  }
  const replaced = new Map();
  const hidden = new Set();
  function partition(parent) {
    const groups = new Map();
    function add(file, item) {
      if (!groups.has(file)) groups.set(file, []);
      groups.get(file).push(item);
    }
    for (const item of parent.children) {
      if (item.tag !== 'Item') continue;
      const { Library, Type, Id } = item.attributes;
      const node =
        !Library || Library === libraryId ? definitions.get(nodeKey(item.attributes)) : undefined;
      if (Type === 'Category' && node) {
        assert(!replaced.has(Id), 'Repeated or cyclic recovered category');
        assert(
          node.children.every(({ tag }) => tag === 'Item' || tag === 'Identifier'),
          'Unexpected recovered category fields',
        );
        replaced.set(Id, node);
        const label = oldLabels.get(Id) || identifier(node);
        for (const [file, items] of partition(node)) {
          // The native tree hides service labels, so their sections appear empty.
          if (file && label) add(file, { kind: 'section', label, items });
          else for (const child of items) add(file, child);
        }
        continue;
      }
      const key = `${Type}:${identifier(node)}`;
      const file = exact.has(key) ? exact.get(key) : aliases.get(key);
      const reference = markup.slice(item.start, item.end);
      if (Type === 'Label' || node?.children.some(({ tag }) => tag === 'FlagHidden'))
        hidden.add(reference);
      add(file || null, reference);
    }
    return groups;
  }

  const groups = partition(root);
  const hasSourceFolders = [...groups.keys()].some(Boolean);
  const folders = [...definitions.values()]
    .filter((node) => node.attributes.Type === 'Category' && !replaced.has(node.attributes.Id))
    .map((node) => ({
      id: node.attributes.Id,
      label: oldLabels.get(node.attributes.Id) || identifier(node),
      kind: 'section',
    }))
    .filter(({ label }) => label);
  if (!hasSourceFolders && !replaced.size)
    return { triggerData: markup, triggerStrings: strings, folders };

  const tree = { entries: [], folders: new Map() };
  for (const [file, items] of groups) {
    if (!file) {
      if (items.some((item) => !hidden.has(item)))
        tree.entries.push({ kind: 'shared', label: 'Shared definitions', items });
      else tree.entries.push(...items);
      continue;
    }
    const parts = safeComponentPath(file).split('/');
    const label = parts.pop();
    let parent = tree;
    for (const name of parts) {
      let directory = parent.folders.get(name);
      if (!directory) {
        directory = { kind: 'directory', label: name, entries: [], folders: new Map() };
        parent.folders.set(name, directory);
        parent.entries.push(directory);
      }
      parent = directory;
    }
    parent.entries.push({ kind: 'file', label, source: file, items });
  }

  let nextId = 0xf1000000;
  const elements = [];
  function reference(entry) {
    if (typeof entry === 'string') return entry;
    let id;
    do {
      id = (nextId++).toString(16).toUpperCase();
      assert.equal(id.length, 8, 'Recovered folder IDs exhausted');
    } while (usedIds.has(id));
    usedIds.add(id);
    const { kind, label, source } = entry;
    assert(label && !/[\r\n\0]/u.test(label), 'Invalid recovered folder label');
    folders.push({ id, kind, label, ...(source && { source }) });
    const children = (entry.entries ?? entry.items).map(reference);
    elements.push(
      `    <Element Type="Category" Id="${id}">\n` +
        `      <Identifier>${escapeText(label)}</Identifier>\n` +
        children.map((child) => `      ${child}\n`).join('') +
        '    </Element>\n',
    );
    return `<Item Type="Category" Library="${libraryId}" Id="${id}"/>`;
  }
  const items = tree.entries.map(reference);
  const edits = [
    {
      start: root.openEnd,
      end: root.end,
      text:
        '\n' +
        items.map((item) => `      ${item}\n`).join('') +
        '    </Root>\n' +
        elements.join(''),
    },
    ...[...replaced.values()].map(({ start, end }) => ({ start, end, text: '' })),
  ];
  let cursor = 0;
  const output = [];
  for (const { start, end, text } of edits.sort((a, b) => a.start - b.start)) {
    output.push(markup.slice(cursor, start), text);
    cursor = end;
  }
  output.push(markup.slice(cursor));
  const obsolete = new Set(
    [...replaced.keys()].flatMap((id) => [
      folderKey(libraryId, id),
      `Lib${libraryId}/Category/Name/${id}`,
    ]),
  );
  const triggerStrings = strings
    .split(/\r\n|\n|\r/u)
    .filter((line) => !obsolete.has(line.replace(/^\uFEFF/u, '').split('=', 1)[0]))
    .join('\n');
  return { triggerData: output.join(''), triggerStrings, folders };
}
