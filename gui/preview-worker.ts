import { parentPort, type MessagePort } from 'node:worker_threads';
import { adapters } from './adapters.js';
import { readBufferPage, readBufferSummary } from './markup-preview.js';

const port = parentPort!;
let files = new Map<string, Buffer>();
port.on(
  'message',
  async (request: {
    reply: MessagePort;
    adapter?: string;
    input?: string;
    paged?: boolean;
    path?: string;
    offset?: number;
    full?: boolean;
    summary?: boolean;
  }) => {
    try {
      if (request.adapter !== undefined) {
        const adapter = adapters.find((item) => item.info.id === request.adapter);
        if (!adapter || typeof request.input !== 'string')
          throw Error('Choose a supported SC2 map or mod.');
        const preview = await adapter.inspect(request.input);
        const { source, sourceFiles, markup, ...description } = preview;
        files = new Map(sourceFiles.map(({ path, text }) => [path, Buffer.from(text)]));
        files.set('Triggers', Buffer.from(markup));
        request.reply.postMessage({
          value: request.paged
            ? {
                ...description,
                sourceFiles: sourceFiles.map((file) => file.path),
                hasMarkup: !!markup,
              }
            : preview,
        });
      } else {
        const file = files.get(request.path ?? 'Triggers');
        if (!file) throw Error('Unknown file in the open map or mod.');
        if (request.full) {
          const bytes = Uint8Array.from(file);
          request.reply.postMessage({ value: bytes }, [bytes.buffer]);
        } else if (request.summary) {
          request.reply.postMessage({ value: readBufferSummary(file) });
        } else {
          request.reply.postMessage({ value: readBufferPage(file, request.offset ?? 0) });
        }
      }
    } catch (error) {
      request.reply.postMessage({ error: (error as Error).message });
    } finally {
      request.reply.close();
    }
  },
);
