import type { Expr, FlowProgram, GuardSpec } from '@mc-agent/schema';

const noHostile: GuardSpec = {
  id: 'no_hostile',
  when: { op: '>', args: [{ query: { kind: 'nearest_hostile_dist' } }, 6] },
  onUnknown: 'ignore',
};

// Declarative built-in flows (spec §8.2). They use the same schema as user-authored IR.
const bpStand = (pos: Expr): Expr => ({ op: 'vec_add', args: [pos, { array: [0, 1, 0] }] });
const bpHead = (pos: Expr): Expr => ({ op: 'vec_add', args: [pos, { array: [0, 2, 0] }] });

export const BLUEPRINT3D: FlowProgram = {
  name: 'lib.std.blueprint3d',
  params: {
    origin: { kind: 'vec3', required: true },
    grid: { kind: 'array', required: true, items: { kind: 'array', items: { kind: 'array', items: { kind: 'block_spec', nullable: true } } } },
    useScaffolding: { kind: 'boolean', default: true },
    extraGuards: { kind: 'array', items: { kind: 'guard_spec' }, default: [] },
  },
  steps: [
    { op: 'let', name: 'cells', value: { op: 'grid3d_expand', origin: { var: 'origin' }, grid: { var: 'grid' }, order: 'y_asc_nearest', skipNull: true } },
    {
      op: 'guard',
      invariants: [
        { id: 'hp_safe', when: { op: '>=', args: [{ query: { kind: 'self', field: 'hp' } }, 8] } },
        noHostile,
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
            // Candidate scaffolding stands: already-placed solid lower blueprint cells with
            // 2-high headroom above them, non-overlapping with target, within reach (<= 4.2).
            {
              op: 'let',
              name: 'scaffolds',
              value: {
                op: 'sort_by',
                source: {
                  op: 'filter',
                  source: { var: 'cells' },
                  as: 'c',
                  expr: {
                    op: 'and',
                    args: [
                      { op: '<', args: [{ op: 'at', args: [{ var: 'c.pos' }, 1] }, { op: 'at', args: [{ var: 'cell.pos' }, 1] }] },
                      { op: '==', args: [{ query: { kind: 'block_prop', pos: { var: 'c.pos' }, prop: 'is_solid' } }, true] },
                      { op: '==', args: [{ query: { kind: 'block_prop', pos: bpStand({ var: 'c.pos' }), prop: 'is_air' } }, true] },
                      { op: '==', args: [{ query: { kind: 'block_prop', pos: bpHead({ var: 'c.pos' }), prop: 'is_air' } }, true] },
                      { op: '!=', args: [bpStand({ var: 'c.pos' }), { var: 'cell.pos' }] },
                      { op: '!=', args: [bpHead({ var: 'c.pos' }), { var: 'cell.pos' }] },
                      { op: '<=', args: [{ op: 'dist', args: [bpStand({ var: 'c.pos' }), { var: 'cell.pos' }] }, 4.2] },
                    ],
                  },
                },
                as: 'c',
                expr: { op: 'dist', args: [bpStand({ var: 'c.pos' }), { var: 'cell.pos' }] },
                order: 'asc',
              },
            },
            // Proactively climb onto freshly placed lower blocks when building >= 3 blocks above feet.
            {
              op: 'branch',
              cond: {
                op: 'and',
                args: [
                  { var: 'useScaffolding' },
                  { op: '>=', args: [{ op: '-', args: [{ op: 'at', args: [{ var: 'cell.pos' }, 1] }, { op: 'at', args: [{ query: { kind: 'self', field: 'feet_cell' } }, 1] }] }, 3] },
                  { op: '>', args: [{ op: 'len', args: [{ var: 'scaffolds' }] }, 0] },
                ],
              },
              onUnknown: 'skip',
              then: [{
                op: 'try',
                body: [
                  { op: 'let', name: 'topScaf', value: { op: 'at', args: [{ var: 'scaffolds' }, 0] } },
                  { op: 'call', action: 'act.nav.goto', args: { target: { object: { kind: 'cell', pos: bpStand({ var: 'topScaf.pos' }) } }, range: 0.5, allowMine: false, allowBridge: false }, report: 'compact' },
                ],
                catch: [],
              }],
              else: [],
            },
            {
              op: 'try',
              body: [
                { op: 'call', action: 'act.block.place', args: { target: { object: { kind: 'cell', pos: { var: 'cell.pos' } } }, block: { var: 'cell.spec' }, autoApproach: true, replaceExisting: true }, report: 'compact' },
              ],
              catch: [{
                op: 'branch',
                cond: { op: 'and', args: [{ var: 'useScaffolding' }, { op: '>', args: [{ op: 'len', args: [{ var: 'scaffolds' }] }, 0] }] },
                onUnknown: 'skip',
                then: [{
                  op: 'for_each',
                  source: { var: 'scaffolds' },
                  as: 'scaf',
                  indexAs: 'scafIdx',
                  onItemFail: 'continue',
                  body: [{
                    op: 'branch',
                    cond: {
                      op: 'and',
                      args: [
                        { op: '<', args: [{ var: 'scafIdx' }, 3] },
                        { op: '==', args: [{ query: { kind: 'match_block', pos: { var: 'cell.pos' }, expect: { var: 'cell.spec' } } }, false] },
                      ],
                    },
                    onUnknown: 'skip',
                    then: [
                      { op: 'call', action: 'act.nav.goto', args: { target: { object: { kind: 'cell', pos: bpStand({ var: 'scaf.pos' }) } }, range: 0.5, allowMine: false, allowBridge: false }, report: 'compact' },
                      { op: 'call', action: 'act.block.place', args: { target: { object: { kind: 'cell', pos: { var: 'cell.pos' } } }, block: { var: 'cell.spec' }, autoApproach: false, replaceExisting: true }, report: 'compact' },
                    ],
                    else: [],
                  }],
                }],
                else: [],
              }],
            },
            { op: 'assert', predicate: { query: { kind: 'match_block', pos: { var: 'cell.pos' }, expect: { var: 'cell.spec' } } }, retries: 1, onFail: 'abort' },
          ],
        }],
      }],
    },
  ],
};

