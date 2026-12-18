import type { PanelColor, PanelCommit } from '../extension/panel-protocol.js';
import type { I18n, MessageKey } from '../i18n/index.js';
import type { Row, RowUsage } from './model.js';

/**
 * Color de cada archivo según el modo activo (SPEC §2.2) y su leyenda. Lógica pura.
 * Cada modo reparte los archivos en grupos (`key`); la leyenda es la lista de grupos.
 */
export type ColorMode = PanelColor;

/** Clave del texto de cada modo (src/i18n). */
export const COLOR_LABEL = {
  ext: 'color.ext',
  usage: 'color.usage',
  age: 'color.age',
  recent: 'color.recent',
  changes: 'color.changes',
} as const satisfies Record<ColorMode, MessageKey>;

export interface LegendItem {
  key: string;
  label: string;
  color: string;
  count: number;
  size: number;
  detail?: string;
}

export interface Coloring {
  mode: ColorMode;
  keyOf(row: Row): string;
  colorOf(row: Row): string;
  legend: LegendItem[];
}

/**
 * Tonos medios: se distinguen entre sí y contrastan con el fondo en tema claro y oscuro.
 * El texto que va encima se elige con `textOn`.
 */
export const CATEGORICAL = ['#4e79a7', '#f28e2b', '#59a14f', '#e15759', '#b07aa1', '#76b7b2', '#edc948', '#ff9da7', '#9c755f'];
export const NEUTRAL = '#8a8a8a';
/** Claves internas de grupo (no se enseñan: la leyenda lleva su texto traducido). */
const OTHER = '(otros)';
const NO_EXT = '(sin extensión)';

/** Negro o blanco, lo que mejor se lea sobre `hex` (luminancia relativa WCAG). */
export function textOn(hex: string): string {
  const n = Number.parseInt(hex.slice(1), 16);
  const lin = (c: number): number => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  const l = 0.2126 * lin((n >> 16) & 255) + 0.7152 * lin((n >> 8) & 255) + 0.0722 * lin(n & 255);
  return l > 0.36 ? '#111111' : '#ffffff';
}

function groupLegend(rows: readonly Row[], keyOf: (r: Row) => string): Map<string, { count: number; size: number }> {
  const groups = new Map<string, { count: number; size: number }>();
  for (const r of rows) {
    const k = keyOf(r);
    const g = groups.get(k) ?? { count: 0, size: 0 };
    g.count++;
    g.size += r.size;
    groups.set(k, g);
  }
  return groups;
}

/** Las extensiones que más pesan tienen color propio; el resto va a «otros». */
function byExt(rows: readonly Row[], I: I18n): Coloring {
  const extOf = (r: Row): string => r.ext || NO_EXT;
  const groups = groupLegend(rows, extOf);
  const ranked = [...groups.entries()].sort((a, b) => b[1].size - a[1].size || a[0].localeCompare(b[0]));
  const color = new Map<string, string>();
  ranked.slice(0, CATEGORICAL.length).forEach(([ext], i) => color.set(ext, CATEGORICAL[i] as string));
  const keyOf = (r: Row): string => (color.has(extOf(r)) ? extOf(r) : OTHER);

  const legend: LegendItem[] = ranked
    .slice(0, CATEGORICAL.length)
    .map(([ext, g]) => ({ key: ext, label: ext === NO_EXT ? I.t('legend.noExt') : ext, color: color.get(ext) as string, ...g }));
  const rest = ranked.slice(CATEGORICAL.length);
  if (rest.length) {
    legend.push({
      key: OTHER,
      label: I.t('legend.others', { n: I.num(rest.length) }),
      color: NEUTRAL,
      count: rest.reduce((s, [, g]) => s + g.count, 0),
      size: rest.reduce((s, [, g]) => s + g.size, 0),
    });
  }
  return { mode: 'ext', keyOf, colorOf: (r) => color.get(extOf(r)) ?? NEUTRAL, legend };
}

