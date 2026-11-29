/** Local desktop bridge. Only bundled CLI jobs and their own allowlisted artifacts
 * are exposed. The authenticated picker lists paths without shell commands. */
import http from 'node:http';
import fs from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { MessageChannel, Worker } from 'node:worker_threads';
import { adapters, inspectSc2Attributes, selectAdapter } from './adapters.js';
import {
  triggerPreviewLimit,
  type JobSnapshot,
  type JobResultOverview,
  type RecoveryRequest,
  type Artifact,
  type DocumentPreview,
} from './contracts.js';
import { discoverDefaults } from './defaults.js';
import { listFiles, filePlaces } from './files.js';
import { createPreferenceStore } from './preferences.js';
import { readMarkupPage, readMarkupSummary } from './markup-preview.js';
import { openLargeMarkupTree } from './large-markup-tree.js';
import {
  readExportFile,
  triggerFilesFromOutput,
  triggerFilesFromPackage,
  zipTriggerFiles,
} from './trigger-export.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const assets = path.join(root, 'gui');
const defaults = await discoverDefaults(root);
const token = randomBytes(32).toString('hex');
const preferences = createPreferenceStore();
const limit = 2 * 1024 * 1024;
const triggerXmlTitle = 'candidates/recovered/generated/Triggers';
const triggerXmlId = 'recovered-triggers';
let state: JobSnapshot = { phase: 'idle', log: '', artifacts: [] };
let worker: ChildProcess | undefined;
let retainedWorker: ChildProcess | undefined;
let retainedInstallation: string | undefined;
let starting = false;
let inspecting = false;
let inspectedPackage: string | undefined;
let previewWorker: Worker | undefined;
let artifacts = new Map<string, string>();
let markupTree: { key: string; read: ReturnType<typeof openLargeMarkupTree> } | undefined;
let markupSummary: { key: string; read: ReturnType<typeof readMarkupSummary> } | undefined;
let progressTail = '';

function previewRequest<T>(thread: Worker, request: Record<string, unknown>) {
  if (thread.threadId === -1) throw Error('Archive preview worker stopped.');
  const { port1, port2 } = new MessageChannel();
  return new Promise<T>((resolve, reject) => {
    const close = () => {
      port1.close();
      thread.off('error', failed);
      thread.off('exit', stopped);
    };
    const failed = (error: Error) => {
      close();
      reject(error);
    };
    const stopped = () => failed(Error('Archive preview worker stopped.'));
    thread.once('error', failed);
    thread.once('exit', stopped);
    port1.once('message', (message: { error?: string; value: T }) => {
      close();
      if (message.error) reject(Error(message.error));
      else resolve(message.value);
    });
    try {
      thread.postMessage({ ...request, reply: port2 }, [port2]);
    } catch (error) {
      port2.close();
      failed(error as Error);
    }
  });
}
const log = (chunk: string) => {
  state.log = (state.log + chunk).slice(-limit);
  const lines = (progressTail + chunk).split(/\r?\n/);
  progressTail = lines.pop()!.slice(-65536);
  for (const line of lines) {
    if (line.startsWith('trigger-recovery: ')) state.error = line.slice(18);
    try {
      const event = JSON.parse(line);
      if (event.type === 'triggers-ready' && state.phase === 'running' && state.output) {
        const ready: Artifact = { id: triggerXmlId, title: triggerXmlTitle, kind: 'markup' };
        artifacts.set(ready.id, path.join(state.output, triggerXmlTitle));
        state.recoveredMarkup = ready;
        state.artifacts = [ready];
      }
      if (
        event.type === 'progress' &&
        Number.isFinite(event.percent) &&
        typeof event.stage === 'string'
      ) {
        state.progress = {
          percent: Math.max(
            state.progress?.percent ?? 0,
            Math.min(99, Math.max(0, Math.floor(event.percent))),
          ),
          stage: event.stage.slice(0, 200),
        };
      }
    } catch {
      /* Worker diagnostics are also plain text. */
    }
  }
};

