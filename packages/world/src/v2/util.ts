// Pure geometry/collection helpers for the v2 world layer.

import type { BlockSpec, Box, CardinalDir, Direction, Face, Vec3 } from '@mc-agent/schema';

export const FACE_ORDER: readonly Face[] = ['up', 'down', 'north', 'south', 'east', 'west'];

export const FACE_DELTA: Readonly<Record<Face, Vec3>> = {
  up: [0, 1, 0],
  down: [0, -1, 0],
  north: [0, 0, -1],
  south: [0, 0, 1],
  east: [1, 0, 0],
  west: [-1, 0, 0],
};

export function isAirSpec(spec: BlockSpec): boolean {
  const id = spec.id;
  return id === 'minecraft:air' || id === 'minecraft:cave_air' || id === 'minecraft:void_air';
}

export function key(pos: Vec3): string {
  return `${pos[0]},${pos[1]},${pos[2]}`;
}

export function add(a: Vec3, b: Vec3): Vec3 {
  return [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
}

export function sub(a: Vec3, b: Vec3): Vec3 {
  return [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
}

export function dist(a: Vec3, b: Vec3): number {
  return Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
}

export function inBox(pos: Vec3, box: Box): boolean {
  return (
    pos[0] >= box.min[0] && pos[0] <= box.max[0] &&
    pos[1] >= box.min[1] && pos[1] <= box.max[1] &&
    pos[2] >= box.min[2] && pos[2] <= box.max[2]
  );
}

export function expandBox(box: Box, by: number): Box {
  return {
    min: [box.min[0] - by, box.min[1] - by, box.min[2] - by],
    max: [box.max[0] + by, box.max[1] + by, box.max[2] + by],
  };
}

export function boxVolume(box: Box): number {
  return (
    (box.max[0] - box.min[0] + 1) *
    (box.max[1] - box.min[1] + 1) *
    (box.max[2] - box.min[2] + 1)
  );
}

/** Sub-boxes of `a` not covered by `b` (up to six slabs); used to slide the shell window. */
export function boxDiff(a: Box, b: Box): Box[] {
  const disjoint =
    a.max[0] < b.min[0] || a.min[0] > b.max[0] ||
    a.max[1] < b.min[1] || a.min[1] > b.max[1] ||
    a.max[2] < b.min[2] || a.min[2] > b.max[2];
  if (disjoint) return [a];

  const x0 = Math.max(a.min[0], b.min[0]);
  const x1 = Math.min(a.max[0], b.max[0]);
  const y0 = Math.max(a.min[1], b.min[1]);
  const y1 = Math.min(a.max[1], b.max[1]);
  const z0 = Math.max(a.min[2], b.min[2]);
  const z1 = Math.min(a.max[2], b.max[2]);

  const out: Box[] = [];
  if (a.min[0] < x0) out.push({ min: [a.min[0], a.min[1], a.min[2]], max: [x0 - 1, a.max[1], a.max[2]] });
  if (a.max[0] > x1) out.push({ min: [x1 + 1, a.min[1], a.min[2]], max: [a.max[0], a.max[1], a.max[2]] });
  if (a.min[1] < y0) out.push({ min: [x0, a.min[1], a.min[2]], max: [x1, y0 - 1, a.max[2]] });
  if (a.max[1] > y1) out.push({ min: [x0, y1 + 1, a.min[2]], max: [x1, a.max[1], a.max[2]] });
  if (a.min[2] < z0) out.push({ min: [x0, y0, a.min[2]], max: [x1, y1, z0 - 1] });
  if (a.max[2] > z1) out.push({ min: [x0, y0, z1 + 1], max: [x1, y1, a.max[2]] });
  return out;
}

export function bboxOf(cells: readonly Vec3[]): [Vec3, Vec3] {
  const min: [number, number, number] = [Infinity, Infinity, Infinity];
  const max: [number, number, number] = [-Infinity, -Infinity, -Infinity];
  for (const p of cells) {
    for (let i = 0; i < 3; i++) {
      if (p[i]! < min[i]!) min[i] = p[i]!;
      if (p[i]! > max[i]!) max[i] = p[i]!;
    }
  }
  return [min, max];
}

export function isOpen(state: BlockSpec | undefined): boolean {
  if (!state) return false;
  return state.id === 'minecraft:air' || state.fluid !== undefined;
}

export function cardinalOf(dx: number, dz: number): CardinalDir {
  if (Math.abs(dx) >= Math.abs(dz)) return dx >= 0 ? 'east' : 'west';
  return dz >= 0 ? 'south' : 'north';
}

/** 8-way compass for HUD directions (vertical dominance yields up/down). */
export function directionOf(delta: [number, number, number]): Direction {
  const [dx, dy, dz] = delta;
  if (Math.abs(dy) > Math.max(Math.abs(dx), Math.abs(dz))) return dy >= 0 ? 'up' : 'down';
  const ns = dz < 0 ? 'north' : 'south';
  const ew = dx < 0 ? 'west' : 'east';
  if (Math.abs(dx) < 0.5) return ns;
  if (Math.abs(dz) < 0.5) return ew;
  return `${ns}-${ew}` as Direction;
}

export function dayPhase(dayTime: number): 'day' | 'night' {
  const t = ((dayTime % 24000) + 24000) % 24000;
  return t >= 13000 && t < 23000 ? 'night' : 'day';
}

export function timeOfDay(dayTime: number): string {
  const t = ((dayTime % 24000) + 24000) % 24000;
  const totalMinutes = Math.floor((t / 1000 + 6) * 60) % 1440;
  const hh = Math.floor(totalMinutes / 60).toString().padStart(2, '0');
  const mm = (totalMinutes % 60).toString().padStart(2, '0');
  return `${dayPhase(dayTime)} ${hh}:${mm}`;
}

export function heldLabel(stack: { item: string; count: number; meta?: { damage?: number; maxDamage?: number } } | null): string | null {
  if (!stack) return null;
  const m = stack.meta;
  if (m?.maxDamage !== undefined) {
    return `${stack.item}(${m.maxDamage - (m.damage ?? 0)}/${m.maxDamage})`;
  }
  return stack.item;
}

export function clampText(text: string, maxChars: number): { text: string; truncated: boolean } {
  if (text.length <= maxChars) return { text, truncated: false };
  return { text: text.slice(0, Math.max(0, maxChars - 1)) + '…', truncated: true };
}
