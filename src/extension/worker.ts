import { parentPort, workerData } from 'node:worker_threads';
import { buildIndexState } from '../core/index.js';
import type { WorkerCommand, WorkerInput, WorkerMessage } from './runner.js';

/**
 * Análisis en un worker: aquí vive el núcleo (y TypeScript, que es casi todo el peso).
 * Bundle aparte (`dist/worker.cjs`); la extensión solo lo lanza y escucha.
 *
 * Va en una función y no con `await` de primer nivel porque el bundle es CommonJS
 * (TypeScript empaquetado no funciona en ESM, ver docs/fase-0.md).
 */
async function main(): Promise<void> {
  const port = parentPort;
  if (!port) throw new Error('worker.ts solo se ejecuta como worker');
  const post = (m: WorkerMessage): void => port.postMessage(m);
  const { root, opts } = workerData as WorkerInput;
  const pending: WorkerCommand[] = [];
  let state: Awaited<ReturnType<typeof buildIndexState>> | undefined;
  let queue = Promise.resolve();
  const apply = async (command: WorkerCommand): Promise<void> => {
    if (command.type === 'dispose') {
      port.close();
      return;
    }
    const current = state;
    if (!current) {
      pending.push(command);
      return;
    }
    try {
      const index = await current.apply(command.changes);
      post({ type: 'applied', id: command.id, index });
    } catch (err) {
      post({
        type: 'error',
        id: command.id,
        message: err instanceof Error ? err.message : String(err),
        stack: err instanceof Error ? err.stack : undefined,
      });
    }
  };
  const enqueue = (command: WorkerCommand): void => {
    queue = queue.then(() => apply(command));
  };
  port.on('message', (command: WorkerCommand) => {
    if (!state) pending.push(command);
    else enqueue(command);
  });
  try {
    state = await buildIndexState(root, opts, {
      onProgress: (progress) => post({ type: 'progress', progress }),
      onPartial: (partial) => post({ type: 'partial', index: partial }),
    });
    const index = state.index;
    post({ type: 'done', index });
    while (pending.length) enqueue(pending.shift()!);
    await queue;
  } catch (err) {
    post({ type: 'error', message: err instanceof Error ? err.message : String(err), stack: err instanceof Error ? err.stack : undefined });
    port.close();
  }
}

void main();