async function collectArtifacts(output: string) {
  markupTree = undefined;
  output = await fs.realpath(output);
  const found: Artifact[] = [];
  const collected = new Map<string, string>();
  try {
    state.result = JSON.parse(
      await fs.readFile(path.join(output, 'candidates/recovered/RESULT.json'), 'utf8'),
    );
  } catch {
    /* A preparation refusal may precede the worker report. */
  }
  const report = state.result as
    | {
        originalUnchanged?: boolean;
        status?: string;
        variants?: {
          status?: string;
          candidate?: string;
          packedCandidate?: string;
          mode?: string;
        }[];
        packedCandidate?: string;
        unverifiedPreview?: { draftMap?: { path?: string } };
      }
    | undefined;
  const variants = Array.isArray(report?.variants) ? report.variants : [];
  const reportedCandidates = variants
    .filter(
      (variant) =>
        (variant?.status === 'STATIC_MATCH_EDITOR_PENDING' ||
          variant?.status === 'REVIEW_REQUIRED_EDITOR_PENDING') &&
        typeof variant.candidate === 'string' &&
        path.isAbsolute(variant.candidate),
    )
    .map((variant) => ({
      file: path.resolve(variant.candidate!),
      withAttributes: variant.mode === 'with-attribute-recovery',
      draft: report?.status === 'FAILED' || report?.originalUnchanged !== true,
    }));
  if (report?.status === 'FAILED' || report?.status === 'PARTIAL_DEPENDENCY_RECOVERY') {
    for (const candidate of [
      ...variants.map((variant) => variant?.packedCandidate),
      report.packedCandidate,
      report.unverifiedPreview?.draftMap?.path,
    ]) {
      if (typeof candidate === 'string' && path.isAbsolute(candidate)) {
        const file = path.resolve(candidate);
        if (!reportedCandidates.some((record) => record.file === file))
          reportedCandidates.push({ file, withAttributes: false, draft: true });
      }
    }
  }
  const permittedArchives = new Map(reportedCandidates.map(({ file, draft }) => [file, draft]));
  const candidates = new Map<string, Artifact>();
  async function visit(directory: string, depth: number) {
    if (depth > 5) return;
    for (const item of await fs.readdir(directory, { withFileTypes: true })) {
      if (found.length >= 1000) return;
      const file = path.join(directory, item.name);
      // Never follow reparse points into a different job or user directory.
      if (item.isSymbolicLink()) continue;
      if (item.isDirectory()) {
        if (item.name !== 'inputs') await visit(file, depth + 1);
      } else if (
        item.isFile() &&
        (/\.(galaxy|sc2map|sc2mod)$/i.test(item.name) ||
          item.name === 'Triggers' ||
          item.name === 'ORIGINAL_AUTHORED_TRIGGERS.xml' ||
          (item.name === 'TriggerStrings.txt' &&
            ['all-functions-gui', 'EMBEDDED_GUI_PREVIEW'].includes(path.basename(directory))) ||
          item.name === 'GALAXY_COMPARISON.json' ||
          item.name === 'preparation.json' ||
          /^(RESULT|PREVIEW_REPORT|GALAXY_WORKSPACE|SOURCE_(?:DIAGNOSTICS|REPAIR)|DECLARATION_DIFF|AUTHORED_DEPENDENCY_SCOPE|DEPENDENCY_WARNINGS|ATTRIBUTE.*|MANIFEST|STRICT_BENCHMARK)\.json$/i.test(
            item.name,
          ))
      ) {
        const title = path.relative(output, file).replaceAll('\\', '/');
        const isArchive = /\.sc2(map|mod)$/i.test(file);
        // The worker reports a candidate only after reading its packed Triggers.
        if (isArchive && (!title.startsWith('candidates/') || !permittedArchives.has(file)))
          continue;
        const kind = isArchive
          ? 'archive'
          : /\.galaxy$/i.test(file)
            ? 'script'
            : item.name === 'Triggers'
              ? 'markup'
              : 'report';
        const id = title === triggerXmlTitle ? triggerXmlId : String(found.length);
        collected.set(id, file);
        const artifact = {
          id,
          title,
          kind,
          ...(permittedArchives.get(file) ? { draft: true } : {}),
        } satisfies Artifact;
        found.push(artifact);
        if (isArchive) candidates.set(file, artifact);
      }
    }
  }
  await visit(output, 0);
  artifacts = collected;
  state.artifacts = found;
  const preferred = reportedCandidates.find(
    ({ file, withAttributes, draft }) => !draft && withAttributes && candidates.has(file),
  );
  state.recoveredArchive = preferred
    ? candidates.get(preferred.file)
    : reportedCandidates.map(({ file }) => candidates.get(file)).find(Boolean);
  state.recoveredMarkup =
    found.find((artifact) =>
      /^candidates\/recovered\/[^/]+\/components\/Triggers$/u.test(artifact.title),
    ) ??
    found.find((artifact) => artifact.title === 'candidates/recovered/Triggers') ??
    found.find(
      (artifact) => artifact.title === 'candidates/recovered/UNVERIFIED_PREVIEW/Triggers',
    ) ??
    found.find((artifact) => artifact.title === triggerXmlTitle);
}

