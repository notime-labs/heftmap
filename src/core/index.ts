import path from 'node:path';
import { categorize, extOf, isConventionalEntry, isGenerated, isNotAnalyzedCategory, isSourceCategory } from './classify.js';
import { listFiles, listIgnoredDirs, readFile } from './files.js';
import { gitInfo, isAncestor, readHistory, readHistoryRange, readStatus, type FileHistory, type GitInfo } from './git.js';
import { pathMatcher } from './glob.js';
import { DEFAULT_WEAK_SOURCES } from './limits.js';
import type { BuildHooks, BuildOptions, FileEntry, HeftIndex, Phase, Usage, UsageRule, Warning } from './types.js';
import { analyzeUsage, extractUsageSource, packageEntryPoints, type ExtractedSource } from './usage.js';
import { loadWorkspace } from './workspace.js';
import type { Workspace } from './workspace.js';

export * from './types.js';

/** Construye el índice completo de un repo: archivos, git, uso y hotspots. */
export async function buildIndex(rootArg: string, opts: BuildOptions = {}, hooks: BuildHooks = {}): Promise<HeftIndex> {
  return (await buildIndexInternal(rootArg, opts, hooks)).index;
}

interface BuiltIndex {
  index: HeftIndex;
  state: IndexStateData;
}

interface IndexStateData {
  root: string;
  opts: BuildOptions;
  info: GitInfo;
  files: Map<string, FileEntry>;
  extracted: Map<string, ExtractedSource>;
  sourceWarnings: Map<string, Warning[]>;
  workspace: Workspace;
  entries: Set<string>;
  history: Map<string, FileHistory>;
  commitsRead: number;
  baseWarnings: Warning[];
}

export async function buildIndexState(rootArg: string, opts: BuildOptions = {}, hooks: BuildHooks = {}): Promise<IndexState> {
  const built = await buildIndexInternal(rootArg, opts, hooks);
  return IndexState.fromBuilt(built.state, built.index);
}

