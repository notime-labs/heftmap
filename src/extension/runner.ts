import { Worker } from 'node:worker_threads';
import type { BuildOptions, HeftIndex, IndexFileChange, Progress } from '../core/index.js';

/**
 * Quién ejecuta el análisis. La extensión no importa el núcleo directamente: lo lanza
 * a través de un `IndexRunner`, que en producción es un worker (no bloquea el proceso de
 * extensiones del editor) y en los tests puede ser el núcleo en el mismo hilo.
 */
export interface IndexEvents {
  onProgress(p: Progress): void;
  /** Índice a medias (archivos y tamaños), antes de git y del uso. */
  onPartial(index: HeftIndex): void;
}

export interface IndexJob {
  /** Se rechaza con `CancelledError` si se cancela antes de terminar. */
  result: Promise<HeftIndex>;
  /** Aplica un lote sobre el estado vivo del worker; undefined para runners de una sola ejecución. */
  apply?(changes: readonly IndexFileChange[]): Promise<HeftIndex>;
  cancel(): void;
}

export type IndexRunner = (root: string, opts: BuildOptions, events: IndexEvents) => IndexJob;

/** El worker terminó sin mandar resultado (se cayó). La extensión lo traduce al enseñarlo. */
export class WorkerExitError extends Error {
  constructor(readonly code: number) {
    super(`worker exited with code ${code}`);
    this.name = 'WorkerExitError';
  }
}

export class CancelledError extends Error {
  constructor() {
    super('Análisis cancelado');
    this.name = 'CancelledError';
  }
}

/** Datos de arranque y mensajes entre la extensión y `worker.ts`. */
export interface WorkerInput {
  root: string;
  opts: BuildOptions;
}

export type WorkerMessage =
  | { type: 'progress'; progress: Progress }
  | { type: 'partial'; index: HeftIndex }
  | { type: 'done'; index: HeftIndex }
  | { type: 'applied'; id: number; index: HeftIndex }
  | { type: 'error'; message: string; stack?: string; id?: number };

export type WorkerCommand = { type: 'apply'; id: number; changes: readonly IndexFileChange[] } | { type: 'dispose' };

/**
 * Un worker por análisis: cancelar es terminarlo, sin esperar a que el código síncrono
 * (el análisis de uso con TypeScript) llegue a un punto de control.
 */
export function workerRunner(workerFile: string): IndexRunner {
  return (root, opts, events) => {
    const input: WorkerInput = { root, opts };
    const worker = new Worker(workerFile, { workerData: input });
    let cancelled = false;
    let nextId = 0;
    let rejectBuild: (error: unknown) => void = () => undefined;
    const pending = new Map<number, { resolve(index: HeftIndex): void; reject(error: unknown): void }>();
    const rejectPending = (error: unknown): void => {
      for (const waiter of pending.values()) waiter.reject(error);
      pending.clear();
    };
    const result = new Promise<HeftIndex>((resolve, reject) => {
      rejectBuild = reject;
      worker.on('message', (m: WorkerMessage) => {
        if (cancelled) return;
        if (m.type === 'progress') events.onProgress(m.progress);
        else if (m.type === 'partial') events.onPartial(m.index);
        else if (m.type === 'done') {
          resolve(m.index);
        } else if (m.type === 'applied') {
          pending.get(m.id)?.resolve(m.index);
          pending.delete(m.id);
        } else {
          const error = Object.assign(new Error(m.message), m.stack ? { stack: m.stack } : {});
          if (m.id === undefined) reject(error);
          else {
            pending.get(m.id)?.reject(error);
            pending.delete(m.id);
          }
        }
      });
      // Excepción sin capturar dentro del worker: llega con su traza.
      worker.on('error', (err) => {
        reject(err);
        rejectPending(err);
      });
      worker.on('messageerror', (err) => {
        reject(err);
        rejectPending(err);
      });
      // Si ya se resolvió o rechazó, esto no tiene efecto.
      worker.on('exit', (code) => {
        if (cancelled) return;
        const error = new WorkerExitError(code);
        rejectBuild(error);
        rejectPending(error);
      });
    });
    return {
      result,
      apply: async (changes) => {
        await result;
        if (cancelled) throw new CancelledError();
        const id = ++nextId;
        const applied = new Promise<HeftIndex>((resolve, reject) => pending.set(id, { resolve, reject }));
        const command: WorkerCommand = { type: 'apply', id, changes };
        try {
          worker.postMessage(command);
        } catch (err) {
          pending.delete(id);
          throw err;
        }
        return applied;
      },
      cancel: () => {
        if (cancelled) return;
        cancelled = true;
        const error = new CancelledError();
        rejectBuild(error);
        for (const waiter of pending.values()) waiter.reject(error);
        pending.clear();
        void worker.terminate();
      },
    };
  };
}
