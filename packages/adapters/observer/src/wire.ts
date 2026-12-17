// Wire shapes of the read-only observer mod (spec §2.2 and §3.6).
// These snake_case shapes exist only inside this adapter; every other layer sees @mc-agent/schema.

export interface WireCoverage {
  loaded: boolean;
  truncated: boolean;
  /** [min, max] corners as number triples. */
  boxes?: [number[], number[]];
}

export interface WireFluid {
  kind?: 'water' | 'lava' | 'other';
  amount: number;
  falling: boolean;
  source: boolean;
}

export interface WireBlockSpec {
  id: string;
  props?: Record<string, string>;
  fluid?: WireFluid;
  /** Authoritative collision presence sampled by the server observer. */
  solid?: boolean;
  has_block_entity?: boolean;
  has_menu?: boolean;
  is_mature?: boolean;
  max_age?: number;
}

export interface WireItem {
  item: string;
  count: number;
  damage?: number;
  max_damage?: number;
  max_stack?: number;
  enchants?: Record<string, number>;
  custom_name?: string;
  potion?: string;
  edible?: boolean;
  nutrition?: number;
  saturation_modifier?: number;
  use_anim?: string;
  use_duration?: number;
  equip_slot?: string;
  is_bucket?: boolean;
  attack_damage?: number;
  attack_speed?: number;
  /** Present on snapshot inventory entries. */
  inv_slot?: number;
}

export interface WireSelf {
  pos: number[];
  feet_cell: number[];
  eye_height: number;
  vel: number[];
  yaw: number;
  pitch: number;
  facing: 'north' | 'south' | 'east' | 'west';
  dimension: string;
  biome: string;
  day_time: number;
  weather: 'clear' | 'rain' | 'thunder';
  hp: number;
  max_hp: number;
  food: number;
  air: number;
  max_air: number;
  air_pct: number;
  block_light: number;
  sky_light: number;
  light: number;
  on_ground: boolean;
  fall_distance?: number;
  in_lava: boolean;
  in_water: boolean;
  sneaking: boolean;
  sleeping?: boolean;
  selected_slot?: number;
  game_mode: 'survival' | 'creative' | 'adventure' | 'spectator';
  attack_cooldown: number;
  window_id: number;
  window_type: string;
  main_hand: WireItem | null;
  off_hand: WireItem | null;
  effects: Array<{ id: string; amplifier: number; duration_ticks: number }>;
  vehicle?: { entity_id: number; type: string } | null;
  collision?: { pos: number[]; block: string };
}

export interface WireEntity {
  swell?: number;
  using_item?: boolean;
  angry?: boolean;
  sleeping?: boolean;
  riding_entity_id?: number;
  id: number;
  type: string;
  pos: number[];
  vel: number[];
  yaw: number;
  pitch: number;
  bb_width?: number;
  bb_height?: number;
  aim_pos?: number[];
  part_entity_id?: number;
  hp?: number;
  max_hp?: number;
  hostile: boolean;
  projectile: boolean;
  on_ground: boolean;
  item_drop?: { item: string; count: number };
  extra?: { baby?: boolean; sheared?: boolean; profession?: string };
}

export interface WireWindowSlot {
  menu_slot: number;
  section: string;
  slot_role?: string;
  active?: boolean;
  inv_index?: number;
  x?: number;
  y?: number;
  may_pickup?: boolean;
  max_stack_size?: number;
  may_place_carried?: boolean;
  stack: WireItem | null;
}

export interface WireWindow {
  window_id: number;
  type: string;
  title?: string;
  carried: WireItem | null;
  slots: WireWindowSlot[];
  data_slots?: number[];
  furnace?: {
    lit_time: number;
    lit_duration: number;
    cooking_progress: number;
    cooking_total_time: number;
  };
  brewing?: { brew_time: number; fuel: number };
  stonecutter?: { selected_index: number; recipes: Array<{ index: number; result: WireItem | null }> };
  enchant?: { options: Array<{ cost: number; clue_enchant?: string; clue_level?: number }> };
  merchant?: {
    offers: Array<{
      index: number;
      cost_a: WireItem;
      cost_b?: WireItem;
      result: WireItem;
      uses: number;
      max_uses: number;
    }>;
  };
}

