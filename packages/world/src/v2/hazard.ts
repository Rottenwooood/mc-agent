// The single hazard/fluid authority (spec §5.1-3). Tags come from the server's official
// table; no other module may keep its own hazard list. Flow reads only server fluid.amount.

import type { BlockSpec, Direction, TagTable, Vec3 } from '@mc-agent/schema';
import { normalizeId } from '@mc-agent/schema';
import type { ExposedCell } from './types.js';
import { add } from './util.js';

const HAZARD_TAGS = ['minecraft:fire', 'minecraft:campfires'] as const;
const WITHER_IMMUNE_TAG = 'minecraft:wither_immune';

/** Explicit damage blocks that are not covered by a damage tag. */
const EXPLICIT_HAZARDS = new Set([
  'minecraft:lava',
  'minecraft:flowing_lava',
  'minecraft:magma_block',
  'minecraft:cactus',
  'minecraft:powder_snow',
  'minecraft:sweet_berry_bush',
]);

const EXPLICIT_LAVA = new Set(['minecraft:lava', 'minecraft:flowing_lava']);
const EXPLICIT_WATER = new Set(['minecraft:water', 'minecraft:flowing_water']);

const HORIZONTAL: ReadonlyArray<{ dir: Direction; delta: Vec3 }> = [
  { dir: 'north', delta: [0, 0, -1] },
  { dir: 'south', delta: [0, 0, 1] },
  { dir: 'east', delta: [1, 0, 0] },
  { dir: 'west', delta: [-1, 0, 0] },
];

export interface HazardCellSource {
  get(pos: Vec3): ExposedCell | undefined;
}

export class HazardRegistry {
  private tags: TagTable | undefined;
  private tagSets = new Map<string, Set<string>>();
  private witherImmune = new Set<string>();

  constructor(tags?: TagTable) {
    if (tags) this.setTags(tags);
  }

  setTags(tags: TagTable): void {
    this.tags = tags;
    this.tagSets = new Map();
    for (const [tag, ids] of Object.entries(tags.blocks)) {
      this.tagSets.set(tag, new Set(ids.map((id) => normalizeId(id))));
    }
    this.witherImmune = this.tagSets.get(WITHER_IMMUNE_TAG) ?? new Set();
  }

  isFluid(spec: BlockSpec): boolean {
    return spec.fluid !== undefined;
  }

  isWater(spec: BlockSpec): boolean {
    if (spec.fluid?.kind !== undefined) return spec.fluid.kind === 'water';
    return EXPLICIT_WATER.has(normalizeId(spec.id));
  }

  isLava(spec: BlockSpec): boolean {
    if (spec.fluid?.kind !== undefined) return spec.fluid.kind === 'lava';
    return EXPLICIT_LAVA.has(normalizeId(spec.id));
  }

  isFire(spec: BlockSpec): boolean {
    const id = normalizeId(spec.id);
    if (id === 'minecraft:fire' || id === 'minecraft:soul_fire' || id.endsWith('campfire')) return true;
    if (!this.tags) return false;
    return this.tagSets.get('minecraft:fire')?.has(id) === true
      || this.tagSets.get('minecraft:campfires')?.has(id) === true;
  }

  /** HazardRegistry is the single matcher behind hazard_adjacent's kindFilter. */
  matchesKind(spec: BlockSpec, kind: 'any' | 'lava' | 'fire' | 'fluid' = 'any'): boolean {
    if (kind === 'fluid') return this.isFluid(spec);
    if (kind === 'lava') return this.isLava(spec);
    if (kind === 'fire') return this.isFire(spec);
    return this.isHazard(spec);
  }

  isHazard(spec: BlockSpec): boolean {
    if (spec.fluid?.kind === 'lava') return true;
    const id = normalizeId(spec.id);
    if (EXPLICIT_HAZARDS.has(id)) return true;
    if (!this.tags) return false;
    if (this.witherImmune.has(id)) return false;
    for (const tag of HAZARD_TAGS) {
      if (this.tagSets.get(tag)?.has(id)) return true;
    }
    return false;
  }

  /**
   * Direction of the steepest known fluid.amount drop (falling wins). Air neighbours are
   * not represented in the surface shell, so an unknown neighbour never fabricates a flow.
   */
  fluidFlowDir(shell: HazardCellSource, pos: Vec3): Direction | undefined {
    const here = shell.get(pos)?.spec.fluid;
    if (!here) return undefined;
    if (here.falling) return 'down';
    let best: Direction | undefined;
    let bestAmount = here.amount;
    for (const { dir, delta } of HORIZONTAL) {
      const other = shell.get(add(pos, delta))?.spec.fluid;
      if (other && other.amount < bestAmount) {
        best = dir;
        bestAmount = other.amount;
      }
    }
    return best;
  }
}
