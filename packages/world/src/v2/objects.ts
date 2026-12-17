// Shared exposed-object identity (spec §5.1-5). A handle is only an index into the
// current dimension's SurfaceShell: the shell is the authority and the handle carries
// the dimension plus a fingerprint of the exact exposed cell set, so an old handle
// cannot survive a dimension switch or an object change through cached memory.

import type { BlockSpec, TagSelector, TagTable, Vec3 } from '@mc-agent/schema';
import { matchBlockSelector, normalizeId } from '@mc-agent/schema';
import type { ExposedCell, WorldObject } from './types.js';
import { bboxOf, cardinalOf, dist, key } from './util.js';

export type CellLookup = (pos: Vec3) => ExposedCell | undefined;

const NEIGHBOURS: ReadonlyArray<Vec3> = [
  [1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1],
];

const TAG_KIND_RULES: ReadonlyArray<{ kind: string; suffixes: readonly string[] }> = [
  { kind: 'ore', suffixes: [':ores', '_ores'] },
  { kind: 'log', suffixes: [':logs'] },
  { kind: 'crop', suffixes: [':crops'] },
  { kind: 'functional', suffixes: [':workbenches', ':chests', ':barrels', ':shulker_boxes', ':anvil', ':cauldrons'] },
  { kind: 'foliage', suffixes: [':leaves'] },
];

/**
 * Cached O(1) reverse index from normalized block ID -> tag-derived block kind,
 * keyed weakly by TagTable instance so tags never leak and classification avoids
 * scanning every tag array per cell.
 */
const tagKindCache = new WeakMap<TagTable, Map<string, string>>();

function tagKindIndex(tags: TagTable): Map<string, string> {
  let index = tagKindCache.get(tags);
  if (index) return index;
  index = new Map<string, string>();
  const bt = tags.blocks;
  if (bt) {
    // Evaluate in priority order (ore > log > crop > functional > foliage) so first match wins.
    const entries = Object.entries(bt).map(([tag, members]) => [normalizeId(tag), members] as const);
    for (const rule of TAG_KIND_RULES) {
      for (const [normTag, members] of entries) {
        if (!rule.suffixes.some((s) => normTag.endsWith(s))) continue;
        for (const m of members) {
          const normId = normalizeId(m);
          if (!index.has(normId)) index.set(normId, rule.kind);
        }
      }
    }
  }
  tagKindCache.set(tags, index);
  return index;
}

export interface ParsedObjectHandle {
  kind: string;
  anchor: Vec3;
  dimensionHash: string;
  fingerprint: string;
}

export interface ResolvedObject {
  kind: string;
  anchor: Vec3;
  cells: ExposedCell[];
}

/** Optional instrumentation for regression tests; production callers omit it. */
export interface ObjectBuildStats {
  indexBuilds: number;
  componentVisits: number;
}

/** Authoritative property- and tag-driven block classification (zero hardcoded vanilla IDs). */
export function classifyBlock(id: string, spec: BlockSpec, tags?: TagTable): string {
  const norm = normalizeId(id);
  // Pure fluid blocks (water/lava) are fluids; waterlogged non-fluid blocks (e.g. glow_lichen,
  // seagrass, chests, stairs) must NOT flood 'fluid' priority and drown out nearby ores/containers.
  if (spec.fluid && spec.props?.waterlogged !== 'true') {
    const tagged = tags ? tagKindIndex(tags).get(norm) : undefined;
    if (!tagged && !spec.hasBlockEntity && !spec.hasMenu) return 'fluid';
  }
  if (spec.hasBlockEntity || spec.hasMenu) return 'functional';
  if (spec.isMature !== undefined || spec.maxAge !== undefined) return 'crop';
  if (tags) {
    const tagged = tagKindIndex(tags).get(norm);
    if (tagged) return tagged;
  }
  return 'object';
}

/** FNV-1a, base36. Handles stay short while still binding exact identity. */
function hashText(value: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < value.length; i += 1) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(36);
}

export function fingerprintCells(cells: readonly ExposedCell[]): string {
  return hashText(cells.map((c) => `${key(c.pos)}:${normalizeId(c.spec.id)}`).sort().join('|'));
}

