// The ONLY wire→model conversion in the system (spec §3.6 B1): snake_case in,
// @mc-agent/schema camelCase out. No other package may read the wire shapes.

import type {
  BlockSpec,
  Coverage,
  EntityFact,
  EventCursor,
  EventPage,
  Face,
  InvItemStack,
  ItemMeta,
  ItemStackData,
  OverviewMapFact,
  PlacementEvaluation,
  RaycastResult,
  RecipeEntry,
  RecipesResponse,
  SelfState,
  SlotSection,
  StreamFrame,
  TagTable,
  ToolCapabilityFact,
  Vec3,
  WindowSlot,
  WindowState,
  WorldEvent,
  WorldSnapshot,
} from '@mc-agent/schema';
import type {
  WireBlockSpec,
  WireCoverage,
  WireEntity,
  WireEvent,
  WireFrameData,
  WireHealth,
  WireItem,
  WireOverviewMap,
  WirePlaceEval,
  WireRaycast,
  WireRecipe,
  WireSnapshot,
  WireTags,
  WireToolEval,
  WireWindow,
  WireSelf,
  WireWindowSlot,
} from './wire.js';

export function vec3(a: readonly number[] | undefined): Vec3 {
  return [a?.[0] ?? 0, a?.[1] ?? 0, a?.[2] ?? 0];
}

export function coverage(c: WireCoverage): Coverage {
  const out: Coverage = { loaded: c.loaded, truncated: c.truncated };
  if (c.boxes && c.boxes.length === 2 && c.boxes[0] && c.boxes[1]) {
    out.box = { min: vec3(c.boxes[0]), max: vec3(c.boxes[1]) };
  }
  return out;
}

export function blockSpec(s: WireBlockSpec): BlockSpec {
  const out: BlockSpec = { id: s.id };
  if (s.props && Object.keys(s.props).length > 0) out.props = { ...s.props };
  if (s.fluid) {
    out.fluid = {
      ...(s.fluid.kind !== undefined ? { kind: s.fluid.kind } : {}),
      amount: s.fluid.amount,
      falling: s.fluid.falling,
      source: s.fluid.source,
    };
  }
  if (s.has_block_entity) out.hasBlockEntity = true;
  if (s.has_menu) out.hasMenu = true;
  if (s.is_mature !== undefined) out.isMature = s.is_mature;
  if (s.max_age !== undefined) out.maxAge = s.max_age;
  return out;
}

export function itemStack(s: WireItem | null | undefined): ItemStackData | null {
  if (!s) return null;
  const meta: ItemMeta = {};
  if (s.damage !== undefined) meta.damage = s.damage;
  if (s.max_damage !== undefined) meta.maxDamage = s.max_damage;
  if (s.max_stack !== undefined) meta.maxStack = s.max_stack;
  if (s.enchants) meta.enchants = { ...s.enchants };
  if (s.custom_name !== undefined) meta.customName = s.custom_name;
  if (s.potion !== undefined) meta.potion = s.potion;
  if (s.edible !== undefined) meta.edible = s.edible;
  if (s.nutrition !== undefined) meta.nutrition = s.nutrition;
  if (s.saturation_modifier !== undefined) meta.saturationModifier = s.saturation_modifier;
  if (s.use_anim !== undefined) meta.useAnim = s.use_anim;
  if (s.use_duration !== undefined) meta.useDuration = s.use_duration;
  if (s.equip_slot !== undefined) meta.equipSlot = s.equip_slot;
  if (s.is_bucket !== undefined) meta.isBucket = s.is_bucket;
  if (s.attack_damage !== undefined) meta.attackDamage = s.attack_damage;
  if (s.attack_speed !== undefined) meta.attackSpeed = s.attack_speed;
  const out: ItemStackData = { item: s.item, count: s.count };
  if (Object.keys(meta).length > 0) out.meta = meta;
  return out;
}

export function selfState(s: WireSelf): SelfState {
  return {
    pos: vec3(s.pos),
    feetCell: vec3(s.feet_cell),
    eyeHeight: s.eye_height,
    vel: vec3(s.vel),
    yaw: s.yaw,
    pitch: s.pitch,
    facing: s.facing,
    dimension: s.dimension,
    biome: s.biome,
    dayTime: s.day_time,
    weather: s.weather,
    hp: s.hp,
    maxHp: s.max_hp,
    food: s.food,
    airTicks: s.air,
    maxAirTicks: s.max_air,
    airPct: s.air_pct,
    blockLight: s.block_light,
    skyLight: s.sky_light,
    light: s.light,
    onGround: s.on_ground,
    ...(s.fall_distance !== undefined ? { fallDistance: s.fall_distance } : {}),
    inLava: s.in_lava,
    inWater: s.in_water,
    sneaking: s.sneaking,
    ...(s.sleeping !== undefined ? { sleeping: s.sleeping } : {}),
    ...(s.selected_slot !== undefined ? { selectedSlot: s.selected_slot } : {}),
    gameMode: s.game_mode,
    attackCooldown: s.attack_cooldown,
    windowId: s.window_id,
    windowType: s.window_type,
    mainHand: itemStack(s.main_hand),
    offHand: itemStack(s.off_hand),
    effects: s.effects.map((e) => ({ id: e.id, amplifier: e.amplifier, durationTicks: e.duration_ticks })),
    ...(s.vehicle !== undefined ? { vehicle: s.vehicle && { entityId: s.vehicle.entity_id, type: s.vehicle.type } } : {}),
    ...(s.collision ? { collision: { pos: vec3(s.collision.pos), block: s.collision.block } } : {}),
  };
}

