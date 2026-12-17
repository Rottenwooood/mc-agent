// Observation port and wire frames (spec §2.2, §3.6). L1/L2 go through WorldPort, never HTTP.
// Wire payloads are snake_case; WorldPort returns camelCase. The conversion lives in adapters/observer.

import type { BlockSpec, Coverage, Face, InvItemStack, ItemStackData, MaybeFact, Vec3 } from './core.js';
import type { EntityFact, SelfState } from './self.js';
import type { WindowState } from './window.js';

export interface EventCursor {
  epoch: number;
  seq: number;
}

export interface WorldEvent {
  seq: number;
  tick: number;
  dimension: string;
  type: string;
  pos?: Vec3;
  before?: BlockSpec;
  after?: BlockSpec;
  actor?: string;
}

export interface EventPage {
  cursor: EventCursor;
  hasMore: boolean;
  resetRequired?: boolean;
  events: WorldEvent[];
}

export interface TagTable {
  blocks: Record<string, string[]>;
  entities: Record<string, string[]>;
  items: Record<string, string[]>;
}

export interface WorldSnapshot {
  serverTick: number;
  dimension: string;
  self?: SelfState;
  blocks?: Array<{ pos: Vec3; spec: BlockSpec; exposed?: boolean; solid?: boolean }>;
  airSpans?: AirSpan[];
  entities?: EntityFact[];
  inventory?: InvItemStack[];
  window?: WindowState;
  coverage: Coverage;
}

export type AirSpan = readonly [x: number, z: number, minY: number, maxY: number];

export interface RaycastResult {
  block?: { pos: Vec3; face: Face; block: BlockSpec; dist: number };
  entity?: { id: number; type: string; pos: Vec3; dist: number };
  /** Only present when targetPos was supplied. */
  clearToTarget?: boolean;
}

export interface RaycastRequest {
  targetPos?: Vec3;
  face?: Face;
  maxDistance?: number;
  /** Live projection only: the expected eye and dimension guard against a moved origin. */
  projection?: { eye: Vec3; dimension: string; direction: Vec3 };
}

export type RecipeKind = 'crafting_shaped' | 'crafting_shapeless' | 'smelting' | 'blasting' | 'smoking' | (string & {});

export interface RecipeEntry {
  /** Authoritative RecipeManager registration id; server recipes are sorted by this id. */
  id?: string;
  kind: RecipeKind;
  /** Authoritative RecipeType registry key (e.g. "minecraft:stonecutting", "create:milling"). */
  recipeType?: string;
  result: { item: string; count: number };
  requiresTable: boolean;
  width?: number;
  height?: number;
  /** Per-slot alternatives; tags are already expanded. slot = row * width + col, 0..width*height-1. */
  ingredients: Array<{ slot?: number; items: string[]; count: number }>;
  cookingTicks?: number;
}

export interface RecipesResponse {
  recipes: RecipeEntry[];
  fuelTicks: Record<string, number>;
}

export interface RecipeQuery {
  includeSmelting?: boolean;
  /** Match cooking recipes by input item instead of result; public obs.recipes keeps result semantics. */
  byIngredient?: boolean;
}

/** Batch tool evaluation against observed targets and real player inventory (no block_id bypass). */
export interface ToolCapabilityRequest {
  dimension: string;
  targets: Array<{ pos: Vec3; expected: BlockSpec }>;
}

export interface ToolCapabilityCandidate {
  /** 0..40 for real non-empty player inventory slot; null for explicit empty hand. */
  invSlot: number | null;
  correctForDrops: boolean;
  baseDestroySpeed: number;
}

export interface ToolCapabilityTargetResult {
  pos: Vec3;
  spec: BlockSpec;
  requiresCorrectToolForDrops: boolean;
  tools: ToolCapabilityCandidate[];
}

export interface ToolCapabilityFact {
  cursor: EventCursor;
  dimension: string;
  serverTick: number;
  inventory: InvItemStack[];
  targets: ToolCapabilityTargetResult[];
  caveat: 'base_destroy_speed_only';
}

export interface PlacementRequest {
  dimension: string;
  pos: Vec3;
  expected: BlockSpec;
  /** Fingerprint of the currently observed cell, not a requested replacement state. */
  current: BlockSpec;
  clearTarget: boolean;
  allowMove: boolean;
  sneak: boolean;
}

