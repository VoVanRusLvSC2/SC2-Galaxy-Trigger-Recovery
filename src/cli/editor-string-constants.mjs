import assert from 'node:assert/strict';
import { parseTriggerXmlSync } from '../conversion/implicit-gui-localization/sax-reader.mjs';
import { xmlTree } from '../sdk/array-values/modules/triggers/shared/trigger-document/lossless-xml.js';

const escapeText = (value) =>
  value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');

// The Editor writes actual newlines in ordinary string parameters directly
// into the quoted Galaxy literal. Custom string presets accept a quoted
// literal and let the Editor emit the original escape sequence.
export function liftEditorStringConstants(markup, libraryId) {
  if (!/<Value>[^<]*[\r\n][^<]*<\/Value>/u.test(markup)) return;
  const library = xmlTree(markup).children.find(
    ({ tag, attributes }) => tag === 'Library' && attributes.Id === libraryId,
  );
  assert(library, 'Expected generated GUI library');
  const params = library.children
    .filter(({ tag, attributes }) => tag === 'Element' && attributes.Type === 'Param')
    .flatMap((param) => {
      const type = param.children.find(
        (node) => node.tag === 'ValueType' && node.attributes.Type === 'string',
      );
      const value = param.children.find((node) => node.tag === 'Value' && !node.attributes.Type);
      if (!type || !value || value.children.length) return [];
      if (!/[\r\n]/u.test(markup.slice(value.openEnd, value.closeStart))) return [];
      assert(!param.children.some(({ tag }) => tag === 'Preset'), 'Ambiguous string parameter');
      return [{ param, type, value }];
    });
  if (!params.length) return;
  const root = library.children.find(({ tag }) => tag === 'Root');
  assert(root && !root.selfClosing, 'Expected generated library root');
  const elements = parseTriggerXmlSync(markup, { retainSource: false }).get(libraryId).elements;
  const occupied = new Set(library.children.map(({ attributes }) => attributes.Id));
  let nextId = 0xee100001;
  function allocate() {
    let id;
    do {
      id = (nextId++).toString(16).toUpperCase();
      assert.equal(id.length, 8, 'String preset exhausted trigger IDs');
    } while (occupied.has(id));
    occupied.add(id);
    return id;
  }

  const presetId = allocate();
  const values = new Map();
  const names = [`Preset/Name/lib_${libraryId}_${presetId}=Recovered String Constants`];
  const edits = [];
  for (const { param, type, value } of params) {
    const raw = elements['Param:' + param.attributes.Id]?.value;
    assert(typeof raw === 'string' && /[\r\n]/u.test(raw), 'Unexpected string parameter value');
    if (!values.has(raw)) values.set(raw, allocate());
    const id = values.get(raw);
    edits.push({ start: type.start, end: type.end, replacement: '' });
    edits.push({
      start: value.start,
      end: value.end,
      replacement: `<Preset Type="PresetValue" Library="${libraryId}" Id="${id}"/>`,
    });
  }
  const items = [];
  const definitions = [];
  for (const [value, id] of values) {
    const identifier = 'String' + (items.length + 1);
    const literal = JSON.stringify(value);
    items.push(`      <Item Type="PresetValue" Library="${libraryId}" Id="${id}"/>\n`);
    definitions.push(
      `    <Element Type="PresetValue" Id="${id}">\n` +
        `      <Identifier>${identifier}</Identifier>\n` +
        `      <Value>${escapeText(literal)}</Value>\n` +
        '    </Element>\n',
    );
    names.push(`PresetValue/Name/lib_${libraryId}_${id}=${identifier}`);
  }
  edits.push({
    start: root.closeStart,
    end: root.closeStart,
    replacement: `  <Item Type="Preset" Library="${libraryId}" Id="${presetId}"/>\n    `,
  });
  edits.push({
    start: library.closeStart,
    end: library.closeStart,
    replacement:
      `  <Element Type="Preset" Id="${presetId}">\n` +
      '      <Identifier>RecoveryStringConstants</Identifier>\n' +
      '      <PresetCustom/>\n' +
      '      <BaseType Value="string"/>\n' +
      items.join('') +
      '    </Element>\n' +
      definitions.join('') +
      '  ',
  });
  let cursor = 0;
  const parts = [];
  for (const { start, end, replacement } of edits.sort((a, b) => a.start - b.start)) {
    assert(start >= cursor, 'Overlapping string preset edits');
    parts.push(markup.slice(cursor, start), replacement);
    cursor = end;
  }
  parts.push(markup.slice(cursor));
  return {
    triggerData: parts.join(''),
    triggerStrings: names.join('\n') + '\n',
    values: values.size,
    uses: params.length,
  };
}
