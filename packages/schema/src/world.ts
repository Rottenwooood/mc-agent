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
  entities?: EntityFact[];
  inventory?: InvItemStack[];
  window?: WindowState;
  coverage: Coverage;
}

export interface RaycastResult {
  block?: { pos: Vec3; face: Face; block: BlockSpec; dist: number };
  entity?: { id: number; type: string; pos: Vec3; dist: number };
  /** Only present when targetPos was supplied. */
  clearToTarget?: boolean;
}

export type RecipeKind = 'crafting_shaped' | 'crafting_shapeless' | 'smelting' | 'blasting' | 'smoking';

export interface RecipeEntry {
  kind: RecipeKind;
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

export type StreamFrame =
  | { kind: 'self_tick'; tick: number; dimension: string; self: SelfState }
  | { kind: 'block_changed'; seq: number; tick: number; dimension: string; pos: Vec3; before: BlockSpec; after: BlockSpec; actor: string }
  | { kind: 'inventory_changed'; seq: number; tick: number; slotDiffs: Array<{ invSlot: number; before: ItemStackData | null; after: ItemStackData | null }> }
  | { kind: 'window_changed'; seq: number; tick: number; window: WindowState }
  | { kind: 'entity_delta'; seq: number; tick: number; dimension: string; spawned: EntityFact[]; updated: EntityFact[]; removed: number[] }
  | { kind: 'stream_reset'; epoch: number; seq: number; reason: string };

export interface SnapshotRequest {
  /** Defaults to the player's current dimension. */
  dimension?: string;
  scope: { kind: 'box'; min: Vec3; max: Vec3 } | { kind: 'egocentric'; radius: number; height?: number };
  want: Array<'self' | 'blocks' | 'entities' | 'inventory' | 'window'>;
  exposedOnly?: boolean;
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
}

export interface WorldPort {
  health(): Promise<HealthResponse>;
  tags(): Promise<MaybeFact<TagTable>>;
  snapshot(req: SnapshotRequest): Promise<MaybeFact<WorldSnapshot>>;
  events(cursor?: EventCursor, max?: number): Promise<EventPage>;
  /** 20Hz self_tick plus immediate change frames; the implementation reconnects by (epoch, seq). */
  stream(cursor?: EventCursor, signal?: AbortSignal): AsyncIterable<StreamFrame>;
  raycast(opts?: { targetPos?: Vec3; face?: Face; maxDistance?: number }): Promise<MaybeFact<RaycastResult>>;
  recipes(item: string, opts?: RecipeQuery): Promise<MaybeFact<RecipesResponse>>;
}
