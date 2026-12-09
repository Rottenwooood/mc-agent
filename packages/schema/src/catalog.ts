// Single source of truth for the fixed 15-tool MCP surface, operation catalog,
// exact runtime/static parameter validation, and per-op signatures (spec §9.1, §9.4).

import { MAX_FLOW_IDLE_TIMEOUT_MS } from './flow.js';

export type McpToolName =
  | 'obs__look'
  | 'obs__query'
  | 'act__nav'
  | 'act__block'
  | 'act__inv'
  | 'act__work'
  | 'act__farm'
  | 'body__motion'
  | 'body__hand'
  | 'body__window'
  | 'body__session'
  | 'watch'
  | 'flow__run'
  | 'flow__lib'
  | 'skill';

export type VSchema =
  | { kind: 'string'; minLength?: number }
  | { kind: 'number'; integer?: boolean; min?: number; max?: number }
  | { kind: 'boolean' }
  | { kind: 'enum'; values: readonly (string | number | boolean)[] }
  | { kind: 'array'; items: VSchema; minItems?: number; maxItems?: number }
  | { kind: 'record'; value?: VSchema }
  | { kind: 'any' }
  | {
      kind: 'object';
      properties: Record<string, VField>;
      additionalProperties?: boolean;
      refine?: (obj: Record<string, unknown>) => string | null;
      summary?: string;
    }
  | { kind: 'anyOf'; variants: readonly VSchema[]; summary?: string };

export interface VField {
  schema: VSchema;
  required?: boolean;
}

export interface OpContract {
  readonly name: string;
  readonly mcpTool: McpToolName;
  readonly op: string;
  readonly summary: string;
  readonly supportsReport?: boolean;
  readonly schema: Extract<VSchema, { kind: 'object' }>;
}

export interface McpToolSpec {
  readonly name: McpToolName;
  readonly title: string;
  readonly kind: 'direct' | 'multi';
  readonly prefix?: string;
  readonly ops?: readonly string[];
  readonly directOp?: string;
  readonly description: string;
}

// ---- shared field contracts (matching frozen types in core.ts / self.ts / ports.ts / look.ts) ----

const sStr = (minLength = 0): VSchema => ({ kind: 'string', ...(minLength > 0 ? { minLength } : {}) });
const sNum = (opts: { integer?: boolean; min?: number; max?: number } = {}): VSchema => ({ kind: 'number', ...opts });
const sBool: VSchema = { kind: 'boolean' };
const sEnum = (values: readonly (string | number | boolean)[]): VSchema => ({ kind: 'enum', values });
const sArr = (items: VSchema, opts: { minItems?: number; maxItems?: number } = {}): VSchema => ({ kind: 'array', items, ...opts });
const sRec = (value?: VSchema): VSchema => ({ kind: 'record', ...(value ? { value } : {}) });
const sObj = (
  properties: Record<string, VField>,
  opts: { additionalProperties?: boolean; refine?: (o: Record<string, unknown>) => string | null; summary?: string } = {},
): Extract<VSchema, { kind: 'object' }> => ({
  kind: 'object',
  properties,
  additionalProperties: opts.additionalProperties ?? false,
  ...(opts.refine ? { refine: opts.refine } : {}),
  ...(opts.summary ? { summary: opts.summary } : {}),
});
const sAnyOf = (variants: readonly VSchema[], summary?: string): VSchema => ({
  kind: 'anyOf',
  variants,
  ...(summary ? { summary } : {}),
});

const f = (schema: VSchema, required = false): VField => ({ schema, required });
const SKILL_NOTE = sObj({
  name: f(sStr(1), true),
  description: f(sStr()),
  tags: f(sArr(sStr(1))),
  text: f(sStr(), true),
});

const VEC3: VSchema = sArr(sNum(), { minItems: 3, maxItems: 3 });
const FACE: VSchema = sEnum(['up', 'down', 'north', 'south', 'east', 'west']);
const HAND: VSchema = sEnum(['main', 'off']);
const DIRECTION: VSchema = sEnum([
  'north', 'south', 'east', 'west', 'up', 'down',
  'north-east', 'north-west', 'south-east', 'south-west',
]);
const TAG_SELECTOR: VSchema = sAnyOf([
  sObj({ kind: f(sEnum(['block']), true), id: f(sStr(1), true) }),
  sObj({ kind: f(sEnum(['tag']), true), tag: f(sStr(1), true) }),
  sObj({ kind: f(sEnum(['any_of']), true), ids: f(sArr(sStr(1), { minItems: 1 }), true) }),
], '{kind:"block",id}|{kind:"tag",tag}|{kind:"any_of",ids}');

const ENTITY_TARGET: Extract<VSchema, { kind: 'object' }> = sObj({
  kind: f(sEnum(['entity']), true),
  id: f(sNum({ integer: true })),
  type: f(sStr(1)),
  radius: f(sNum({ min: 0.0001 })),
});

const TARGET_VARIANTS: readonly Extract<VSchema, { kind: 'object' }>[] = [
  sObj({ kind: f(sEnum(['self']), true) }),
  sObj({ kind: f(sEnum(['cell']), true), pos: f(VEC3, true) }),
  sObj({ kind: f(sEnum(['object']), true), handle: f(sStr(1), true) }),
  sObj({ kind: f(sEnum(['relative']), true), from: f(sStr(1)), dir: f(DIRECTION, true), steps: f(sNum({ min: 1 })) }),
  sObj({ kind: f(sEnum(['block']), true), match: f(TAG_SELECTOR, true), radius: f(sNum({ min: 0.0001 })) }),
  ENTITY_TARGET,
];
const TARGET: VSchema = sAnyOf(TARGET_VARIANTS, 'Target({kind:"cell"|"object"|"self"|"relative"|"block"|"entity",...})');
const INSPECT_TARGET: VSchema = sAnyOf(
  [...TARGET_VARIANTS, sObj({ kind: f(sEnum(['open_window']), true) })],
  'Target|{kind:"open_window"}',
);