async function resolveArtifact(id: string) {
  const file = artifacts.get(id);
  if (!file || !state.output) throw Error('Unknown job artifact.');
  const actual = await fs.realpath(file),
    output = await fs.realpath(state.output);
  const relative = path.relative(output, actual);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative))
    throw Error('Artifact escaped output.');
  return actual;
}

async function exportTriggerBundle(id: string | null) {
  if (worker || starting || inspecting)
    throw Error('Finish the active operation before exporting.');
  const current = state;
  if (id === null) {
    if (!inspectedPackage) throw Error('Open a map or mod before exporting.');
    return zipTriggerFiles(await triggerFilesFromPackage(inspectedPackage));
  }

  const artifact = current.artifacts.find((item) => item.id === id && item.kind === 'markup');
  if (!artifact) throw Error('Unknown Triggers artifact.');
  const markupPath = await resolveArtifact(artifact.id);
  const markup = await readExportFile(markupPath);
  const folder = path.posix.dirname(artifact.title);
  const candidateFolder = folder.endsWith('/components') ? path.posix.dirname(folder) : folder;
  const archive = current.artifacts.find((item) => {
    if (item.kind !== 'archive') return false;
    const archiveFolder = path.posix.dirname(item.title);
    return (
      archiveFolder === candidateFolder ||
      (folder === 'candidates/recovered' && archiveFolder === `${folder}/DRAFT`)
    );
  });
  // Labels come from the same variant. A different Triggers file can reuse the same IDs.
  const packed =
    archive && (await triggerFilesFromPackage(await resolveArtifact(archive.id), markup));
  const files =
    packed && Object.keys(packed).length > 1
      ? packed
      : await triggerFilesFromOutput(markupPath, markup);
  if (state !== current) throw Error('The recovery output changed. Open Export File again.');
  return zipTriggerFiles(files);
}

let galaxyWorkspace: { output: string; value: Promise<unknown> } | undefined;
async function allGalaxySources() {
  const { output } = state;
  if (!output) throw Error('Generate triggers to load the Galaxy workspace.');
  if (galaxyWorkspace?.output === output) return galaxyWorkspace.value;
  const files = state.artifacts.filter(
    (item) => item.kind === 'script' && item.title.startsWith('package/'),
  );
  if (!files.length) throw Error('This recovery has no extracted Galaxy files.');
  const preparation = state.artifacts.find((item) => item.title === 'preparation.json');
  const value = (async () => {
    const paths = await Promise.all(
      files.map(async (item) => ({
        fileName: item.title.slice('package/'.length),
        actual: await resolveArtifact(item.id),
      })),
    );
    const sources = await Promise.all(
      paths.map(async ({ fileName, actual }) => ({
        fileName,
        text: await fs.readFile(actual, 'utf8'),
      })),
    );
    if (state.output !== output) throw Error('The recovery output changed while loading Galaxy.');
    const evidence = preparation
      ? JSON.parse(await fs.readFile(await resolveArtifact(preparation.id), 'utf8'))
      : {};
    const roots = evidence.libraryUnits?.length
      ? evidence.libraryUnits.map(({ body, header }: { body?: string; header?: string }) =>
          [body, header].filter(Boolean),
        )
      : [
          [
            sources.find((item) => /(?:^|\/)mapscript\.galaxy$/i.test(item.fileName))?.fileName,
          ].filter(Boolean),
        ];
    const { indexEmbeddedGalaxy } = await import(
      pathToFileURL(path.join(root, 'src/cli/embedded-galaxy-index.mjs')).href
    );
    const { files: indexed, symbols } = indexEmbeddedGalaxy(
      sources,
      [],
      evidence.includeEvidence ?? [],
      roots,
      [],
    );
    return { files: indexed, symbols };
  })();
  galaxyWorkspace = { output, value };
  try {
    return await value;
  } catch (error) {
    if (galaxyWorkspace?.value === value) galaxyWorkspace = undefined;
    throw error;
  }
}