/** Grupos fijos, en este orden; en la leyenda solo salen los que tienen archivos. */
function fixedGroups(mode: ColorMode, rows: readonly Row[], keyOf: (r: Row) => string, groups: readonly { key: string; label: string; color: string; detail?: string }[]): Coloring {
  const stats = groupLegend(rows, keyOf);
  const color = new Map(groups.map((g) => [g.key, g.color]));
  return {
    mode,
    keyOf,
    colorOf: (r) => color.get(keyOf(r)) ?? NEUTRAL,
    legend: groups.filter((g) => stats.has(g.key)).map((g) => ({ ...g, ...(stats.get(g.key) as { count: number; size: number }) })),
  };
}

export const USAGE_COLOR: Record<RowUsage, string> = {
  none: '#e15759',
  'no-importers': '#f28e2b',
  mentioned: '#edc948',
  referenced: '#59a14f',
  entry: '#4e79a7',
  exception: '#b07aa1',
  'not-analyzed': NEUTRAL,
  'ignored-by-git': '#5c5c5c',
  pending: '#6e6e6e',
};

export const usageLabel = (u: RowUsage, I: I18n): string => I.t(`usage.${u}`);

function byUsage(rows: readonly Row[], I: I18n): Coloring {
  const order: RowUsage[] = ['none', 'no-importers', 'mentioned', 'referenced', 'entry', 'exception', 'not-analyzed', 'ignored-by-git', 'pending'];
  return fixedGroups('usage', rows, (r) => r.usage, order.map((u) => ({ key: u, label: usageLabel(u, I), color: USAGE_COLOR[u] })));
}

/** De reciente (cálido) a antiguo (frío). */
export const AGE_COLORS = ['#d7301f', '#fc8d59', '#fdcc8a', '#9ecae1', '#6b8fb5'];
const NEW = 'nuevo';
const NO_DATA = 'sin-dato';

/**
 * Cortes por cuantiles: reparte `values` en hasta `n` tramos, de mayor a menor, con más o
 * menos los mismos elementos, y devuelve el valor mínimo de cada tramo.
 *
 * Valores iguales nunca se parten entre dos tramos. Un valor que por sí solo llena más de
 * un tramo (el commit inicial que toca medio repo) se queda con un tramo para él, y el resto
 * de tramos se reparte entre los demás valores: con cuantiles a secas, ese valor se tragaría
 * los cortes y todo saldría de un solo color.
 */
export function quantileFloors(values: readonly number[], n: number): number[] {
  const counts = new Map<number, number>();
  for (const v of values) counts.set(v, (counts.get(v) ?? 0) + 1);
  const groups = [...counts.entries()].map(([value, count]) => ({ value, count })).sort((a, b) => b.value - a.value);
  if (!groups.length || n < 1) return [];

  // Valores «grandes»: tramo propio. Los tramos intermedios (rachas de valores pequeños)
  // necesitan al menos un tramo cada uno; si no caben, el grande menos grande deja de serlo.
  const big = new Set(groups.filter((g) => g.count > values.length / n).sort((a, b) => b.count - a.count));
  const runs = (): { value: number; count: number }[][] => {
    const out: { value: number; count: number }[][] = [];
    let run: { value: number; count: number }[] = [];
    for (const g of groups) {
      if (big.has(g)) {
        if (run.length) out.push(run);
        run = [];
      } else run.push(g);
    }
    if (run.length) out.push(run);
    return out;
  };
  let small = runs();
  while (big.size && big.size + small.length > n) {
    big.delete([...big].at(-1)!);
    small = runs();
  }

  // Reparto de los tramos libres entre las rachas: uno a cada una y el resto a la más cargada.
  const size = (run: { count: number }[]): number => run.reduce((s, g) => s + g.count, 0);
  const share = new Map(small.map((run) => [run, 1]));
  for (let free = n - big.size - small.length; free > 0; free--) {
    const neediest = small.filter((r) => (share.get(r) as number) < r.length).sort((a, b) => size(b) / (share.get(b) as number) - size(a) / (share.get(a) as number))[0];
    if (!neediest) break;
    share.set(neediest, (share.get(neediest) as number) + 1);
  }

  const floors: number[] = [];
  let run = 0;
  for (let i = 0; i < groups.length; ) {
    const g = groups[i] as { value: number; count: number };
    if (big.has(g)) {
      floors.push(g.value);
      i++;
      continue;
    }
    const current = small[run++] as { value: number; count: number }[];
    const parts = share.get(current) as number;
    const total = size(current);
    let seen = 0;
    let closed = 0;
    current.forEach((x, j) => {
      seen += x.count;
      const left = current.length - 1 - j;
      // Se cierra el tramo al llegar a su parte, o si ya solo quedan valores para los que faltan.
      if (seen >= (total * (closed + 1)) / parts || left < parts - closed - 1 || left === 0) {
        if (closed < parts) {
          floors.push(x.value);
          closed++;
        } else floors[floors.length - 1] = x.value;
      }
    });
    i += current.length;
  }
  return floors;
}