async function buildIndexInternal(rootArg: string, opts: BuildOptions = {}, hooks: BuildHooks = {}): Promise<BuiltIndex> {
  const root = path.resolve(rootArg);
  const publicDir = (opts.publicDir ?? 'public').replace(/^\/+|\/+$/g, '');
  const t0 = performance.now();
  const warnings: Warning[] = [];
  const progress = throttledProgress(hooks);

  // 1. Listado
  progress('list', 0, 0);
  const info = opts.useGit === false ? { isGit: false, prefix: '', head: null } : await gitInfo(root);
  if (info.warning) warnings.push(info.warning);
  const exclude = pathMatcher(opts.exclude ?? []);
  if (exclude.invalid.length) warnings.push({ code: 'invalid-exclude', patterns: exclude.invalid });
  const paths = (await listFiles(root, info.isGit)).filter((p) => !exclude.matches(p));
  const tList = performance.now();
  hooks.onProfile?.('list', tList - t0);

  // 2. Lectura: tamaño, líneas y contenido de texto
  const files = new Map<string, FileEntry>();
  const texts = new Map<string, string>();
  let read = 0;
  progress('read', 0, paths.length);
  await mapLimit(paths, 32, async (rel) => {
    const r = await readFile(root, rel, opts.maxTextBytes);
    progress('read', ++read, paths.length);
    if (!r) return; // borrado del disco pero aún en el índice de git
    files.set(rel, {
      path: rel,
      size: r.size,
      ext: extOf(rel),
      category: categorize(rel),
      binary: r.binary,
      lines: r.lines,
      generated: isGenerated(rel),
      ignoredByGit: false,
      untracked: false,
      dirty: false,
      lastCommit: null,
      changes: 0,
      usage: 'not-analyzed',
      refsIn: [],
      refsOut: [],
    });
    if (r.text != null) texts.set(rel, r.text);
  });
  if (opts.includeIgnored && info.isGit) {
    for (const d of await listIgnoredDirs(root)) {
      if (exclude.matches(d.path)) continue;
      files.set(d.path, {
        path: d.path,
        size: d.size,
        ext: '',
        category: 'other',
        binary: false,
        lines: null,
        generated: true,
        ignoredByGit: true,
        untracked: false,
        dirty: false,
        lastCommit: null,
        changes: 0,
        usage: 'ignored-by-git',
        refsIn: [],
        refsOut: [],
      });
    }
  }
  const tRead = performance.now();
  hooks.onProfile?.('read', tRead - tList);

  // Tamaños listos: quien pinte puede enseñar ya el árbol mientras siguen git y el uso.
  // Copia de las entradas: las originales se siguen rellenando.
  hooks.onPartial?.({
    root,
    complete: false,
    isGit: info.isGit,
    head: info.head,
    commitsRead: 0,
    files: sortByPath([...files.values()].map((f) => ({ ...f, refsIn: [], refsOut: [] }))),
    timings: { list: tList - t0, read: tRead - tList, git: 0, usage: 0, total: tRead - t0 },
    warnings: [...warnings],
  });

  // 3. Git: último commit, nº de cambios, estado
  let commitsRead = 0;
  let history = new Map<string, FileHistory>();
  if (info.isGit) {
    progress('git', 0, 0);
    const [historyResult, status] = await Promise.all([
      readHistory(root, opts.since),
      readStatus(root, info.prefix),
    ]);
    history = historyResult.history;
    if (historyResult.warning) warnings.push(historyResult.warning);
    commitsRead = historyResult.commits;
    for (const f of files.values()) {
      if (f.ignoredByGit) continue;
      const h = history.get(f.path);
      if (h) {
        f.lastCommit = h.last;
        f.changes = h.changes;
      }
      f.untracked = status.untracked.has(f.path);
      f.dirty = status.dirty.has(f.path) || f.untracked;
    }
  }
  const tGit = performance.now();
  hooks.onProfile?.('git', tGit - tRead);

  // 4. Uso
  const sources = [...files.values()].filter((f) => !f.ignoredByGit && isSourceCategory(f.category, f.path)).map((f) => f.path);
  const workspace = loadWorkspace(files, texts);
  const usage = analyzeUsage({
    root,
    files,
    texts,
    sources,
    publicDir,
    workspace,
    onProgress: progress,
    onProfile: (phase, duration) => hooks.onProfile?.(phase, duration),
  });
  warnings.push(...usage.warnings);
  for (const r of usage.refs) {
    files.get(r.from)?.refsOut.push(r);
    files.get(r.to)?.refsIn.push(r);
  }
  sortReferences(files);

  const entries = new Set(opts.entryPoints ?? []);
  const pkgText = texts.get('package.json');
  if (pkgText) for (const e of packageEntryPoints(pkgText)) entries.add(e);
  // Monorepos: la entrada de cada paquete, no solo la del de la raíz.
  for (const e of workspace.entryPoints()) entries.add(e);
  const ignore = new Set(opts.ignore ?? []);
  const weak = weakSourceTest(opts.weakSources ?? DEFAULT_WEAK_SOURCES);
  for (const f of files.values()) {
    const verdict = usageOf(f, entries, ignore, publicDir, weak);
    f.usage = verdict.usage;
    f.usageRule = verdict.rule;
  }
  const tUsage = performance.now();
  hooks.onProfile?.('usage.total', tUsage - tGit);

  const index: HeftIndex = {
    root,
    complete: true,
    isGit: info.isGit,
    head: info.head,
    commitsRead,
    files: sortByPath([...files.values()]),
    timings: {
      list: tList - t0,
      read: tRead - tList,
      git: tGit - tRead,
      usage: tUsage - tGit,
      total: tUsage - t0,
    },
    warnings,
  };
  return {
    index,
    state: {
      root,
      opts: { ...opts },
      info,
      files,
      extracted: usage.extracted,
      sourceWarnings: usage.sourceWarnings,
      workspace,
      entries,
      history,
      commitsRead,
      baseWarnings: warnings.filter((w) => w.code !== 'unresolved-imports' && w.code !== 'unresolved-aliases'),
    },
  };
}

