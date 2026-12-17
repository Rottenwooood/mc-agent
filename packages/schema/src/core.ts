// Frozen base value types (spec §3.1). Zero third-party dependencies.

export type Vec3 = readonly [number, number, number];
export type Face = 'up' | 'down' | 'north' | 'south' | 'east' | 'west';
export type Hand = 'main' | 'off';

export type Direction =
  | 'north' | 'south' | 'east' | 'west' | 'up' | 'down'
  | 'north-east' | 'north-west' | 'south-east' | 'south-west';

/** The only four directions basis() accepts (spec §3.6 freeze 1). */
export const CARDINAL_DIRS = Object.freeze(['north', 'south', 'east', 'west'] as const);
export type CardinalDir = (typeof CARDINAL_DIRS)[number];

export interface Box {
  min: Vec3;
  max: Vec3;
}

export type FluidKind = 'water' | 'lava' | 'other';

export interface FluidSpec {
  kind?: FluidKind;
  amount: number;
  falling: boolean;
  source: boolean;
}

export interface BlockSpec {
  /** Fully qualified id, e.g. "minecraft:oak_stairs". */
  id: string;
  /** State properties, e.g. { facing: "north", type: "bottom" }; values are always strings. */
  props?: Record<string, string>;
  /** Fluid cells only (waterlogged blocks included). Flow direction reads this, never props.level. */
  fluid?: FluidSpec;
  /** True when the server BlockState owns a BlockEntity (chests, furnaces, modded machines, etc.). */
  hasBlockEntity?: boolean;
  /** True when the server BlockState exposes a MenuProvider without a BlockEntity (e.g. crafting table, anvil). */
  hasMenu?: boolean;
  /** Universal crop/growth maturity reported from server CropBlock.isMaxAge or IntegerProperty("age"). */
  isMature?: boolean;
  /** Maximum value of the crop/growth age property, when present. */
  maxAge?: number;
}

export interface ItemMeta {
  damage?: number;
  maxDamage?: number;
  maxStack?: number;
  enchants?: Record<string, number>;
  customName?: string;
  potion?: string;
  edible?: boolean;
  nutrition?: number;
  saturationModifier?: number;
  useAnim?: string;
  useDuration?: number;
  equipSlot?: 'head' | 'chest' | 'legs' | 'feet' | 'offhand' | (string & {});
  isBucket?: boolean;
  attackDamage?: number;
  attackSpeed?: number;
}

/** Slot-independent item data: window slots, cursor, recipes, events. */
export interface ItemStackData {
  item: string;
  count: number;
  meta?: ItemMeta;
}

/** Player inventory index, 0..40: 0..8 hotbar, 9..35 main, 36..39 armor (feet→head), 40 offhand. */
export interface InvItemStack extends ItemStackData {
  invSlot: number;
}

export type Source = 'authoritative' | 'observed' | 'memory';

/** Kleene three-valued logic: undefined = unknown, never coerced to false. */
export type Tri = true | false | undefined;

export interface Coverage {
  loaded: boolean;
  truncated: boolean;
  box?: Box;
}

export interface Fact<T> {
  value: T;
  source: Source;
  observedTick: number;
  coverage: Coverage;
}

export interface Unknown {
  readonly unknown: true;
  readonly reason: string;
}

export type MaybeFact<T> = Fact<T> | Unknown;

/** Unified output element of object_cells / area_cells / grid2d_expand / grid3d_expand. */
export interface Cell {
  pos: Vec3;
  spec?: BlockSpec;
  /** Construction order; the default sort key. */
  index: number;
}