export interface WireSnapshot {
  ok: boolean;
  snapshot_seq: number;
  server_tick: number;
  dimension: string;
  /** Latest global event seq at snapshot time; frames at or below it are already reflected. */
  revision: number;
  coverage: WireCoverage;
  self?: WireSelf;
  blocks?: Array<{ pos: number[]; spec: WireBlockSpec; exposed?: boolean }>;
  air_spans?: import('@mc-agent/schema').AirSpan[];
  entities?: WireEntity[];
  inventory?: WireItem[];
  window?: WireWindow;
}

export interface WireEvent {
  seq: number;
  tick: number;
  dimension: string;
  type: string;
  pos?: number[];
  before?: WireBlockSpec;
  after?: WireBlockSpec;
  actor?: string;
}

export interface WireEvents {
  ok: boolean;
  epoch: number;
  cursor: { epoch: number; seq: number };
  has_more: boolean;
  reset_required: boolean;
  events: WireEvent[];
}

export interface WireTags {
  ok: boolean;
  server_tick: number;
  blocks?: Record<string, string[]>;
  entities?: Record<string, string[]>;
  items?: Record<string, string[]>;
}

export interface WireRaycast {
  ok: boolean;
  server_tick: number;
  block?: { pos: number[]; face: string; block: WireBlockSpec; dist: number };
  entity?: { id: number; type: string; pos: number[]; dist: number };
  clear_to_target?: boolean;
}

export interface WireRecipe {
  id?: string;
  kind: string;
  recipe_type?: string;
  result: { item: string; count: number };
  requires_table: boolean;
  width?: number;
  height?: number;
  ingredients: Array<{ slot?: number; items: string[]; count: number }>;
  cooking_ticks?: number;
}

export interface WireRecipes {
  ok: boolean;
  server_tick: number;
  recipes: WireRecipe[];
  fuel_ticks: Record<string, number>;
}

export interface WireToolEval {
  ok: boolean;
  cursor: { epoch: number; seq: number };
  dimension: string;
  server_tick: number;
  inventory: WireItem[];
  targets: Array<{
    pos: number[];
    spec: WireBlockSpec;
    requires_correct_tool_for_drops: boolean;
    tools: Array<{
      /** Absent on the wire for the explicit empty-hand candidate (Gson drops null fields). */
      inv_slot?: number | null;
      correct_for_drops: boolean;
      base_destroy_speed: number;
    }>;
  }>;
  caveat: 'base_destroy_speed_only';
}

export interface WireHealth {
  ok: boolean;
  server_tick: number;
  mc: string;
  mod_version: string;
  event_epoch: number;
  event_seq: number;
  world_name?: string;
  world_fingerprint?: string;
  world_game_time?: number;
}

/** SSE frame payloads, keyed by event name (spec §3.6 StreamFrame). */
export type WireFrameData =
  | { seq: number; tick: number; dimension: string; sound_id: string; category: string; pos: number[]; dist: number; rel_dir?: { yaw: number; pitch: number }; volume: number }
  | { seq: number; tick: number; dimension: string; component: unknown; overlay: boolean }
  | { tick: number; dimension: string; self: WireSelf }
  | { seq: number; tick: number; dimension: string; pos: number[]; before: WireBlockSpec; after: WireBlockSpec; actor: string; topology_changed?: boolean }
  | { seq: number; tick: number; slot_diffs: Array<{ inv_slot: number; before: WireItem | null; after: WireItem | null }> }
  | { seq: number; tick: number; window: WireWindow }
  | { seq: number; tick: number; dimension: string; spawned: WireEntity[]; updated: WireEntity[]; removed: number[]; died?: number[] }
  | { epoch: number; seq: number; reason: string };
export interface WirePlaceEval {
  dimension: string;
  server_tick: number;
  item: string;
  issue?: import('@mc-agent/schema').PlacementEvaluation['issue'];
  plans: Array<{
    ref_pos: import('@mc-agent/schema').Vec3;
    face: import('@mc-agent/schema').Face;
    hit_uv: [number, number];
    look_dir: import('@mc-agent/schema').Face;
    sneak: boolean;
    stand_at?: import('@mc-agent/schema').Vec3;
  }>;
}

export interface WireOverviewMap {
  server_tick: number;
  dimension: string;
  cell_size: number;
  sky_visible: boolean;
  cells: Array<{
    cx: number;
    cz: number;
    surface_y: number | null;
    biome: string;
    terrain: 'land' | 'forest' | 'water' | 'lava' | 'cliff' | 'unknown';
  }>;
}