export function objectHandle(kind: string, anchor: Vec3, dimension: string, cells: readonly ExposedCell[]): string {
  return `obj:${kind}:${anchor.join(',')}:${hashText(dimension)}:${fingerprintCells(cells)}`;
}

export function parseObjectHandle(handle: string): ParsedObjectHandle | undefined {
  const parts = handle.split(':');
  if (parts.length !== 5 || parts[0] !== 'obj') return undefined;
  const kind = parts[1]!;
  const anchorParts = parts[2]!.split(',').map(Number);
  if (anchorParts.length !== 3 || anchorParts.some((n) => !Number.isInteger(n))) return undefined;
  if (!parts[3] || !parts[4]) return undefined;
  return {
    kind,
    anchor: [anchorParts[0]!, anchorParts[1]!, anchorParts[2]!],
    dimensionHash: parts[3]!,
    fingerprint: parts[4]!,
  };
}

/** The exact-id 6-neighbour component rooted at `seed`. Adjacent different ids never merge. */
export function componentCells(
  cells: readonly ExposedCell[],
  seed: ExposedCell,
  byKeyOrLookup?: ReadonlyMap<string, ExposedCell> | CellLookup,
  stats?: ObjectBuildStats,
): ExposedCell[] {
  const id = normalizeId(seed.spec.id);
  let lookup: CellLookup;
  if (typeof byKeyOrLookup === 'function') {
    lookup = byKeyOrLookup;
  } else if (byKeyOrLookup) {
    lookup = (pos) => byKeyOrLookup.get(key(pos));
  } else {
    const index = new Map(cells.map((cell) => [key(cell.pos), cell]));
    if (stats) stats.indexBuilds += 1;
    lookup = (pos) => index.get(key(pos));
  }
  const seen = new Set<string>();
  const out: ExposedCell[] = [];
  const queue: ExposedCell[] = [seed];
  while (queue.length > 0) {
    const cell = queue.pop()!;
    const cellKey = key(cell.pos);
    if (seen.has(cellKey) || normalizeId(cell.spec.id) !== id) continue;
    seen.add(cellKey);
    out.push(cell);
    if (stats) stats.componentVisits += 1;
    for (const [dx, dy, dz] of NEIGHBOURS) {
      const next = lookup([cell.pos[0] + dx, cell.pos[1] + dy, cell.pos[2] + dz]);
      if (next) queue.push(next);
    }
  }
  return out;
}

/** Resolve only against the supplied current-dimension shell cells or direct lookup, never memory. */
export function resolveObjectHandle(
  handle: string,
  dimension: string,
  cellsOrLookup: readonly ExposedCell[] | CellLookup,
  tags?: TagTable,
): ResolvedObject | undefined {
  const parsed = parseObjectHandle(handle);
  if (!parsed || parsed.dimensionHash !== hashText(dimension)) return undefined;
  let lookup: CellLookup;
  if (typeof cellsOrLookup === 'function') {
    lookup = cellsOrLookup;
  } else {
    const byKey = new Map(cellsOrLookup.map((cell) => [key(cell.pos), cell]));
    lookup = (pos) => byKey.get(key(pos));
  }
  const seed = lookup(parsed.anchor);
  if (!seed) return undefined;
  const component = componentCells([], seed, lookup);
  if (fingerprintCells(component) !== parsed.fingerprint) return undefined;
  if (classifyBlock(normalizeId(seed.spec.id), seed.spec, tags) !== parsed.kind) return undefined;
  return { kind: parsed.kind, anchor: seed.pos, cells: component };
}