export function entityFact(e: WireEntity): EntityFact {
  const out: EntityFact = {
    id: e.id,
    type: e.type,
    pos: vec3(e.pos),
    vel: vec3(e.vel),
    yaw: e.yaw,
    pitch: e.pitch,
    hostile: e.hostile,
    projectile: e.projectile,
    onGround: e.on_ground,
  };
  if (e.hp !== undefined) out.hp = e.hp;
  if (e.max_hp !== undefined) out.maxHp = e.max_hp;
  if (e.bb_width !== undefined) out.bbWidth = e.bb_width;
  if (e.bb_height !== undefined) out.bbHeight = e.bb_height;
  if (e.aim_pos) out.aimPos = vec3(e.aim_pos);
  if (e.part_entity_id !== undefined) out.partEntityId = e.part_entity_id;
  if (e.item_drop) out.itemDrop = { item: e.item_drop.item, count: e.item_drop.count };
  if (e.extra) out.extra = { ...e.extra };
  if (e.swell !== undefined) out.swell = e.swell;
  if (e.using_item !== undefined) out.usingItem = e.using_item;
  if (e.angry !== undefined) out.angry = e.angry;
  if (e.sleeping !== undefined) out.sleeping = e.sleeping;
  if (e.riding_entity_id !== undefined) out.ridingEntityId = e.riding_entity_id;
  return out;
}

export function inventory(items: readonly WireItem[]): InvItemStack[] {
  const out: InvItemStack[] = [];
  for (const item of items) {
    const stack = itemStack(item);
    if (stack && item.inv_slot !== undefined) out.push({ ...stack, invSlot: item.inv_slot });
  }
  return out;
}

function windowSlot(s: WireWindowSlot): WindowSlot {
  const out: WindowSlot = {
    menuSlot: s.menu_slot,
    section: s.section as SlotSection,
    stack: itemStack(s.stack),
  };
  if (s.inv_index !== undefined) out.invIndex = s.inv_index;
  if (s.slot_role !== undefined) out.slotRole = s.slot_role as WindowSlot['slotRole'];
  if (s.active !== undefined) out.active = s.active;
  if (s.x !== undefined) out.x = s.x;
  if (s.y !== undefined) out.y = s.y;
  if (s.may_pickup !== undefined) out.mayPickup = s.may_pickup;
  if (s.max_stack_size !== undefined) out.maxStackSize = s.max_stack_size;
  if (s.may_place_carried !== undefined) out.mayPlaceCarried = s.may_place_carried;
  return out;
}

export function windowState(w: WireWindow): WindowState {
  const out: WindowState = {
    windowId: w.window_id,
    type: w.type,
    carried: itemStack(w.carried),
    slots: w.slots.map(windowSlot),
  };
  if (w.title !== undefined) out.title = w.title;
  if (w.data_slots !== undefined) out.dataSlots = [...w.data_slots];
  if (w.furnace) {
    out.furnace = {
      litTime: w.furnace.lit_time,
      litDuration: w.furnace.lit_duration,
      cookProgress: w.furnace.cooking_progress,
      cookTotal: w.furnace.cooking_total_time,
    };
  }
  if (w.brewing) {
    out.brewing = { brewTime: w.brewing.brew_time, fuel: w.brewing.fuel };
  }
  if (w.stonecutter) {
    out.stonecutter = {
      selectedIndex: w.stonecutter.selected_index,
      recipes: w.stonecutter.recipes.map((r) => ({ index: r.index, result: itemStack(r.result) })),
    };
  }
  if (w.enchant) {
    out.enchant = {
      options: w.enchant.options.map((o) => {
        const option: { cost: number; clueEnchant?: string; clueLevel?: number } = { cost: o.cost };
        if (o.clue_enchant !== undefined) option.clueEnchant = o.clue_enchant;
        if (o.clue_level !== undefined) option.clueLevel = o.clue_level;
        return option;
      }),
    };
  }
  if (w.merchant) {
    const offers: NonNullable<WindowState['merchant']>['offers'] = w.merchant.offers.map((o) => {
      const costA = itemStack(o.cost_a);
      const result = itemStack(o.result);
      if (!costA || !result) throw new Error('malformed merchant offer');
      const offer: NonNullable<WindowState['merchant']>['offers'][number] = {
        index: o.index,
        costA,
        result,
        uses: o.uses,
        maxUses: o.max_uses,
      };
      const costB = itemStack(o.cost_b);
      if (costB) offer.costB = costB;
      return offer;
    });
    out.merchant = { offers };
  }
  return out;
}