const ITEM_OR_SELECTOR: VSchema = sAnyOf([sStr(1), TAG_SELECTOR], 'string|TagSelector');
const FLUID_SPEC: VSchema = sObj({
  kind: f(sEnum(['water', 'lava', 'other'])),
  amount: f(sNum({ integer: true, min: 0 }), true),
  falling: f(sBool, true),
  source: f(sBool, true),
});
const BLOCK_SPEC: VSchema = sObj({
  id: f(sStr(1), true),
  props: f(sRec(sStr())),
  fluid: f(FLUID_SPEC),
}, { summary: '{id:string,props?,fluid?}' });
const ACTION_BUDGET: VSchema = sObj({
  stallTicks: f(sNum({ integer: true, min: 1 })),
  maxTicks: f(sNum({ integer: true, min: 1 })),
}, { summary: '{stallTicks?:int>=1,maxTicks?:int>=1}' });
const FLOW_BUDGET: VSchema = sObj({
  maxSteps: f(sNum({ integer: true, min: 1 })),
  maxTicks: f(sNum({ integer: true, min: 1 })),
  maxWallMs: f(sNum({ integer: true, min: 1 })),
}, { summary: '{maxSteps?:int>=1,maxTicks?:int>=1,maxWallMs?:int>=1}' });
const WALK_PROFILE: VSchema = sObj({
  allowSprint: f(sBool),
  maxDrop: f(sNum({ integer: true, min: 0 })),
  allowWater: f(sBool),
  allowSwim: f(sBool),
}, { summary: '{allowSprint?,maxDrop?,allowWater?,allowSwim?}' });
const ITEM_STACK_FILTER: VSchema = sObj({
  item: f(sStr(1), true),
  count: f(sNum({ integer: true, min: 1, max: 64 })),
  metaFilter: f(sObj({
    minDamage: f(sNum({ integer: true, min: 0 })),
    maxDamage: f(sNum({ integer: true, min: 0 })),
    enchanted: f(sBool),
  }, { additionalProperties: true })),
}, { summary: '{item:string,count?:1..64,metaFilter?}' });

const EXPR_LIKE: VSchema = sAnyOf([
  sStr(), sNum(), sBool, sObj({}, { additionalProperties: true }),
], 'Expr');
const ANY_OBJ: VSchema = sObj({}, { additionalProperties: true });
const GUARD_INPUT: VSchema = sAnyOf([
  sObj({
    id: f(sStr(1), true),
    when: f(EXPR_LIKE, true),
    onUnknown: f(sEnum(['ignore', 'trip'])),
    mode: f(sEnum(['trip', 'halt'])),
  }),
  sObj({
    ref: f(sStr(1), true),
    params: f(sRec()),
    id: f(sStr(1)),
    onUnknown: f(sEnum(['ignore', 'trip'])),
    mode: f(sEnum(['trip', 'halt'])),
  }),
], 'GuardSpec|GuardRef');