export type IndexFileChange = { path: string; kind: 'created' | 'changed' | 'deleted' } | { kind: 'git' };

export class IndexState {
  private constructor(
    private state: IndexStateData,
    private snapshot: HeftIndex,
  ) {}

  static fromBuilt(state: IndexStateData, snapshot: HeftIndex): IndexState {
    return new IndexState(state, snapshot);
  }

  get index(): HeftIndex {
    return this.snapshot;
  }

  async rebuild(hooks: BuildHooks = {}): Promise<HeftIndex> {
    const built = await buildIndexInternal(this.state.root, this.state.opts, hooks);
    this.state = built.state;
    this.snapshot = built.index;
    return this.snapshot;
  }

  async apply(changes: readonly IndexFileChange[], hooks: BuildHooks = {}): Promise<HeftIndex> {
    if (changes.length === 0) return this.snapshot;
    const gitChanged = changes.some((change) => change.kind === 'git');
    const normalized = changes
      .filter((change): change is Exclude<IndexFileChange, { kind: 'git' }> => change.kind !== 'git')
      .map((change) => {
        const rel = safeRelativePath(change.path);
        return { ...change, path: canonicalPath(this.state.files, rel) };
      });
    if (normalized.some(({ path: rel }) => isGlobalInput(rel))) return this.rebuild(hooks);
    if (gitChanged && (!this.state.info.isGit || !this.state.info.head || this.state.opts.since)) return this.rebuild(hooks);
    if (normalized.some((change) => change.kind !== 'changed' || !this.state.files.has(change.path))) {
      if (gitChanged) return this.rebuild(hooks);
      return this.applyMembershipChanges(normalized, hooks);
    }
    if (normalized.length === 0 && !gitChanged) return this.snapshot;

    const started = performance.now();
    const changedSources = new Set<string>();
    const texts = new Map<string, string>();
    const changedPaths = normalized.map((change) => change.path);
    await mapLimit(changedPaths, 16, async (rel) => {
      const read = await readFile(this.state.root, rel, this.state.opts.maxTextBytes);
      if (!read) throw new Error(`No se pudo actualizar el archivo del índice: ${rel}`);
      const file = this.state.files.get(rel);
      if (!file) return;
      file.size = read.size;
      file.binary = read.binary;
      file.lines = read.lines;
      if (read.text != null) texts.set(rel, read.text);
      if (!file.ignoredByGit && isSourceCategory(file.category, file.path)) changedSources.add(rel);
    });

    const beforeDirect = countDirectRefs(this.state.files);
    for (const rel of changedSources) {
      const source = this.state.files.get(rel);
      if (!source) continue;
      for (const ref of source.refsOut) {
        const target = this.state.files.get(ref.to);
        if (target) target.refsIn = target.refsIn.filter((incoming) => incoming.from !== rel);
      }
      source.refsOut = [];
      const text = texts.get(rel);
      if (text == null) this.state.extracted.delete(rel);
      else this.state.extracted.set(rel, extractUsageSource(rel, text, this.state.files));
      this.state.sourceWarnings.delete(rel);
    }

    const directAfterRemoval = countDirectRefs(this.state.files);
    const mentionCandidates = new Set(
      [...this.state.files.values()]
        .filter((file) => file.category === 'resource' && !file.ignoredByGit && (directAfterRemoval.get(file.path) ?? 0) === 0)
        .map((file) => file.path),
    );
    const usageStarted = performance.now();
    const progress = throttledProgress(hooks);
    const usage = analyzeUsage({
      root: this.state.root,
      files: this.state.files,
      texts,
      sources: [...changedSources],
      resolvePaths: [...changedSources],
      extracted: this.state.extracted,
      mentionCandidates,
      publicDir: this.state.opts.publicDir ?? 'public',
      workspace: this.state.workspace,
      onProgress: progress,
      onProfile: hooks.onProfile ? (phase, duration) => hooks.onProfile?.(phase, duration) : undefined,
    });
    for (const ref of usage.refs) {
      const source = this.state.files.get(ref.from);
      const target = this.state.files.get(ref.to);
      if (!source || !target || source.refsOut.some((r) => r.to === ref.to)) continue;
      source.refsOut.push(ref);
      target.refsIn.push(ref);
    }
    for (const [source, warnings] of usage.sourceWarnings) {
      if (warnings.length) this.state.sourceWarnings.set(source, warnings);
      else this.state.sourceWarnings.delete(source);
    }

    const afterDirect = countDirectRefs(this.state.files);
    const lostLastResourceRef = [...beforeDirect].some(
      ([rel, count]) => count > 0 && (afterDirect.get(rel) ?? 0) === 0 && this.state.files.get(rel)?.category === 'resource',
    );
    if (lostLastResourceRef) return this.rebuild(hooks);

    for (const [rel, count] of afterDirect) {
      if (count === 0) continue;
      const target = this.state.files.get(rel);
      if (!target) continue;
      const mentions = target.refsIn.filter((ref) => ref.kind === 'mención');
      target.refsIn = target.refsIn.filter((ref) => ref.kind !== 'mención');
      for (const ref of mentions) {
        const source = this.state.files.get(ref.from);
        if (source) source.refsOut = source.refsOut.filter((out) => !(out.to === rel && out.kind === 'mención'));
      }
    }

    let gitDuration = 0;
    if (gitChanged && this.state.info.head) {
      const gitStarted = performance.now();
      const info = await gitInfo(this.state.root);
      if (!info.isGit || !info.head || !(await isAncestor(this.state.root, this.state.info.head, info.head))) return this.rebuild(hooks);
      const delta = await readHistoryRange(this.state.root, this.state.info.head);
      for (const [rel, update] of delta.history) {
        const previous = this.state.history.get(rel);
        this.state.history.set(rel, {
          last: update.last,
          changes: (previous?.changes ?? 0) + update.changes,
        });
      }
      this.state.commitsRead += delta.commits;
      this.state.info = info;
      gitDuration += performance.now() - gitStarted;
    }
    if (this.state.info.isGit) {
      const gitStarted = performance.now();
      const status = await readStatus(this.state.root, this.state.info.prefix, gitChanged ? undefined : changedPaths);
      gitDuration += performance.now() - gitStarted;
      const statusPaths = gitChanged ? [...this.state.files.keys()] : changedPaths;
      for (const rel of statusPaths) {
        const file = this.state.files.get(rel);
        if (!file) continue;
        file.untracked = status.untracked.has(rel);
        file.dirty = status.dirty.has(rel) || file.untracked;
      }
      for (const [rel, history] of this.state.history) {
        const file = this.state.files.get(rel);
        if (file) {
          file.lastCommit = history.last;
          file.changes = history.changes;
        }
      }
    }

    const usageDuration = performance.now() - usageStarted;
    for (const file of this.state.files.values()) {
      const verdict = usageOf(file, this.state.entries, new Set(this.state.opts.ignore ?? []), this.state.opts.publicDir ?? 'public', weakSourceTest(this.state.opts.weakSources ?? DEFAULT_WEAK_SOURCES));
      file.usage = verdict.usage;
      file.usageRule = verdict.rule;
    }
    const warnings = [...this.state.baseWarnings, ...combineSourceWarnings(this.state.sourceWarnings)];
    const elapsed = performance.now() - started;
    sortReferences(this.state.files);
    this.snapshot = {
      root: this.state.root,
      complete: true,
      isGit: this.state.info.isGit,
      head: this.state.info.head,
      commitsRead: this.state.commitsRead,
      files: sortByPath([...this.state.files.values()]),
      timings: { list: 0, read: elapsed - gitDuration - usageDuration, git: gitDuration, usage: usageDuration, total: elapsed },
      warnings,
    };
    hooks.onProfile?.('read', elapsed - gitDuration - usageDuration);
    hooks.onProfile?.('git', gitDuration);
    hooks.onProfile?.('usage.total', usageDuration);
    return this.snapshot;
  }

