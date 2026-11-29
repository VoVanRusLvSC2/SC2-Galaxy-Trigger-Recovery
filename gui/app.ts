import { createFilePicker } from './picker.js';
import {
  buildHierarchy,
  hierarchyNames,
  renderHierarchy,
  type HierarchyNode,
} from './hierarchy.js';
import { openGalaxyWorkspace, type GalaxyWorkspace } from './workspace.js';
import { createEditorSearch } from './search.js';
import { createSettingsView } from './settings-view.js';
import { createCodeViews } from './code-view.js';
import type {
  RecoveryAdapter,
  JobSnapshot,
  Artifact,
  AttributePreview,
  DocumentPreview,
  MarkupPage,
  MarkupSummary,
  MarkupTreeRow,
} from './contracts.js';

const element = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const embeddedGuiPreviewTitle = 'candidates/recovered/EMBEDDED_GUI_PREVIEW/Triggers';
const embeddedWorkspaceTitle = 'candidates/recovered/EMBEDDED_GUI_PREVIEW/GALAXY_WORKSPACE.json';
let openWorkspaceKey = '';
let treeRequest = 0;
const token = document.querySelector<HTMLMetaElement>('meta[name="session-token"]')!.content;
let adapters: RecoveryAdapter[] = [];
let snapshot: JobSnapshot;
let shownArtifacts = '';
let shownResult = '';
let originalMarkupText = '';
let markupRequest = '';
let markupPageRequest = 0;
type MarkupPosition = { offset: number; lineOffset: number };
let markupPage:
  | {
      artifact: Artifact;
      output: string | undefined;
      positions: MarkupPosition[];
      index: number;
      next: MarkupPosition | null;
      paged: boolean;
      remoteTree: boolean;
      summary?: MarkupSummary;
    }
  | undefined;
let attributesRequest = 0;
let opening = false;
let loadedMap = '';
let recoveryNotice = '';
let sourceFiles: DocumentPreview['sourceFiles'] = [];
let inspectingMap = false;
let canRepairGalaxyCopy = false;
let automaticDefaults: Record<string, string> = {};
let suggestedOutput = '';
let configuredAdapter = '';
let shownPhase = '';
let stopping = false;
let pollTimer: ReturnType<typeof setTimeout> | undefined;
const notice = (text: string) => {
  const target = document.getElementById('notice');
  if (target) target.textContent = text;
};
const fail = (error: unknown) => notice(String(error));
async function response(route: string, data?: unknown): Promise<Response> {
  const result = await fetch('/api/' + route, {
    method: data === undefined ? 'GET' : 'POST',
    headers: { 'X-Recovery-Token': token, 'Content-Type': 'application/json' },
    ...(data === undefined ? {} : { body: JSON.stringify(data) }),
  });
  if (!result.ok) throw Error((await result.json()).error ?? result.statusText);
  return result;
}
async function api<T>(route: string, data?: unknown): Promise<T> {
  return (await response(route, data)).json();
}
function show(id: string) {
  const dialog = element<HTMLDialogElement>(id);
  if (!dialog.open) dialog.showModal();
}
const { choosePath, cancel: finishPicker } = createFilePicker(api);
const settingsView = createSettingsView(api, choosePath);
const updateCodeView = createCodeViews();