export const OP_CATALOG: readonly OpContract[] = [
  // ---- obs ----
  {
    name: 'obs.look', mcpTool: 'obs__look', op: 'look',
    summary: 'Project local blocks, objects and entities.',
    schema: sObj({
      detail: f(sEnum(['brief', 'standard', 'voxel'])),
      radius: f(sNum({ integer: true, min: 1 })),
      height: f(sNum({ integer: true, min: 1 })),
      focus: f(sEnum(['general', 'mining', 'building', 'combat', 'farming'])),
      filter: f(TAG_SELECTOR),
      maxChars: f(sNum({ integer: true, min: 1 })),
    }),
  },
  {
    name: 'obs.inventory', mcpTool: 'obs__query', op: 'inventory',
    summary: 'Read authoritative player inventory.',
    schema: sObj({ detail: f(sEnum(['summary', 'slots'])) }),
  },
  {
    name: 'obs.inspect', mcpTool: 'obs__query', op: 'inspect',
    summary: 'Inspect a block, object, entity or open_window.',
    schema: sObj({ target: f(INSPECT_TARGET, true) }),
  },
  {
    name: 'obs.raycast', mcpTool: 'obs__query', op: 'raycast',
    summary: 'Raycast from eye along current view.',
    schema: sObj({ maxDistance: f(sNum({ min: 0.0001 })) }),
  },
  {
    name: 'obs.inspect_view', mcpTool: 'obs__query', op: 'inspect_view',
    summary: 'Read up to four archived frames or native-pixel crops for a question.',
    schema: sObj({
      question: f(sStr(1), true),
      views: f(sArr(sObj({
        frameId: f(sStr(1), true),
        region: f(sObj({
          x: f(sNum({ integer: true, min: 0 }), true),
          y: f(sNum({ integer: true, min: 0 }), true),
          w: f(sNum({ integer: true, min: 1 }), true),
          h: f(sNum({ integer: true, min: 1 }), true),
        })),
      }), { minItems: 1, maxItems: 4 }), true),
    }, { refine: (o) => (o.question as string).trim() ? null : 'question must be nonblank' }),
  },
  {
    name: 'obs.pixel_raycast', mcpTool: 'obs__query', op: 'pixel_raycast',
    summary: 'Project normalized [0,1] image coordinates; only an unchanged eye can query live blocks.',
    schema: sObj({
      frameId: f(sStr(1), true), u: f(sNum({ min: 0, max: 1 }), true),
      v: f(sNum({ min: 0, max: 1 }), true), maxDistance: f(sNum({ min: 0.001, max: 24 })),
    }),
  },
  {
    name: 'obs.recipes', mcpTool: 'obs__query', op: 'recipes',
    summary: 'Read recipes and plan for one item.',
    schema: sObj({
      item: f(sStr(1), true),
      includeSmelting: f(sBool),
      byIngredient: f(sBool),
      recipeIndex: f(sNum({ integer: true, min: 0 })),
      preferIngredients: f(sArr(sStr(1))),
    }),
  },
  {
    name: 'obs.memory', mcpTool: 'obs__query', op: 'memory',
    summary: 'Query remembered resources, structures and waypoints.',
    schema: sObj({
      query: f(sStr()),
      kind: f(sEnum(['resource', 'structure', 'waypoint', 'terrain'])),
      radius: f(sNum({ min: 0.0001 })),
      includeStale: f(sBool),
    }),
  },

  // ---- act ----
  {
    name: 'act.nav.goto', mcpTool: 'act__nav', op: 'goto', supportsReport: true,
    summary: 'Walk or terrain-plan to a target.',
    schema: sObj({
      target: f(TARGET, true),
      range: f(sNum({ min: 0 })),
      allowMine: f(sBool),
      allowBridge: f(sBool),
      bridgeBlocks: f(ITEM_OR_SELECTOR),
      profile: f(WALK_PROFILE),
      maxSteps: f(sNum({ integer: true, min: 1 })),
      maxNodes: f(sNum({ integer: true, min: 1 })),
      thinkTimeoutMs: f(sNum({ integer: true, min: 1 })),
      guards: f(sArr(GUARD_INPUT)),
      budget: f(ACTION_BUDGET),
    }),
  },
  {
    name: 'act.block.mine', mcpTool: 'act__block', op: 'mine', supportsReport: true,
    summary: 'Mine one target block with the best tool.',
    schema: sObj({
      target: f(TARGET, true),
      autoApproach: f(sBool),
      allowModifyApproach: f(sBool),
      breakThrough: f(sBool),
      equipBest: f(sBool),
      budget: f(ACTION_BUDGET),
    }),
  },
  {
    name: 'act.block.place', mcpTool: 'act__block', op: 'place', supportsReport: true,
    summary: 'Place a block at target cell.',
    schema: sObj({
      target: f(TARGET, true),
      block: f(sAnyOf([sStr(1), BLOCK_SPEC], 'string|BlockSpec'), true),
      autoApproach: f(sBool),
      replaceExisting: f(sBool),
      sneak: f(sBool),
      selfOverlap: f(sEnum(['retreat', 'abort'])),
      budget: f(ACTION_BUDGET),
    }),
  },
  {
    name: 'act.inv.equip', mcpTool: 'act__inv', op: 'equip', supportsReport: true,
    summary: 'Equip an item or bestFor tool to hand/offhand/armor.',
    schema: sObj({
      item: f(ITEM_OR_SELECTOR),
      dest: f(sEnum(['hand', 'offhand', 'head', 'chest', 'legs', 'feet'])),
      invSlot: f(sNum({ integer: true, min: 0, max: 40 })),
      bestFor: f(TARGET),
      prefer: f(sArr(sStr(1))),
      budget: f(ACTION_BUDGET),
    }, {
      refine: (o) => (o.item !== undefined || o.bestFor !== undefined || o.invSlot !== undefined)
        ? null
        : 'at least one of item, bestFor, or invSlot is required',
    }),
  },
  {
    name: 'act.inv.distribute', mcpTool: 'act__inv', op: 'distribute', supportsReport: true,
    summary: 'Arrange item counts across exact inventory slots.',
    schema: sObj({
      item: f(sStr(1), true),
      layout: f(sArr(sObj({
        slot: f(sNum({ integer: true, min: 0, max: 35 }), true),
        count: f(sNum({ integer: true, min: 0, max: 64 }), true),
      }), { minItems: 1 }), true),
      clearOthers: f(sBool),
      budget: f(ACTION_BUDGET),
    }),
  },
  {
    name: 'act.inv.collect', mcpTool: 'act__inv', op: 'collect', supportsReport: true,
    summary: 'Collect nearby dropped items.',
    schema: sObj({
      radius: f(sNum({ min: 0 })),
      filter: f(sStr(1)),
      maxPickups: f(sNum({ integer: true, min: 1 })),
      budget: f(ACTION_BUDGET),
    }),
  },
  {
    name: 'act.inv.transfer', mcpTool: 'act__inv', op: 'transfer', supportsReport: true,
    summary: 'Deposit/withdraw items with an openable container.',
    schema: sObj({
      target: f(TARGET, true),
      items: f(sArr(ITEM_STACK_FILTER, { minItems: 1 }), true),
      direction: f(sEnum(['deposit', 'withdraw']), true),
      budget: f(ACTION_BUDGET),
    }),
  },
  {
    name: 'act.work.craft', mcpTool: 'act__work', op: 'craft', supportsReport: true,
    summary: 'Craft an item, opening a crafting table when needed.',
    schema: sObj({
      item: f(sStr(1), true),
      count: f(sNum({ integer: true, min: 1 })),
      table: f(TARGET),
      autoPlaceTable: f(sBool),
      recipeIndex: f(sNum({ integer: true, min: 0 })),
      preferIngredients: f(sArr(sStr(1))),
      budget: f(ACTION_BUDGET),
    }),
  },
  {
    name: 'act.work.smelt_load', mcpTool: 'act__work', op: 'smelt_load', supportsReport: true,
    summary: 'Load furnace/blast_furnace/smoker input and fuel and watch.',
    schema: sObj({
      target: f(TARGET, true),
      input: f(ITEM_STACK_FILTER),
      fuel: f(ITEM_STACK_FILTER),
      watch: f(sAnyOf([
        sEnum([false]),
        sObj({ id: f(sStr(1)), policy: f(sEnum(['notify', 'preempt'])) }),
      ], 'false|{id?,policy?}')),
      mode: f(sEnum(['add', 'ensure_at_least'])),
      budget: f(ACTION_BUDGET),
    }),
  },
  {
    name: 'act.work.smelt_take', mcpTool: 'act__work', op: 'smelt_take', supportsReport: true,
    summary: 'Take output/input/fuel from a furnace.',
    schema: sObj({
      target: f(TARGET, true),
      takeOutput: f(sBool),
      takeInput: f(sBool),
      takeFuel: f(sBool),
      budget: f(ACTION_BUDGET),
    }),
  },
  {
    name: 'act.work.enchant', mcpTool: 'act__work', op: 'enchant', supportsReport: true,
    summary: 'Enchant an item at an enchanting table.',
    schema: sObj({
      target: f(TARGET, true),
      item: f(sStr(1)),
      lapis: f(sStr(1)),
      option: f(sNum({ integer: true, min: 0 })),
      budget: f(ACTION_BUDGET),
    }),
  },
  {
    name: 'act.work.anvil', mcpTool: 'act__work', op: 'anvil', supportsReport: true,
    summary: 'Combine or rename items at an anvil.',
    schema: sObj({
      target: f(TARGET, true),
      item: f(sStr(1)),
      material: f(sStr(1)),
      name: f(sStr()),
      count: f(sNum({ integer: true, min: 1 })),
      budget: f(ACTION_BUDGET),
    }),
  },
  {
    name: 'act.work.trade', mcpTool: 'act__work', op: 'trade', supportsReport: true,
    summary: 'Execute a villager trade bound to observed target or entityId.',
    schema: sObj({
      target: f(ENTITY_TARGET),
      entityId: f(sNum({ integer: true })),
      index: f(sNum({ integer: true, min: 0 }), true),
      budget: f(ACTION_BUDGET),
    }, {
      refine: (o) => ((o.target !== undefined) !== (o.entityId !== undefined))
        ? null
        : 'exactly one of target or entityId is required',
    }),
  },
  {
    name: 'act.work.strip', mcpTool: 'act__work', op: 'strip', supportsReport: true,
    summary: 'Strip a log block with an axe.',
    schema: sObj({
      target: f(TARGET, true),
      autoApproach: f(sBool),
      allowModifyApproach: f(sBool),
      budget: f(ACTION_BUDGET),
    }),
  },
  {
    name: 'act.farm.till', mcpTool: 'act__farm', op: 'till', supportsReport: true,
    summary: 'Till soil into farmland with a hoe.',
    schema: sObj({
      target: f(TARGET, true),
      budget: f(ACTION_BUDGET),
    }),
  },
  {
    name: 'act.farm.plant', mcpTool: 'act__farm', op: 'plant', supportsReport: true,
    summary: 'Plant a seed on soil.',
    schema: sObj({
      target: f(TARGET, true),
      seed: f(sStr(1), true),
      face: f(FACE),
      expectBlock: f(BLOCK_SPEC),
      budget: f(ACTION_BUDGET),
    }),
  },
  {
    name: 'act.farm.harvest', mcpTool: 'act__farm', op: 'harvest', supportsReport: true,
    summary: 'Harvest a mature crop block.',
    schema: sObj({
      target: f(TARGET, true),
      budget: f(ACTION_BUDGET),
    }),
  },

  // ---- body ----
  {
    name: 'body.motion.stream', mcpTool: 'body__motion', op: 'stream',
    summary: 'Tick-aligned hand and movement batches. Reuse streamId to queue one successor.',
    schema: sObj({
      streamId: f(sStr(1), true),
      holdTail: f(sBool),
      chunks: f(sArr(sObj({
        ticks: f(sNum({ integer: true, min: 1, max: 40 }), true),
        keys: f(sObj({
          forward: f(sBool), back: f(sBool), left: f(sBool), right: f(sBool),
          jump: f(sBool), sprint: f(sBool), sneak: f(sBool),
        }), true),
        yawDelta: f(sNum({ min: -180, max: 180 })),
        pitchDelta: f(sNum({ min: -180, max: 180 })),
        hand: f(sEnum(['none', 'attack', 'use'])),
      }), { minItems: 1, maxItems: 16 }), true),
    }, { refine: (o) => (o.streamId as string).length > 96 || (o.chunks as Array<{ ticks: number }>)
      .reduce((sum, chunk) => sum + chunk.ticks, 0) > 80 ? 'streamId <=96 characters, batch <=80 ticks' : null }),
  },
  {
    name: 'body.motion.aim', mcpTool: 'body__motion', op: 'aim',
    summary: 'Aim at yaw/pitch, a float Vec3, or a Target.',
    schema: sObj({
      target: f(sAnyOf([
        VEC3,
        sObj({ yaw: f(sNum(), true), pitch: f(sNum(), true) }),
        sObj({ pos: f(VEC3, true) }),
        TARGET,
      ], '[x,y,z]|{yaw,pitch}|{pos}|Target'), true),
    }),
  },
  {
    name: 'body.motion.steer', mcpTool: 'body__motion', op: 'steer',
    summary: 'Apply movement controls for bounded ticks.',
    schema: sObj({
      controls: f(sObj({
        forward: f(sBool), back: f(sBool), left: f(sBool), right: f(sBool),
        jump: f(sBool), sprint: f(sBool), sneak: f(sBool),
      }), true),
      ticks: f(sNum({ integer: true, min: 1 })),
      until: f(EXPR_LIKE),
      budget: f(ACTION_BUDGET),
    }),
  },
  {
    name: 'body.motion.walk', mcpTool: 'body__motion', op: 'walk',
    summary: 'Walk to target without mining or placing.',
    schema: sObj({
      target: f(TARGET, true),
      range: f(sNum({ min: 0 })),
      profile: f(WALK_PROFILE),
      maxNodes: f(sNum({ integer: true, min: 1 })),
      thinkTimeoutMs: f(sNum({ integer: true, min: 1 })),
      budget: f(ACTION_BUDGET),
    }),
  },
  {
    name: 'body.motion.track', mcpTool: 'body__motion', op: 'track',
    summary: 'Track an entity for bounded ticks.',
    schema: sObj({
      entityId: f(sNum({ integer: true }), true),
      ticks: f(sNum({ integer: true, min: 1 })),
      until: f(EXPR_LIKE),
      budget: f(ACTION_BUDGET),
    }),
  },
  {
    name: 'body.motion.stop', mcpTool: 'body__motion', op: 'stop',
    summary: 'Hard-stop body motion and item use.',
    schema: sObj({}),
  },
  {
    name: 'body.hand.select', mcpTool: 'body__hand', op: 'select',
    summary: 'Select hotbar slot 0..8.',
    schema: sObj({ slot: f(sNum({ integer: true, min: 0, max: 8 }), true) }),
  },
  {
    name: 'body.hand.mine', mcpTool: 'body__hand', op: 'mine',
    summary: 'Mine block at exact pos with strict LOS.',
    schema: sObj({
      pos: f(VEC3, true),
      face: f(FACE),
      budget: f(ACTION_BUDGET),
    }),
  },
  {
    name: 'body.hand.use_block', mcpTool: 'body__hand', op: 'use_block',
    summary: 'Use/interact with block at exact pos.',
    schema: sObj({
      pos: f(VEC3, true),
      face: f(FACE),
      hitUv: f(sArr(sNum(), { minItems: 2, maxItems: 2 })),
      hand: f(HAND),
      sneak: f(sBool),
    }),
  },
  {
    name: 'body.hand.use_entity', mcpTool: 'body__hand', op: 'use_entity',
    summary: 'Use/interact with entity.',
    schema: sObj({
      entityId: f(sNum({ integer: true }), true),
      hand: f(HAND),
      sneak: f(sBool),
    }),
  },
  {
    name: 'body.hand.attack', mcpTool: 'body__hand', op: 'attack',
    summary: 'Attack entity.',
    schema: sObj({ entityId: f(sNum({ integer: true }), true) }),
  },
  {
    name: 'body.hand.hold', mcpTool: 'body__hand', op: 'hold',
    summary: 'Hold hand item for bounded ticks.',
    schema: sObj({
      hand: f(HAND),
      ticks: f(sNum({ integer: true, min: 1 })),
      until: f(EXPR_LIKE),
      budget: f(ACTION_BUDGET),
    }),
  },
  {
    name: 'body.window.click', mcpTool: 'body__window', op: 'click',
    summary: 'Click menuSlot in current window.',
    schema: sObj({
      menuSlot: f(sNum({ integer: true }), true),
      mode: f(sEnum(['left', 'right', 'shift_left', 'shift_right', 'swap_hotbar', 'drop_one', 'drop_stack']), true),
      hotbar: f(sNum({ integer: true, min: 0, max: 8 })),
    }),
  },
  {
    name: 'body.window.button', mcpTool: 'body__window', op: 'button',
    summary: 'Press container buttonId.',
    schema: sObj({ buttonId: f(sNum({ integer: true }), true) }),
  },
  {
    name: 'body.window.rename', mcpTool: 'body__window', op: 'rename',
    summary: 'Set anvil rename text.',
    schema: sObj({ text: f(sStr(), true) }),
  },
  {
    name: 'body.window.trade', mcpTool: 'body__window', op: 'trade',
    summary: 'Select merchant offer index.',
    schema: sObj({ index: f(sNum({ integer: true, min: 0 }), true) }),
  },
  {
    name: 'body.window.close', mcpTool: 'body__window', op: 'close',
    summary: 'Close open container window.',
    schema: sObj({ onCursorFull: f(sEnum(['abort', 'drop'])) }),
  },
  {
    name: 'body.session.state', mcpTool: 'body__session', op: 'state',
    summary: 'Read connection state.',
    schema: sObj({}),
  },
  {
    name: 'body.session.join', mcpTool: 'body__session', op: 'join',
    summary: 'Join Minecraft server.',
    schema: sObj({
      host: f(sStr(1)),
      port: f(sNum({ integer: true, min: 1, max: 65535 })),
      username: f(sStr(1)),
      version: f(sStr(1)),
    }),
  },
  {
    name: 'body.session.leave', mcpTool: 'body__session', op: 'leave',
    summary: 'Leave server.',
    schema: sObj({}),
  },
  {
    name: 'body.session.respawn', mcpTool: 'body__session', op: 'respawn',
    summary: 'Respawn player.',
    schema: sObj({}),
  },
  {
    name: 'body.session.chat', mcpTool: 'body__session', op: 'chat',
    summary: 'Send chat message.',
    schema: sObj({ message: f(sStr(), true) }),
  },
  {
    name: 'body.session.command', mcpTool: 'body__session', op: 'command',
    summary: 'Send server command.',
    schema: sObj({ command: f(sStr(1), true) }),
  },

  // ---- watch ----
  {
    name: 'watch.add', mcpTool: 'watch', op: 'add',
    summary: 'Register predicate/timer/at_tick/any_of/session watch.',
    schema: sObj({
      id: f(sStr(1), true),
      spec: f(ANY_OBJ, true),
      policy: f(sEnum(['notify', 'preempt'])),
      once: f(sBool),
      trigger: f(sEnum(['edge', 'level'])),
    }),
  },
  {
    name: 'watch.remove', mcpTool: 'watch', op: 'remove',
    summary: 'Remove one watch or all watches.',
    schema: sObj({ id: f(sStr(1)) }),
  },
  {
    name: 'watch.list', mcpTool: 'watch', op: 'list',
    summary: 'List active ordinary watches and session rules.',
    schema: sObj({}),
  },
  {
    name: 'watch.await', mcpTool: 'watch', op: 'await',
    summary: 'Await watches or until expression.',
    schema: sObj({
      ids: f(sArr(sStr(1))),
      until: f(EXPR_LIKE),
      maxTicks: f(sNum({ integer: true, min: 1 }), true),
      guards: f(sArr(ANY_OBJ)),
    }),
  },

  // ---- flow ----
  {
    name: 'flow.run', mcpTool: 'flow__run', op: 'run', supportsReport: true,
    summary: 'Run active named Flow or inline FlowProgram (name XOR program).',
    schema: sObj({
      name: f(sStr(1)),
      program: f(ANY_OBJ),
      params: f(sRec()),
      guards: f(sArr(GUARD_INPUT)),
      budget: f(FLOW_BUDGET),
      idleTimeoutMs: f(sNum({ integer: true, min: 1, max: MAX_FLOW_IDLE_TIMEOUT_MS })),
    }, {
      refine: (o) => ((o.name !== undefined) !== (o.program !== undefined))
        ? null
        : 'exactly one of name or program is required',
    }),
  },
  {
    name: 'flow.define', mcpTool: 'flow__lib', op: 'define',
    summary: 'Define & activate lib.agent.* Flow or lib.guard.* Guard (draft?:true).',
    schema: sObj({
      program: f(ANY_OBJ),
      guard: f(ANY_OBJ),
      draft: f(sBool),
    }, {
      refine: (o) => ((o.program !== undefined) !== (o.guard !== undefined))
        ? null
        : 'exactly one of program or guard is required',
    }),
  },
  {
    name: 'flow.validate', mcpTool: 'flow__lib', op: 'validate',
    summary: 'Statically validate a FlowProgram or GuardTemplate.',
    schema: sObj({
      program: f(ANY_OBJ),
      guard: f(ANY_OBJ),
    }, {
      refine: (o) => ((o.program !== undefined) !== (o.guard !== undefined))
        ? null
        : 'exactly one of program or guard is required',
    }),
  },
  {
    name: 'flow.list', mcpTool: 'flow__lib', op: 'list',
    summary: 'List all library Flow versions and gates.',
    schema: sObj({}),
  },
  {
    name: 'flow.inspect', mcpTool: 'flow__lib', op: 'inspect',
    summary: 'Inspect one library Flow and its params/IR.',
    schema: sObj({ name: f(sStr(1), true), version: f(sNum({ integer: true, min: 1 })) }),
  },
  {
    name: 'flow.test', mcpTool: 'flow__lib', op: 'test', supportsReport: true,
    summary: 'Run archived draft/active Flow version and record evidence.',
    schema: sObj({
      name: f(sStr(1), true),
      version: f(sNum({ integer: true, min: 1 })),
      params: f(sRec()),
      budget: f(FLOW_BUDGET),
    }),
  },
  {
    name: 'flow.promote', mcpTool: 'flow__lib', op: 'promote',
    summary: 'Promote tested draft version via evidence gate.',
    schema: sObj({ name: f(sStr(1), true), version: f(sNum({ integer: true, min: 1 })) }),
  },
  {
    name: 'flow.rollback', mcpTool: 'flow__lib', op: 'rollback',
    summary: 'Restore previous superseded active version.',
    schema: sObj({ name: f(sStr(1), true), reason: f(sStr()) }),
  },
  {
    name: 'flow.retire', mcpTool: 'flow__lib', op: 'retire',
    summary: 'Retire active library version.',
    schema: sObj({ name: f(sStr(1), true), reason: f(sStr()) }),
  },

  // ---- skill ----
  {
    name: 'skill.write', mcpTool: 'skill', op: 'write',
    summary: 'Write or replace a user text skill note.',
    schema: SKILL_NOTE,
  },
  {
    name: 'skill.working_read', mcpTool: 'skill', op: 'working_read',
    summary: 'Read untrusted working notes; validate coordinates against live facts.',
    schema: sObj({}),
  },
  {
    name: 'skill.working_write', mcpTool: 'skill', op: 'working_write',
    summary: 'Replace working notes; mark world clues with dimension and tick.',
    schema: sObj({ text: f(sStr(), true) }),
  },
  {
    name: 'skill.checkpoint', mcpTool: 'skill', op: 'checkpoint',
    summary: 'Persist working notes and optionally a durable skill in one recoverable operation.',
    schema: sObj({ text: f(sStr(), true), skill: f(SKILL_NOTE) }),
  },
  {
    name: 'skill.list', mcpTool: 'skill', op: 'list',
    summary: 'List skill notes (including built-in flow-ir-spec).',
    schema: sObj({ query: f(sStr()) }),
  },
  {
    name: 'skill.read', mcpTool: 'skill', op: 'read',
    summary: 'Read a skill note by name (e.g. flow-ir-spec).',
    schema: sObj({ name: f(sStr(1), true) }),
  },
];