export const MINE_CLUSTER: FlowProgram = {
  name: 'lib.std.mine_cluster',
  params: {
    handle: { kind: 'string', required: true },
    expandVein: { kind: 'boolean', default: true },
    extraGuards: { kind: 'array', items: { kind: 'guard_spec' }, default: [] },
  },
  steps: [
    { op: 'let', name: 'initCells', value: { query: { kind: 'object_cells', handle: { var: 'handle' } } } },
    { op: 'assert', predicate: { op: '>', args: [{ op: 'len', args: [{ var: 'initCells' }] }, 0] }, message: 'object handle not resolved', onFail: 'abort' },
    { op: 'let', name: 'seed', value: { op: 'at', args: [{ var: 'initCells' }, 0] } },
    { op: 'let', name: 'seedId', value: { var: 'seed.spec.id' } },
    { op: 'let', name: 'isOre', value: { op: '==', args: [{ query: { kind: 'block_prop', pos: { var: 'seed.pos' }, prop: 'is_ore' } }, true] } },
    { op: 'let', name: 'isLog', value: { op: '==', args: [{ query: { kind: 'block_prop', pos: { var: 'seed.pos' }, prop: 'is_log' } }, true] } },
    { op: 'let', name: 'shouldExpand', value: { op: 'and', args: [{ var: 'expandVein' }, { op: 'or', args: [{ var: 'isOre' }, { var: 'isLog' }] }] } },
    { op: 'let', name: 'batch', value: { var: 'initCells' } },
    {
      op: 'guard',
      invariants: [
        { id: 'hp_safe', when: { op: '>=', args: [{ query: { kind: 'self', field: 'hp' } }, 8] } },
        { id: 'no_lava_near', when: { op: '==', args: [{ query: { kind: 'hazard_adjacent', kindFilter: 'lava' } }, false] }, onUnknown: 'ignore' },
      ],
      extraInvariants: { var: 'extraGuards' },
      body: [{
        op: 'loop',
        maxIters: 8,
        until: { op: '==', args: [{ op: 'len', args: [{ var: 'batch' }] }, 0] },
        body: [
          {
            op: 'let',
            name: 'ordered',
            value: {
              op: 'sort_by',
              source: { var: 'batch' },
              as: 'c',
              expr: { op: 'dist', args: [{ var: 'c.pos' }, { query: { kind: 'self', field: 'feet_cell' } }] },
              order: 'asc',
            },
          },
          {
            op: 'for_each',
            source: { var: 'ordered' },
            as: 'cell',
            onItemFail: 'continue',
            body: [{ op: 'call', action: 'act.block.mine', args: { target: { object: { kind: 'cell', pos: { var: 'cell.pos' } } }, breakThrough: true, equipBest: true }, report: 'compact' }],
          },
          { op: 'call', action: 'act.inv.collect', args: { radius: 8, maxPickups: 16 }, report: 'compact' },
          {
            op: 'branch',
            cond: { var: 'shouldExpand' },
            onUnknown: 'else',
            then: [
              { op: 'let', name: 'prevPos', value: { op: 'map', source: { var: 'batch' }, as: 'c', expr: { var: 'c.pos' } } },
              {
                op: 'let',
                name: 'batch',
                value: {
                  op: 'filter',
                  source: {
                    query: {
                      kind: 'area_cells',
                      anchor: { var: 'seed.pos' },
                      size: { array: [7, 9, 7] },
                      offset: { array: [-3, -3, -3] },
                    },
                  },
                  as: 'c',
                  expr: {
                    op: 'and',
                    args: [
                      { query: { kind: 'match_block', pos: { var: 'c.pos' }, expect: { object: { id: { var: 'seedId' } } } } },
                      { op: 'not', args: [{ op: 'contains', args: [{ var: 'prevPos' }, { var: 'c.pos' }] }] },
                    ],
                  },
                },
              },
            ],
            else: [{ op: 'let', name: 'batch', value: { array: [] } }],
          },
        ],
      }],
    },
  ],
};