function recoveryWorker(installation: string) {
  const directory = path.resolve(installation);
  const key = process.platform === 'win32' ? directory.toLowerCase() : directory;
  if (retainedWorker?.connected && retainedInstallation === key) return retainedWorker;
  if (retainedWorker?.connected) retainedWorker.disconnect();
  const processWorker = spawn(
    process.execPath,
    [path.join(root, 'src', 'cli', 'desktop-recovery-worker.mjs')],
    { cwd: root, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] },
  );
  retainedWorker = processWorker;
  retainedInstallation = key;
  processWorker.stdout!.resume();
  processWorker.stderr!.resume();
  processWorker.on('error', () => {});
  processWorker.once('close', () => {
    if (retainedWorker === processWorker) retainedWorker = undefined;
  });
  return processWorker;
}

async function recoveryOutput(destination: string, input: string) {
  const requested = path.resolve(destination.trim());
  let directory;
  try {
    directory = await fs.realpath(requested);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    const parent = path.dirname(requested);
    let actualParent;
    try {
      actualParent = await fs.realpath(parent);
    } catch (parentError) {
      if ((parentError as NodeJS.ErrnoException).code !== 'ENOENT') throw parentError;
      throw Error(`The parent folder does not exist: ${parent}. Choose an existing output folder.`);
    }
    if (!(await fs.stat(actualParent)).isDirectory())
      throw Error('Choose an output folder. The parent path is a file.');
    return path.join(actualParent, path.basename(requested));
  }
  if (!(await fs.stat(directory)).isDirectory())
    throw Error('Choose an output folder. The selected path is a file.');
  const name = Array.from(path.basename(input, path.extname(input)))
    .slice(0, 48)
    .join('');
  return path.join(directory, `${name}-Recovered-${Date.now()}-${randomBytes(4).toString('hex')}`);
}