export const OP_BY_NAME: ReadonlyMap<string, OpContract> = new Map(OP_CATALOG.map((c) => [c.name, c]));

export const MCP_TOOLS: readonly McpToolSpec[] = [
  {
    name: 'obs__look', title: 'obs__look', kind: 'direct', directOp: 'obs.look',
    description: 'Observe nearby world at brief/standard/voxel LOD. Ex: {"detail":"standard","focus":"mining"}.',
  },
  {
    name: 'obs__query', title: 'obs__query', kind: 'multi', prefix: 'obs',
    ops: ['inventory', 'inspect', 'raycast', 'recipes', 'memory', 'inspect_view', 'pixel_raycast'],
    description: 'Read inventory, inspect, raycast, recipes, memory, inspect_view (native crops), pixel_raycast (normalized u/v).',
  },
  {
    name: 'act__nav', title: 'act__nav', kind: 'direct', directOp: 'act.nav.goto',
    description: 'Navigate to a semantic target (pure walk or bounded allowMine/allowBridge). Ex: {"target":{"kind":"cell","pos":[0,64,0]}}.',
  },
  {
    name: 'act__block', title: 'act__block', kind: 'multi', prefix: 'act.block',
    ops: ['mine', 'place'],
    description: 'Block actions: mine, place. Ex: {"op":"mine","args":{"target":{"kind":"cell","pos":[1,64,0]}}}.',
  },
  {
    name: 'act__inv', title: 'act__inv', kind: 'multi', prefix: 'act.inv',
    ops: ['equip', 'distribute', 'collect', 'transfer'],
    description: 'Inventory actions: equip, distribute, collect, transfer. Ex: {"op":"equip","args":{"bestFor":{"kind":"cell","pos":[1,64,0]}}}.',
  },
  {
    name: 'act__work', title: 'act__work', kind: 'multi', prefix: 'act.work',
    ops: ['craft', 'smelt_load', 'smelt_take', 'enchant', 'anvil', 'trade', 'strip'],
    description: 'Workstations & trade: craft, smelt_load (input/fuel/mode/watch), smelt_take, enchant, anvil, trade, strip. Ex: {"op":"trade","args":{"target":{"kind":"entity","id":42},"index":0}}.',
  },
  {
    name: 'act__farm', title: 'act__farm', kind: 'multi', prefix: 'act.farm',
    ops: ['till', 'plant', 'harvest'],
    description: 'Farming actions: till, plant, harvest. Ex: {"op":"plant","args":{"target":{"kind":"cell","pos":[1,64,0]},"seed":"minecraft:wheat_seeds"}}.',
  },
  {
    name: 'body__motion', title: 'body__motion', kind: 'multi', prefix: 'body.motion',
    ops: ['aim', 'steer', 'walk', 'track', 'stop', 'stream'],
    description: 'Aim, steer, walk, track, stop, or stream bounded 20Hz hand/motion chunks.',
  },
  {
    name: 'body__hand', title: 'body__hand', kind: 'multi', prefix: 'body.hand',
    ops: ['select', 'mine', 'use_block', 'use_entity', 'attack', 'hold'],
    description: 'Low-level hand primitives: select, mine, use_block, use_entity, attack, hold. Ex: {"op":"select","args":{"slot":0}}.',
  },
  {
    name: 'body__window', title: 'body__window', kind: 'multi', prefix: 'body.window',
    ops: ['click', 'button', 'rename', 'trade', 'close'],
    description: 'Low-level container clicks: click, button, rename, trade, close. Ex: {"op":"close"}.',
  },
  {
    name: 'body__session', title: 'body__session', kind: 'multi', prefix: 'body.session',
    ops: ['state', 'join', 'leave', 'respawn', 'chat', 'command'],
    description: 'Session control: state, join, leave, respawn, chat, command. Ex: {"op":"state"}.',
  },
  {
    name: 'watch', title: 'watch', kind: 'multi', prefix: 'watch',
    ops: ['add', 'remove', 'list', 'await'],
    description: 'Event watches & session rules: add, remove, list, await. Ex: {"op":"list"}.',
  },
  {
    name: 'flow__run', title: 'flow__run', kind: 'direct', directOp: 'flow.run',
    description: 'Run active named Flow or inline FlowProgram (name XOR program). Discover active/std names (lib.std.*) via flow__lib op="list"; optional params/budget/report.',
  },
  {
    name: 'flow__lib', title: 'flow__lib', kind: 'multi', prefix: 'flow',
    ops: ['define', 'validate', 'list', 'inspect', 'test', 'promote', 'rollback', 'retire'],
    description: 'Flow library lifecycle: define, validate, list, inspect, test, promote, rollback, retire. Read skill "flow-ir-spec" for IR syntax.',
  },
  {
    name: 'skill', title: 'skill', kind: 'multi', prefix: 'skill',
    ops: ['write', 'list', 'read', 'working_read', 'working_write', 'checkpoint'],
    description: 'Skills and working clues: write/list/read, working_read/working_write, checkpoint. Read "flow-ir-spec" for IR.',
  },
];