  private async applyMembershipChanges(changes: readonly Exclude<IndexFileChange, { kind: 'git' }>[], hooks: BuildHooks): Promise<HeftIndex> {
    const started = performance.now();
    const exclude = pathMatcher(this.state.opts.exclude ?? []);
    const changed = new Set<string>();
    for (const change of changes) {
      const rel = change.path;
      if (exclude.matches(rel)) continue;
      if (change.kind === 'deleted') {
        if (this.state.files.delete(rel)) changed.add(rel);
        this.state.extracted.delete(rel);
        this.state.sourceWarnings.delete(rel);
        continue;
      }
      const read = await readFile(this.state.root, rel, this.state.opts.maxTextBytes);
      if (!read) {
        if (this.state.files.delete(rel)) changed.add(rel);
        this.state.extracted.delete(rel);
        this.state.sourceWarnings.delete(rel);
        continue;
      }
      let file = this.state.files.get(rel);
      if (!file) {
        file = createFileEntry(rel, read.size, read.binary, read.lines);
        this.state.files.set(rel, file);
        changed.add(rel);
      } else {
        file.size = read.size;
        file.binary = read.binary;
        file.lines = read.lines;
      }
      changed.add(rel);
      if (read.text != null && isSourceCategory(file.category, file.path)) {
        this.state.extracted.set(rel, extractUsageSource(rel, read.text, this.state.files));
      }
    }
    if (changed.size === 0) return this.snapshot;

    for (const file of this.state.files.values()) {
      file.refsIn = [];
      file.refsOut = [];
    }
    const sources = [...this.state.files.values()]
      .filter((file) => !file.ignoredByGit && isSourceCategory(file.category, file.path))
      .map((file) => file.path);
    const texts = new Map<string, string>();
    await mapLimit(sources, 16, async (rel) => {
      const read = await readFile(this.state.root, rel, this.state.opts.maxTextBytes);
      if (read?.text != null) {
        texts.set(rel, read.text);
        if (!this.state.extracted.has(rel)) this.state.extracted.set(rel, extractUsageSource(rel, read.text, this.state.files));
      } else {
        this.state.extracted.delete(rel);
      }
    });
    for (const rel of [...this.state.extracted.keys()]) if (!this.state.files.has(rel)) this.state.extracted.delete(rel);
    this.state.sourceWarnings.clear();
    const usageStarted = performance.now();
    const usage = analyzeUsage({
      root: this.state.root,
      files: this.state.files,
      texts,
      sources,
      resolvePaths: sources,
      extracted: this.state.extracted,
      publicDir: this.state.opts.publicDir ?? 'public',
      workspace: this.state.workspace,
      onProgress: throttledProgress(hooks),
      onProfile: hooks.onProfile ? (phase, duration) => hooks.onProfile?.(phase, duration) : undefined,
    });
    for (const ref of usage.refs) {
      const source = this.state.files.get(ref.from);
      const target = this.state.files.get(ref.to);
      if (source && target) {
        source.refsOut.push(ref);
        target.refsIn.push(ref);
      }
    }
    this.state.sourceWarnings = usage.sourceWarnings;

    sortReferences(this.state.files);
    let gitDuration = 0;
    if (this.state.info.isGit) {
      const gitStarted = performance.now();
      const status = await readStatus(this.state.root, this.state.info.prefix);
      gitDuration = performance.now() - gitStarted;
      for (const file of this.state.files.values()) {
        if (file.ignoredByGit) continue;
        const history = this.state.history.get(file.path);
        file.lastCommit = history?.last ?? null;
        file.changes = history?.changes ?? 0;
        file.untracked = status.untracked.has(file.path);
        file.dirty = status.dirty.has(file.path) || file.untracked;
      }
    }
    for (const file of this.state.files.values()) {
      const verdict = usageOf(file, this.state.entries, new Set(this.state.opts.ignore ?? []), this.state.opts.publicDir ?? 'public', weakSourceTest(this.state.opts.weakSources ?? DEFAULT_WEAK_SOURCES));
      file.usage = verdict.usage;
      file.usageRule = verdict.rule;
    }
    const usageDuration = performance.now() - usageStarted;
    const elapsed = performance.now() - started;
    this.snapshot = {
      root: this.state.root,
      complete: true,
      isGit: this.state.info.isGit,
      head: this.state.info.head,
      commitsRead: this.state.commitsRead,
      files: sortByPath([...this.state.files.values()]),
      timings: {
        list: 0,
        read: Math.max(0, elapsed - usageDuration - gitDuration),
        git: gitDuration,
        usage: usageDuration,
        total: elapsed,
      },
      warnings: [...this.state.baseWarnings, ...usage.warnings],
    };
    hooks.onProfile?.('read', this.snapshot.timings.read);
    hooks.onProfile?.('git', gitDuration);
    hooks.onProfile?.('usage.total', usageDuration);
    return this.snapshot;
  }
}

