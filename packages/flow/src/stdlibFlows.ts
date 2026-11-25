import type { FlowProgram } from '@mc-agent/schema';

// Declarative built-in flows (spec §8.2). They use the same schema as user-authored IR.
export const BLUEPRINT3D: FlowProgram = {
  name: 'lib.std.blueprint3d',
  params: {
    origin: { kind: 'vec3', required: true },
    grid: { kind: 'array', required: true, items: { kind: 'array', items: { kind: 'array', items: { kind: 'block_spec' } } } },
    extraGuards: { kind: 'array', items: { kind: 'guard_spec' }, default: [] },
  },
  steps: [
    { op: 'let', name: 'cells', value: { op: 'grid3d_expand', origin: { var: 'origin' }, grid: { var: 'grid' }, order: 'y_asc_nearest', skipNull: true } },
    {
      op: 'guard',
      invariants: [
        { id: 'hp_safe', when: { op: '>=', args: [{ query: { kind: 'self', field: 'hp' } }, 8] } },
        { id: 'no_hostile', when: { op: '>', args: [{ query: { kind: 'nearest_hostile_dist' } }, 6] } },
        { id: 'no_lava', when: { op: '==', args: [{ query: { kind: 'hazard_adjacent', kindFilter: 'lava' } }, false] } },
      ],
      extraInvariants: { var: 'extraGuards' },
      body: [{
        op: 'for_each', source: { var: 'cells' }, as: 'cell', onItemFail: 'abort',
        body: [{
          op: 'branch',
          cond: { query: { kind: 'match_block', pos: { var: 'cell.pos' }, expect: { var: 'cell.spec' } } },
          then: [],
          else: [
            { op: 'call', action: 'act.block.place', args: { target: { object: { kind: 'cell', pos: { var: 'cell.pos' } } }, block: { var: 'cell.spec' }, autoApproach: true, replaceExisting: true }, report: 'compact' },
            { op: 'assert', predicate: { query: { kind: 'match_block', pos: { var: 'cell.pos' }, expect: { var: 'cell.spec' } } }, retries: 1, onFail: 'abort' },
          ],
        }],
      }],
    },
  ],
};

export const MINE_CLUSTER: FlowProgram = {
  name: 'lib.std.mine_cluster',
  params: { handle: { kind: 'string', required: true } },
  steps: [{
    op: 'guard',
    invariants: [
      { id: 'hp_safe', when: { op: '>=', args: [{ query: { kind: 'self', field: 'hp' } }, 8] } },
      { id: 'no_lava_near', when: { op: '==', args: [{ query: { kind: 'hazard_adjacent', kindFilter: 'lava' } }, false] } },
    ],
    body: [
      { op: 'for_each', source: { query: { kind: 'object_cells', handle: { var: 'handle' } } }, as: 'cell', onItemFail: 'continue',
        body: [{ op: 'call', action: 'act.block.mine', args: { target: { object: { kind: 'cell', pos: { var: 'cell.pos' } } }, breakThrough: true }, report: 'compact' }] },
      { op: 'call', action: 'act.inv.collect', args: { radius: 8, maxPickups: 16 }, report: 'compact' },
    ],
  }],
};

export const STAIRCASE_DOWN: FlowProgram = {
  name: 'lib.std.staircase_down',
  params: {
    facing: { kind: 'cardinal_dir', required: true },
    targetY: { kind: 'integer', required: true },
    maxSteps: { kind: 'integer', default: 128 },
    floorBlock: { kind: 'string', default: 'minecraft:cobblestone' },
  },
  steps: [
    { op: 'let', name: 'b', value: { op: 'basis', args: [{ var: 'facing' }] } },
    { op: 'let', name: 'cur', value: { query: { kind: 'self', field: 'feet_cell' } } },
    {
      op: 'guard',
      invariants: [
        { id: 'hp_safe', when: { op: '>=', args: [{ query: { kind: 'self', field: 'hp' } }, 10] } },
        { id: 'no_hostile', when: { op: '>', args: [{ query: { kind: 'nearest_hostile_dist' } }, 6] } },
        { id: 'no_lava_near', when: { op: '==', args: [{ query: { kind: 'hazard_adjacent', kindFilter: 'lava' } }, false] } },
      ],
      body: [{
        op: 'loop',
        maxIters: { var: 'maxSteps' },
        until: { op: '<=', args: [{ op: 'at', args: [{ query: { kind: 'self', field: 'feet_cell' } }, 1] }, { var: 'targetY' }] },
        body: [
          { op: 'let', name: 'nextFeet', value: { op: 'vec_add', args: [{ var: 'cur' }, { op: 'vec_sub', args: [{ var: 'b.fwd' }, { var: 'b.up' }] }] } },
          { op: 'for_each', source: { array: [2, 1, 0] }, as: 'dy', body: [
            { op: 'let', name: 'cell', value: { op: 'vec_add', args: [{ var: 'nextFeet' }, { op: 'vec_scale', args: [{ var: 'b.up' }, { var: 'dy' }] }] } },
            { op: 'branch', cond: { query: { kind: 'block_prop', pos: { var: 'cell' }, prop: 'is_air' } }, then: [], else: [
              { op: 'assert', predicate: { op: '==', args: [{ query: { kind: 'block_prop', pos: { var: 'cell' }, prop: 'is_fluid' } }, false] }, message: 'fluid ahead in tunnel', onFail: 'abort' },
              { op: 'call', action: 'act.block.mine', args: { target: { object: { kind: 'cell', pos: { var: 'cell' } } }, autoApproach: false, breakThrough: false, equipBest: true }, report: 'compact' },
            ] },
          ] },
          { op: 'let', name: 'floorPos', value: { op: 'vec_sub', args: [{ var: 'nextFeet' }, { var: 'b.up' }] } },
          { op: 'branch', cond: { query: { kind: 'block_prop', pos: { var: 'floorPos' }, prop: 'is_solid' } }, then: [], else: [
            { op: 'call', action: 'act.block.place', args: { target: { object: { kind: 'cell', pos: { var: 'floorPos' } } }, block: { object: { id: { var: 'floorBlock' } } }, autoApproach: false }, report: 'compact' },
          ] },
          { op: 'call', action: 'body.motion.walk', args: { target: { object: { kind: 'cell', pos: { var: 'nextFeet' } } }, range: 0.45 } },
          { op: 'let', name: 'cur', value: { var: 'nextFeet' } },
        ],
      }],
    },
  ],
};