export const MCP_TOOL_BY_NAME: ReadonlyMap<McpToolName, McpToolSpec> = new Map(MCP_TOOLS.map((t) => [t.name, t]));

// ---- concise schema/signature formatting derived from OP_CATALOG ----

function describeSchema(schema: VSchema): string {
  switch (schema.kind) {
    case 'string': return schema.minLength ? `string(len>=${schema.minLength})` : 'string';
    case 'boolean': return 'boolean';
    case 'any': return 'any';
    case 'enum': return schema.values.map((v) => JSON.stringify(v)).join('|');
    case 'number': {
      const base = schema.integer ? 'int' : 'number';
      if (schema.min !== undefined && schema.max !== undefined) return `${base}(${schema.min}..${schema.max})`;
      if (schema.min !== undefined) return `${base}(>=${schema.min})`;
      if (schema.max !== undefined) return `${base}(<=${schema.max})`;
      return base;
    }
    case 'array': return `${describeSchema(schema.items)}[]`;
    case 'record': return schema.value ? `Record<string,${describeSchema(schema.value)}>` : 'object';
    case 'anyOf': return schema.summary ?? schema.variants.map(describeSchema).join('|');
    case 'object': {
      if (schema.summary) return schema.summary;
      const entries = Object.entries(schema.properties);
      if (entries.length === 0) return '{}';
      return `{ ${entries.map(([k, field]) => `${k}${field.required ? '' : '?'}: ${describeSchema(field.schema)}`).join(', ')} }`;
    }
  }
}

