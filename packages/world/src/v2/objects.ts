// Shared exposed-object identity (spec §5.1-5). A handle is only an index into the
// current dimension's SurfaceShell: the shell is the authority and the handle carries
// the dimension plus a fingerprint of the exact exposed cell set, so an old handle
// cannot survive a dimension switch or an object change through cached memory.

import type { BlockSpec, Vec3 } from '@mc-agent/schema';
import { normalizeId } from '@mc-agent/schema';
import type { ExposedCell, WorldObject } from './types.js';
import { bboxOf, cardinalOf, dist, key } from './util.js';

export const BACKGROUND = new Set([
  'minecraft:stone',
  'minecraft:dirt',
  'minecraft:grass_block',
  'minecraft:deepslate',
  'minecraft:netherrack',
  'minecraft:sand',
  'minecraft:gravel',
  'minecraft:andesite',
  'minecraft:diorite',
  'minecraft:granite',
  'minecraft:tuff',
  'minecraft:calcite',
  'minecraft:snow_block',
  'minecraft:ice',
]);

export const FUNCTIONAL = new Set([
  'minecraft:crafting_table',
  'minecraft:furnace',
  'minecraft:blast_furnace',
  'minecraft:smoker',
  'minecraft:chest',
  'minecraft:barrel',
  'minecraft:hopper',
  'minecraft:anvil',
  'minecraft:enchanting_table',
  'minecraft:brewing_stand',
  'minecraft:stonecutter',
  'minecraft:loom',
  'minecraft:cartography_table',
  'minecraft:smithing_table',
  'minecraft:grindstone',
  'minecraft:composter',
  'minecraft:cauldron',
]);

const NEIGHBOURS: ReadonlyArray<Vec3> = [
  [1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1],
];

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

export function classifyBlock(id: string, spec: BlockSpec): string {
  if (spec.fluid) return 'fluid';
  if (id.endsWith('_ore') || id === 'minecraft:ancient_debris') return 'ore';
  if (id.endsWith('_log') || id.endsWith('_wood')) return 'log';
  if (/wheat|carrots|potatoes|beetroots|_crop/.test(id)) return 'crop';
  if (id === 'minecraft:farmland') return 'farmland';
  if (FUNCTIONAL.has(id)) return 'functional';
  if (id.endsWith('_leaves')) return 'foliage';
  if (BACKGROUND.has(id)) return 'terrain';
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
  byKey?: ReadonlyMap<string, ExposedCell>,
  stats?: ObjectBuildStats,
): ExposedCell[] {
  const id = normalizeId(seed.spec.id);
  const index = byKey ?? new Map(cells.map((cell) => [key(cell.pos), cell]));
  if (!byKey && stats) stats.indexBuilds += 1;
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
      const next = index.get(key([cell.pos[0] + dx, cell.pos[1] + dy, cell.pos[2] + dz]));
      if (next) queue.push(next);
    }
  }
  return out;
}

/** Resolve only against the supplied current-dimension shell cells, never memory. */
export function resolveObjectHandle(
  handle: string,
  dimension: string,
  cells: readonly ExposedCell[],
): ResolvedObject | undefined {
  const parsed = parseObjectHandle(handle);
  if (!parsed || parsed.dimensionHash !== hashText(dimension)) return undefined;
  const byKey = new Map(cells.map((cell) => [key(cell.pos), cell]));
  const seed = byKey.get(key(parsed.anchor));
  if (!seed) return undefined;
  const component = componentCells(cells, seed, byKey);
  if (fingerprintCells(component) !== parsed.fingerprint) return undefined;
  if (classifyBlock(normalizeId(seed.spec.id), seed.spec) !== parsed.kind) return undefined;
  return { kind: parsed.kind, anchor: seed.pos, cells: component };
}

/** Projection helper: one object per exact-id exposed component, ordered by distance. */
export function projectObjects(
  cells: readonly ExposedCell[],
  self: { pos: Vec3; feetCell: Vec3; dimension: string },
  inventory: readonly { item: string }[],
  hazards: { isHazard(spec: BlockSpec): boolean },
  adjacentHazard: (pos: Vec3) => boolean,
  focus: string,
  visible?: ReadonlySet<string>,
  stats?: ObjectBuildStats,
): WorldObject[] {
  const byKey = new Map(cells.map((cell) => [key(cell.pos), cell]));
  if (stats) stats.indexBuilds += 1;
  const seen = new Set<string>();
  const objects: WorldObject[] = [];
  const haveTool = (tool: string | null): boolean =>
    tool !== null && inventory.some((slot) => normalizeId(slot.item).includes(tool));
  const toolFor = (id: string): string | null => {
    if (id.endsWith('_ore') || id.includes('stone') || id.includes('deepslate')) return 'pickaxe';
    if (id.endsWith('_log') || id.endsWith('_wood') || id.endsWith('_planks')) return 'axe';
    if (id.includes('dirt') || id.includes('sand') || id.includes('gravel') || id.includes('clay')) return 'shovel';
    if (id.endsWith('_leaves') || id.includes('wool')) return 'shears';
    return null;
  };
  for (const cell of cells) {
    if (seen.has(key(cell.pos))) continue;
    const component = componentCells(cells, cell, byKey, stats);
    for (const member of component) seen.add(key(member.pos));
    if (visible && !component.some((member) => visible.has(key(member.pos)))) continue;
    const anchorCell = component.reduce((best, c) => dist(c.pos, self.pos) < dist(best.pos, self.pos) ? c : best);
    const id = normalizeId(anchorCell.spec.id);
    const kind = classifyBlock(id, anchorCell.spec);
    const [min, max] = bboxOf(component.map((c) => c.pos));
    const d = dist(anchorCell.pos, self.pos);
    const tool = toolFor(id);
    const danger = component.some((c) => hazards.isHazard(c.spec)) || component.some((c) => adjacentHazard(c.pos));
    objects.push({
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
      needTool: tool,
      haveTool: haveTool(tool),
      ...(stateSummary(anchorCell.spec) ? { stateSummary: stateSummary(anchorCell.spec)! } : {}),
      hazardsAdjacent: danger,
      cells: component.length,
    });
  }
  return objects.sort((a, b) => {
    const weight = focusWeight(b, focus) - focusWeight(a, focus);
    return weight !== 0 ? weight : a.edgeDist - b.edgeDist;
  });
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

function focusWeight(obj: WorldObject, focus: string): number {
  if (focus === 'mining') {
    if (obj.kind === 'ore') return 100;
    if (obj.kind === 'fluid' || obj.hazardsAdjacent) return 80;
    if (obj.kind === 'log') return 30;
  } else if (focus === 'farming') {
    if (obj.kind === 'crop' || obj.kind === 'farmland') return 100;
    if (obj.kind === 'fluid') return 70;
  } else if (focus === 'building') {
    if (obj.kind === 'functional') return 90;
    if (obj.kind === 'object') return 60;
  } else if (focus === 'combat') {
    if (obj.hazardsAdjacent) return 50;
    if (obj.kind === 'object' || obj.kind === 'terrain') return 40;
  }
  return 10 - obj.edgeDist;
}