/** Projection helper: one object per exact-id exposed component, ordered by distance. */
export function projectObjects(
  cells: readonly ExposedCell[],
  self: { pos: Vec3; feetCell: Vec3; dimension: string },
  _inventory: readonly { item: string }[],
  hazards: { isHazard(spec: BlockSpec): boolean },
  adjacentHazard: (pos: Vec3) => boolean,
  focus: string,
  visible?: ReadonlySet<string>,
  stats?: ObjectBuildStats,
  toolCapability?: (pos: Vec3) => { requiresCorrectToolForDrops: boolean; tools: ReadonlyArray<{ invSlot: number | null; correctForDrops: boolean }> } | undefined,
  tags?: TagTable,
  categories?: Record<string, TagSelector>,
  focusWeights?: Record<string, number>,
  externalLookup?: CellLookup,
): WorldObject[] {
  let lookup: CellLookup;
  if (externalLookup) {
    lookup = externalLookup;
  } else {
    const byKey = new Map(cells.map((cell) => [key(cell.pos), cell]));
    if (stats) stats.indexBuilds += 1;
    lookup = (pos) => byKey.get(key(pos));
  }
  const seen = new Set<string>();
  const objects: Array<{ obj: WorldObject; weight: number }> = [];
  for (const cell of cells) {
    const ck = key(cell.pos);
    if (seen.has(ck)) continue;
    if (visible && !visible.has(ck)) continue;
    const component = componentCells([], cell, lookup, stats);
    for (const member of component) seen.add(key(member.pos));
    const anchorCell = component.reduce((best, c) => dist(c.pos, self.pos) < dist(best.pos, self.pos) ? c : best);
    const id = normalizeId(anchorCell.spec.id);
    const kind = classifyBlock(id, anchorCell.spec, tags);
    const [min, max] = bboxOf(component.map((c) => c.pos));
    const d = dist(anchorCell.pos, self.pos);
    const cap = toolCapability?.(anchorCell.pos);
    const danger = component.some((c) => hazards.isHazard(c.spec)) || component.some((c) => adjacentHazard(c.pos));
    const obj: WorldObject = {
      handle: objectHandle(kind, anchorCell.pos, self.dimension, component),
      label: `${shortId(id)}×${component.length}`,
      kind,
      anchor: anchorCell.pos,
      size: component.length,
      dir: cardinalOf(anchorCell.pos[0] - self.feetCell[0], anchorCell.pos[2] - self.feetCell[2]),
      edgeDist: round(d),
      bbox: [min, max],
      touchable: d <= 4.5,
      losHint: d <= 4.5 ? 'likely' : 'unknown',
      needTool: cap ? cap.requiresCorrectToolForDrops : undefined,
      haveTool: cap ? cap.tools.some((t) => t.correctForDrops) : undefined,
      ...(stateSummary(anchorCell.spec) ? { stateSummary: stateSummary(anchorCell.spec)! } : {}),
      hazardsAdjacent: danger,
      cells: component.length,
    };
    const customCat = categories
      ? Object.entries(categories).find(([, sel]) => matchBlockSelector(id, sel, tags?.blocks) === true)?.[0]
      : undefined;
    const weight = focusWeight(obj, focus, customCat, focusWeights);
    objects.push({ obj, weight });
  }
  return objects
    .sort((a, b) => {
      const diff = b.weight - a.weight;
      return diff !== 0 ? diff : a.obj.edgeDist - b.obj.edgeDist;
    })
    .map((e) => e.obj);
}

function round(n: number): number {
  return Math.round(n * 10) / 10;
}

function shortId(id: string): string {
  return id.replace(/^minecraft:/, '');
}

function stateSummary(spec: BlockSpec): string | undefined {
  const entries = Object.entries(spec.props ?? {});
  if (entries.length === 0) return undefined;
  return entries.slice(0, 4).map(([k, v]) => `${k}=${v}`).join(',');
}

function focusWeight(
  obj: WorldObject,
  focus: string,
  customCategory?: string,
  focusWeights?: Record<string, number>,
): number {
  if (focusWeights) {
    if (customCategory && typeof focusWeights[customCategory] === 'number') return focusWeights[customCategory]!;
    if (typeof focusWeights[obj.kind] === 'number') return focusWeights[obj.kind]!;
  }
  if (focus === 'mining') {
    if (obj.kind === 'ore') return 100;
    if (obj.kind === 'fluid' || obj.hazardsAdjacent) return 80;
    if (obj.kind === 'log') return 30;
  } else if (focus === 'farming') {
    if (obj.kind === 'crop') return 100;
    if (obj.kind === 'fluid') return 70;
  } else if (focus === 'building') {
    if (obj.kind === 'functional') return 90;
    if (obj.kind === 'object') return 60;
  } else if (focus === 'combat') {
    if (obj.hazardsAdjacent) return 50;
    if (obj.kind === 'object') return 40;
  }
  return 10 - obj.edgeDist;
}
