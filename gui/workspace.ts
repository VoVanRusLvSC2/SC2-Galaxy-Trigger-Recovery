import { renderHierarchy, type HierarchyNode } from './hierarchy.js';

export interface GalaxyWorkspace {
  files: {
    path: string;
    valid: boolean;
    symbols: number[];
    includes: { name: string; targets: number[]; external: string | null }[];
  }[];
  symbols: {
    id: number;
    file: number;
    name: string;
    kind: string;
    line: number;
    start: number;
    end: number;
    recovered?: boolean;
    locals: { name: string; line: number; parameter?: boolean; field?: boolean }[];
    references: {
      name: string;
      kind: string;
      binding: string;
      targets: number[];
      external?: string[];
    }[];
  }[];
}

export function openGalaxyWorkspace(
  workspace: GalaxyWorkspace,
  getSource: (file: string) => Promise<string>,
  download: (bytes: Blob, name: string) => void,
  fail: (error: unknown) => void,
) {
  const element = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
  const filter = element<HTMLInputElement>('workspaceFilter');
  const code = element<HTMLTextAreaElement>('workspaceCode');
  const references = element('workspaceReferences');
  const exportFile = element<HTMLButtonElement>('exportGalaxySource');
  const selection = element('workspaceSelection');
  const edited = new Map<number, string>();
  const sources = new Map<string, Promise<string>>();
  let selectedFile: number | undefined;
  let selectionVersion = 0;
  function at<T>(items: T[], id: number): T {
    const item = items[id];
    if (!item) throw Error('Invalid Galaxy workspace reference: ' + id);
    return item;
  }

  function source(filename: string) {
    if (!sources.has(filename)) {
      sources.set(
        filename,
        Promise.resolve()
          .then(() => getSource(filename))
          .catch((error) => {
            sources.delete(filename);
            throw error;
          }),
      );
    }
    return sources.get(filename)!;
  }

  function addReference(label: string, open?: () => void) {
    const item = document.createElement('li');
    if (open) {
      const button = document.createElement('button');
      button.textContent = label;
      button.onclick = open;
      item.append(button);
    } else item.textContent = label;
    references.append(item);
  }

  function selectFile(fileId: number) {
    const file = at(workspace.files, fileId);
    selectionVersion++;
    selectedFile = fileId;
    selection.textContent = file.path;
    references.replaceChildren();
    code.hidden = true;
    code.oninput = null;
    exportFile.disabled = false;
    if (!file.valid) addReference('Galaxy parser diagnostics in this file.');
    for (const include of file.includes) {
      if (!include.targets.length)
        addReference(
          `Include ${include.name}${include.external ? ' · ' + include.external : ' · unresolved'}`,
        );
      for (const target of include.targets)
        addReference('Include ' + at(workspace.files, target).path, () => selectFile(target));
    }
  }

  async function selectSymbol(id: number) {
    const symbol = at(workspace.symbols, id);
    const file = at(workspace.files, symbol.file);
    selectFile(symbol.file);
    const version = selectionVersion;
    selection.textContent = `${symbol.name} · ${file.path}:${symbol.line}`;
    references.replaceChildren();
    addReference(
      symbol.recovered
        ? 'Verified blocks are available in Recovered GUI.'
        : 'Editable Galaxy source.',
    );
    for (const local of symbol.locals)
      addReference(
        `${local.field ? 'Field' : local.parameter ? 'Parameter' : 'Local variable'} ${local.name} · line ${local.line}`,
      );
    for (const reference of symbol.references) {
      const label = `${reference.kind === 'call' ? 'Call' : 'Symbol'} ${reference.name} · ${reference.binding}`;
      if (!reference.targets.length && !reference.external?.length) addReference(label);
      for (const external of reference.external ?? []) addReference(`${label} · ${external}`);
      for (const target of reference.targets) {
        const declaration = at(workspace.symbols, target);
        addReference(
          `${label} · ${at(workspace.files, declaration.file).path}:${declaration.line}`,
          () => {
            void selectSymbol(target).catch(fail);
          },
        );
      }
    }
    const original = await source(file.path);
    if (version !== selectionVersion) return;
    code.hidden = false;
    const fragment = original.slice(symbol.start, symbol.end);
    code.value = edited.get(id) ?? fragment;
    const baseline = fragment.replace(/\r\n?/g, '\n');
    code.oninput = () => {
      if (code.value === baseline) edited.delete(id);
      else edited.set(id, code.value);
    };
  }

  exportFile.onclick = () => {
    if (selectedFile === undefined) return;
    const file = at(workspace.files, selectedFile);
    void source(file.path)
      .then((original) => {
        let output = original;
        const newline = original.includes('\r\n') ? '\r\n' : '\n';
        for (const id of file.symbols.toReversed()) {
          const update = edited.get(id);
          if (update === undefined) continue;
          const { start, end } = at(workspace.symbols, id);
          output = output.slice(0, start) + update.replaceAll('\n', newline) + output.slice(end);
        }
        download(new Blob([output], { type: 'text/plain' }), file.path.split('/').at(-1)!);
      })
      .catch(fail);
  };

  const functionCount = workspace.symbols.filter((symbol) => symbol.kind === 'function').length;
  const guiCount = workspace.symbols.filter(
    (symbol) => symbol.kind === 'function' && symbol.recovered,
  ).length;
  element('workspaceCoverage').textContent =
    `${functionCount.toLocaleString()} functions` +
    (workspace.symbols.some((symbol) => symbol.recovered !== undefined)
      ? ` · ${guiCount.toLocaleString()} verified in GUI`
      : ' indexed from Galaxy');
  function render() {
    const query = filter.value.trim().toLowerCase();
    const files = workspace.files.flatMap((file, id): HierarchyNode[] => {
      const ids =
        !query || file.path.toLowerCase().includes(query)
          ? file.symbols
          : file.symbols.filter((symbol) =>
              at(workspace.symbols, symbol).name.toLowerCase().includes(query),
            );
      if (query && !ids.length) return [];
      return [
        {
          label: file.path,
          open: () => selectFile(id),
          children: () =>
            ids.map((id) => {
              const symbol = at(workspace.symbols, id);
              return {
                label: `${symbol.name} · ${symbol.kind}${symbol.recovered ? ' · GUI' : ''}`,
                open: () => {
                  void selectSymbol(id).catch(fail);
                },
                children: () => [],
              };
            }),
        },
      ];
    });
    renderHierarchy(
      element('galaxyHierarchy'),
      {
        label: 'Galaxy files',
        children: () => files,
      },
      element('treeCount'),
    );
  }
  filter.value = '';
  filter.oninput = render;
  selection.textContent = 'Select a file or declaration';
  references.replaceChildren();
  code.hidden = true;
  exportFile.disabled = true;
  render();
}
