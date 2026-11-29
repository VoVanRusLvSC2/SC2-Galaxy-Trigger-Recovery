import fs from 'node:fs/promises';
import { hierarchyNames } from './hierarchy.js';
import type { MarkupTreeRow } from './contracts.js';

interface XmlNode {
  tag: string;
  attributes: Record<string, string>;
  children: XmlNode[];
  openEnd: number;
  closeStart: number;
}

const maxTreeBytes = 192 * 1024 ** 2;
const referenceKey = (scope: string, type: string, id: string) => JSON.stringify([scope, type, id]);
const excluded = new Set(['FunctionDef', 'ParameterDef', 'Preset', 'SubFunctionType', 'ValueType']);

export async function openLargeMarkupTree(file: string, strings: string) {
  if ((await fs.stat(file)).size > maxTreeBytes)
    throw Error(
      'Trigger hierarchy exceeds the indexing limit. The full XML is still available for export.',
    );
  const markup = await fs.readFile(file, 'utf8');
  const { xmlTree } = await import(
    new URL(
      '../../src/sdk/array-values/modules/triggers/shared/trigger-document/lossless-xml.js',
      import.meta.url,
    ).href
  );
  const root = xmlTree(markup) as XmlNode;
  if (root.tag !== 'TriggerData') throw Error('Expected a TriggerData document.');
  const names = hierarchyNames(strings);
  const containers = new Map<string, XmlNode>([['', root]]);
  const definitions = new Map<string, { node: XmlNode; scope: string }>();
  for (const child of root.children)
    if (child.tag === 'Library' && child.attributes.Id) containers.set(child.attributes.Id, child);
  for (const [scope, container] of containers) {
    for (const node of container.children) {
      const { Type: type, Id: id } = node.attributes;
      if (node.tag !== 'Element' || !type || !id) continue;
      const key = referenceKey(scope, type, id);
      if (!definitions.has(key)) definitions.set(key, { node, scope });
    }
  }
  const text = (node: XmlNode) =>
    markup
      .slice(node.openEnd, Math.min(node.closeStart, node.openEnd + 720))
      .replace(/<[^>]*>/gu, '')
      .replaceAll('&lt;', '<')
      .replaceAll('&gt;', '>')
      .replaceAll('&quot;', '"')
      .replaceAll('&apos;', "'")
      .replaceAll('&amp;', '&')
      .replace(/[\r\n]/gu, ' ')
      .trim();
  function reference(node: XmlNode, owner: string): MarkupTreeRow {
    const { Type: type, Id: id, Library: library } = node.attributes;
    if (!type || !id) return { label: node.tag };
    const scope = library ?? owner;
    const key = referenceKey(scope, type, id);
    const target = definitions.get(key)?.node;
    const identifier = target?.children.find(({ tag }) => tag === 'Identifier');
    const name = names.get(key) ?? (identifier && text(identifier));
    return {
      label: name
        ? `${name} (${type})`
        : target
          ? `${node.tag} → ${type}: ${id}`
          : `[Missing reference] ${type}:${id}${scope ? ' [' + scope + ']' : ''}`,
      key: target?.children.length ? key : undefined,
    };
  }
  function items(scope: string): MarkupTreeRow[] {
    return (containers.get(scope)?.children.find(({ tag }) => tag === 'Root')?.children ?? [])
      .filter(({ tag }) => tag === 'Item')
      .map((child) => reference(child, scope));
  }
  return (key: string): MarkupTreeRow[] => {
    if (key === 'root') {
      return [
        ...items(''),
        ...[...containers.keys()].filter(Boolean).map((scope) => ({
          label: 'Library: ' + (names.get(referenceKey('', 'Library', scope)) ?? scope),
          key: 'library:' + scope,
        })),
      ];
    }
    if (key.startsWith('library:')) return items(key.slice('library:'.length));
    const target = definitions.get(key);
    if (!target) throw Error('Unknown hierarchy node.');
    return target.node.children.map((child) => {
      if (child.attributes.Type && child.attributes.Id && !excluded.has(child.tag))
        return reference(child, target.scope);
      const value = text(child);
      const fields = ['Value', 'Identifier', 'Comment'].includes(child.tag)
        ? ''
        : Object.entries(child.attributes)
            .map(([name, value]) => `${name}=${value}`)
            .join(', ');
      return {
        label:
          child.tag +
          (fields ? ' (' + fields + ')' : '') +
          (value ? ' = ' + (value.length > 140 ? value.slice(0, 137) + '…' : value) : ''),
      };
    });
  };
}