function safeRelativePath(raw: string): string {
  const rel = raw.replace(/\\/g, '/');
  const normalized = path.posix.normalize(rel);
  if (!rel || path.posix.isAbsolute(rel) || normalized === '..' || normalized.startsWith('../') || normalized !== rel) {
    throw new Error(`Ruta incremental inválida: ${raw}`);
  }
  return normalized;
}

function canonicalPath(files: Map<string, FileEntry>, rel: string): string {
  if (files.has(rel) || process.platform !== 'win32') return rel;
  const folded = rel.toLowerCase();
  for (const existing of files.keys()) if (existing.toLowerCase() === folded) return existing;
  return rel;
}

function createFileEntry(rel: string, size: number, binary: boolean, lines: number | null): FileEntry {
  return {
    path: rel,
    size,
    ext: extOf(rel),
    category: categorize(rel),
    binary,
    lines,
    generated: isGenerated(rel),
    ignoredByGit: false,
    untracked: false,
    dirty: false,
    lastCommit: null,
    changes: 0,
    usage: 'not-analyzed',
    refsIn: [],
    refsOut: [],
  };
}

function isGlobalInput(rel: string): boolean {
  const base = path.posix.basename(rel);
  return base === 'package.json' || base === '.gitignore' || /^(?:tsconfig(?:\.[\w-]+)?|jsconfig)\.json$/.test(base);
}