function metrics(target: 'markup' | 'source', text: string, lineOffset = 0, paged = false) {
  const editor = element<HTMLTextAreaElement>(target);
  editor.value = text;
  editor.dataset.lineOffset = String(lineOffset);
  editor.dataset.paged = String(paged);
  editor.dispatchEvent(new Event('documentchange'));
  const normalized = editor.value;
  const count = updateCodeView(target, normalized);
  const lines = normalized ? count - Number(normalized.endsWith('\n')) : 0;
  // The final empty editor row needs a gutter even though it is not a source line.
  element(target + 'Lines').textContent = Array.from({ length: count }, (_, i) =>
    paged && i >= lines ? '' : String(lineOffset + i + 1),
  ).join('\n');
  element(target + 'Metric').textContent = `${lines.toLocaleString()} lines`;
  element(target + 'Metric').title = `${text.length.toLocaleString()} characters`;
  if (target === 'markup') {
    // Textarea.value normalizes CRLF. Retain source text for exact XML export.
    originalMarkupText = text;
    element<HTMLButtonElement>('exportFile').disabled = !text;
    element<HTMLButtonElement>('treeButton').disabled = !text;
  }
  return { lines, nextLineOffset: lineOffset + count - 1 };
}
async function inspectMap(file: string) {
  if (!file) return;
  loadedMap = '';
  markupRequest = '';
  markupPageRequest++;
  markupPage = undefined;
  element('markupPages').hidden = true;
  element('markupPreviewNote').hidden = true;
  metrics('markup', '');
  attributesRequest++;
  canRepairGalaxyCopy = false;
  inspectingMap = true;
  if (snapshot) render(snapshot);
  notice('Reading original archive...');
  try {
    const value = await api<DocumentPreview>('inspect', {
      adapter: element<HTMLSelectElement>('adapter').value,
      path: file,
    });
    metrics('source', value.source);
    sourceFiles = value.sourceFiles;
    const sourceFile = element<HTMLSelectElement>('sourceFile');
    sourceFile.replaceChildren(...sourceFiles.map((file) => new Option(file.path, file.path)));
    sourceFile.hidden = sourceFiles.length < 2;
    sourceFile.title = sourceFiles[0]?.path ?? 'No Galaxy source';
    recoveryNotice = value.recoveryNotice ?? '';
    canRepairGalaxyCopy = value.canRepairGalaxyCopy === true;
    metrics('markup', value.markup);
    loadedMap = value.name;
    element('selectedFile').textContent = value.name;
    element<HTMLInputElement>('field-input').value = value.name;
    const output = element<HTMLInputElement>('field-output');
    if (!output.value || output.value === suggestedOutput) output.value = value.suggestedOutput;
    suggestedOutput = value.suggestedOutput;
    notice(
      recoveryNotice ||
        (value.hasAttributes
          ? 'Original Attributes found. Recovery preserves them automatically.'
          : 'No Attributes component. Recovery analyzes Galaxy and localization automatically.'),
    );
  } finally {
    inspectingMap = false;
    if (snapshot) render(snapshot);
  }
}
function configure() {
  const adapter = adapters.find((a) => a.id === element<HTMLSelectElement>('adapter').value)!;
  if (configuredAdapter === adapter.id) return;
  configuredAdapter = adapter.id;
  loadedMap = '';
  element('description').textContent = adapter.description;
  element('fields').replaceChildren();

  for (const field of adapter.fields) {
    const container = document.createElement('div');
    container.className = 'field';
    const label = document.createElement('label');
    label.textContent = field.label;
    label.htmlFor = 'field-' + field.key;
    const row = document.createElement('div');
    row.className = 'path';
    const input = document.createElement('input');
    input.id = 'field-' + field.key;
    input.name = field.key;
    input.required = field.required ?? false;
    input.value = automaticDefaults[field.key] || field.initial || '';
    row.append(input);
    if (field.key === 'input') {
      input.oninput = () => {
        loadedMap = '';
        if (snapshot) render(snapshot);
      };
      input.onchange = () => {
        inspectMap(input.value).catch(fail);
      };
    }
    if (field.picker) {
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = 'BROWSE';
      button.onclick = async () => {
        button.disabled = true;
        try {
          const selected = await choosePath(field.picker!, input.value);
          if (selected) {
            input.value = selected;
            if (field.key === 'input') await inspectMap(selected);
          }
        } catch (error) {
          fail(error);
        } finally {
          button.disabled = false;
        }
      };
      row.append(button);
    }
    container.append(label, row);
    if (field.help) {
      const help = document.createElement('small');
      help.textContent = field.help;
      container.append(help);
    }
    element('fields').append(container);
  }
}
async function artifactText(artifact: Artifact) {
  const route = 'artifact?id=' + encodeURIComponent(artifact.id);
  return artifact.kind === 'markup'
    ? (await response(route + '&format=text')).text()
    : (await api<{ text: string }>(route)).text;
}
async function openMarkupPage(
  artifact: Artifact,
  positions: MarkupPosition[] = [{ offset: 0, lineOffset: 0 }],
  index = 0,
) {
  const request = ++markupPageRequest;
  const output = snapshot.output;
  const route = 'artifact?id=' + encodeURIComponent(artifact.id);
  const { offset, lineOffset } = positions[index]!;
  const page = await api<MarkupPage>(route + '&format=markup-page&offset=' + offset);
  if (request !== markupPageRequest || output !== snapshot.output) return;
  const paged = page.nextOffset !== null || index > 0;
  const summary =
    markupPage?.artifact.id === artifact.id && markupPage.output === output
      ? markupPage.summary
      : undefined;
  const { lines, nextLineOffset } = metrics('markup', page.text, lineOffset, paged);
  markupPage = {
    artifact,
    output,
    positions,
    index,
    next: page.nextOffset === null ? null : { offset: page.nextOffset, lineOffset: nextLineOffset },
    paged,
    remoteTree: page.remoteTree,
    summary,
  };
  element<HTMLTextAreaElement>('markup').scrollTop = 0;
  element('markupPages').hidden = !paged;
  element('markupPreviewNote').hidden = !paged;
  element<HTMLButtonElement>('markupPrevious').disabled = index === 0;
  element<HTMLButtonElement>('markupNext').disabled = page.nextOffset === null;
  if (paged) {
    const metric = element('markupMetric');
    const range = `${(lineOffset + 1).toLocaleString()}–${(lineOffset + lines).toLocaleString()}`;
    const showSummary = (total?: MarkupSummary) => {
      const pageTotal = total ? ` of ${total.totalPages.toLocaleString()}` : '';
      const lineTotal = total ? ` of ${total.totalLines.toLocaleString()}` : '';
      metric.textContent = `Page ${(index + 1).toLocaleString()}${pageTotal} · Lines ${range}${lineTotal}`;
    };
    showSummary(summary);
    metric.title = `${(page.totalBytes / 1024 ** 2).toFixed(1)} MiB of XML`;
    if (!summary) {
      const currentPage = markupPage;
      void api<MarkupSummary>(route + '&format=markup-summary')
        .then((total) => {
          if (markupPage !== currentPage || snapshot.output !== output) return;
          currentPage.summary = total;
          showSummary(total);
        })
        .catch(() => {
          if (markupPage === currentPage && snapshot.output === output)
            metric.textContent += ' · Totals unavailable';
        });
    }
  }
}
async function preview(artifact: Artifact) {
  if (artifact.kind === 'archive') return downloadArtifact(artifact);
  if (artifact.kind === 'markup') return openMarkupPage(artifact);
  const text = await artifactText(artifact);
  if (artifact.kind === 'script') metrics('source', text);
  else {
    element('result').textContent = text;
    element('result').parentElement!.setAttribute('open', '');
  }
}
function download(blob: Blob, name: string) {
  const url = URL.createObjectURL(blob),
    link = document.createElement('a');
  link.href = url;
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
}
async function downloadArtifact(artifact: Artifact, exportName?: string) {
  const result = await response('download?id=' + encodeURIComponent(artifact.id));
  const name = artifact.title.split('/').at(-1)!;
  const prefix = artifact.draft ? 'Draft-' : artifact.kind === 'archive' ? 'Recovered-' : '';
  download(await result.blob(), exportName ?? prefix + name);
}
function render(state: JobSnapshot) {
  snapshot = state;
  const active =
    state.phase === 'running' || (state.phase === 'cancelled' && state.exitCode === undefined);
  const mod = /\.sc2mod$/iu.test(loadedMap);
  element('allFunctionsOption').hidden = !mod;
  element('allFunctionsHelp').hidden = !mod;
  const percent = state.progress?.percent ?? (state.phase === 'finished' ? 100 : 0);
  const estimate = percent > 0 && percent < 100 ? '~' : '';
  element('status').textContent = `${state.phase.toUpperCase()} · ${estimate}${percent}%`;
  const progress = element<HTMLProgressElement>('progress');
  progress.value = percent / 100;
  progress.title = `${state.progress?.stage ?? 'Ready'}. Estimated progress by stage, not remaining time.`;
  progress.setAttribute('aria-label', progress.title);
  element('progressStage').textContent = state.progress?.stage ?? 'Ready';
  element('progressStage').title = progress.title;
  if (shownPhase !== state.phase) {
    shownPhase = state.phase;
    if (state.phase === 'failed')
      notice(state.error || 'Recovery failed. Open GEN INFO for details.');
    else if (state.phase === 'cancelled') notice('Recovery cancelled. The original is unchanged.');
  }
  for (const id of ['generate', 'openFile', 'settingsButton', 'librariesButton', 'shutdown'])
    element<HTMLButtonElement>(id).disabled =
      active ||
      ((opening || inspectingMap) && ['generate', 'openFile'].includes(id)) ||
      (id === 'generate' &&
        (!loadedMap || loadedMap !== element<HTMLInputElement>('field-input').value));
  element('generate').title = recoveryNotice;
  const repair = element<HTMLButtonElement>('repairGalaxyCopy');
  repair.hidden = !canRepairGalaxyCopy;
  repair.disabled = active || opening || inspectingMap || !loadedMap;
  element<HTMLFieldSetElement>('settings').disabled = active;
  element<HTMLButtonElement>('cancel').disabled = !active && !opening;
  const insert = element<HTMLButtonElement>('insertTriggers');
  const hasEmbeddedPreview = state.artifacts.some(
    (artifact) => artifact.title === embeddedGuiPreviewTitle,
  );
  insert.disabled =
    state.phase === 'cancelled' ||
    (active ? !state.recoveredMarkup : !(state.recoveredArchive || state.recoveredMarkup));
  insert.textContent = state.recoveredArchive?.draft
    ? 'DOWNLOAD DRAFT'
    : !state.recoveredArchive && state.recoveredMarkup
      ? 'DOWNLOAD TRIGGERS XML'
      : hasEmbeddedPreview
        ? 'DOWNLOAD MOD COPY'
        : /\.sc2mod$/i.test(state.recoveredArchive?.title ?? loadedMap ?? '')
          ? 'INSERT TRIGGERS INTO MOD'
          : 'INSERT TRIGGERS INTO MAP';
  insert.title = state.recoveredArchive?.draft
    ? 'Download the packed draft. Validation did not finish.'
    : !state.recoveredArchive && state.recoveredMarkup
      ? state.phase === 'running'
        ? 'Download the recovered XML while the map is being verified'
        : 'Download the recovered XML'
      : hasEmbeddedPreview
        ? 'Save the runtime-preserving mod copy. Export File saves the embedded GUI preview.'
        : 'Save a copy with embedded triggers';
  element<HTMLButtonElement>('exportFile').disabled = active || !originalMarkupText;
  element<HTMLButtonElement>('treeButton').disabled =
    active || (!originalMarkupText && !state.artifacts.some(isPackageGalaxy));
  element<HTMLButtonElement>('attributesButton').disabled = !loadedMap || inspectingMap;
  const recovered = element<HTMLSelectElement>('attributeSource').options[1];
  if (recovered) {
    recovered.disabled = !state.recoveredArchive;
    recovered.text = state.recoveredArchive?.draft ? 'Recovered draft' : 'Recovered copy';
  }
  element<HTMLButtonElement>('infoButton').disabled = !state.request && !state.result;
  element('issueCount').textContent =
    'Issues: ' +
    (state.phase === 'failed'
      ? '1 or more'
      : state.phase === 'running'
        ? 'pending'
        : state.result
          ? 'see verdict'
          : '0');
  const log = element('log'),
    bottom = log.scrollTop + log.clientHeight >= log.scrollHeight - 30;
  if (log.textContent !== state.log)
    log.textContent =
      state.log ||
      'Ready. Open a map and generate triggers. INSERT TRIGGERS INTO MAP saves a copy with the triggers embedded.';
  if (bottom) log.scrollTop = log.scrollHeight;
  element('output').textContent = state.output ?? '';
  const resultText = JSON.stringify(state.result, null, 2) ?? '';
  if (resultText !== shownResult) {
    shownResult = resultText;
    element('result').textContent = resultText;
    const report = state.result as
      | {
          status?: string;
          error?: string;
          warning?: string;
          embeddedGui?: {
            recoveredFunctions: number;
            functions?: number;
            recoveredGlobals?: number;
            embeddedInMod?: boolean;
          };
          dependencyWarnings?: {
            substitutions?: { reference: string; file: string }[];
            packages?: string[];
            includes?: { from: string; include: string; symbols: string[] }[];
          };
          benchmark?: { passed?: boolean };
          variants?: { status?: string; candidate?: string; benchmark?: { passed?: boolean } }[];
        }
      | undefined;
    element('verdict').replaceChildren();
    if (report) {
      for (const variant of report.variants?.length ? report.variants : [report]) {
        const row = document.createElement('p');
        row.textContent = variant.status ?? 'No qualified verdict';
        row.className = 'verdict';
        element('verdict').append(row);
        if (typeof variant.benchmark?.passed === 'boolean') {
          const benchmark = document.createElement('p');
          benchmark.textContent = variant.benchmark.passed
            ? 'Strict benchmark: matched'
            : 'Strict benchmark: review required';
          element('verdict').append(benchmark);
        }
        if ('candidate' in variant && variant.candidate) {
          const path = document.createElement('p');
          path.className = 'output';
          path.textContent = variant.candidate;
          element('verdict').append(path);
        }
      }
      if (report.error) {
        const error = document.createElement('p');
        error.textContent = report.error.split('\n')[0]!;
        element('verdict').append(error);
        notice(error.textContent);
      }
      if (report.embeddedGui) {
        const preview = document.createElement('p');
        const count = report.embeddedGui.recoveredFunctions;
        preview.textContent =
          report.embeddedGui.functions === undefined
            ? `${count} editable functions verified against Galaxy.`
            : `${count} of ${report.embeddedGui.functions} functions verified in GUI. View Tree opens all indexed Galaxy declarations.`;
        element('verdict').append(preview);
        if (report.embeddedGui.embeddedInMod) {
          const packed = document.createElement('p');
          packed.textContent = 'Download Mod Copy includes the recovered GUI library.';
          element('verdict').append(packed);
        }
      }
      const warnings = report.dependencyWarnings;
      if (warnings) {
        const lines = [
          ...(warnings.substitutions ?? []).map(({ reference, file }) => reference + ' → ' + file),
          ...(warnings.packages ?? []).map((name) => 'Unavailable dependency: ' + name),
          ...(warnings.includes ?? []).map(
            ({ from, include, symbols }) =>
              from +
              ' · missing include ' +
              include +
              (symbols.length ? ' · ' + symbols.join(', ') : ''),
          ),
        ];
        for (const line of lines) {
          const warning = document.createElement('p');
          warning.textContent = line;
          element('verdict').append(warning);
        }
        if (lines.length)
          notice(report.warning ?? 'Local dependency substitutes used. See GEN INFO.');
      }
    }
  }
  const key = JSON.stringify(state.artifacts);
  if (key !== shownArtifacts) {
    shownArtifacts = key;
    element('artifacts').replaceChildren();
    for (const artifact of state.artifacts) {
      const button = document.createElement('button'),
        name = document.createElement('strong'),
        location = document.createElement('small');
      name.textContent = artifact.title.split('/').at(-1)!;
      location.textContent = artifact.title.replace(/^candidates\/recovered\//, '');
      button.append(name, location);
      button.title = artifact.title;
      button.onclick = () => {
        preview(artifact).catch(fail);
      };
      element('artifacts').append(button);
    }
    const archiveFolder = state.recoveredArchive?.title.split('/').slice(0, -1).join('/');
    const embeddedMarkup = state.artifacts.find((a) => a.title === embeddedGuiPreviewTitle);
    const markup =
      embeddedMarkup ??
      state.artifacts.find((a) => a.title === archiveFolder + '/components/Triggers') ??
      state.artifacts.find((a) => a.kind === 'markup' && a.title.includes('/components/')) ??
      state.artifacts.find((a) => a.kind === 'markup');
    const source = state.artifacts.find((a) => a.title === 'package/MapScript.galaxy');
    const requestedMarkup = markup ? `${state.output}/${markup.title}` : '';
    if (markup && requestedMarkup !== markupRequest) {
      markupRequest = requestedMarkup;
      openMarkupPage(markup)
        .then(() => {
          if (markupRequest !== requestedMarkup) return;
          if (embeddedMarkup)
            notice(
              'Showing verified embedded Galaxy functions. Export File saves this XML preview.',
            );
        })
        .catch((error) => {
          if (markupRequest === requestedMarkup) fail(error);
        });
    }
    if (source)
      artifactText(source)
        .then((text) => metrics('source', text))
        .catch(fail);
    const preparation = state.artifacts.find((a) => a.title === 'preparation.json');
    if (preparation)
      artifactText(preparation)
        .then((text) => {
          const data = JSON.parse(text);
          element('librariesInfo').textContent = JSON.stringify(
            {
              actualChain: data.actualChain,
              libraries: data.dependencyInputs?.map((d: { group: string }) => d.group),
            },
            null,
            2,
          );
        })
        .catch(fail);
  }
}
function isPackageGalaxy(item: Artifact) {
  return item.kind === 'script' && item.title.startsWith('package/');
}

async function showTree(mode?: 'gui' | 'galaxy') {
  const request = ++treeRequest;
  const state = snapshot;
  const dialog = element<HTMLDialogElement>('treeDialog');
  const artifact = state.artifacts.find((item) => item.title === embeddedWorkspaceTitle);
  const galaxy = mode ? mode === 'galaxy' : !!artifact || !originalMarkupText;
  const sources = state.artifacts.filter(isPackageGalaxy);
  const current = () => request === treeRequest && snapshot.output === state.output;
  dialog.classList.toggle('workspace', galaxy);
  element('treeModes').hidden = !sources.length;
  element('guiTreeMode').setAttribute('aria-pressed', String(!galaxy));
  element<HTMLButtonElement>('guiTreeMode').disabled = !originalMarkupText;
  element('galaxyTreeMode').setAttribute('aria-pressed', String(galaxy));
  element('workspaceToolbar').hidden = !galaxy;
  element('workspaceDetails').hidden = !galaxy;
  element('galaxyHierarchy').hidden = !galaxy;
  element('hierarchy').hidden = galaxy;
  element('treeCount').hidden = galaxy;
  element('xmlTreeHelp').hidden = galaxy;
  if (!dialog.open) dialog.show();
  if (galaxy) {
    const key = state.output + '/' + (artifact?.id ?? 'all-galaxy');
    if (key !== openWorkspaceKey) {
      element('galaxyHierarchy').replaceChildren();
      element('workspaceDetails').hidden = true;
      element('workspaceCoverage').textContent = 'Indexing Galaxy files…';
      const workspace = artifact
        ? (JSON.parse(await artifactText(artifact)) as GalaxyWorkspace)
        : await api<GalaxyWorkspace>('galaxy-workspace');
      if (!current()) return;
      const sourceArtifacts = new Map(sources.map((item) => [item.title.toLowerCase(), item]));
      openGalaxyWorkspace(
        workspace,
        (filename) => {
          const item = sourceArtifacts.get('package/' + filename.toLowerCase());
          if (!item) throw Error('Source file is unavailable: ' + filename);
          return artifactText(item);
        },
        download,
        fail,
      );
      openWorkspaceKey = key;
      element('workspaceDetails').hidden = false;
    }
  } else if (markupPage?.remoteTree) {
    const artifact = markupPage.artifact;
    const route = 'artifact?format=markup-tree&id=' + encodeURIComponent(artifact.id);
    function hierarchyNode(row: MarkupTreeRow, ancestors: ReadonlySet<string>): HierarchyNode {
      if (!row.key || ancestors.has(row.key))
        return { label: row.key ? '[Loop] ' + row.label : row.label, children: () => [] };
      const next = new Set(ancestors).add(row.key);
      return {
        label: row.label,
        children: () => [],
        loadChildren: async () => {
          const children = await api<MarkupTreeRow[]>(
            route + '&node=' + encodeURIComponent(row.key!),
          );
          return current() ? children.map((child) => hierarchyNode(child, next)) : [];
        },
      };
    }
    renderHierarchy(
      element('hierarchy'),
      hierarchyNode({ label: 'TriggerData', key: 'root' }, new Set()),
      element('treeCount'),
      (error) => {
        if (current()) fail(error);
      },
    );
  } else {
    const stringsTitle = markupPage?.artifact.title.replace(/\/Triggers$/u, '/TriggerStrings.txt');
    const strings = state.artifacts.find((item) => item.title === stringsTitle);
    const [markup, names] = await Promise.all([
      markupPage?.paged
        ? artifactText(markupPage.artifact)
        : element<HTMLTextAreaElement>('markup').value,
      strings ? artifactText(strings) : '',
    ]);
    if (!current()) return;
    const model = buildHierarchy(
      new DOMParser().parseFromString(markup, 'text/xml'),
      hierarchyNames(names),
    );
    renderHierarchy(element('hierarchy'), model, element('treeCount'));
  }
}
async function loadAttributes() {
  const requested = ++attributesRequest;
  const source = element<HTMLSelectElement>('attributeSource').value;
  const status = element('attributesStatus');
  const definitions = element('attributeDefinitions');
  const raw = element<HTMLDetailsElement>('attributeRaw');
  definitions.replaceChildren();
  raw.hidden = true;
  raw.open = false;
  element('attributeXml').textContent = '';
  status.textContent = 'Reading map attributes…';
  try {
    const result = await api<AttributePreview>('attributes?source=' + encodeURIComponent(source));
    if (requested !== attributesRequest) return;
    status.textContent = !result.present
      ? 'This map copy has no Attributes component.'
      : result.error
        ? 'Unable to interpret Attributes. ' + result.error
        : `${result.definitions.length.toLocaleString()} attributes · ${result.variants.toLocaleString()} variants`;
    if (result.inferred)
      status.textContent +=
        ' · Inferred from Galaxy and map strings; original lobby settings require review.';
    for (const attribute of result.definitions) {
      const details = document.createElement('details');
      const summary = document.createElement('summary');
      summary.textContent = [
        attribute.name,
        attribute.type,
        attribute.name !== attribute.id ? attribute.id : '',
      ]
        .filter(Boolean)
        .join(' · ');
      details.append(summary);
      if (attribute.defaults.length) {
        const defaults = document.createElement('p');
        defaults.textContent =
          'Default · ' +
          attribute.defaults
            .map(({ slot, value }) => (slot === 'Global' ? value : slot + ' · ' + value))
            .join(', ');
        details.append(defaults);
      }
      const values = document.createElement('ul');
      for (const value of attribute.values) {
        const item = document.createElement('li');
        item.textContent = value.name === value.id ? value.id : `${value.name} (${value.id})`;
        values.append(item);
      }
      details.append(values);
      definitions.append(details);
    }
    raw.hidden = result.xml === undefined;
    element('attributeXml').textContent = result.xml ?? '';
  } catch (error) {
    if (requested === attributesRequest) status.textContent = String(error);
  }
}
// Settings never starts work. Only the main toolbar action can run recovery.
element<HTMLFormElement>('recovery').onsubmit = (event) => event.preventDefault();
async function startRecovery(repairGalaxyCopy = false) {
  if (!loadedMap || inspectingMap || opening) return;
  const form = element<HTMLFormElement>('recovery');
  if (!form.checkValidity()) {
    show('settingsDialog');
    for (const details of form.querySelectorAll('details')) details.open = true;
    form.reportValidity();
    return;
  }
  const fields = Object.fromEntries(
    [...element('fields').querySelectorAll('input')].map((input) => [
      input.name,
      input.value.trim(),
    ]),
  );
  const allFunctionsGui =
    /\.sc2mod$/iu.test(loadedMap) && element<HTMLInputElement>('allFunctionsGui').checked;
  try {
    render(
      await api<JobSnapshot>('recover', {
        adapter: element<HTMLSelectElement>('adapter').value,
        fields,
        fullGui: !allFunctionsGui && element<HTMLInputElement>('fullGui').checked,
        allFunctionsGui,
        recoverAttributes: element<HTMLInputElement>('recoverAttributes').checked,
        firstAttributeDefaults: element<HTMLInputElement>('firstAttributeDefaults').checked,
        ...(repairGalaxyCopy ? { repairGalaxyCopy } : {}),
        libraryRoots: settingsView.libraryRoots(),
      }),
    );
    notice('Recovery running. See GEN INFO for live output.');
  } catch (error) {
    fail(error);
  }
}
element('generate').onclick = () => void startRecovery();
element('repairGalaxyCopy').onclick = () => void startRecovery(true);
element('openFile').onclick = async () => {
  if (opening) return;
  opening = true;
  element<HTMLButtonElement>('openFile').disabled = true;
  element<HTMLButtonElement>('cancel').disabled = false;
  notice('Choose one .SC2Map or .SC2Mod file.');
  try {
    const selected = await choosePath('map', element<HTMLInputElement>('field-input').value);
    if (selected) await inspectMap(selected);
    else notice('File selection cancelled. You can also paste the map path in Settings.');
  } catch (error) {
    fail(error);
  } finally {
    opening = false;
    if (snapshot) render(snapshot);
  }
};
element('settingsButton').onclick = () => show('settingsDialog');
element<HTMLSelectElement>('sourceFile').onchange = (event) => {
  const selected = (event.target as HTMLSelectElement).value;
  const file = sourceFiles.find((entry) => entry.path === selected);
  if (file) {
    metrics('source', file.text);
    element('sourceFile').title = selected;
    element<HTMLTextAreaElement>('source').scrollTop = 0;
    element<HTMLTextAreaElement>('source').scrollLeft = 0;
    element<HTMLTextAreaElement>('source').dispatchEvent(new Event('scroll'));
  }
};
element('librariesButton').onclick = () => show('librariesDialog');
element('infoButton').onclick = () => show('infoDialog');
element('attributesButton').onclick = () => {
  element<HTMLSelectElement>('attributeSource').value = snapshot?.recoveredArchive
    ? 'candidate'
    : 'original';
  show('attributesDialog');
  void loadAttributes();
};
element('attributeSource').onchange = () => void loadAttributes();
element('treeButton').onclick = () => void showTree().catch(fail);
element('guiTreeMode').onclick = () => void showTree('gui').catch(fail);
element('galaxyTreeMode').onclick = () => void showTree('galaxy').catch(fail);
element('markupPrevious').onclick = () => {
  if (markupPage && markupPage.index > 0)
    void openMarkupPage(markupPage.artifact, markupPage.positions, markupPage.index - 1).catch(
      fail,
    );
};
element('markupNext').onclick = () => {
  if (!markupPage || markupPage.next === null) return;
  const { artifact, positions, index, next } = markupPage;
  const pages = [...positions.slice(0, index + 1), next];
  void openMarkupPage(artifact, pages, index + 1).catch(fail);
};
element('insertTriggers').onclick = () => {
  const artifact = snapshot?.recoveredArchive ?? snapshot?.recoveredMarkup;
  if (!artifact || snapshot?.phase === 'cancelled') return;
  downloadArtifact(artifact)
    .then(() =>
      notice(
        artifact.draft
          ? 'Draft downloaded with embedded triggers. Review the failure in GEN INFO.'
          : artifact.kind === 'markup'
            ? 'Recovered Triggers XML downloaded.'
            : snapshot.artifacts.some((item) => item.title === embeddedGuiPreviewTitle)
              ? 'Mod copy downloaded. Export File saves the embedded GUI preview separately.'
              : 'Download started. The recovered copy contains the embedded triggers.',
      ),
    )
    .catch(fail);
};
const exportXmlOption = element('exportXmlOption');
const resetExportTooltip = () => delete exportXmlOption.dataset.tooltipDismissed;
exportXmlOption.addEventListener('pointerenter', resetExportTooltip);
exportXmlOption.addEventListener('focusin', resetExportTooltip);
element('exportDialog').addEventListener('keydown', (event) => {
  if (
    event.key === 'Escape' &&
    getComputedStyle(element('exportXmlTooltip')).visibility === 'visible'
  ) {
    event.preventDefault();
    exportXmlOption.dataset.tooltipDismissed = '';
  }
});
element('exportFile').onclick = () => {
  resetExportTooltip();
  element('exportStatus').hidden = true;
  show('exportDialog');
};
element<HTMLFormElement>('exportForm').onsubmit = async (event) => {
  event.preventDefault();
  const fields = element<HTMLFieldSetElement>('exportFields');
  if (fields.disabled) return;
  const status = element('exportStatus');
  const name = element<HTMLInputElement>('exportName').value.trim();
  status.hidden = false;
  if (!name || /[<>:"/\\|?*\x00-\x1f]/.test(name) || name === '.' || name === '..') {
    status.textContent = 'Enter a file name without path separators.';
    return;
  }
  const artifact = markupPage?.artifact;
  const dialog = element<HTMLDialogElement>('exportDialog');
  const bundle = event.submitter?.id === 'exportBundle';
  fields.disabled = true;
  status.textContent = bundle ? 'Preparing XML and names…' : 'Preparing XML…';
  try {
    if (bundle) {
      const query = artifact ? '?id=' + encodeURIComponent(artifact.id) : '';
      const file = await (await response('trigger-bundle' + query)).blob();
      if (!dialog.open) return;
      download(file, /\.zip$/iu.test(name) ? name : name + '.zip');
      notice('Downloaded Triggers XML and matching name files.');
    } else if (artifact) {
      await downloadArtifact(artifact, name);
    } else {
      download(new Blob([originalMarkupText], { type: 'application/xml' }), name);
    }
    dialog.close();
    element<HTMLButtonElement>('exportFile').focus();
  } catch (error) {
    status.textContent = error instanceof Error ? error.message : String(error);
  } finally {
    fields.disabled = false;
  }
};
element('cancel').onclick = () => {
  if (opening) {
    finishPicker();
    return;
  }
  api<JobSnapshot>('cancel', {}).then(render).catch(fail);
};
element('shutdown').onclick = async () => {
  if (stopping) return;
  stopping = true;
  clearTimeout(pollTimer);
  try {
    await api('shutdown', {});
    document.body.textContent = 'SC2 Galaxy Trigger Recovery stopped. You may close this tab.';
  } catch (error) {
    stopping = false;
    fail(error);
    schedulePoll();
  }
};
element<HTMLSelectElement>('adapter').onchange = configure;
element('fullscreen').onclick = async () => {
  try {
    if (document.fullscreenElement) await document.exitFullscreen();
    else await document.documentElement.requestFullscreen();
  } catch (error) {
    fail(error);
  }
};
document.addEventListener('fullscreenchange', () => {
  element('fullscreen').textContent = document.fullscreenElement ? 'IN WINDOW' : 'FULL SCREEN';
});
for (const button of document.querySelectorAll<HTMLButtonElement>('[data-close]'))
  button.onclick = () => element<HTMLDialogElement>(button.dataset.close!).close();
createEditorSearch();
for (const target of ['markup', 'source'] as const) {
  const editor = element<HTMLTextAreaElement>(target),
    gutter = element(target + 'Lines');
  editor.addEventListener('scroll', () => {
    gutter.scrollTop = editor.scrollTop;
  });
}
// Search and hierarchy are nonmodal inspector windows, like the JavaFX tools.
for (const dialog of document.querySelectorAll<HTMLDialogElement>('dialog')) {
  dialog.addEventListener('click', (event) => {
    if (event.target !== dialog || dialog.id === 'fileDialog') return;
    const r = dialog.getBoundingClientRect();
    const mouse = event as MouseEvent;
    if (
      mouse.clientX < r.left ||
      mouse.clientX > r.right ||
      mouse.clientY < r.top ||
      mouse.clientY > r.bottom
    )
      dialog.close();
  });
  const heading = dialog.querySelector<HTMLElement>('.dialog-heading');
  if (!heading || !['searchDialog', 'treeDialog', 'infoDialog'].includes(dialog.id)) continue;
  let offset: { x: number; y: number } | undefined;
  heading.onpointerdown = (event) => {
    if ((event.target as Element).closest('button')) return;
    const r = dialog.getBoundingClientRect();
    offset = { x: event.clientX - r.left, y: event.clientY - r.top };
    heading.setPointerCapture(event.pointerId);
  };
  heading.onpointermove = (event) => {
    if (!offset) return;
    dialog.style.margin = '0';
    dialog.style.left =
      Math.max(0, Math.min(innerWidth - dialog.offsetWidth, event.clientX - offset.x)) + 'px';
    dialog.style.top = Math.max(0, Math.min(innerHeight - 60, event.clientY - offset.y)) + 'px';
  };
  heading.onpointerup = () => {
    offset = undefined;
  };
}
document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && !document.querySelector('dialog:modal')) {
    const open = [...document.querySelectorAll<HTMLDialogElement>('dialog[open]')].at(-1);
    open?.close();
  }
});
const divider = document.querySelector<HTMLElement>('.divider')!;
function splitAt(percent: number) {
  document.querySelector<HTMLElement>('main')!.style.gridTemplateColumns =
    `minmax(0,${percent}fr) 8px minmax(0,${100 - percent}fr)`;
}
divider.onpointerdown = (event) => {
  divider.setPointerCapture(event.pointerId);
};
divider.onpointermove = (event) => {
  if (!divider.hasPointerCapture(event.pointerId)) return;
  const bounds = divider.parentElement!.getBoundingClientRect();
  splitAt(Math.max(15, Math.min(85, ((event.clientX - bounds.left) / bounds.width) * 100)));
};
divider.onpointerup = (event) => divider.releasePointerCapture(event.pointerId);
divider.onkeydown = (event) => {
  if (event.key === 'ArrowLeft') splitAt(40);
  if (event.key === 'ArrowRight') splitAt(60);
  if (event.key === 'Home') splitAt(50);
};
window.addEventListener('beforeunload', (event) => {
  if (snapshot?.phase === 'running') event.preventDefault();
});
async function poll() {
  if (stopping) return;
  try {
    const state = await api<JobSnapshot>('state');
    if (!stopping) render(state);
  } catch (error) {
    if (!stopping) fail(error);
    return;
  }
  schedulePoll();
}
function schedulePoll() {
  if (stopping) return;
  clearTimeout(pollTimer);
  pollTimer = setTimeout(poll, 1000);
}
async function initialize() {
  adapters = await api<RecoveryAdapter[]>('adapters');
  const defaults = await api<Record<string, string>>('defaults');
  automaticDefaults = defaults;
  element('installationStatus').textContent = defaults.installationStatus ?? '';
  element('benchmarkStatus').textContent = defaults.benchmarkStatus ?? '';
  for (const adapter of adapters) {
    const option = document.createElement('option');
    option.value = adapter.id;
    option.textContent = adapter.title;
    element('adapter').append(option);
  }
  const state = await api<JobSnapshot>('state');
  if (state.request) element<HTMLSelectElement>('adapter').value = state.request.adapter;
  configure();
  if (state.request)
    for (const [key, value] of Object.entries(state.request.fields)) {
      const input = document.getElementById('field-' + key) as HTMLInputElement | null;
      if (input) input.value = value;
    }
  if (state.request) {
    element<HTMLInputElement>('fullGui').checked = state.request.fullGui;
    element<HTMLInputElement>('recoverAttributes').checked =
      state.request.recoverAttributes !== false;
    loadedMap = state.request.fields.input ?? '';
    element('selectedFile').textContent = state.request.fields.input ?? '';
  }
  await settingsView.initialize();
  render(state);
  schedulePoll();
}
initialize().catch(fail);
