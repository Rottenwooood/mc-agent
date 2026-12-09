// The single hazard/fluid authority (spec §5.1-3). Tags come from the server's official
// table; no other module may keep its own hazard list. Flow reads only server fluid.amount.

import type { BlockSpec, Direction, TagTable, Vec3 } from '@mc-agent/schema';
import { normalizeId } from '@mc-agent/schema';
import type { ExposedCell } from './types.js';
import { add } from './util.js';

const HAZARD_TAGS = ['minecraft:fire', 'minecraft:campfires'] as const;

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

  constructor(tags?: TagTable) {
    if (tags) this.setTags(tags);
  }

  setTags(tags: TagTable): void {
    this.tags = tags;
    this.tagSets = new Map();
    for (const [tag, ids] of Object.entries(tags.blocks)) {
      this.tagSets.set(tag, new Set(ids.map((id) => normalizeId(id))));
    }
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

  /** Three-valued fire check: respects campfire `lit` state and returns `undefined` when tags are unloaded. */
  isFireTri(spec: BlockSpec): boolean | undefined {
    const id = normalizeId(spec.id);
    if (id === 'minecraft:fire' || id === 'minecraft:soul_fire') return true;
    const campfireLit = spec.props?.lit;
    if (this.tags) {
      if (this.tagSets.get('minecraft:fire')?.has(id) === true) return true;
      if (this.tagSets.get('minecraft:campfires')?.has(id) === true) {
        return campfireLit === 'false' ? false : true;
      }
      return false;
    }
    return undefined;
  }

  isFire(spec: BlockSpec): boolean {
    return this.isFireTri(spec) === true;
  }

  /** Three-valued hazard check: never collapses unloaded tags to `false`, and honors active block props (`lit`). */
  isHazardTri(spec: BlockSpec): boolean | undefined {
    if (spec.fluid?.kind === 'lava') return true;
    if (spec.fluid?.kind === 'water') return false;
    const id = normalizeId(spec.id);
    if (EXPLICIT_HAZARDS.has(id)) return true;
    const fire = this.isFireTri(spec);
    if (fire === true) return true;
    if (!this.tags) return undefined;
    for (const tag of HAZARD_TAGS) {
      if (tag === 'minecraft:campfires') {
        if (this.tagSets.get(tag)?.has(id)) return spec.props?.lit !== 'false';
      } else if (this.tagSets.get(tag)?.has(id)) {
        return true;
      }
    }
    return false;
  }

  /** HazardRegistry is the single matcher behind hazard_adjacent's kindFilter (tri-valued). */
  matchesKindTri(spec: BlockSpec, kind: 'any' | 'lava' | 'fire' | 'fluid' = 'any'): boolean | undefined {
    if (kind === 'fluid') return this.isFluid(spec);
    if (kind === 'lava') return this.isLava(spec);
    if (kind === 'fire') return this.isFireTri(spec);
    return this.isHazardTri(spec);
  }

  matchesKind(spec: BlockSpec, kind: 'any' | 'lava' | 'fire' | 'fluid' = 'any'): boolean {
    return this.matchesKindTri(spec, kind) === true;
  }

  isHazard(spec: BlockSpec): boolean {
    return this.isHazardTri(spec) === true;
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
