// Single source of truth for the fixed 16-tool MCP surface, operation catalog,
// exact runtime/static parameter validation, and per-op signatures.

import { MAX_FLOW_IDLE_TIMEOUT_MS } from './flow.js';

export type McpToolName =
  | 'obs__look'
  | 'obs__query'
  | 'act__nav'
  | 'act__block'
  | 'act__inv'
  | 'act__work'
  | 'act__farm'
  | 'act__entity'
  | 'body__motion'
  | 'body__hand'
  | 'body__window'
  | 'body__session'
  | 'watch'
  | 'flow__run'
  | 'flow__lib'
  | 'memory'
  | 'knowledge';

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
const sAny: VSchema = { kind: 'any' };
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
const FLOW_SCOPE: VSchema = sEnum(['session', 'global']);
const FLOW_SCOPE_ALL: VSchema = sEnum(['session', 'global', 'std']);
const MEMORY_CAPTURE: VSchema = sEnum(['auto', 'pov', 'overview', 'none']);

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
    summary: 'Project local blocks, objects, entities, or macro overviewMap.',
    schema: sObj({
      detail: f(sEnum(['brief', 'standard', 'voxel', 'overviewMap'])),
      radius: f(sNum({ integer: true, min: 1 })),
      height: f(sNum({ integer: true, min: 1 })),
      focus: f(sEnum(['general', 'mining', 'building', 'combat', 'farming'])),
      filter: f(TAG_SELECTOR),
      maxChars: f(sNum({ integer: true, min: 1 })),
      renderImage: f(sBool),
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
  {
    name: 'obs.screenshot', mcpTool: 'obs__query', op: 'screenshot',
    summary: 'Capture a temporary live screenshot PNG (POV on client-mod; local overview map fallback on headless backend) without saving to memory.',
    schema: sObj({
      highRes: f(sBool),
      radius: f(sNum({ integer: true, min: 8, max: 128 })),
    }),
  },
  {
    name: 'obs.blueprint', mcpTool: 'obs__query', op: 'blueprint',
    summary: 'Compile Layer DSL (palette+layers), load .json/.schem/.nbt/.obj, or capture observed world blocks into a reusable blueprint with BOM, inventory diff, and optional 4-view PNG preview.',
    schema: sObj({
      name: f(sStr(1)),
      palette: f(sRec()),
      layers: f(sArr(sAny)),
      file: f(sStr(1)),
      grid: f(sArr(sAny)),
      capture: f(sObj({
        from: f(VEC3, true),
        to: f(VEC3, true),
        maxDim: f(sNum({ integer: true, min: 1, max: 48 })),
      })),
      saveTo: f(sStr(1)),
      renderImage: f(sBool),
      targetHeight: f(sNum({ integer: true, min: 2, max: 48 })),
      maxDim: f(sNum({ integer: true, min: 2, max: 48 })),
      material: f(sStr(1)),
      fillInterior: f(sBool),
    }, {
      refine: (o) => ((o.palette !== undefined && o.layers !== undefined) || o.file !== undefined || o.grid !== undefined || o.capture !== undefined)
        ? null
        : 'one of (palette+layers), file, grid, or capture is required',
    }),
  },

  // ---- act ----
  {
    name: 'act.nav.goto', mcpTool: 'act__nav', op: 'goto', supportsReport: true,
    summary: 'Walk, terrain-plan, or segmented travelTo a target.',
    schema: sObj({
      target: f(TARGET, true),
      mode: f(sEnum(['walkTo', 'travelTo'])),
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
      allowWrongTool: f(sBool),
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
    name: 'act.block.use', mcpTool: 'act__block', op: 'use', supportsReport: true,
    summary: 'Interact with a block (bed sleep/respawn, door, lever, button, cauldron, campfire, portal, etc.).',
    schema: sObj({
      target: f(TARGET, true),
      item: f(ITEM_OR_SELECTOR),
      face: f(FACE),
      sneak: f(sBool),
      autoApproach: f(sBool),
      expectBlock: f(BLOCK_SPEC),
      sleep: f(sBool),
      allowUnsafeBed: f(sBool),
      waitTicks: f(sNum({ integer: true, min: 1, max: 120 })),
      budget: f(ACTION_BUDGET),
    }),
  },
  {
    name: 'act.block.fluid', mcpTool: 'act__block', op: 'fluid', supportsReport: true,
    summary: 'Place or pick up fluids/powder_snow/cauldron liquids using a bucket or glass bottle.',
    schema: sObj({
      target: f(TARGET, true),
      mode: f(sEnum(['place', 'pickup']), true),
      item: f(ITEM_OR_SELECTOR),
      face: f(FACE),
      allowLava: f(sBool),
      autoApproach: f(sBool),
      budget: f(ACTION_BUDGET),
    }),
  },
  {
    name: 'act.inv.equip', mcpTool: 'act__inv', op: 'equip', supportsReport: true,
    summary: 'Equip an item or bestFor tool to hand/offhand/armor/auto or a custom/modded menuSlot.',
    schema: sObj({
      item: f(ITEM_OR_SELECTOR),
      dest: f(sEnum(['hand', 'offhand', 'head', 'chest', 'legs', 'feet', 'auto'])),
      targetMenuSlot: f(sNum({ integer: true, min: 0, max: 255 })),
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
    summary: 'Collect nearby dropped items (and optionally peek for recently seen lost drops).',
    schema: sObj({
      radius: f(sNum({ min: 0 })),
      filter: f(sStr(1)),
      maxPickups: f(sNum({ integer: true, min: 1 })),
      includeLostDrops: f(sBool),
      budget: f(ACTION_BUDGET),
    }),
  },
  {
    name: 'act.inv.transfer', mcpTool: 'act__inv', op: 'transfer', supportsReport: true,
    summary: 'Deposit/withdraw items with any block or entity container (supports offhand/armor/custom slots).',
    schema: sObj({
      target: f(TARGET, true),
      items: f(sArr(ITEM_STACK_FILTER, { minItems: 1 }), true),
      direction: f(sEnum(['deposit', 'withdraw']), true),
      includeOffhand: f(sBool),
      includeArmor: f(sBool),
      sourceSlots: f(sArr(sNum({ integer: true, min: 0 }), { minItems: 1 })),
      targetSlots: f(sArr(sNum({ integer: true, min: 0 }), { minItems: 1 })),
      budget: f(ACTION_BUDGET),
    }),
  },
  {
    name: 'act.inv.consume', mcpTool: 'act__inv', op: 'consume', supportsReport: true,
    summary: 'Eat food or drink potions/milk/honey using server item metadata.',
    schema: sObj({
      item: f(ITEM_OR_SELECTOR),
      hand: f(HAND),
      untilFull: f(sBool),
      maxTicks: f(sNum({ integer: true, min: 1, max: 200 })),
      budget: f(ACTION_BUDGET),
    }),
  },
  {
    name: 'act.inv.drop', mcpTool: 'act__inv', op: 'drop', supportsReport: true,
    summary: 'Drop/toss items from inventory into the world.',
    schema: sObj({
      item: f(ITEM_OR_SELECTOR),
      invSlot: f(sNum({ integer: true, min: 0, max: 40 })),
      count: f(sNum({ integer: true, min: 1 })),
      all: f(sBool),
      aim: f(sAnyOf([VEC3, sObj({ yaw: f(sNum(), true), pitch: f(sNum(), true) }), TARGET], '[x,y,z]|{yaw,pitch}|Target')),
      budget: f(ACTION_BUDGET),
    }, {
      refine: (o) => (o.item !== undefined || o.invSlot !== undefined)
        ? null
        : 'at least one of item or invSlot is required',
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
    name: 'act.work.station', mcpTool: 'act__work', op: 'station', supportsReport: true,
    summary: 'Operate any vanilla or modded GUI workstation (brewing stand, stonecutter, smithing, grindstone, loom, cartography, beacon, etc.) via dynamic slot introspection.',
    schema: sObj({
      target: f(TARGET, true),
      inputs: f(sArr(sObj({
        item: f(sStr(1), true),
        count: f(sNum({ integer: true, min: 1, max: 64 })),
        slot: f(sNum({ integer: true, min: 0 })),
        section: f(sStr(1)),
        mode: f(sEnum(['add', 'ensure_at_least'])),
      }))),
      button: f(sNum({ integer: true, min: 0 })),
      buttons: f(sArr(sNum({ integer: true, min: 0 }), { minItems: 1 })),
      selectOutputItem: f(sStr(1)),
      rename: f(sStr()),
      waitOutput: f(sObj({
        slot: f(sNum({ integer: true, min: 0 })),
        section: f(sStr(1)),
        item: f(sStr(1)),
        timeoutMs: f(sNum({ integer: true, min: 100, max: 30000 })),
      })),
      waitDataSlot: f(sObj({
        index: f(sNum({ integer: true, min: 0 }), true),
        eq: f(sNum({ integer: true })),
        min: f(sNum({ integer: true })),
        max: f(sNum({ integer: true })),
        timeoutMs: f(sNum({ integer: true, min: 100, max: 30000 })),
      })),
      take: f(sAnyOf([
        sBool,
        sArr(sObj({
          slot: f(sNum({ integer: true, min: 0 })),
          section: f(sStr(1)),
          count: f(sNum({ integer: true, min: 1 })),
        }), { minItems: 1 }),
      ], 'boolean|Array<{slot?,section?,count?}>')),
      close: f(sBool),
      autoApproach: f(sBool),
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
  {
    name: 'act.entity.combat', mcpTool: 'act__entity', op: 'combat', supportsReport: true,
    summary: 'Lock onto a target entity, maintain configurable engagement distance/strafe, optionally block with shield, and attack.',
    schema: sObj({
      target: f(ENTITY_TARGET),
      entityId: f(sNum({ integer: true })),
      weapon: f(ITEM_OR_SELECTOR),
      mode: f(sEnum(['melee', 'ranged', 'auto'])),
      minRange: f(sNum({ min: 0 })),
      maxRange: f(sNum({ min: 0.5 })),
      preferredRange: f(sNum({ min: 0.5 })),
      strafe: f(sEnum(['left', 'right', 'alternate', 'none'])),
      useShield: f(sBool),
      attackCooldownThreshold: f(sNum({ min: 0, max: 1 })),
      retreatHp: f(sNum({ min: 0 })),
      maxAttacks: f(sNum({ integer: true, min: 1, max: 100 })),
      maxTicks: f(sNum({ integer: true, min: 1 })),
      guards: f(sArr(GUARD_INPUT)),
      budget: f(ACTION_BUDGET),
    }, {
      refine: (o) => ((o.target !== undefined) !== (o.entityId !== undefined))
        ? null
        : 'exactly one of target or entityId is required',
    }),
  },
  {
    name: 'act.entity.interact', mcpTool: 'act__entity', op: 'interact', supportsReport: true,
    summary: 'Approach and interact with an entity (shear, milk, breed, tame, saddle, mount boat/minecart/horse) or dismount.',
    schema: sObj({
      target: f(ENTITY_TARGET),
      entityId: f(sNum({ integer: true })),
      item: f(ITEM_OR_SELECTOR),
      hand: f(HAND),
      sneak: f(sBool),
      dismount: f(sBool),
      autoApproach: f(sBool),
      range: f(sNum({ min: 0.5 })),
      budget: f(ACTION_BUDGET),
    }, {
      refine: (o) => (o.dismount === true || o.target !== undefined || o.entityId !== undefined)
        ? null
        : 'target, entityId, or dismount:true is required',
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
        aim: f(sAnyOf([sObj({ pos: f(VEC3, true) }), sObj({ entityId: f(sNum({ integer: true }), true) })], '{pos}|{entityId}')),
        slot: f(sNum({ integer: true, min: 0, max: 8 })),
        press: f(sBool),
        yawDelta: f(sNum({ min: -180, max: 180 })),
        pitchDelta: f(sNum({ min: -180, max: 180 })),
        hand: f(sEnum(['none', 'attack', 'use'])),
      }, { refine: (c) => c.aim && (c.yawDelta !== undefined || c.pitchDelta !== undefined)
        ? 'aim cannot be combined with yawDelta/pitchDelta'
        : c.press && (!c.hand || c.hand === 'none') ? 'press requires attack or use' : null }),
      { minItems: 1, maxItems: 80 }), true),
    }, { refine: (o) => (o.streamId as string)?.length > 96 || Array.isArray(o.chunks) && o.chunks.reduce((sum, chunk) => sum + chunk.ticks, 0) > 80 ? 'streamId <=96 characters, batch <=80 ticks' : null }),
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
    summary: 'Track an entity (center or predicted lead point) for bounded ticks.',
    schema: sObj({
      entityId: f(sNum({ integer: true }), true),
      ticks: f(sNum({ integer: true, min: 1 })),
      aimMode: f(sEnum(['center', 'lead'])),
      projectileSpeed: f(sNum({ min: 0.01 })),
      gravity: f(sNum({ min: 0 })),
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
    summary: 'Mine block at exact pos with strict LOS and correct-tool check (pass allowWrongTool:true to force).',
    schema: sObj({
      pos: f(VEC3, true),
      face: f(FACE),
      allowWrongTool: f(sBool),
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
    summary: 'Hold hand item for bounded ticks, optionally aiming continuously.',
    schema: sObj({
      hand: f(HAND),
      ticks: f(sNum({ integer: true, min: 1 })),
      aim: f(sAnyOf([
        sObj({
          entityId: f(sNum({ integer: true }), true),
          aimMode: f(sEnum(['center', 'lead'])),
          projectileSpeed: f(sNum({ min: 0.01 })),
          gravity: f(sNum({ min: 0 })),
        }),
        sObj({ pos: f(VEC3, true) }),
      ], '{entityId,aimMode?,projectileSpeed?,gravity?}|{pos}')),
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
    summary: 'Register ordinary (predicate/timer/at_tick/any_of) or session rule watch. Session uses onTrigger ("record"|"stop"|"runFlow") + ifBusy ("keepRunning"|"queueAfter"|"interruptNow") + repeat ("once"|"untilReset").',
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
    summary: 'Await watches, until expression, or join an async flow job (jobId or ids:["flow:<jobId>"]).',
    schema: sObj({
      ids: f(sArr(sStr(1))),
      jobId: f(sStr(1)),
      until: f(EXPR_LIKE),
      maxTicks: f(sNum({ integer: true, min: 1 })),
      guards: f(sArr(ANY_OBJ)),
    }, {
      refine: (o) => {
        const isJobJoin = typeof o.jobId === 'string'
          || (Array.isArray(o.ids) && o.ids.some((id) => typeof id === 'string' && id.startsWith('flow:')));
        if (!isJobJoin && o.maxTicks === undefined) {
          return 'missing required field args.maxTicks';
        }
        return null;
      },
    }),
  },

  // ---- flow ----
  {
    name: 'flow.run', mcpTool: 'flow__run', op: 'run', supportsReport: true,
    summary: 'Run active named Flow or inline FlowProgram (name XOR program). Set async:true to run in background while keeping non-body tools usable.',
    schema: sObj({
      name: f(sStr(1)),
      program: f(ANY_OBJ),
      params: f(sRec()),
      guards: f(sArr(GUARD_INPUT)),
      budget: f(FLOW_BUDGET),
      idleTimeoutMs: f(sNum({ integer: true, min: 1, max: MAX_FLOW_IDLE_TIMEOUT_MS })),
      async: f(sBool),
    }, {
      refine: (o) => ((o.name !== undefined) !== (o.program !== undefined))
        ? null
        : 'exactly one of name or program is required',
    }),
  },
  {
    name: 'flow.define', mcpTool: 'flow__lib', op: 'define',
    summary: 'Define/overwrite lib.agent.* Flow or lib.guard.* Guard (scope: session|global, default session).',
    schema: sObj({
      program: f(ANY_OBJ),
      guard: f(ANY_OBJ),
      scope: f(FLOW_SCOPE),
    }, {
      refine: (o) => ((o.program !== undefined) !== (o.guard !== undefined))
        ? null
        : 'exactly one of program or guard is required',
    }),
  },
  {
    name: 'flow.remove', mcpTool: 'flow__lib', op: 'remove',
    summary: 'Delete a session or global Flow/Guard by name (built-in stdlib is read-only).',
    schema: sObj({
      name: f(sStr(1), true),
      scope: f(FLOW_SCOPE),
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
    summary: 'List flows, guards (session/global/std), and recent async jobs.',
    schema: sObj({
      scope: f(FLOW_SCOPE_ALL),
    }),
  },
  {
    name: 'flow.inspect', mcpTool: 'flow__lib', op: 'inspect',
    summary: 'Inspect one Flow or Guard definition and its params/IR.',
    schema: sObj({
      name: f(sStr(1), true),
      scope: f(FLOW_SCOPE_ALL),
    }),
  },

  // ---- memory (world-scoped image + structured memory) ----
  {
    name: 'memory.put', mcpTool: 'memory', op: 'put',
    summary: 'Create/update a world-scoped memory entry (coords, note, tags, optional captured image).',
    schema: sObj({
      id: f(sStr(1)),
      title: f(sStr(1), true),
      note: f(sStr(), true),
      tags: f(sArr(sStr(1))),
      pos: f(VEC3),
      dim: f(sStr(1)),
      capture: f(MEMORY_CAPTURE),
      imageFile: f(sStr(1)),
    }),
  },
  {
    name: 'memory.list', mcpTool: 'memory', op: 'list',
    summary: 'Search world memory index by query/tags/dim/near+radius (lightweight, no images).',
    schema: sObj({
      query: f(sStr()),
      tags: f(sArr(sStr(1))),
      dim: f(sStr(1)),
      near: f(VEC3),
      radius: f(sNum({ min: 0 })),
      limit: f(sNum({ integer: true, min: 1, max: 200 })),
    }),
  },
  {
    name: 'memory.get', mcpTool: 'memory', op: 'get',
    summary: 'Read one world memory entry by id, including its saved image when present.',
    schema: sObj({
      id: f(sStr(1), true),
      includeImage: f(sBool),
    }),
  },
  {
    name: 'memory.delete', mcpTool: 'memory', op: 'delete',
    summary: 'Delete a world memory entry and its saved image.',
    schema: sObj({
      id: f(sStr(1), true),
    }),
  },

  // ---- knowledge (global cross-world experience + read-only specs) ----
  {
    name: 'knowledge.put', mcpTool: 'knowledge', op: 'put',
    summary: 'Create/update a global cross-world experience entry.',
    schema: sObj({
      id: f(sStr(1)),
      title: f(sStr(1), true),
      when: f(sStr()),
      tags: f(sArr(sStr(1))),
      content: f(sStr(), true),
    }),
  },
  {
    name: 'knowledge.list', mcpTool: 'knowledge', op: 'list',
    summary: 'Search global knowledge index (id, title, when, tags; no full content).',
    schema: sObj({
      query: f(sStr()),
      tags: f(sArr(sStr(1))),
      limit: f(sNum({ integer: true, min: 1, max: 200 })),
    }),
  },
  {
    name: 'knowledge.get', mcpTool: 'knowledge', op: 'get',
    summary: 'Read a global knowledge entry by id.',
    schema: sObj({
      id: f(sStr(1), true),
    }),
  },
  {
    name: 'knowledge.delete', mcpTool: 'knowledge', op: 'delete',
    summary: 'Delete a global knowledge entry by id.',
    schema: sObj({
      id: f(sStr(1), true),
    }),
  },
  {
    name: 'knowledge.spec', mcpTool: 'knowledge', op: 'spec',
    summary: 'Read a built-in read-only system spec (default: "flow-ir-spec").',
    schema: sObj({
      name: f(sStr(1)),
    }),
  },
];

export const OP_BY_NAME: ReadonlyMap<string, OpContract> = new Map(OP_CATALOG.map((c) => [c.name, c]));

export const MCP_TOOLS: readonly McpToolSpec[] = [
  {
    name: 'obs__look', title: 'obs__look', kind: 'direct', directOp: 'obs.look',
    description: 'Observe nearby world at brief/standard/voxel/overviewMap LOD. Ex: {"detail":"standard","focus":"mining"}.',
  },
  {
    name: 'obs__query', title: 'obs__query', kind: 'multi', prefix: 'obs',
    ops: ['inventory', 'inspect', 'raycast', 'recipes', 'memory', 'screenshot', 'inspect_view', 'pixel_raycast', 'blueprint'],
    description: 'Read inventory, inspect, raycast, recipes, memory, screenshot (temp live PNG), inspect_view, pixel_raycast, or blueprint (Layer DSL/.schem/.nbt/world capture + BOM & 4-view PNG).',
  },
  {
    name: 'act__nav', title: 'act__nav', kind: 'direct', directOp: 'act.nav.goto',
    description: 'Navigate to a semantic target (pure walk or bounded allowMine/allowBridge). Ex: {"target":{"kind":"cell","pos":[0,64,0]}}.',
  },
  {
    name: 'act__block', title: 'act__block', kind: 'multi', prefix: 'act.block',
    ops: ['mine', 'place', 'use', 'fluid'],
    description: 'Block & fluid actions: mine, place, use (bed/door/lever/cauldron/etc.), fluid (bucket/bottle place/pickup). Ex: {"op":"mine","args":{"target":{"kind":"cell","pos":[1,64,0]}}}.',
  },
  {
    name: 'act__inv', title: 'act__inv', kind: 'multi', prefix: 'act.inv',
    ops: ['equip', 'distribute', 'collect', 'transfer', 'consume', 'drop'],
    description: 'Inventory actions: equip (hand/offhand/armor/auto/menuSlot), distribute, collect, transfer, consume (eat/drink), drop. Ex: {"op":"equip","args":{"bestFor":{"kind":"cell","pos":[1,64,0]}}}.',
  },
  {
    name: 'act__work', title: 'act__work', kind: 'multi', prefix: 'act.work',
    ops: ['craft', 'smelt_load', 'smelt_take', 'enchant', 'anvil', 'trade', 'strip', 'station'],
    description: 'Workstations & trade: craft, smelt_load (input/fuel/mode/watch), smelt_take, enchant, anvil, trade, strip, station (universal GUI: brewing/stonecutter/smithing/etc.). Ex: {"op":"trade","args":{"target":{"kind":"entity","id":42},"index":0}}.',
  },
  {
    name: 'act__farm', title: 'act__farm', kind: 'multi', prefix: 'act.farm',
    ops: ['till', 'plant', 'harvest'],
    description: 'Farming actions: till, plant, harvest. Ex: {"op":"plant","args":{"target":{"kind":"cell","pos":[1,64,0]},"seed":"minecraft:wheat_seeds"}}.',
  },
  {
    name: 'act__entity', title: 'act__entity', kind: 'multi', prefix: 'act.entity',
    ops: ['combat', 'interact'],
    description: 'Entity actions: combat (lock target, keep distance/strafe, shield, melee/ranged attack), interact (shear/milk/breed/tame/mount/dismount). Ex: {"op":"combat","args":{"entityId":42,"mode":"melee"}}.',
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
    description: 'Async watches & session rules: add (non-blocking alerts/reflexes), remove, list, await (blocking; pass jobId to join async flow). Session: onTrigger(record|stop|runFlow) + ifBusy(keepRunning|queueAfter|interruptNow).',
  },
  {
    name: 'flow__run', title: 'flow__run', kind: 'direct', directOp: 'flow.run',
    description: 'Run active named Flow or inline FlowProgram (name XOR program). Discover lib.std.* via flow__lib list; async:true runs in background (join via watch await jobId); overrideReflex:true preempts active reflex.',
  },
  {
    name: 'flow__lib', title: 'flow__lib', kind: 'multi', prefix: 'flow',
    ops: ['define', 'remove', 'validate', 'list', 'inspect'],
    description: 'Flow/guard library (scope: session|global, default session): define, remove, validate, list, inspect. Read knowledge(op="spec") for Flow IR.',
  },
  {
    name: 'memory', title: 'memory', kind: 'multi', prefix: 'memory',
    ops: ['put', 'list', 'get', 'delete'],
    description: 'World-scoped memory (coords, notes, tags, optional image): put, list (index/spatial search), get (full + image), delete.',
  },
  {
    name: 'knowledge', title: 'knowledge', kind: 'multi', prefix: 'knowledge',
    ops: ['put', 'list', 'get', 'delete', 'spec'],
    description: 'Global cross-world experience (put/list/get/delete) & read-only system spec (op="spec", default "flow-ir-spec").',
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

// ---- lightweight MCP JSON schema builder (strictly <= 12000 UTF-8 bytes across all 17 tools) ----

const OVERRIDE_REFLEX_TOOLS = new Set<McpToolName>([
  'act__nav',
  'act__block',
  'act__inv',
  'act__work',
  'act__farm',
  'act__entity',
  'body__motion',
  'body__hand',
  'body__window',
  'flow__run',
]);

export function buildMcpInputSchema(spec: McpToolSpec): Record<string, unknown> {
  const report = { enum: ['detail', 'compact'] };
  const overrideField = OVERRIDE_REFLEX_TOOLS.has(spec.name) ? { overrideReflex: { type: 'boolean' } } : {};
  if (spec.kind === 'multi') {
    return {
      type: 'object',
      properties: {
        op: { enum: [...(spec.ops ?? [])] },
        args: { type: 'object', additionalProperties: true },
        ...overrideField,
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
        detail: { enum: ['brief', 'standard', 'voxel', 'overviewMap'], default: 'standard' },
        radius: { type: 'integer', minimum: 1 },
        height: { type: 'integer', minimum: 1 },
        focus: { enum: ['general', 'mining', 'building', 'combat', 'farming'], default: 'general' },
        filter: { type: 'object', additionalProperties: true },
        maxChars: { type: 'integer', minimum: 1 },
        renderImage: { type: 'boolean' },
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
        mode: { enum: ['walkTo', 'travelTo'] },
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
        ...overrideField,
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
      async: { type: 'boolean' },
      ...overrideField,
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
  | { ok: true; opName: string; args: Record<string, unknown>; report: 'detail' | 'compact'; overrideReflex?: boolean }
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
  const allowOverride = OVERRIDE_REFLEX_TOOLS.has(spec.name);
  let overrideReflex = false;
  if ('overrideReflex' in payload && payload.overrideReflex !== undefined) {
    if (!allowOverride) {
      return { ok: false, error: `overrideReflex is not supported on ${spec.name}` };
    }
    if (typeof payload.overrideReflex !== 'boolean') {
      return { ok: false, error: 'top-level overrideReflex must be a boolean' };
    }
    overrideReflex = payload.overrideReflex;
  }

  if (spec.kind === 'multi') {
    for (const k of Object.keys(payload)) {
      if (k !== 'op' && k !== 'args' && k !== 'report' && !(allowOverride && k === 'overrideReflex')) {
        const expected = allowOverride ? '{ op, args?, overrideReflex?, report? }' : '{ op, args?, report? }';
        return { ok: false, error: `unknown top-level field ${k}; expected ${expected}` };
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
    return { ok: true, opName, args: validated.args, report, ...(overrideReflex ? { overrideReflex: true } : {}) };
  }

  const opName = spec.directOp!;
  const rest: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(payload)) {
    if (k === 'report' || (allowOverride && k === 'overrideReflex')) continue;
    rest[k] = v;
  }
  const validated = validateOpArgs(opName, rest);
  if (!validated.ok) return validated;
  return { ok: true, opName, args: validated.args, report, ...(overrideReflex ? { overrideReflex: true } : {}) };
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