/** Formato relativo con precisión creciente cuando los cortes coinciden al redondear. */
function ageBoundaries(floors: readonly number[], I: I18n, now: number): string[] {
  const precise = (time: number, precision: number): string => {
    let remaining = Math.floor(Math.abs(now - time) / precision) * precision;
    if (remaining === 0) return I.t('rel.now');
    const units: readonly [number, (n: string) => string][] = [
      [86_400_000, (n) => I.t('legend.ageDay', { n })],
      [3_600_000, (n) => I.t('legend.ageHour', { n })],
      [60_000, (n) => `${n} min`],
      [1_000, (n) => `${n} s`],
      [1, (n) => `${n} ms`],
    ];
    const parts: string[] = [];
    for (const [unit, format] of units) {
      const value = Math.floor(remaining / unit);
      if (value) parts.push(format(I.num(value)));
      remaining %= unit;
    }
    return I.t(time > now ? 'legend.ageFuture' : 'legend.agePast', { duration: parts.join(' ') });
  };
  const formats: ((time: number) => string)[] = [
    ...(floors.some((time) => time > now) ? [] : [(time: number) => I.rel(time, now), (time: number) => I.relFine(time, now)]),
    ...[3_600_000, 60_000, 1_000, 1].map((precision) => (time: number) => precise(time, precision)),
  ];
  for (const format of formats) {
    const labels = floors.map(format);
    if (labels.some((label) => label === I.t('rel.today') || label === I.t('rel.yesterday'))) continue;
    if (new Set(labels).size === labels.length && labels.every((label, i) => floors[i] === now || label !== I.t('rel.now'))) return labels;
  }
  // Los tiempos de Git tienen resolución de segundos; con milisegundos ya se distinguen.
  return floors.map((time) => precise(time, 1));
}

function ageRange(from: string, to: string, I: I18n): string {
  const marker = '{duration}';
  for (const key of ['legend.agePast', 'legend.ageFuture'] as const) {
    const [prefix = '', suffix = ''] = I.t(key).split(marker);
    const unwrap = (label: string): string | undefined =>
      label.startsWith(prefix) && label.endsWith(suffix) && label.length >= prefix.length + suffix.length
        ? label.slice(prefix.length, suffix ? -suffix.length : undefined)
        : undefined;
    const start = unwrap(from);
    const end = unwrap(to);
    if (start !== undefined && end !== undefined) {
      return I.t(key, { duration: `> ${start} – ≤ ${end}` });
    }
  }
  return `> ${from} – ≤ ${to}`;
}

/** Antigüedad (SPEC §2.2): 5 tramos por cuantiles del propio repo, no por fechas fijas. */
function byAge(rows: readonly Row[], I: I18n, now: number): Coloring {
  const floors = quantileFloors(rows.filter((r) => r.commit && !r.untracked).map((r) => (r.commit as PanelCommit).time), AGE_COLORS.length);
  const keyOf = (r: Row): string => {
    if (r.untracked) return NEW;
    if (!r.commit) return NO_DATA;
    const t = r.commit.time;
    return `t${Math.max(0, floors.findIndex((f) => t >= f))}`;
  };
  const boundaries = ageBoundaries(floors, I, now);
  const groups = floors.map((floor, i) => {
    // Con menos de 5 tramos se reparten los colores de punta a punta.
    const color = AGE_COLORS[floors.length === 1 ? 0 : Math.round((i * (AGE_COLORS.length - 1)) / (floors.length - 1))] as string;
    const label = i === 0 ? `≤ ${boundaries[i]}` : ageRange(boundaries[i - 1] as string, boundaries[i] as string, I);
    const detail = `≥ ${new Date(floor).toISOString()}${i === 0 ? '' : ` · < ${new Date(floors[i - 1] as number).toISOString()}`}`;
    return { key: `t${i}`, label, color, detail };
  });
  return fixedGroups('age', rows, keyOf, [
    { key: NEW, label: I.t('legend.new'), color: '#b07aa1' },
    ...groups,
    { key: NO_DATA, label: I.t('legend.noGit'), color: NEUTRAL },
  ]);
}