export function snapshot(w: WireSnapshot): WorldSnapshot {
  const out: WorldSnapshot = {
    serverTick: w.server_tick,
    dimension: w.dimension,
    coverage: coverage(w.coverage),
  };
  if (w.self) out.self = selfState(w.self);
  if (w.air_spans) out.airSpans = w.air_spans;
  if (w.blocks) {
    out.blocks = w.blocks.map((b) => {
      const cell: { pos: Vec3; spec: BlockSpec; exposed?: boolean; solid?: boolean } = {
        pos: vec3(b.pos),
        spec: blockSpec(b.spec),
      };
      if (b.exposed !== undefined) cell.exposed = b.exposed;
      if (b.spec.solid !== undefined) cell.solid = b.spec.solid;
      return cell;
    });
  }
  if (w.entities) out.entities = w.entities.map(entityFact);
  if (w.inventory) out.inventory = inventory(w.inventory);
  if (w.window) out.window = windowState(w.window);
  return out;
}

export function worldEvent(e: WireEvent): WorldEvent {
  const out: WorldEvent = { seq: e.seq, tick: e.tick, dimension: e.dimension, type: e.type };
  if (e.pos) out.pos = vec3(e.pos);
  if (e.before) out.before = blockSpec(e.before);
  if (e.after) out.after = blockSpec(e.after);
  if (e.actor !== undefined) out.actor = e.actor;
  return out;
}

export function eventPage(w: { cursor: { epoch: number; seq: number }; has_more: boolean; reset_required?: boolean; events: WireEvent[] }): EventPage {
  const out: EventPage = {
    cursor: { epoch: w.cursor.epoch, seq: w.cursor.seq },
    hasMore: w.has_more,
    events: w.events.map(worldEvent),
  };
  if (w.reset_required !== undefined) out.resetRequired = w.reset_required;
  return out;
}

export function tags(w: WireTags): TagTable {
  return { blocks: w.blocks ?? {}, entities: w.entities ?? {}, items: w.items ?? {} };
}

export function health(w: WireHealth) {
  return {
    ok: w.ok,
    serverTick: w.server_tick,
    mc: w.mc,
    modVersion: w.mod_version,
    epoch: w.event_epoch,
    seq: w.event_seq,
    ...(w.world_name !== undefined ? { worldName: w.world_name } : {}),
    ...(w.world_fingerprint !== undefined ? { worldFingerprint: w.world_fingerprint } : {}),
    ...(w.world_game_time !== undefined ? { worldGameTime: w.world_game_time } : {}),
  };
}

export function raycast(w: WireRaycast): RaycastResult {
  const out: RaycastResult = {};
  if (w.block) {
    out.block = {
      pos: vec3(w.block.pos),
      face: w.block.face as Face,
      block: blockSpec(w.block.block),
      dist: w.block.dist,
    };
  }
  if (w.entity) {
    out.entity = { id: w.entity.id, type: w.entity.type, pos: vec3(w.entity.pos), dist: w.entity.dist };
  }
  if (w.clear_to_target !== undefined) out.clearToTarget = w.clear_to_target;
  return out;
}

export function recipe(r: WireRecipe): RecipeEntry {
  const out: RecipeEntry = {
    ...(r.id !== undefined ? { id: r.id } : {}),
    kind: r.kind,
    ...(r.recipe_type !== undefined ? { recipeType: r.recipe_type } : {}),
    result: { item: r.result.item, count: r.result.count },
    requiresTable: r.requires_table,
    ingredients: r.ingredients.map((i) => {
      const ing: { slot?: number; items: string[]; count: number } = { items: [...i.items], count: i.count };
      if (i.slot !== undefined) ing.slot = i.slot;
      return ing;
    }),
  };
  if (r.width !== undefined) out.width = r.width;
  if (r.height !== undefined) out.height = r.height;
  if (r.cooking_ticks !== undefined) out.cookingTicks = r.cooking_ticks;
  return out;
}

export function recipes(w: { recipes: WireRecipe[]; fuel_ticks: Record<string, number> }): RecipesResponse {
  return { recipes: w.recipes.map(recipe), fuelTicks: { ...w.fuel_ticks } };
}