export function formatOpSignature(opName: string): string {
  const c = OP_BY_NAME.get(opName);
  if (!c) return opName;
  const fields = Object.entries(c.schema.properties)
    .map(([k, field]) => `${k}${field.required ? '' : '?'}: ${describeSchema(field.schema)}`);
  const reportNote = c.supportsReport ? ' [, top-level report?: "detail"|"compact"]' : '';
  return `${c.name}({ ${fields.join(', ')} })${reportNote}`;
}

export function formatAllOpSignatures(): string {
  return OP_CATALOG.map((c) => `- \`${c.mcpTool}\` op=\`${c.op}\` -> \`${formatOpSignature(c.name)}\`: ${c.summary}`).join('\n');
}

// ---- lightweight MCP JSON schema builder (strictly <= 12000 UTF-8 bytes across all 15 tools) ----

export function buildMcpInputSchema(spec: McpToolSpec): Record<string, unknown> {
  const report = { enum: ['detail', 'compact'] };
  if (spec.kind === 'multi') {
    return {
      type: 'object',
      properties: {
        op: { enum: [...(spec.ops ?? [])] },
        args: { type: 'object', additionalProperties: true },
        report,
      },
      required: ['op'],
      additionalProperties: false,
    };
  }
  if (spec.name === 'obs__look') {
    return {
      type: 'object',
      properties: {
        detail: { enum: ['brief', 'standard', 'voxel'], default: 'standard' },
        radius: { type: 'integer', minimum: 1 },
        height: { type: 'integer', minimum: 1 },
        focus: { enum: ['general', 'mining', 'building', 'combat', 'farming'], default: 'general' },
        filter: { type: 'object', additionalProperties: true },
        maxChars: { type: 'integer', minimum: 1 },
        report,
      },
      additionalProperties: false,
    };
  }
  if (spec.name === 'act__nav') {
    return {
      type: 'object',
      properties: {
        target: { type: 'object', additionalProperties: true },
        range: { type: 'number', minimum: 0 },
        allowMine: { type: 'boolean' },
        allowBridge: { type: 'boolean' },
        bridgeBlocks: { anyOf: [{ type: 'string' }, { type: 'object', additionalProperties: true }] },
        profile: { type: 'object', additionalProperties: true },
        maxSteps: { type: 'integer', minimum: 1 },
        maxNodes: { type: 'integer', minimum: 1 },
        thinkTimeoutMs: { type: 'integer', minimum: 1 },
        guards: { type: 'array', items: { type: 'object', additionalProperties: true } },
        budget: { type: 'object', additionalProperties: true },
        report,
      },
      required: ['target'],
      additionalProperties: false,
    };
  }
  // flow__run
  return {
    type: 'object',
    properties: {
      name: { type: 'string' },
      program: { type: 'object', additionalProperties: true },
      params: { type: 'object', additionalProperties: true },
      guards: { type: 'array', items: { type: 'object', additionalProperties: true } },
      budget: { type: 'object', additionalProperties: true },
      idleTimeoutMs: { type: 'integer', minimum: 1, maximum: MAX_FLOW_IDLE_TIMEOUT_MS },
      report,
    },
    additionalProperties: false,
  };
}