async function startJob(request: RecoveryRequest) {
  if (inspecting) throw Error('Wait for the archive preview to finish.');
  if (starting || worker || state.phase === 'running')
    throw Error('A recovery job is already running.');
  if (request?.adapter === 'sc2' && request.fields && typeof request.fields === 'object') {
    request = {
      ...request,
      fields: {
        ...request.fields,
        installation: request.fields.installation?.trim() || defaults.installation,
        benchmark: request.fields.benchmark?.trim() || defaults.benchmark,
      },
    };
  }
  const adapter = selectAdapter(request);
  starting = true;
  try {
    const output = await recoveryOutput(request.fields.output!, request.fields.input!);
    const args = adapter.command({ ...request, fields: { ...request.fields, output } }, root);
    artifacts = new Map();
    markupTree = undefined;
    progressTail = '';
    state = {
      phase: 'running',
      log: 'Preparing a separate candidate...\n',
      output,
      artifacts: [],
      request,
      progress: { percent: 0, stage: 'Starting recovery' },
    };
    const installedMap = args.includes('--sc2') && /\.sc2map$/iu.test(request.fields.input ?? '');
    const jobWorker = installedMap
      ? recoveryWorker(request.fields.installation!)
      : spawn(process.execPath, args, {
          cwd: root,
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'pipe'],
        });
    worker = jobWorker;
    jobWorker.stdout!.setEncoding('utf8').on('data', log);
    jobWorker.stderr!.setEncoding('utf8').on('data', log);
    const onError = (error: Error) => log(error.message + '\n');
    const onDone = (message: unknown) => {
      const done = message as { type?: string; code?: number } | null;
      if (done?.type === 'recovery-done' && Number.isInteger(done.code)) void finish(done.code!);
    };
    let finalizing = false;
    const finish = async (code: number | null) => {
      if (finalizing) return;
      finalizing = true;
      jobWorker.off('error', onError);
      jobWorker.off('close', finish);
      jobWorker.off('message', onDone);
      const cancelled = state.phase === 'cancelled';
      try {
        await collectArtifacts(output);
      } catch (error) {
        log(String(error) + '\n');
      }
      jobWorker.stdout!.off('data', log);
      jobWorker.stderr!.off('data', log);
      state.exitCode = code ?? 1;
      state.phase = cancelled ? 'cancelled' : code === 0 ? 'finished' : 'failed';
      if (code === 0 && !cancelled) state.progress = { percent: 100, stage: 'Complete' };
      if (state.phase === 'failed') {
        const report = state.result as
          | { error?: string; variants?: { error?: string }[] }
          | undefined;
        state.error ??=
          (report?.error || report?.variants?.find((variant) => variant.error)?.error)?.split(
            '\n',
          )[0] || 'Recovery failed. Open GEN INFO for the diagnostic log.';
      }
      log(`\nProcess exit code: ${code}. Inspect evidence; completion is not Editor acceptance.\n`);
      worker = undefined;
    };
    jobWorker.once('error', onError);
    jobWorker.once('close', finish);
    if (installedMap) {
      jobWorker.on('message', onDone);
      jobWorker.send(
        { type: 'recover', args: args.slice(1), installation: request.fields.installation },
        (error) => {
          if (!error) return;
          onError(error);
          void finish(1);
        },
      );
    }
  } finally {
    starting = false;
  }
}

async function cancelJob() {
  if (!worker || state.phase !== 'running') return;
  const cancelledWorker = worker;
  if (retainedWorker === cancelledWorker) retainedWorker = undefined;
  state.phase = 'cancelled';
  // Cancel the CLI's complete process tree, including its converter child.
  if (process.platform === 'win32') {
    await new Promise<void>((resolve, reject) => {
      const child = spawn('taskkill.exe', ['/PID', String(cancelledWorker.pid), '/T', '/F'], {
        windowsHide: true,
      });
      child.once('error', reject);
      child.once('close', () => resolve());
    });
  } else cancelledWorker.kill('SIGTERM');
}

async function body(req: http.IncomingMessage) {
  let bytes = 0,
    chunks = '';
  req.setEncoding('utf8');
  for await (const chunk of req) {
    bytes += Buffer.byteLength(chunk);
    if (bytes > 128 * 1024) throw Error('Request too large.');
    chunks += chunk;
  }
  return JSON.parse(chunks || '{}');
}
function json(res: http.ServerResponse, data: unknown, status = 200) {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(data));
}

function uiState(): JobSnapshot {
  const report = state.result as JobResultOverview | undefined;
  const warnings = report?.dependencyWarnings;
  const result: JobResultOverview | undefined = report && {
    status: report.status,
    error: report.error?.split('\n', 1)[0],
    warning: report.warning,
    benchmark: report.benchmark && { passed: report.benchmark.passed },
    variants: report.variants?.map(({ status, candidate, benchmark }) => ({
      status,
      candidate,
      benchmark: benchmark && { passed: benchmark.passed },
    })),
    embeddedGui: report.embeddedGui && {
      recoveredFunctions: report.embeddedGui.recoveredFunctions,
      functions: report.embeddedGui.functions,
      embeddedInMod: report.embeddedGui.embeddedInMod,
    },
    dependencyWarnings: warnings && {
      substitutions: warnings.substitutions?.slice(0, 20),
      packages: warnings.packages?.slice(0, 20),
      includes: warnings.includes?.slice(0, 20).map(({ from, include, symbols }) => ({
        from,
        include,
        symbols: symbols.slice(0, 8),
      })),
    },
  };
  return { ...state, log: state.log.slice(-32 * 1024), result };
}

