// Self + entity facts and the target grammar (spec §3.6).

import type { BlockSpec, CardinalDir, Direction, ItemStackData, Vec3 } from './core.js';

export interface SelfState {
  /** Feet position, precise floats. */
  pos: Vec3;
  /** Integer cell [floor(x), floor(y), floor(z)]. */
  feetCell: Vec3;
  /** 1.62 standing, 1.27 sneaking. */
  eyeHeight: number;
  vel: Vec3;
  yaw: number;
  pitch: number;
  /** Derived from yaw in four quadrants; matches basis(). */
  facing: CardinalDir;
  dimension: string;
  biome: string;
  /** Server day time in ticks (0..23999); time_of_day and the HUD derive from it. */
  dayTime: number;
  weather: 'clear' | 'rain' | 'thunder';
  hp: number;
  maxHp: number;
  food: number;
  /** Vanilla 0..300. */
  airTicks: number;
  /** Vanilla 300. */
  maxAirTicks: number;
  /** 0..100 integer = floor(airTicks / maxAirTicks * 100); the only air scale guards and the HUD read. */
  airPct: number;
  /** 0..15, LightLayer.BLOCK at feetCell: whether to place torches / avoid mob spawning. */
  blockLight: number;
  /** 0..15, LightLayer.SKY at feetCell: whether the cell is open to the sky (does not darken at night). */
  skyLight: number;
  /** 0..15, getMaxLocalRawBrightness(feetCell): already darkened by skyDarken. */
  light: number;
  onGround: boolean;
  fallDistance?: number;
  inLava: boolean;
  inWater: boolean;
  /** Authoritative server pose; risk policies read it, not the client input. */
  sneaking: boolean;
  sleeping?: boolean;
  selectedSlot?: number;
  /** Authoritative server game mode; consumption/planting semantics read it. */
  gameMode: 'survival' | 'creative' | 'adventure' | 'spectator';
  /** 0..1. */
  attackCooldown: number;
  windowId: number;
  windowType: string;
  mainHand: ItemStackData | null;
  offHand: ItemStackData | null;
  effects: Array<{ id: string; amplifier: number; durationTicks: number }>;
  vehicle?: { entityId: number; type: string } | null;
  collision?: { pos: Vec3; block: string };
}

export interface EntityFact {
  id: number;
  type: string;
  /** Feet centre. */
  pos: Vec3;
  vel: Vec3;
  yaw: number;
  pitch: number;
  bbWidth?: number;
  bbHeight?: number;
  aimPos?: Vec3;
  partEntityId?: number;
  hp?: number;
  maxHp?: number;
  hostile: boolean;
  projectile: boolean;
  onGround: boolean;
  swell?: number;
  usingItem?: boolean;
  angry?: boolean;
  sleeping?: boolean;
  ridingEntityId?: number;
  itemDrop?: { item: string; count: number };
  extra?: { baby?: boolean; sheared?: boolean; profession?: string };
}

export type TagSelector =
  | { kind: 'block'; id: string }
  | { kind: 'tag'; tag: string }
  | { kind: 'any_of'; ids: string[] };

/** Every target carries a discriminator `kind`; `relative.from` defaults to 'self'. */
export type Target =
  | { kind: 'self' }
  /** Float input allowed; the resolver floors to a cell and reports resolvedPos. */
  | { kind: 'cell'; pos: Vec3 }
  | { kind: 'object'; handle: string }
  | { kind: 'relative'; from?: string; dir: Direction; steps?: number }
  | { kind: 'block'; match: TagSelector; radius?: number }
  | { kind: 'entity'; id?: number; type?: string; radius?: number };

export type InspectTarget = Target | { kind: 'open_window' };

/** A target resolved to an integer cell, as handed to L1 primitives. */
export interface ResolvedTarget {
  target: Target;
  pos: Vec3;
  block?: BlockSpec;
}