// ---- single strict runtime validator ----

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function shapeCompatible(val: unknown, schema: VSchema): boolean {
  switch (schema.kind) {
    case 'any': return true;
    case 'string': return typeof val === 'string';
    case 'number': return typeof val === 'number';
    case 'boolean': return typeof val === 'boolean';
    case 'enum': return schema.values.some((v) => typeof v === typeof val);
    case 'array': return Array.isArray(val);
    case 'record': return isPlainObject(val);
    case 'object': {
      if (!isPlainObject(val)) return false;
      const kindSchema = schema.properties.kind?.schema;
      if (kindSchema?.kind === 'enum') {
        return typeof val.kind === 'string' && kindSchema.values.includes(val.kind);
      }
      return true;
    }
    case 'anyOf': return schema.variants.some((v) => shapeCompatible(val, v));
  }
}

function validateValue(val: unknown, schema: VSchema, path: string): string | null {
  switch (schema.kind) {
    case 'any': return null;
    case 'string':
      if (typeof val !== 'string') return `${path} must be a string`;
      if (schema.minLength !== undefined && val.length < schema.minLength) return `${path} must be non-empty`;
      return null;
    case 'boolean':
      return typeof val === 'boolean' ? null : `${path} must be a boolean`;
    case 'enum':
      return schema.values.includes(val as never) ? null : `${path} must be one of ${schema.values.map((v) => JSON.stringify(v)).join(', ')}`;
    case 'number':
      if (typeof val !== 'number' || !Number.isFinite(val)) return `${path} must be a finite number`;
      if (schema.integer && !Number.isInteger(val)) return `${path} must be an integer`;
      if (schema.min !== undefined && val < schema.min) return `${path} must be >= ${schema.min}`;
      if (schema.max !== undefined && val > schema.max) return `${path} must be <= ${schema.max}`;
      return null;
    case 'array':
      if (!Array.isArray(val)) return `${path} must be an array`;
      if (schema.minItems !== undefined && val.length < schema.minItems) return `${path} must have at least ${schema.minItems} item(s)`;
      if (schema.maxItems !== undefined && val.length > schema.maxItems) return `${path} must have at most ${schema.maxItems} item(s)`;
      for (let i = 0; i < val.length; i += 1) {
        const err = validateValue(val[i], schema.items, `${path}[${i}]`);
        if (err) return err;
      }
      return null;
    case 'record':
      if (!isPlainObject(val)) return `${path} must be an object`;
      if (schema.value) {
        for (const [k, v] of Object.entries(val)) {
          const err = validateValue(v, schema.value, `${path}.${k}`);
          if (err) return err;
        }
      }
      return null;
    case 'object': {
      if (!isPlainObject(val)) return `${path} must be an object`;
      for (const [k, field] of Object.entries(schema.properties)) {
        if (val[k] === undefined) {
          if (field.required) return `missing required field ${path}.${k}`;
          continue;
        }
        const err = validateValue(val[k], field.schema, `${path}.${k}`);
        if (err) return err;
      }
      if (schema.additionalProperties === false) {
        for (const k of Object.keys(val)) {
          if (!(k in schema.properties)) return `unknown field ${path}.${k}`;
        }
      }
      if (schema.refine) return schema.refine(val);
      return null;
    }
    case 'anyOf': {
      const errs: string[] = [];
      for (const variant of schema.variants) {
        const err = validateValue(val, variant, path);
        if (err === null) return null;
        errs.push(err);
      }
      const compatible = schema.variants.filter((v) => shapeCompatible(val, v));
      if (compatible.length === 1) {
        return validateValue(val, compatible[0]!, path) ?? errs[0] ?? `${path} did not match allowed type`;
      }
      if (schema.summary) return `${path} must match ${schema.summary}`;
      return errs[0] ?? `${path} did not match allowed type`;
    }
  }
}