function countDirectRefs(files: Map<string, FileEntry>): Map<string, number> {
  const counts = new Map<string, number>();
  for (const file of files.values()) {
    for (const ref of file.refsOut) {
      if (ref.kind !== 'mención') counts.set(ref.to, (counts.get(ref.to) ?? 0) + 1);
    }
  }
  return counts;
}

function sortReferences(files: Map<string, FileEntry>): void {
  const compare = (a: FileEntry['refsIn'][number], b: FileEntry['refsIn'][number]): number =>
    a.from.localeCompare(b.from) || a.to.localeCompare(b.to) || a.kind.localeCompare(b.kind);
  for (const file of files.values()) {
    file.refsIn.sort(compare);
    file.refsOut.sort(compare);
  }
}

function combineSourceWarnings(sourceWarnings: Map<string, Warning[]>): Warning[] {
  const imports: string[] = [];
  let importCount = 0;
  const aliases = new Map<string, number>();
  for (const warnings of sourceWarnings.values()) {
    for (const warning of warnings) {
      if (warning.code === 'unresolved-imports') {
        importCount += warning.count;
        imports.push(...warning.examples);
      }
      else if (warning.code === 'unresolved-aliases') {
        for (const prefix of warning.prefixes) {
          const match = /^(.*) \((\d+)\)$/.exec(prefix);
          if (match) aliases.set(match[1]!, (aliases.get(match[1]!) ?? 0) + Number(match[2]));
        }
      }
    }
  }
  const out: Warning[] = [];
  if (importCount) out.push({ code: 'unresolved-imports', count: importCount, examples: imports.slice(0, 3) });
  if (aliases.size) {
    const ranked = [...aliases.entries()].sort((a, b) => b[1] - a[1]);
    out.push({
      code: 'unresolved-aliases',
      count: ranked.reduce((sum, [, count]) => sum + count, 0),
      prefixes: ranked.slice(0, 5).map(([prefix, count]) => `${prefix} (${count})`),
    });
  }
  return out;
}