export const FARM_CYCLE: FlowProgram = {
  name: 'lib.std.farm_cycle',
  params: { handle: { kind: 'string', required: true }, seed: { kind: 'string', default: 'minecraft:wheat_seeds' } },
  steps: [{
    op: 'for_each', source: { query: { kind: 'object_cells', handle: { var: 'handle' } } }, as: 'cell', onItemFail: 'continue',
    body: [{
      op: 'branch',
      cond: { query: { kind: 'match_block', pos: { var: 'cell.pos' }, expect: { object: { id: 'minecraft:wheat', props: { object: { age: '7' } } } } } },
      then: [{ op: 'call', action: 'act.farm.harvest', args: { target: { object: { kind: 'cell', pos: { var: 'cell.pos' } } } }, report: 'compact' }],
      else: [{ op: 'call', action: 'act.farm.plant', args: { target: { object: { kind: 'cell', pos: { var: 'cell.pos' } } }, seed: { var: 'seed' } }, report: 'compact' }],
    }],
  }],
};

export const WOOD_STRIP: FlowProgram = {
  name: 'lib.std.wood_strip',
  params: { handle: { kind: 'string', required: true } },
  steps: [
    { op: 'call', action: 'act.inv.equip', args: { item: { object: { kind: 'any_of', ids: { array: ['minecraft:iron_axe', 'minecraft:diamond_axe', 'minecraft:stone_axe', 'minecraft:wooden_axe'] } } } }, report: 'compact' },
    { op: 'for_each', source: { query: { kind: 'object_cells', handle: { var: 'handle' } } }, as: 'cell', onItemFail: 'continue',
      body: [{ op: 'call', action: 'body.hand.use_block', args: { target: { object: { kind: 'cell', pos: { var: 'cell.pos' } } } }, report: 'compact' }] },
  ],
};

export const SMELT_PIPELINE: FlowProgram = {
  name: 'lib.std.smelt_pipeline',
  params: {
    furnaces: { kind: 'array', items: { kind: 'vec3' }, required: true },
    input: { kind: 'string', required: true },
    fuel: { kind: 'string', required: true },
  },
  steps: [{
    op: 'for_each', source: { var: 'furnaces' }, as: 'furnace', body: [{
      op: 'call', action: 'act.work.smelt_load',
      args: { target: { object: { kind: 'cell', pos: { var: 'furnace' } } }, input: { object: { item: { var: 'input' }, count: 1 } }, fuel: { object: { item: { var: 'fuel' }, count: 1 } } },
      report: 'compact',
    }],
  }],
};

export const PARKOUR_JUMP: FlowProgram = {
  name: 'lib.std.parkour_jump',
  params: { target: { kind: 'target', required: true } },
  steps: [
    { op: 'call', action: 'body.motion.aim', args: { target: { var: 'target' } } },
    { op: 'call', action: 'body.motion.steer', args: { controls: { object: { forward: true, sprint: true } }, ticks: 20 } },
    { op: 'call', action: 'body.motion.steer', args: { controls: { object: { forward: true, sprint: true, jump: true } }, ticks: 10 } },
    { op: 'assert', predicate: { query: { kind: 'self', field: 'on_ground' } }, retries: 2, onFail: 'abort' },
  ],
};

export const COMBAT_MELEE: FlowProgram = {
  name: 'lib.std.combat_melee',
  params: { entityId: { kind: 'integer', required: true } },
  steps: [{
    op: 'guard',
    invariants: [{ id: 'hp_safe', when: { op: '>=', args: [{ query: { kind: 'self', field: 'hp' } }, 6] } }],
    body: [{
      op: 'loop', maxIters: 40, until: { op: '==', args: [{ query: { kind: 'entity_alive', entityId: { var: 'entityId' } } }, false] },
      body: [
        { op: 'call', action: 'body.motion.walk', args: { target: { object: { kind: 'entity', id: { var: 'entityId' } } }, range: 2.8 } },
        { op: 'call', action: 'body.hand.attack', args: { entityId: { var: 'entityId' } } },
      ],
    }],
  }],
};

export const STDLIB_FLOWS = Object.freeze({
  'lib.std.blueprint3d': BLUEPRINT3D,
  'lib.std.mine_cluster': MINE_CLUSTER,
  'lib.std.staircase_down': STAIRCASE_DOWN,
  'lib.std.farm_cycle': FARM_CYCLE,
  'lib.std.wood_strip': WOOD_STRIP,
  'lib.std.smelt_pipeline': SMELT_PIPELINE,
  'lib.std.parkour_jump': PARKOUR_JUMP,
  'lib.std.combat_melee': COMBAT_MELEE,
});