const server = http.createServer(async (req, res) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'self'; script-src 'self'; style-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'",
  );
  res.setHeader('Referrer-Policy', 'no-referrer');
  try {
    const expectedHost = '127.0.0.1:' + (server.address() as import('node:net').AddressInfo).port;
    if (
      req.headers.host !== expectedHost ||
      (req.headers.origin && req.headers.origin !== 'http://' + expectedHost)
    )
      return json(res, { error: 'Local origin required.' }, 403);
    const url = new URL(req.url!, 'http://' + expectedHost);
    if (url.pathname.startsWith('/api/')) {
      if (req.headers['x-recovery-token'] !== token)
        return json(res, { error: 'Session token required.' }, 403);
      if (req.method === 'GET' && url.pathname === '/api/state')
        return json(res, url.searchParams.get('view') === 'summary' ? uiState() : state);
      if (req.method === 'GET' && url.pathname === '/api/activity') {
        res.writeHead(200, {
          'Content-Type': 'text/plain; charset=utf-8',
          'Cache-Control': 'no-store',
        });
        return res.end(state.log);
      }
      if (req.method === 'GET' && url.pathname === '/api/evidence') {
        const item = state.artifacts.find(
          ({ title }) => title === 'candidates/recovered/RESULT.json',
        );
        if (!item) throw Error('Full JSON evidence is available when recovery finishes.');
        const file = await resolveArtifact(item.id);
        res.writeHead(200, {
          'Content-Type': 'text/plain; charset=utf-8',
          'Cache-Control': 'no-store',
        });
        const stream = createReadStream(file);
        stream.on('error', () => res.destroy());
        return stream.pipe(res);
      }
      if (req.method === 'GET' && url.pathname === '/api/places')
        return json(res, await filePlaces());
      if (req.method === 'GET' && url.pathname === '/api/defaults') return json(res, defaults);
      if (req.method === 'GET' && url.pathname === '/api/preferences')
        return json(res, await preferences.read());
      if (req.method === 'POST' && url.pathname === '/api/preferences')
        return json(res, await preferences.write(await body(req)));
      if (req.method === 'POST' && url.pathname === '/api/library-root') {
        const input = await body(req);
        const { normalizeLibraryRoots } = await import(
          new URL('../../src/libraries/local-roots.mjs', import.meta.url).href
        );
        const roots = await normalizeLibraryRoots([input.path]);
        return json(res, { path: roots[0] });
      }
      if (req.method === 'GET' && url.pathname === '/api/adapters')
        return json(
          res,
          adapters.map(({ info }) =>
            defaults.installation === path.join(root, '.runtime', 'public-resources')
              ? {
                  ...info,
                  fields: info.fields.map((field) =>
                    field.key === 'installation'
                      ? {
                          ...field,
                          label: 'Metadata folder',
                          help: 'The Standalone snapshot is selected automatically. You can also choose an installed StarCraft II folder.',
                        }
                      : field,
                  ),
                }
              : info,
          ),
        );
      if (req.method === 'POST' && url.pathname === '/api/inspect') {
        if (worker || starting || inspecting) throw Error('Finish the active operation first.');
        const input = await body(req);
        const adapter = adapters.find((a) => a.info.id === input.adapter);
        if (!adapter) throw Error('Unsupported recovery adapter.');
        inspecting = true;
        try {
          const thread = new Worker(new URL('./preview-worker.js', import.meta.url));
          thread.on('error', () => {});
          let preview: Pick<DocumentPreview, 'name'>;
          try {
            preview = await previewRequest(thread, {
              adapter: adapter.info.id,
              input: input.path,
              paged: input.paged === true,
            });
          } catch (error) {
            void thread.terminate();
            throw error;
          }
          if (previewWorker) void previewWorker.terminate();
          previewWorker = thread;
          thread.once('exit', () => {
            if (previewWorker === thread) previewWorker = undefined;
          });
          inspectedPackage = preview.name;
          state = {
            phase: 'idle',
            log: 'Original archive opened read-only. No recovery job started.\n',
            artifacts: [],
          };
          artifacts = new Map();
          markupTree = undefined;
          return json(res, preview);
        } finally {
          inspecting = false;
        }
      }
      if (req.method === 'GET' && url.pathname === '/api/original-preview') {
        if (!previewWorker) throw Error('Open a map or mod first.');
        const file = url.searchParams.get('path') ?? 'Triggers';
        const full = url.searchParams.get('format') === 'text';
        const payload = await previewRequest(previewWorker, {
          path: file,
          full,
          summary: url.searchParams.get('format') === 'markup-summary',
          offset: Number(url.searchParams.get('offset') ?? 0),
        });
        if (full) {
          res.writeHead(200, {
            'Content-Type': 'text/plain; charset=utf-8',
            'Cache-Control': 'no-store',
          });
          return res.end(payload as Uint8Array);
        }
        return json(res, payload);
      }
      if (req.method === 'GET' && url.pathname === '/api/attributes') {
        const source = url.searchParams.get('source');
        const file =
          source === 'original'
            ? inspectedPackage
            : source === 'candidate' && state.recoveredArchive
              ? await resolveArtifact(state.recoveredArchive.id)
              : undefined;
        if (!file) throw Error('No map copy is available.');
        const preview = await inspectSc2Attributes(file);
        const report = state.result as
          | { variants?: { candidate?: string; attributeSource?: { kind?: string } }[] }
          | undefined;
        const inferred =
          source === 'candidate' &&
          Array.isArray(report?.variants) &&
          report.variants.some(
            (variant) =>
              variant.candidate === file &&
              variant.attributeSource?.kind === 'SOURCE_OBSERVED_ATTRIBUTE_DEFINITIONS',
          );
        return json(res, { ...preview, inferred });
      }
      if (req.method === 'GET' && url.pathname === '/api/galaxy-workspace')
        return json(res, await allGalaxySources());
      if (req.method === 'GET' && url.pathname === '/api/trigger-bundle') {
        const bytes = await exportTriggerBundle(url.searchParams.get('id'));
        res.writeHead(200, {
          'Content-Type': 'application/zip',
          'Content-Length': bytes.byteLength,
          'Cache-Control': 'no-store',
        });
        res.end(bytes);
        return;
      }
      if (req.method === 'GET' && ['/api/artifact', '/api/download'].includes(url.pathname)) {
        const artifactId = url.searchParams.get('id') ?? '';
        const actual = await resolveArtifact(artifactId);
        const download = url.pathname === '/api/download';
        const markup = path.basename(actual).toLowerCase() === 'triggers';
        const format = url.searchParams.get('format');
        const previewable = markup || /\.galaxy$/iu.test(actual);
        if (!download && previewable && format === 'markup-page')
          return json(
            res,
            await readMarkupPage(actual, Number(url.searchParams.get('offset') ?? 0)),
          );
        if (!download && previewable && format === 'markup-summary') {
          const stat = await fs.stat(actual);
          const key = JSON.stringify([actual, stat.size, stat.mtimeMs, stat.ctimeMs]);
          if (markupSummary?.key !== key) {
            const read = readMarkupSummary(actual).catch((error) => {
              if (markupSummary?.read === read) markupSummary = undefined;
              throw error;
            });
            markupSummary = { key, read };
          }
          return json(res, await markupSummary.read);
        }
        if (!download && markup && format === 'markup-tree') {
          const stat = await fs.stat(actual);
          const key = JSON.stringify([actual, stat.size, stat.mtimeMs]);
          if (markupTree?.key !== key) {
            const title = state.artifacts.find(({ id }) => id === artifactId)?.title;
            const strings = state.artifacts.find(
              (artifact) =>
                artifact.title === title?.replace(/\/Triggers$/u, '/TriggerStrings.txt'),
            );
            markupTree = {
              key,
              read: (async () => {
                const file = strings && (await resolveArtifact(strings.id));
                const text =
                  file && (await fs.stat(file)).size <= 16 * 1024 ** 2
                    ? await fs.readFile(file, 'utf8')
                    : '';
                return openLargeMarkupTree(actual, text);
              })(),
            };
          }
          const pending = markupTree.read;
          const read = await pending.catch((error) => {
            if (markupTree?.read === pending) markupTree = undefined;
            throw error;
          });
          return json(res, read(url.searchParams.get('node') ?? 'root'));
        }
        const rawText = markup && format === 'text';
        const maxBytes = markup ? triggerPreviewLimit : 16 * 1024 ** 2;
        if (!download && (await fs.stat(actual)).size > maxBytes)
          throw Error('Artifact exceeds preview limit; open it from the output folder.');
        if (download || rawText) {
          res.writeHead(200, {
            'Content-Type': download ? 'application/octet-stream' : 'text/plain; charset=utf-8',
            'Cache-Control': 'no-store',
          });
          const stream = createReadStream(actual);
          stream.on('error', () => res.destroy());
          stream.pipe(res);
          return;
        }
        return json(res, { text: await fs.readFile(actual, 'utf8') });
      }
      if (req.method === 'POST' && url.pathname === '/api/recover') {
        await startJob(await body(req));
        return json(res, state);
      }
      if (req.method === 'POST' && url.pathname === '/api/cancel') {
        await cancelJob();
        return json(res, state);
      }
      if (req.method === 'POST' && url.pathname === '/api/files') {
        const input = await body(req);
        return json(res, await listFiles(input.kind, input.path));
      }
      if (req.method === 'POST' && url.pathname === '/api/shutdown') {
        if (starting || worker || inspecting)
          throw Error('Finish or cancel the active operation first.');
        json(res, { closed: true });
        server.close();
        return;
      }
      return json(res, { error: 'Unknown operation.' }, 404);
    }
    if (req.method !== 'GET') return json(res, { error: 'Method not allowed.' }, 405);
    const files: Record<string, [string, string]> = {
      '/': ['index.html', 'text/html; charset=utf-8'],
      '/app.js': ['dist/app.js', 'text/javascript'],
      '/picker.js': ['dist/picker.js', 'text/javascript'],
      '/hierarchy.js': ['dist/hierarchy.js', 'text/javascript'],
      '/workspace.js': ['dist/workspace.js', 'text/javascript'],
      '/search.js': ['dist/search.js', 'text/javascript'],
      '/settings-view.js': ['dist/settings-view.js', 'text/javascript'],
      '/code-view.js': ['dist/code-view.js', 'text/javascript'],
      '/favicon.ico': ['favicon.ico', 'image/x-icon'],
      '/style.css': ['style.css', 'text/css'],
    };
    const asset = files[url.pathname];
    if (!asset) return json(res, { error: 'Not found.' }, 404);
    const bytes = await fs.readFile(path.join(assets, asset[0]));
    const content =
      url.pathname === '/' ? bytes.toString('utf8').replace('__SESSION_TOKEN__', token) : bytes;
    res.writeHead(200, { 'Content-Type': asset[1], 'Cache-Control': 'no-store' });
    res.end(content);
  } catch (error) {
    json(res, { error: (error as Error).message }, 400);
  }
});
server.once('close', () => {
  if (retainedWorker?.connected) retainedWorker.disconnect();
  if (previewWorker) void previewWorker.terminate();
});
server.listen(0, '127.0.0.1', () => {
  const url = 'http://127.0.0.1:' + (server.address() as import('node:net').AddressInfo).port;
  console.log('Recovery GUI: ' + url);
  if (
    defaults.installation &&
    defaults.installation !== path.join(root, '.runtime', 'public-resources')
  ) {
    recoveryWorker(defaults.installation).send(
      { type: 'preload', installation: defaults.installation },
      () => {},
    );
  }
  if (!process.argv.includes('--no-open') && process.platform === 'win32') {
    const browser = spawn('explorer.exe', [url], { windowsHide: true });
    browser.once('error', (error) => console.error('Open the URL manually: ' + error.message));
  }
});