export const RECENT_COMMITS = 8;

/** Commits recientes (SPEC §2.2 y §3.4): color solo para los últimos 8; el resto en gris. */
function byRecent(rows: readonly Row[], I: I18n): Coloring {
  const seen = new Map<string, PanelCommit>();
  for (const r of rows) if (r.commit) seen.set(r.commit.hash, r.commit);
  const latest = [...seen.values()].sort((a, b) => b.time - a.time).slice(0, RECENT_COMMITS);
  const recent = new Set(latest.map((c) => c.hash));
  const short = (s: string): string => (s.length > 34 ? s.slice(0, 33) + '…' : s);
  return fixedGroups('recent', rows, (r) => (r.untracked ? NEW : r.commit && recent.has(r.commit.hash) ? r.commit.hash : NO_DATA), [
    { key: NEW, label: I.t('legend.new'), color: '#bab0ac' },
    ...latest.map((c, i) => ({ key: c.hash, label: `${c.short} ${short(c.subject)}`, color: CATEGORICAL[i] as string })),
    { key: NO_DATA, label: I.t('legend.older'), color: '#5f5f5f' },
  ]);
}

/** Un solo tono, de intenso (muy tocado) a apagado (poco tocado). */
export const CHANGE_COLORS = ['#e8590c', '#f08c3f', '#f2ae7b', '#d9bfa8', '#a79c93'];
const STABLE = 'estable';
const GENERATED = 'generado';

/**
 * Cambios (SPEC §2.2 y §3.5): de gris (estable) a intenso (muy tocado), por cuantiles del
 * repo. Lockfiles y generados quedan fuera: cambian mucho y no dicen nada.
 */
function byChanges(rows: readonly Row[], I: I18n): Coloring {
  const floors = quantileFloors(rows.filter((r) => !r.generated && r.changes > 0).map((r) => r.changes), CHANGE_COLORS.length);
  const keyOf = (r: Row): string => {
    if (r.generated) return GENERATED;
    if (r.changes <= 0) return STABLE;
    return `c${Math.max(0, floors.findIndex((f) => r.changes >= f))}`;
  };
  const n = (x: number): string => I.num(x);
  const groups = floors.map((floor, i) => {
    const top = i === 0 ? null : (floors[i - 1] as number) - 1;
    const label = top === null ? I.t('legend.changesTop', { n: n(floor) }) : top === floor ? I.tp('changes', floor) : `${n(floor)}–${n(top)}`;
    const color = CHANGE_COLORS[floors.length === 1 ? 0 : Math.round((i * (CHANGE_COLORS.length - 1)) / (floors.length - 1))] as string;
    return { key: `c${i}`, label, color };
  });
  return fixedGroups('changes', rows, keyOf, [
    ...groups,
    { key: STABLE, label: I.t('legend.stable'), color: '#6b6b6b' },
    { key: GENERATED, label: I.t('legend.generated'), color: '#4d4d4d' },
  ]);
}

export function coloring(mode: ColorMode, rows: readonly Row[], I: I18n, now = Date.now()): Coloring {
  const modes: Record<ColorMode, (rows: readonly Row[]) => Coloring> = {
    ext: (r) => byExt(r, I),
    usage: (r) => byUsage(r, I),
    age: (r) => byAge(r, I, now),
    recent: (r) => byRecent(r, I),
    changes: (r) => byChanges(r, I),
  };
  return modes[mode](rows);
}