const stairFeet: Expr = { query: { kind: 'self', field: 'feet_cell' } };
const nextStairFeet: Expr = {
  op: 'vec_add', args: [
    stairFeet,
    { op: 'vec_sub', args: [{ var: 'b.fwd' }, { var: 'b.up' }] },
  ],
};
const stairForward: Expr = { var: 'b.fwd' };
const stairSides: Expr[] = [{ var: 'b.right' }, { op: 'vec_scale', args: [{ var: 'b.right' }, -1] }];
const stairOffset = (pos: Expr, offset: Expr): Expr => ({ op: 'vec_add', args: [pos, offset] });
const stairUp: Expr = { var: 'b.up' };
const stairTwoUp: Expr = { op: 'vec_scale', args: [stairUp, 2] };
const stairNotKnownAir = (pos: Expr): Expr => ({
  op: '==',
  args: [{ op: 'coalesce', args: [{ query: { kind: 'block_prop', pos, prop: 'is_air' } }, false] }, false],
});
const stairUnderCeiling: Expr = stairNotKnownAir(stairOffset(stairFeet, stairTwoUp));
const stairAirPair = (pos: Expr): Expr => ({
  op: 'and',
  args: [pos, stairOffset(pos, stairUp)].map((cell) => ({ query: { kind: 'block_prop', pos: cell, prop: 'is_air' } })),
});
const stairCoveredAirPair = (pos: Expr): Expr => ({
  op: 'and',
  args: [
    stairAirPair(pos),
    { op: 'or', args: [stairUnderCeiling, stairNotKnownAir(stairOffset(pos, stairTwoUp))] },
  ],
});
const stairCave: Expr = {
  op: 'or',
  args: [
    {
      op: 'and',
      args: [
        stairUnderCeiling,
        {
          op: 'or',
          args: [
            ...stairSides.flatMap((direction) => {
              const side = stairOffset(stairFeet, direction);
              return [stairAirPair(side), stairAirPair(stairOffset(side, stairUp))];
            }),
            // The normal cut creates this front pair. Only count it before cutting from this stance.
            {
              op: 'and', args: [
                { op: 'not', args: [{ op: 'contains', args: [{ array: [{ var: 'cutFrom' }] }, stairFeet] }] },
                stairAirPair(stairOffset(stairFeet, stairForward)),
              ],
            },
            stairAirPair(stairOffset(stairOffset(stairFeet, stairForward), stairUp)),
          ],
        },
      ],
    },
    ...[stairForward, ...stairSides].flatMap((direction) => {
      const entry = stairOffset(nextStairFeet, direction);
      return [stairCoveredAirPair(entry), stairCoveredAirPair(stairOffset(entry, stairUp)), stairCoveredAirPair(stairOffset(stairOffset(entry, stairUp), stairUp))];
    }),
  ],
};

