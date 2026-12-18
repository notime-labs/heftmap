import path from 'node:path';
import * as vscode from 'vscode';
import { git } from '../core/git.js';
import type { BuildOptions, HeftIndex, IndexFileChange, Progress } from '../core/index.js';
import type { MessageKey } from '../i18n/index.js';
import { guard, type HeftLog } from './log.js';
import { CancelledError, type IndexJob, type IndexRunner } from './runner.js';

const INCREMENTAL_DELAY_MS = 300;
const MAX_INCREMENTAL_BATCH = 50;

/**
 * Ciclo de análisis: planificar (con retardo), lanzar en el worker, cancelar el anterior,
 * descartar resultados viejos por número de generación, seguir el progreso y vigilar el disco.
 * No guarda el índice ni pinta nada: avisa a quien lo usa (`AnalysisListener`) y este decide.
 */

/** Por qué se lanza un análisis; el texto sale al registro. */
export type Reason = Extract<MessageKey, `reason.${string}`>;

export interface AnalysisUpdate {
  incremental: boolean;
  files: number;
}

/**
 * Lo que el ciclo necesita saber de quien lo usa y a quién avisa. Los avisos se llaman en orden
 * y dentro del mismo `try` que el análisis: un fallo al recibir el índice cuenta como fallo del
 * análisis, igual que antes de separar este archivo.
 */
export interface AnalysisListener {
  /** Opciones del análisis para esta raíz (ajustes, confianza del workspace). */
  options(root: vscode.Uri): BuildOptions;
  /** ¿Está esta ruta relativa en el índice actual? Para descartar eventos de disco ajenos. */
  inIndex(rel: string): boolean;
  /** Ruta con la capitalización almacenada en el índice (puede diferir en Windows). */
  canonicalPath?(rel: string): string;
  /** ¿El índice actual es de un repo git? Sin índice, false. */
  isGit(): boolean;
  /** Espera (ms) antes de un análisis planificado y si los cambios en disco lo relanzan. */
  refresh(): { delay: number; auto: boolean };
  /** Empieza un análisis (aún no se ha lanzado el worker). */
  onStart(): void;
  /** El análisis ya está lanzado; `done` se resuelve (o falla) cuando termina. */
  onLaunched(done: Promise<unknown>): void;
  onProgress(p: Progress): void;
  /** Índice a medias (solo tamaños) del análisis en curso. */
  onPartial(index: HeftIndex): void;
  onComplete(index: HeftIndex, reason: Reason, update: AnalysisUpdate): void;
  /** Falló el análisis en curso (no se llama si se canceló o lo sustituyó otro). */
  onError(err: unknown, reason: Reason): void;
  /** Terminó el análisis en curso, bien o mal: ya no hay nada en marcha. */
  onEnd(): void;
}

export class Analysis implements vscode.Disposable {
  private currentRoot: vscode.Uri | undefined;
  private isBuilding = false;
  /** Análisis en curso y su número: un resultado de un análisis anterior se descarta. */
  private job: IndexJob | undefined;
  private generation = 0;
  private currentProgress: Progress | undefined;
  private timer: NodeJS.Timeout | undefined;
  private scheduledRebuild: Reason | undefined;
  private readonly pendingChanges = new Map<string, IndexFileChange>();
  /** Vigilancia de la carpeta analizada; se sustituye si cambia la raíz. */
  private watching: vscode.Disposable[] = [];

  constructor(
    private readonly runner: IndexRunner,
    private readonly log: HeftLog,
    private readonly listener: AnalysisListener,
  ) {}

  get root(): vscode.Uri | undefined {
    return this.currentRoot;
  }

  get building(): boolean {
    return this.isBuilding;
  }

  /** Avance del análisis en curso; undefined si no hay o aún no ha dicho nada. */
  get progress(): Progress | undefined {
    return this.currentProgress;
  }