export function toolCapability(w: WireToolEval): ToolCapabilityFact {
  return {
    cursor: { epoch: w.cursor.epoch, seq: w.cursor.seq },
    dimension: w.dimension,
    serverTick: w.server_tick,
    inventory: inventory(w.inventory),
    targets: w.targets.map((t) => ({
      pos: vec3(t.pos),
      spec: blockSpec(t.spec),
      requiresCorrectToolForDrops: t.requires_correct_tool_for_drops,
      tools: t.tools.map((cand) => ({
        // The mod serializes the empty-hand candidate without inv_slot; the schema
        // contracts the hand as `null`, and Stdlib's qualified-tool filter relies on it.
        invSlot: cand.inv_slot ?? null,
        correctForDrops: cand.correct_for_drops,
        baseDestroySpeed: cand.base_destroy_speed,
      })),
    })),
    caveat: w.caveat,
  };
}

/** A wire event name plus its JSON payload, or null for events this build does not know. */
export function streamFrame(event: string, raw: string): StreamFrame | null {
  const data = JSON.parse(raw) as WireFrameData;
  switch (event) {
    case 'sound_event': {
      const d = data as Extract<WireFrameData, { sound_id: string }>;
      return { kind: event, seq: d.seq, tick: d.tick, dimension: d.dimension, soundId: d.sound_id,
        category: d.category, pos: vec3(d.pos), dist: d.dist, relDir: d.rel_dir, volume: d.volume };
    }
    case 'system_message': {
      const d = data as Extract<WireFrameData, { overlay: boolean }>;
      return { kind: event, ...d };
    }
    case 'self_tick': {
      const d = data as Extract<WireFrameData, { self: unknown }>;
      return { kind: 'self_tick', tick: d.tick, dimension: d.dimension, self: selfState(d.self) };
    }
    case 'block_changed': {
      const d = data as Extract<WireFrameData, { before: unknown }>;
      return {
        kind: 'block_changed',
        seq: d.seq,
        tick: d.tick,
        dimension: d.dimension,
        pos: vec3(d.pos),
        before: blockSpec(d.before),
        after: blockSpec(d.after),
        actor: d.actor,
        ...(d.topology_changed !== undefined ? { topologyChanged: d.topology_changed } : {}),
      };
    }
    case 'inventory_changed': {
      const d = data as Extract<WireFrameData, { slot_diffs: unknown }>;
      return {
        kind: 'inventory_changed',
        seq: d.seq,
        tick: d.tick,
        slotDiffs: d.slot_diffs.map((s) => ({
          invSlot: s.inv_slot,
          before: itemStack(s.before),
          after: itemStack(s.after),
        })),
      };
    }
    case 'window_changed': {
      const d = data as Extract<WireFrameData, { window: unknown }>;
      return { kind: 'window_changed', seq: d.seq, tick: d.tick, window: windowState(d.window) };
    }
    case 'entity_delta': {
      const d = data as Extract<WireFrameData, { spawned: unknown }>;
      return {
        kind: 'entity_delta',
        seq: d.seq,
        tick: d.tick,
        dimension: d.dimension,
        spawned: d.spawned.map(entityFact),
        updated: d.updated.map(entityFact),
        removed: [...d.removed],
        ...(d.died ? { died: [...d.died] } : {}),
      };
    }
    case 'stream_reset': {
      const d = data as Extract<WireFrameData, { reason: unknown }>;
      return { kind: 'stream_reset', epoch: d.epoch, seq: d.seq, reason: d.reason };
    }
    default:
      return null;
  }
}

/** The cursor a frame advances to; self_tick and stream_reset keep the current one. */
export function frameCursor(frame: StreamFrame, current: EventCursor | undefined): EventCursor | undefined {
  switch (frame.kind) {
    case 'stream_reset':
      return { epoch: frame.epoch, seq: frame.seq };
    case 'self_tick':
      return current;
    default:
      return { epoch: current?.epoch ?? 0, seq: Math.max(current?.seq ?? 0, frame.seq) };
  }
}

export function placeEval(w: WirePlaceEval): PlacementEvaluation {
  return {
    dimension: w.dimension,
    item: w.item,
    plans: w.plans.map((plan) => ({
      refPos: plan.ref_pos,
      face: plan.face,
      hitUv: plan.hit_uv,
      lookDir: plan.look_dir,
      sneak: plan.sneak,
      ...(plan.stand_at ? { standAt: plan.stand_at } : {}),
    })),
    ...(w.issue ? { issue: w.issue } : {}),
  };
}

export function overviewMap(w: WireOverviewMap): OverviewMapFact {
  return {
    serverTick: w.server_tick,
    dimension: w.dimension,
    cellSize: w.cell_size,
    skyVisible: w.sky_visible,
    cells: (w.cells ?? []).map((c) => ({
      cx: c.cx,
      cz: c.cz,
      surfaceY: c.surface_y ?? null,
      biome: c.biome,
      terrain: c.terrain,
    })),
  };
}