export const STAIRCASE_DOWN: FlowProgram = {
  name: 'lib.std.staircase_down',
  params: {
    facing: { kind: 'cardinal_dir', required: true },
    targetY: { kind: 'integer', required: true },
    maxSteps: { kind: 'integer', default: 24 },
    floorBlock: { kind: 'string', default: 'minecraft:cobblestone' },
    stopOnOre: { kind: 'boolean', default: true },
    stopOnCave: { kind: 'boolean', default: true },
    extraGuards: { kind: 'array', items: { kind: 'guard_spec' }, default: [] },
  },
  steps: [
    { op: 'let', name: 'b', value: { op: 'basis', args: [{ var: 'facing' }] } },
    { op: 'let', name: 'cutFrom', value: { array: [] } },
    {
      op: 'guard',
      invariants: [
        { id: 'hp_safe', when: { op: '>=', args: [{ query: { kind: 'self', field: 'hp' } }, 10] } },
        { id: 'air_safe', when: { op: '>=', args: [{ query: { kind: 'self', field: 'air_pct' } }, 70] } },
        { id: 'not_in_water', when: { op: '==', args: [{ query: { kind: 'self', field: 'in_water' } }, false] } },
        noHostile,
        { id: 'no_lava_near', when: { op: '==', args: [{ query: { kind: 'hazard_adjacent', kindFilter: 'lava' } }, false] }, onUnknown: 'ignore' },
        { id: 'open_cavity', when: { op: 'not', args: [{ op: 'and', args: [{ var: 'stopOnCave' }, stairCave] }] }, onUnknown: 'ignore', mode: 'halt' },
      ],
      extraInvariants: { var: 'extraGuards' },
      body: [
        {
          op: 'loop',
          maxIters: { var: 'maxSteps' },
          until: {
            op: 'or',
            args: [
              { op: '<=', args: [{ op: 'at', args: [{ query: { kind: 'self', field: 'feet_cell' } }, 1] }, { var: 'targetY' }] },
              {
                op: 'and',
                args: [
                  { var: 'stopOnOre' },
                  {
                    op: '>',
                    args: [
                      {
                        op: 'len',
                        args: [{
                          op: 'filter',
                          source: {
                            query: {
                              kind: 'area_cells',
                              anchor: { query: { kind: 'self', field: 'feet_cell' } },
                              size: { array: [3, 4, 3] },
                              offset: { array: [-1, -1, -1] },
                            },
                          },
                          as: 'oreCell',
                          expr: { query: { kind: 'block_prop', pos: { var: 'oreCell.pos' }, prop: 'is_ore' } },
                        }],
                      },
                      0,
                    ],
                  },
                ],
              },
            ],
          },
          body: [
            { op: 'let', name: 'nextFeet', value: nextStairFeet },
            { op: 'let', name: 'cutFrom', value: stairFeet },
            {
              op: 'for_each',
              source: { array: [2, 1, 0] },
              as: 'dy',
              body: [
                { op: 'let', name: 'cell', value: { op: 'vec_add', args: [{ var: 'nextFeet' }, { op: 'vec_scale', args: [{ var: 'b.up' }, { var: 'dy' }] }] } },
                {
                  op: 'branch',
                  cond: { query: { kind: 'block_prop', pos: { var: 'cell' }, prop: 'is_air' } },
                  then: [],
                  onUnknown: 'skip',
                  else: [
                    {
                      op: 'branch',
                      cond: { op: '==', args: [{ query: { kind: 'block_prop', pos: { var: 'cell' }, prop: 'is_fluid' } }, true] },
                      onUnknown: 'skip',
                      then: [{ op: 'assert', predicate: false, message: 'fluid ahead in tunnel', onFail: 'abort' }],
                      else: [],
                    },
                    { op: 'call', action: 'act.block.mine', args: { target: { object: { kind: 'cell', pos: { var: 'cell' } } }, autoApproach: false, breakThrough: true, equipBest: true }, report: 'compact' },
                  ],
                },
              ],
            },
            { op: 'let', name: 'floorPos', value: { op: 'vec_sub', args: [{ var: 'nextFeet' }, { var: 'b.up' }] } },
            {
              op: 'branch',
              cond: { query: { kind: 'block_prop', pos: { var: 'floorPos' }, prop: 'is_solid' } },
              then: [],
              onUnknown: [{ op: 'assert', predicate: false, message: 'staircase floor not observed', onFail: 'abort' }],
              else: [
                { op: 'call', action: 'act.block.place', args: { target: { object: { kind: 'cell', pos: { var: 'floorPos' } } }, block: { object: { id: { var: 'floorBlock' } } }, autoApproach: false }, report: 'compact' },
              ],
            },
            { op: 'call', action: 'body.motion.walk', args: { target: { object: { kind: 'cell', pos: { var: 'nextFeet' } } }, range: 0 } },
          ],
        },
        { op: 'call', action: 'act.inv.collect', args: { radius: 6, maxPickups: 16 }, report: 'compact' },
      ],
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
      cond: { query: { kind: 'match_block', pos: { var: 'cell.pos' }, expect: { object: { id: 'minecraft:farmland' } } } },
      then: [
        { op: 'let', name: 'cropPos', value: { op: 'vec_add', args: [{ var: 'cell.pos' }, { array: [0, 1, 0] }] } },
        { op: 'branch',
          cond: { query: { kind: 'block_prop', pos: { var: 'cropPos' }, prop: 'is_mature' } },
          onUnknown: 'skip',
          then: [
            { op: 'call', action: 'act.farm.harvest', args: { target: { object: { kind: 'cell', pos: { var: 'cropPos' } } } }, report: 'compact' },
            { op: 'call', action: 'act.inv.collect', args: { radius: 4, maxPickups: 8 }, report: 'compact' },
            { op: 'call', action: 'act.farm.plant', args: { target: { object: { kind: 'cell', pos: { var: 'cell.pos' } } }, seed: { var: 'seed' } }, report: 'compact' },
          ],
          else: [] },
      ],
      else: [
        { op: 'let', name: 'soilPos', value: { op: 'vec_sub', args: [{ var: 'cell.pos' }, { array: [0, 1, 0] }] } },
        { op: 'branch',
          cond: { query: { kind: 'block_prop', pos: { var: 'cell.pos' }, prop: 'is_mature' } },
          onUnknown: 'skip',
          then: [
            { op: 'call', action: 'act.farm.harvest', args: { target: { object: { kind: 'cell', pos: { var: 'cell.pos' } } } }, report: 'compact' },
            { op: 'call', action: 'act.inv.collect', args: { radius: 4, maxPickups: 8 }, report: 'compact' },
            { op: 'call', action: 'act.farm.plant', args: { target: { object: { kind: 'cell', pos: { var: 'soilPos' } } }, seed: { var: 'seed' } }, report: 'compact' },
          ],
          else: [] },
      ],
    }],
  }],
};