export interface PlacementPlan {
  refPos: Vec3;
  face: Face;
  hitUv: [number, number];
  lookDir: Face;
  sneak: boolean;
  /** Absent for a click from the evaluated live player position. */
  standAt?: Vec3;
}

export interface PlacementEvaluation {
  dimension: string;
  item: string;
  plans: PlacementPlan[];
  issue?: 'no_reference' | 'no_placement';
}

export interface SoundEvent {
  kind: 'sound_event';
  seq: number;
  tick: number;
  dimension: string;
  soundId: string;
  category: string;
  pos: Vec3;
  dist: number;
  relDir?: { yaw: number; pitch: number };
  volume: number;
}

export interface SystemMessage {
  kind: 'system_message';
  seq: number;
  tick: number;
  dimension: string;
  component: unknown;
  overlay: boolean;
}

export type StreamFrame =
  | SoundEvent
  | SystemMessage
  | { kind: 'self_tick'; tick: number; dimension: string; self: SelfState }
  | { kind: 'block_changed'; seq: number; tick: number; dimension: string; pos: Vec3; before: BlockSpec; after: BlockSpec; actor: string; topologyChanged?: boolean }
  | { kind: 'inventory_changed'; seq: number; tick: number; slotDiffs: Array<{ invSlot: number; before: ItemStackData | null; after: ItemStackData | null }> }
  | { kind: 'window_changed'; seq: number; tick: number; window: WindowState }
  | { kind: 'entity_delta'; seq: number; tick: number; dimension: string; spawned: EntityFact[]; updated: EntityFact[]; removed: number[]; died?: number[] }
  | { kind: 'stream_reset'; epoch: number; seq: number; reason: string };

export interface SnapshotRequest {
  /** Defaults to the player's current dimension. */
  dimension?: string;
  scope: { kind: 'box'; min: Vec3; max: Vec3 } | { kind: 'egocentric'; radius: number; height?: number };
  want: Array<'self' | 'blocks' | 'entities' | 'inventory' | 'window'>;
  exposedOnly?: boolean;
  extended?: boolean;
  includeProps?: boolean;
  blockIds?: string[];
  maxItems?: number;
}

export interface HealthResponse {
  ok: boolean;
  serverTick: number;
  mc: string;
  modVersion: string;
  epoch: number;
  seq: number;
  worldName?: string;
  worldFingerprint?: string;
  worldGameTime?: number;
}

export type OverviewTerrain = 'land' | 'forest' | 'water' | 'lava' | 'cliff' | 'unknown';

export interface OverviewMapCell {
  cx: number;
  cz: number;
  surfaceY: number | null;
  biome: string;
  terrain: OverviewTerrain;
}

export interface OverviewMapFact {
  serverTick: number;
  dimension: string;
  cellSize: number;
  skyVisible: boolean;
  cells: OverviewMapCell[];
}

export interface WorldPort {
  health(): Promise<HealthResponse>;
  tags(): Promise<MaybeFact<TagTable>>;
  snapshot(req: SnapshotRequest): Promise<MaybeFact<WorldSnapshot>>;
  events(cursor?: EventCursor, max?: number): Promise<EventPage>;
  /** 20Hz self_tick plus immediate change frames; the implementation reconnects by (epoch, seq). */
  stream(cursor?: EventCursor, signal?: AbortSignal): AsyncIterable<StreamFrame>;
  raycast(opts?: RaycastRequest): Promise<MaybeFact<RaycastResult>>;
  recipes(item: string, opts?: RecipeQuery): Promise<MaybeFact<RecipesResponse>>;
  /** Read-only capability oracle on observed targets and real inventory slots; returns Unknown if unconfirmable. */
  toolEval(req: ToolCapabilityRequest): Promise<MaybeFact<ToolCapabilityFact>>;
  /** Read-only vanilla placement evaluation tied to an observed target state. */
  placeEval(req: PlacementRequest): Promise<MaybeFact<PlacementEvaluation>>;
  /** Read-only coarse surface overview of currently loaded chunks (never generates chunks or leaks underground sky). */
  overviewMap?(req: { radius?: number; cellSize?: number }): Promise<MaybeFact<OverviewMapFact>>;
}