/** Estado de uso (SPEC §3.3) y la regla que lo decidió. El orden importa: la primera regla que encaja gana. */
function usageOf(
  f: FileEntry,
  entries: Set<string>,
  ignore: Set<string>,
  publicDir: string,
  isWeakSource: (from: string) => boolean,
): { usage: Usage; rule: UsageRule } {
  if (f.ignoredByGit) return { usage: 'ignored-by-git', rule: 'ignored-by-git' };
  if (ignore.has(f.path)) return { usage: 'exception', rule: 'ignore-setting' };
  if (isNotAnalyzedCategory(f.category)) return { usage: 'not-analyzed', rule: 'category' };
  const hard = f.refsIn.some((r) => r.kind !== 'mención' && !isWeakSource(r.from));
  if (hard) return { usage: 'referenced', rule: 'hard-ref' };
  if (entries.has(f.path)) return { usage: 'entry', rule: 'entry-declared' };
  if (isConventionalEntry(f.path, publicDir)) return { usage: 'entry', rule: 'entry-convention' };
  if (f.refsIn.length) return { usage: 'mentioned', rule: 'weak-ref' };
  return { usage: f.category === 'resource' ? 'none' : 'no-importers', rule: 'no-refs' };
}

/**
 * Referencias que no demuestran uso: scripts de tooling (un generador nombra lo que
 * escribe). Cuentan como mención. Son los scripts de otros lenguajes y lo que hay dentro de
 * las carpetas de tooling (`weakSources`). Los enlaces de Markdown ya se filtran en
 * usage/index.ts (solo hacia recursos y documentos), así que una imagen del README sí cuenta.
 */
function weakSourceTest(folders: readonly string[]): (from: string) => boolean {
  const prefixes = folders.map((f) => f.replace(/^\.?\/+|\/+$/g, '')).filter((f) => f !== '' && f !== '.').map((f) => `${f}/`);
  return (from) => categorize(from) === 'script' || prefixes.some((p) => from.startsWith(p));
}

function sortByPath(list: FileEntry[]): FileEntry[] {
  return list.sort((a, b) => a.path.localeCompare(b.path, 'es', { sensitivity: 'base' }));
}

/**
 * Avisos de progreso sin inundar a quien escucha (el worker los manda por mensaje):
 * siempre el primero y el último de cada fase; entre medias, como mucho uno cada 50 ms.
 */
function throttledProgress(hooks: BuildHooks): (phase: Phase, done: number, total: number) => void {
  let lastPhase: Phase | undefined;
  let lastAt = 0;
  return (phase, done, total) => {
    if (!hooks.onProgress) return;
    const now = performance.now();
    if (phase === lastPhase && done < total && now - lastAt < 50) return;
    lastPhase = phase;
    lastAt = now;
    hooks.onProgress({ phase, done, total });
  };
}

async function mapLimit<T>(items: T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> {
  let i = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (i < items.length) {
      const item = items[i++] as T;
      await fn(item);
    }
  });
  await Promise.all(workers);
}