export const WOOD_STRIP: FlowProgram = {
  name: 'lib.std.wood_strip',
  params: { handle: { kind: 'string', required: true } },
  steps: [
    { op: 'for_each', source: { query: { kind: 'object_cells', handle: { var: 'handle' } } }, as: 'cell',
      body: [
        { op: 'call', action: 'act.work.strip', args: { target: { object: { kind: 'cell', pos: { var: 'cell.pos' } } } }, report: 'compact' },
      ] },
  ],
};

export const SMELT_PIPELINE: FlowProgram = {
  name: 'lib.std.smelt_pipeline',
  params: {
    furnaces: { kind: 'array', items: { kind: 'vec3' }, required: true },
    input: { kind: 'string', required: true },
    fuel: { kind: 'string', required: true },
  },
  steps: [
    { op: 'let', name: 'n', value: { op: 'len', args: [{ var: 'furnaces' }] } },
    { op: 'assert', predicate: { op: '>', args: [{ var: 'n' }, 0] }, message: 'at least one furnace is required' },
    { op: 'let', name: 'inputTotal', value: { query: { kind: 'inv_count', item: { var: 'input' } } } },
    { op: 'let', name: 'fuelTotal', value: { query: { kind: 'inv_count', item: { var: 'fuel' } } } },
    { op: 'let', name: 'inputBase', value: { op: 'floor', args: [{ op: '/', args: [{ var: 'inputTotal' }, { var: 'n' }] }] } },
    { op: 'let', name: 'inputRem', value: { op: '%', args: [{ var: 'inputTotal' }, { var: 'n' }] } },
    { op: 'let', name: 'fuelBase', value: { op: 'floor', args: [{ op: '/', args: [{ var: 'fuelTotal' }, { var: 'n' }] }] } },
    { op: 'let', name: 'fuelRem', value: { op: '%', args: [{ var: 'fuelTotal' }, { var: 'n' }] } },
    { op: 'for_each', source: { var: 'furnaces' }, as: 'furnace', indexAs: 'idx', body: [
      // base + 1 for the first `remainder` furnaces, else base.
      { op: 'let', name: 'inputCount', value: { op: '+', args: [{ var: 'inputBase' }, { op: 'min', args: [1, { op: 'max', args: [0, { op: '-', args: [{ var: 'inputRem' }, { var: 'idx' }] }] }] }] } },
      { op: 'let', name: 'fuelCount', value: { op: '+', args: [{ var: 'fuelBase' }, { op: 'min', args: [1, { op: 'max', args: [0, { op: '-', args: [{ var: 'fuelRem' }, { var: 'idx' }] }] }] }] } },
      { op: 'branch', cond: { op: '>', args: [{ var: 'inputCount' }, 0] }, then: [
        { op: 'call', action: 'act.work.smelt_load', args: {
          target: { object: { kind: 'cell', pos: { var: 'furnace' } } },
          input: { object: { item: { var: 'input' }, count: { var: 'inputCount' } } },
          fuel: { object: { item: { var: 'fuel' }, count: { var: 'fuelCount' } } },
          mode: 'add',
        }, report: 'compact' },
      ], else: [] },
    ] },
  ],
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
  params: {
    entityId: { kind: 'integer', required: true },
    extraGuards: { kind: 'array', items: { kind: 'guard_spec' }, default: [] },
  },
  steps: [{
    op: 'guard',
    invariants: [{ id: 'hp_safe', when: { op: '>=', args: [{ query: { kind: 'self', field: 'hp' } }, 6] } }],
    extraInvariants: { var: 'extraGuards' },
    body: [{
      op: 'loop', maxIters: 40, until: { op: '==', args: [{ query: { kind: 'entity_alive', entityId: { var: 'entityId' } } }, false] },
      body: [
        { op: 'call', action: 'body.motion.walk', args: { target: { object: { kind: 'entity', id: { var: 'entityId' } } }, range: 2.8 } },
        { op: 'call', action: 'watch.await', args: { until: { op: '>=', args: [{ query: { kind: 'self', field: 'attack_cooldown' } }, 0.92] }, maxTicks: 40 }, report: 'compact' },
        { op: 'call', action: 'body.hand.attack', args: { entityId: { var: 'entityId' } } },
      ],
    }],
  }],
};

export const REFLEX_SURVIVAL: FlowProgram = {
  name: 'lib.std.reflex_survival',
  description: 'Bounded survival reflex: hold an available shield; otherwise stay put.',
  steps: [{
    op: 'branch',
    cond: { op: '>', args: [{ query: { kind: 'inv_count', item: 'minecraft:shield' } }, 0] },
    then: [
      { op: 'call', action: 'body.hand.hold', args: { hand: 'off', ticks: 10 }, report: 'compact' },
    ],
    else: [],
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
  'lib.std.reflex_survival': REFLEX_SURVIVAL,
});