  /** Cambia la carpeta analizada y deja de vigilar la anterior. No lanza el análisis. */
  setRoot(root: vscode.Uri | undefined): void {
    const changed = this.currentRoot?.toString() !== root?.toString();
    this.currentRoot = root;
    this.stopWatching();
    if (changed) {
      clearTimeout(this.timer);
      this.timer = undefined;
      this.scheduledRebuild = undefined;
      this.pendingChanges.clear();
      this.generation++;
      this.job?.cancel();
      this.job = undefined;
      this.isBuilding = false;
      this.currentProgress = undefined;
    }
  }

  /** Vigila la carpeta analizada: un cambio que afecte al índice planifica otro análisis. */
  watch(): void {
    const root = this.currentRoot;
    this.stopWatching();
    if (!root) return;
    const watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(root, '**/*'));
    this.watching = [
      watcher,
      watcher.onDidCreate(guard(this.log, 'file watcher', (uri: vscode.Uri) => this.onFs(uri, 'create'))),
      watcher.onDidChange(guard(this.log, 'file watcher', (uri: vscode.Uri) => this.onFs(uri, 'change'))),
      watcher.onDidDelete(guard(this.log, 'file watcher', (uri: vscode.Uri) => this.onFs(uri, 'delete'))),
    ];
  }

  private stopWatching(): void {
    for (const d of this.watching) d.dispose();
    this.watching = [];
  }

  /**
   * Un cambio en disco solo relanza el análisis si puede cambiar el índice. Lo que git
   * ignora (dist/, node_modules/, cachés) no está en él: sin este filtro, cada build del
   * proyecto analizado provocaría un análisis completo.
   */
  private async onFs(uri: vscode.Uri, kind: 'create' | 'change' | 'delete'): Promise<void> {
    const root = this.currentRoot;
    // Con `heftmap.autoRefresh` desactivado solo se reanaliza a mano (o al cambiar un ajuste).
    if (!root || !this.listener.refresh().auto) return;
    const p = uri.path;
    if (p.includes('/.git/') || p.endsWith('/.git')) {
      // Dentro de .git solo interesa un cambio de HEAD o de ramas (nuevo commit).
      if (/\/\.git\/(HEAD|refs\/)/.test(p)) this.scheduleFileChange({ kind: 'git' });
      return;
    }
    const rawRel = path.relative(root.fsPath, uri.fsPath).split(path.sep).join('/');
    const rel = this.listener.canonicalPath?.(rawRel) ?? rawRel;
    if (this.listener.isGit() && rel && !rel.startsWith('..') && !this.listener.inIndex(rel)) {
      // Modificar o borrar algo que no está en el índice no lo cambia.
      if (kind !== 'create') return;
      if (await isIgnoredByGit(root.fsPath, rel)) return;
    }
    this.scheduleFileChange({
      path: rel,
      kind: kind === 'create' ? 'created' : kind === 'delete' ? 'deleted' : 'changed',
    });
  }

  /** Lanza un análisis dentro de un rato; si llega otra petición antes, cuenta solo la última. */
  schedule(reason: Reason): void {
    clearTimeout(this.timer);
    this.pendingChanges.clear();
    this.scheduledRebuild = reason;
    const { delay } = this.listener.refresh();
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.scheduledRebuild = undefined;
      void guard(this.log, 'scheduled analysis', () => this.rebuild(reason))();
    }, delay);
  }

  private scheduleFileChange(change: IndexFileChange): void {
    if (this.scheduledRebuild) return;
    const key = change.kind === 'git' ? '\0git' : change.path;
    const previous = this.pendingChanges.get(key);
    if (change.kind === 'git') this.pendingChanges.set(key, change);
    else if (previous?.kind === 'created' && change.kind === 'deleted') this.pendingChanges.delete(key);
    else {
      const kind = previous?.kind === 'created' && change.kind === 'changed' ? 'created' : change.kind;
      this.pendingChanges.set(key, { path: change.path, kind });
    }
    clearTimeout(this.timer);
    this.timer = setTimeout(() => void guard(this.log, 'incremental analysis', () => this.applyPending())(), INCREMENTAL_DELAY_MS);
  }

  private async applyPending(): Promise<void> {
    if (this.pendingChanges.size === 0) return;
    if (this.isBuilding) {
      this.timer = setTimeout(() => void guard(this.log, 'incremental analysis', () => this.applyPending())(), INCREMENTAL_DELAY_MS);
      return;
    }
    const changes = [...this.pendingChanges.values()];
    this.pendingChanges.clear();
    if (changes.filter((change) => change.kind !== 'git').length > MAX_INCREMENTAL_BATCH || !this.job?.apply) {
      await this.rebuild('reason.disk');
      return;
    }
    const job = this.job;
    const apply = job?.apply;
    if (!job || !apply) {
      await this.rebuild('reason.disk');
      return;
    }
    const generation = this.generation;
    const current = (): boolean => generation === this.generation && this.job === job;
    this.isBuilding = true;
    this.currentProgress = undefined;
    this.listener.onStart();
    const result = apply.call(job, changes);
    this.listener.onLaunched(result);
    try {
      const index = await result;
      if (current()) this.listener.onComplete(index, 'reason.disk', {
        incremental: index.timings.list === 0,
        files: changes.filter((change) => change.kind !== 'git').length,
      });
    } catch (err) {
      if (!current() || err instanceof CancelledError) return;
      this.listener.onError(err, 'reason.disk');
      job.cancel();
      this.job = undefined;
      this.schedule('reason.disk');
    } finally {
      if (current() || this.job === undefined) {
        this.isBuilding = false;
        this.currentProgress = undefined;
        this.listener.onEnd();
      }
      if (this.pendingChanges.size) {
        this.timer = setTimeout(() => void guard(this.log, 'incremental analysis', () => this.applyPending())(), INCREMENTAL_DELAY_MS);
      }
    }
  }

  /** Lanza un análisis ya. Si había otro en curso se cancela: sus datos ya son viejos. */
  async rebuild(reason: Reason): Promise<void> {
    const root = this.currentRoot;
    if (!root) return;
    clearTimeout(this.timer);
    this.timer = undefined;
    this.scheduledRebuild = undefined;
    this.pendingChanges.clear();
    this.job?.cancel();
    const generation = ++this.generation;
    const current = (): boolean => generation === this.generation;
    this.isBuilding = true;
    this.currentProgress = undefined;
    const listener = this.listener;
    listener.onStart();

    const job = this.runner(root.fsPath, listener.options(root), {
      onProgress: (p) => {
        if (!current()) return;
        this.currentProgress = p;
        listener.onProgress(p);
      },
      onPartial: (partial) => {
        if (current()) listener.onPartial(partial);
      },
    });
    this.job = job;
    listener.onLaunched(job.result);

    try {
      const index = await job.result;
      if (!current()) return;
      listener.onComplete(index, reason, { incremental: false, files: index.files.length });
    } catch (err) {
      if (!current() || err instanceof CancelledError) return;
      listener.onError(err, reason);
    } finally {
      if (current()) {
        this.isBuilding = false;
        this.currentProgress = undefined;
        listener.onEnd();
        if (this.pendingChanges.size) {
          this.timer = setTimeout(() => void guard(this.log, 'incremental analysis', () => this.applyPending())(), INCREMENTAL_DELAY_MS);
        }
      }
    }
  }

  dispose(): void {
    clearTimeout(this.timer);
    this.scheduledRebuild = undefined;
    this.generation++;
    this.job?.cancel();
    this.job = undefined;
    this.pendingChanges.clear();
    this.stopWatching();
  }
}

/** `git check-ignore` sale con 0 si la ruta está ignorada y con 1 si no. */
async function isIgnoredByGit(root: string, rel: string): Promise<boolean> {
  try {
    await git(root, ['check-ignore', '-q', '--', rel]);
    return true;
  } catch {
    return false;
  }
}