export type ValidateOpResult =
  | { ok: true; opName: string; args: Record<string, unknown> }
  | { ok: false; opName: string; error: string; signature: string };

export function validateOpArgs(opName: string, rawArgs: unknown): ValidateOpResult {
  const contract = OP_BY_NAME.get(opName);
  if (!contract) {
    return { ok: false, opName, error: `unknown operation ${opName}`, signature: opName };
  }
  const args = rawArgs === undefined ? {} : rawArgs;
  if (!isPlainObject(args)) {
    return { ok: false, opName, error: 'args must be an object', signature: formatOpSignature(opName) };
  }
  if ('report' in args) {
    return {
      ok: false,
      opName,
      error: 'args.report is forbidden; pass report at the top level',
      signature: formatOpSignature(opName),
    };
  }
  const err = validateValue(args, contract.schema, 'args');
  if (err) {
    return { ok: false, opName, error: err, signature: formatOpSignature(opName) };
  }
  return { ok: true, opName, args };
}

export type ValidateMcpResult =
  | { ok: true; opName: string; args: Record<string, unknown>; report: 'detail' | 'compact' }
  | { ok: false; opName?: string; error: string; signature?: string };

export function validateMcpCall(mcpName: string, rawPayload: unknown): ValidateMcpResult {
  const spec = MCP_TOOL_BY_NAME.get(mcpName as McpToolName);
  if (!spec) {
    return { ok: false, error: `unknown tool ${mcpName}` };
  }
  const payload = rawPayload === undefined ? {} : rawPayload;
  if (!isPlainObject(payload)) {
    return { ok: false, error: 'tool arguments must be an object' };
  }
  let report: 'detail' | 'compact' = 'detail';
  if ('report' in payload && payload.report !== undefined) {
    if (payload.report !== 'detail' && payload.report !== 'compact') {
      return { ok: false, error: 'top-level report must be "detail" or "compact"' };
    }
    report = payload.report;
  }

  if (spec.kind === 'multi') {
    for (const k of Object.keys(payload)) {
      if (k !== 'op' && k !== 'args' && k !== 'report') {
        return { ok: false, error: `unknown top-level field ${k}; expected { op, args?, report? }` };
      }
    }
    if (typeof payload.op !== 'string' || payload.op.length === 0) {
      return { ok: false, error: `op is required; allowed ops: ${(spec.ops ?? []).join(', ')}` };
    }
    if (!spec.ops?.includes(payload.op)) {
      return { ok: false, error: `invalid op "${payload.op}" for ${spec.name}; allowed ops: ${(spec.ops ?? []).join(', ')}` };
    }
    const opName = `${spec.prefix}.${payload.op}`;
    const validated = validateOpArgs(opName, payload.args);
    if (!validated.ok) return validated;
    return { ok: true, opName, args: validated.args, report };
  }

  const opName = spec.directOp!;
  const rest: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(payload)) {
    if (k === 'report') continue;
    rest[k] = v;
  }
  const validated = validateOpArgs(opName, rest);
  if (!validated.ok) return validated;
  return { ok: true, opName, args: validated.args, report };
}

/** Static-validation check for built-in ops inside Flow IR (unwraps normalized literals; skips dynamic subtrees). */
const STATIC_DYNAMIC = Symbol('dynamic');

function extractStaticLiteral(v: unknown): unknown {
  if (v === null || typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') return v;
  if (Array.isArray(v)) {
    const out: unknown[] = [];
    for (const item of v) {
      const parsed = extractStaticLiteral(item);
      if (parsed === STATIC_DYNAMIC) return STATIC_DYNAMIC;
      out.push(parsed);
    }
    return out;
  }
  if (!isPlainObject(v)) return STATIC_DYNAMIC;
  if ('var' in v || 'query' in v || 'op' in v) return STATIC_DYNAMIC;
  if ('array' in v && Array.isArray(v.array) && Object.keys(v).length === 1) {
    return extractStaticLiteral(v.array);
  }
  if ('object' in v && isPlainObject(v.object) && Object.keys(v).length === 1) {
    return extractStaticLiteral(v.object);
  }
  const out: Record<string, unknown> = {};
  for (const [k, item] of Object.entries(v)) {
    const parsed = extractStaticLiteral(item);
    if (parsed === STATIC_DYNAMIC) return STATIC_DYNAMIC;
    out[k] = parsed;
  }
  return out;
}

export function validateStaticOpArgs(opName: string, rawArgs: unknown): string | null {
  const contract = OP_BY_NAME.get(opName);
  if (!contract) return null;
  const argsObj = rawArgs === undefined ? {} : rawArgs;
  if (!isPlainObject(argsObj)) return `args for ${opName} must be an object`;
  if ('report' in argsObj) return `args.report is forbidden inside ${opName} args; use stmt.report`;
  for (const k of Object.keys(argsObj)) {
    if (!(k in contract.schema.properties)) {
      return `unknown argument ${k} for ${opName}`;
    }
  }
  const resolved: Record<string, unknown> = {};
  let hasDynamic = false;
  for (const [k, field] of Object.entries(contract.schema.properties)) {
    const v = argsObj[k];
    if (v === undefined) {
      if (field.required) return `missing required argument ${k} for ${opName}`;
      continue;
    }
    const literal = extractStaticLiteral(v);
    if (literal === STATIC_DYNAMIC) {
      hasDynamic = true;
      resolved[k] = true;
      continue;
    }
    resolved[k] = literal;
    const err = validateValue(literal, field.schema, `args.${k}`);
    if (err) return err;
  }
  if (contract.schema.refine && (!hasDynamic || Object.keys(resolved).length > 0)) {
    return contract.schema.refine(resolved);
  }
  return null;
}
