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
  description: 'Build a 3D structure from compact Layer DSL (palette+layers), blueprint file (.json/.schem/.nbt/.obj), or explicit 3D grid.',
  params: {
    origin: { kind: 'vec3', required: true, description: 'World origin [x,y,z] for grid[0][0][0]' },
    grid: { kind: 'array', nullable: true, description: 'Explicit 3D grid[y][z][x] of BlockSpec|null', items: { kind: 'array', items: { kind: 'array', items: { kind: 'block_spec', nullable: true } } } },
    palette: { kind: 'object', nullable: true, description: 'Char-to-block map for compact Layer DSL, e.g. {"S":"stone_bricks","N":"spruce_stairs[facing=north]"}', properties: {} },
    layers: { kind: 'array', nullable: true, description: 'Compact layer slices: layers[y][z] row strings ("." or " " = air)', items: { kind: 'array', items: { kind: 'string' } } },
    file: { kind: 'string', nullable: true, description: 'Path to .json (Layer DSL or compiled grid), .schem, .nbt, or .obj blueprint file' },
    useScaffolding: { kind: 'boolean', default: true },
    extraGuards: { kind: 'array', items: { kind: 'guard_spec' }, default: [] },
  },
  budget: { maxSteps: 6000 },
  steps: [
    { op: 'let', name: 'cells', value: { op: 'grid3d_expand', origin: { var: 'origin' }, grid: { var: 'grid' }, order: 'y_asc_nearest', skipNull: true } },
    {
      op: 'guard',
      invariants: [
        { id: 'hp_safe', when: { op: '>=', args: [{ query: { kind: 'self', field: 'hp' } }, 8] } },
        noHostile,
        { id: 'no_lava', when: { op: '==', args: [{ query: { kind: 'hazard_adjacent', kindFilter: 'lava' } }, false] }, onUnknown: 'ignore' },
      ],
      extraInvariants: { var: 'extraGuards' },
      body: [{
        op: 'for_each', source: { var: 'cells' }, as: 'cell', onItemFail: 'abort',
        body: [{
          op: 'branch',
          cond: { query: { kind: 'match_block', pos: { var: 'cell.pos' }, expect: { var: 'cell.spec' } } },
          onUnknown: 'else',
          then: [],
          else: [
            // Candidate scaffolding stands: already-placed solid blueprint cells at or below
            // target Y with 2-high headroom, non-overlapping with target, within approach reach (<= 3.4).
            // Tier priority via (3*(cell.y - 1 - c.y) + 1)^2:
            //   1) c.y == cell.y - 1 (exact leg-level: feet.y == cell.y)        -> 100
            //   2) c.y == cell.y     (step up onto layer: feet.y == cell.y + 1) -> 400
            //   3) c.y <= cell.y - 2 (lower fallback)                           -> >= 1600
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
                      { op: '<=', args: [{ op: 'at', args: [{ var: 'c.pos' }, 1] }, { op: 'at', args: [{ var: 'cell.pos' }, 1] }] },
                      { op: '==', args: [{ query: { kind: 'block_prop', pos: { var: 'c.pos' }, prop: 'is_solid' } }, true] },
                      { op: '==', args: [{ query: { kind: 'block_prop', pos: bpStand({ var: 'c.pos' }), prop: 'is_air' } }, true] },
                      { op: '==', args: [{ query: { kind: 'block_prop', pos: bpHead({ var: 'c.pos' }), prop: 'is_air' } }, true] },
                      { op: '!=', args: [bpStand({ var: 'c.pos' }), { var: 'cell.pos' }] },
                      { op: '!=', args: [bpHead({ var: 'c.pos' }), { var: 'cell.pos' }] },
                      { op: '<=', args: [{ op: 'dist', args: [bpStand({ var: 'c.pos' }), { var: 'cell.pos' }] }, 4.0] },
                    ],
                  },
                },
                as: 'c',
                expr: {
                  op: '+',
                  args: [
                    {
                      op: '*',
                      args: [
                        {
                          op: '*',
                          args: [
                            {
                              op: '+',
                              args: [
                                {
                                  op: '*',
                                  args: [
                                    3,
                                    { op: '-', args: [{ op: '-', args: [{ op: 'at', args: [{ var: 'cell.pos' }, 1] }, 1] }, { op: 'at', args: [{ var: 'c.pos' }, 1] }] },
                                  ],
                                },
                                1,
                              ],
                            },
                            {
                              op: '+',
                              args: [
                                {
                                  op: '*',
                                  args: [
                                    3,
                                    { op: '-', args: [{ op: '-', args: [{ op: 'at', args: [{ var: 'cell.pos' }, 1] }, 1] }, { op: 'at', args: [{ var: 'c.pos' }, 1] }] },
                                  ],
                                },
                                1,
                              ],
                            },
                          ],
                        },
                        100,
                      ],
                    },
                    { op: 'dist', args: [bpStand({ var: 'c.pos' }), { var: 'cell.pos' }] },
                  ],
                },
                order: 'asc',
              },
            },
            // Leg-level placement invariant:
            // 1) Never place at head height (cell.pos.y > feet.y) when a higher stand exists —
            //    proactively climb layer-by-layer (including y = +2) so each step stays <= 1 block.
            // 2) On elevated layers (cell.pos.y > origin.y), also traverse along elevated stands
            //    when out of reach (> 3.2) or stepping out of self-overlap so approach/retreat
            //    does not drop back to the ground and strand the agent below completed walls.
            {
              op: 'branch',
              cond: {
                op: 'and',
                args: [
                  { var: 'useScaffolding' },
                  { op: '>', args: [{ op: 'len', args: [{ var: 'scaffolds' }] }, 0] },
                  {
                    op: 'or',
                    args: [
                      { op: '>', args: [{ op: 'at', args: [{ var: 'cell.pos' }, 1] }, { op: 'at', args: [{ query: { kind: 'self', field: 'feet_cell' } }, 1] }] },
                      {
                        op: 'and',
                        args: [
                          { op: '>', args: [{ op: 'at', args: [{ var: 'cell.pos' }, 1] }, { op: 'at', args: [{ var: 'origin' }, 1] }] },
                          {
                            op: 'or',
                            args: [
                              { op: '>', args: [{ op: 'dist', args: [{ query: { kind: 'self', field: 'feet_cell' } }, { var: 'cell.pos' }] }, 3.4] },
                              { op: '==', args: [{ query: { kind: 'self', field: 'feet_cell' } }, { var: 'cell.pos' }] },
                              { op: '==', args: [bpStand({ query: { kind: 'self', field: 'feet_cell' } }), { var: 'cell.pos' }] },
                            ],
                          },
                        ],
                      },
                    ],
                  },
                ],
              },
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
                      { op: '<', args: [{ var: 'scafIdx' }, 6] },
                      { op: '>=', args: [{ op: '+', args: [{ op: 'at', args: [{ var: 'scaf.pos' }, 1] }, 1] }, { op: 'at', args: [{ var: 'cell.pos' }, 1] }] },
                      {
                        op: 'or',
                        args: [
                          {
                            op: 'and',
                            args: [
                              { op: '>', args: [{ op: 'at', args: [{ var: 'cell.pos' }, 1] }, { op: 'at', args: [{ query: { kind: 'self', field: 'feet_cell' } }, 1] }] },
                              { op: '>', args: [{ op: '+', args: [{ op: 'at', args: [{ var: 'scaf.pos' }, 1] }, 1] }, { op: 'at', args: [{ query: { kind: 'self', field: 'feet_cell' } }, 1] }] },
                            ],
                          },
                          {
                            op: 'and',
                            args: [
                              { op: '>', args: [{ op: 'at', args: [{ var: 'cell.pos' }, 1] }, { op: 'at', args: [{ var: 'origin' }, 1] }] },
                              {
                                op: 'or',
                                args: [
                                  {
                                    op: 'and',
                                    args: [
                                      { op: '>', args: [{ op: 'dist', args: [{ query: { kind: 'self', field: 'feet_cell' } }, { var: 'cell.pos' }] }, 3.4] },
                                      { op: '<=', args: [{ op: 'dist', args: [bpStand({ var: 'scaf.pos' }), { var: 'cell.pos' }] }, 3.4] },
                                    ],
                                  },
                                  { op: '==', args: [{ query: { kind: 'self', field: 'feet_cell' } }, { var: 'cell.pos' }] },
                                  { op: '==', args: [bpStand({ query: { kind: 'self', field: 'feet_cell' } }), { var: 'cell.pos' }] },
                                ],
                              },
                            ],
                          },
                        ],
                      },
                    ],
                  },
                  onUnknown: 'skip',
                  then: [
                    { op: 'call', action: 'act.nav.goto', args: { target: { object: { kind: 'cell', pos: bpStand({ var: 'scaf.pos' }) } }, range: 0.5, allowMine: false, allowBridge: false, profile: { object: { maxDrop: 1 } } }, report: 'compact' },
                  ],
                  else: [],
                }],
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
                        { op: '<', args: [{ var: 'scafIdx' }, 6] },
                        { op: '==', args: [{ query: { kind: 'match_block', pos: { var: 'cell.pos' }, expect: { var: 'cell.spec' } } }, false] },
                      ],
                    },
                    onUnknown: 'skip',
                    then: [
                      { op: 'call', action: 'act.nav.goto', args: { target: { object: { kind: 'cell', pos: bpStand({ var: 'scaf.pos' }) } }, range: 0.5, allowMine: false, allowBridge: false, profile: { object: { maxDrop: 1 } } }, report: 'compact' },
                      { op: 'call', action: 'act.block.place', args: { target: { object: { kind: 'cell', pos: { var: 'cell.pos' } } }, block: { var: 'cell.spec' }, autoApproach: false, replaceExisting: true }, report: 'compact' },
                    ],
                    else: [],
                  }],
                }],
                else: [],
              }],
            },
            { op: 'assert', predicate: { query: { kind: 'match_block', pos: { var: 'cell.pos' }, expect: { var: 'cell.spec' } } }, retries: 1, message: 'blueprint cell did not match expected block after placement', onFail: 'abort' },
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
    maxVerticalReach: { kind: 'integer', min: 1, max: 32, default: 5 },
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
              source: {
                op: 'filter',
                source: { var: 'batch' },
                as: 'c',
                expr: {
                  op: '<=',
                  args: [
                    { op: '-', args: [{ op: 'at', args: [{ var: 'c.pos' }, 1] }, { op: 'at', args: [{ query: { kind: 'self', field: 'feet_cell' } }, 1] }] },
                    { var: 'maxVerticalReach' },
                  ],
                },
              },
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
              { op: 'let', name: 'beforeRem', value: { op: 'len', args: [{ var: 'batch' }] } },
              {
                op: 'let',
                name: 'nextBatch',
                value: {
                  op: 'filter',
                  source: {
                    query: {
                      kind: 'area_cells',
                      anchor: { var: 'seed.pos' },
                      size: { array: [9, 9, 9] },
                      offset: { array: [-4, -3, -4] },
                    },
                  },
                  as: 'c',
                  expr: { query: { kind: 'match_block', pos: { var: 'c.pos' }, expect: { object: { id: { var: 'seedId' } } } } },
                },
              },
              {
                op: 'let',
                name: 'progressed',
                value: {
                  op: 'any',
                  source: { var: 'batch' },
                  as: 'prev',
                  expr: { op: 'not', args: [{ query: { kind: 'match_block', pos: { var: 'prev.pos' }, expect: { object: { id: { var: 'seedId' } } } } }] },
                },
              },
              {
                op: 'branch',
                cond: { var: 'progressed' },
                onUnknown: 'else',
                then: [{ op: 'let', name: 'batch', value: { var: 'nextBatch' } }],
                else: [{ op: 'let', name: 'batch', value: { array: [] } }],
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
// Inspect newly intersected cavities around nextStairFeet and forward face; side cavities
// at current feet are checked once underground and past the starting stance (so starting in a
// dug-out 2x2 room does not falsely trip open_cavity before taking the first step).
const stairNotAtStart: Expr = {
  op: '!=',
  args: [{ op: 'coalesce', args: [{ var: 'startFeet' }, { array: [0, -9999, 0] }] }, stairFeet],
};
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
            ...stairSides.flatMap((direction): Expr[] => {
              const side = stairOffset(stairFeet, direction);
              return [
                { op: 'and', args: [stairNotAtStart, stairAirPair(side)] },
                { op: 'and', args: [stairNotAtStart, stairAirPair(stairOffset(side, stairUp))] },
              ];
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
    { op: 'let', name: 'startFeet', value: { query: { kind: 'self', field: 'feet_cell' } } },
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
                { op: 'call', action: 'act.block.place', args: { target: { object: { kind: 'cell', pos: { var: 'floorPos' } } }, block: { object: { id: { var: 'floorBlock' } } }, autoApproach: true, replaceExisting: true }, report: 'compact' },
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
  description: 'Closed-loop sprint-jump across a gap onto a full solid standable block (target = landing feet cell).',
  params: {
    target: { kind: 'vec3', required: true, description: 'Landing feet cell [x,y,z] directly above a full solid block' },
    takeoff: { kind: 'vec3', nullable: true, default: null, description: 'Optional takeoff feet cell [x,y,z]; defaults to current feet_cell' },
  },
  steps: [
    {
      op: 'branch',
      cond: { op: '!=', args: [{ var: 'takeoff' }, null] },
      then: [
        { op: 'call', action: 'act.nav.goto', args: { target: { object: { kind: 'cell', pos: { var: 'takeoff' } } }, range: 0.35, allowMine: false, allowBridge: false }, report: 'compact' },
      ],
      else: [],
    },
    { op: 'let', name: 'startPos', value: { query: { kind: 'self', field: 'feet_cell' } } },
    { op: 'let', name: 'landFloor', value: { op: 'vec_sub', args: [{ var: 'target' }, { array: [0, 1, 0] }] } },
    { op: 'let', name: 'landHead', value: { op: 'vec_add', args: [{ var: 'target' }, { array: [0, 1, 0] }] } },
    { op: 'assert', predicate: { op: '==', args: [{ query: { kind: 'block_prop', pos: { var: 'landFloor' }, prop: 'is_solid' } }, true] }, message: 'landing cell does not have a solid block underneath', onFail: 'abort' },
    { op: 'assert', predicate: { op: 'and', args: [{ op: '==', args: [{ query: { kind: 'block_prop', pos: { var: 'target' }, prop: 'is_air' } }, true] }, { op: '==', args: [{ query: { kind: 'block_prop', pos: { var: 'landHead' }, prop: 'is_air' } }, true] }] }, message: 'landing cell lacks 2-block headroom', onFail: 'abort' },
    { op: 'let', name: 'dy', value: { op: '-', args: [{ op: 'at', args: [{ var: 'target' }, 1] }, { op: 'at', args: [{ var: 'startPos' }, 1] }] } },
    { op: 'assert', predicate: { op: '<=', args: [{ var: 'dy' }, 1] }, message: 'parkour jump cannot climb more than 1 block', onFail: 'abort' },
    { op: 'let', name: 'hDist', value: { op: 'dist', args: [{ array: [{ op: 'at', args: [{ var: 'startPos' }, 0] }, 0, { op: 'at', args: [{ var: 'startPos' }, 2] }] }, { array: [{ op: 'at', args: [{ var: 'target' }, 0] }, 0, { op: 'at', args: [{ var: 'target' }, 2] }] }] } },
    {
      op: 'assert',
      predicate: {
        op: 'and',
        args: [
          { op: '>=', args: [{ var: 'hDist' }, 1.5] },
          {
            op: 'or',
            args: [
              { op: 'and', args: [{ op: '==', args: [{ var: 'dy' }, 1] }, { op: '<=', args: [{ var: 'hDist' }, 3.3] }] },
              { op: 'and', args: [{ op: '==', args: [{ var: 'dy' }, 0] }, { op: '<=', args: [{ var: 'hDist' }, 4.8] }] },
              { op: 'and', args: [{ op: '<', args: [{ var: 'dy' }, 0] }, { op: '<=', args: [{ var: 'hDist' }, 5.5] }] },
            ],
          },
        ],
      },
      message: 'target jump distance out of solid-block sprint-jump range',
      onFail: 'abort',
    },
    { op: 'let', name: 'takeoffCenter', value: { op: 'vec_add', args: [{ var: 'startPos' }, { array: [0.5, 0, 0.5] }] } },
    // Center near the takeoff block before launching so run-up distance is consistent.
    {
      op: 'branch',
      cond: {
        op: '>',
        args: [
          {
            op: 'dist',
            args: [
              { array: [{ op: 'at', args: [{ query: { kind: 'self', field: 'pos' } }, 0] }, 0, { op: 'at', args: [{ query: { kind: 'self', field: 'pos' } }, 2] }] },
              { array: [{ op: 'at', args: [{ var: 'takeoffCenter' }, 0] }, 0, { op: 'at', args: [{ var: 'takeoffCenter' }, 2] }] },
            ],
          },
          0.25,
        ],
      },
      then: [
        { op: 'call', action: 'act.nav.goto', args: { target: { object: { kind: 'cell', pos: { var: 'startPos' } } }, range: 0.2, allowMine: false, allowBridge: false }, report: 'compact' },
      ],
      else: [],
    },
    { op: 'call', action: 'body.motion.aim', args: { target: { object: { kind: 'cell', pos: { var: 'target' } } } }, report: 'compact' },
    // Execute unbroken tick-aligned run-up -> 2-tick sprint-jump -> air carry -> touchdown sneak brake.
    {
      op: 'branch',
      cond: { op: '==', args: [{ var: 'dy' }, 1] },
      then: [
        {
          op: 'call',
          action: 'body.motion.stream',
          args: {
            streamId: 'parkour_jump_up',
            holdTail: false,
            chunks: {
              array: [
                { object: { ticks: 3, keys: { object: { forward: true, sprint: true } } } },
                { object: { ticks: 2, keys: { object: { forward: true, sprint: true, jump: true } } } },
                { object: { ticks: 5, keys: { object: { forward: true, sprint: true } } } },
                { object: { ticks: 5, keys: { object: { sneak: true } } } },
              ],
            },
          },
          report: 'compact',
        },
      ],
      else: [
        {
          op: 'branch',
          cond: { op: '<=', args: [{ var: 'hDist' }, 2.5] },
          then: [
            {
              op: 'call',
              action: 'body.motion.stream',
              args: {
                streamId: 'parkour_jump_short',
                holdTail: false,
                chunks: {
                  array: [
                    { object: { ticks: 2, keys: { object: { forward: true, sprint: true } } } },
                    { object: { ticks: 2, keys: { object: { forward: true, sprint: true, jump: true } } } },
                    { object: { ticks: 9, keys: { object: { sneak: true } } } },
                  ],
                },
              },
              report: 'compact',
            },
          ],
          else: [
            {
              op: 'branch',
              cond: { op: '<=', args: [{ var: 'hDist' }, 3.5] },
              then: [
                {
                  op: 'call',
                  action: 'body.motion.stream',
                  args: {
                    streamId: 'parkour_jump_mid',
                    holdTail: false,
                    chunks: {
                      array: [
                        { object: { ticks: 3, keys: { object: { forward: true, sprint: true } } } },
                        { object: { ticks: 2, keys: { object: { forward: true, sprint: true, jump: true } } } },
                        { object: { ticks: 1, keys: { object: { forward: true, sprint: true } } } },
                        { object: { ticks: 10, keys: { object: { sneak: true } } } },
                      ],
                    },
                  },
                  report: 'compact',
                },
              ],
              else: [
                {
                  op: 'call',
                  action: 'body.motion.stream',
                  args: {
                    streamId: 'parkour_jump_long',
                    holdTail: false,
                    chunks: {
                      array: [
                        { object: { ticks: 3, keys: { object: { forward: true, sprint: true } } } },
                        { object: { ticks: 2, keys: { object: { forward: true, sprint: true, jump: true } } } },
                        { object: { ticks: 7, keys: { object: { forward: true, sprint: true } } } },
                        { object: { ticks: 6, keys: { object: { sneak: true } } } },
                      ],
                    },
                  },
                  report: 'compact',
                },
              ],
            },
          ],
        },
      ],
    },
    {
      op: 'assert',
      predicate: {
        op: 'and',
        args: [
          { op: '==', args: [{ query: { kind: 'self', field: 'on_ground' } }, true] },
          { op: '<=', args: [{ op: 'dist', args: [{ query: { kind: 'self', field: 'feet_cell' } }, { var: 'target' }] }, 1.2] },
        ],
      },
      retries: 2,
      message: 'did not land on target block',
      onFail: 'abort',
    },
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
  description: 'Bounded survival reflex: equip shield to offhand if needed and raise it; otherwise stay put.',
  params: {
    shieldItem: { kind: 'string', default: 'minecraft:shield' },
    holdTicks: { kind: 'integer', default: 10 },
  },
  steps: [
    { op: 'let', name: 'offhand', value: { query: { kind: 'inv_slot', invSlot: 40 } } },
    {
      op: 'branch',
      cond: { op: 'and', args: [{ op: '!=', args: [{ var: 'offhand' }, null] }, { op: '==', args: [{ op: 'at', args: [{ var: 'offhand' }, 'item'] }, { var: 'shieldItem' }] }] },
      onUnknown: 'else',
      then: [
        { op: 'call', action: 'body.hand.hold', args: { hand: 'off', ticks: { var: 'holdTicks' } }, report: 'compact' },
      ],
      else: [{
        op: 'branch',
        cond: { op: '>', args: [{ query: { kind: 'inv_count', item: { var: 'shieldItem' } } }, 0] },
        onUnknown: 'skip',
        then: [
          { op: 'call', action: 'act.inv.equip', args: { item: { var: 'shieldItem' }, dest: 'offhand' }, report: 'compact' },
          { op: 'call', action: 'body.hand.hold', args: { hand: 'off', ticks: { var: 'holdTicks' } }, report: 'compact' },
        ],
        else: [],
      }],
    },
  ],
};

export const STACK_UP: FlowProgram = {
  name: 'lib.std.stackUp',
  description: 'Declarative upward pillaring flow using 20Hz motion stream and authoritative height verification.',
  params: {
    steps: { kind: 'integer', min: 1, max: 32, required: true },
    block: { kind: 'string', default: 'minecraft:cobblestone' },
    extraGuards: { kind: 'array', items: { kind: 'guard_spec' }, default: [] },
  },
  steps: [
    { op: 'assert', predicate: { op: '==', args: [{ query: { kind: 'self', field: 'in_water' } }, false] }, message: 'cannot stackUp while in water', onFail: 'abort' },
    { op: 'assert', predicate: { op: '==', args: [{ query: { kind: 'self', field: 'on_ground' } }, true] }, message: 'player must be on ground to stackUp', onFail: 'abort' },
    { op: 'assert', predicate: { op: '>=', args: [{ query: { kind: 'inv_count', item: { var: 'block' } } }, { var: 'steps' }] }, message: 'insufficient blocks for stackUp', onFail: 'abort' },
    {
      op: 'guard',
      invariants: [],
      extraInvariants: { var: 'extraGuards' },
      body: [{
        op: 'loop',
        maxIters: { var: 'steps' },
        body: [
          { op: 'let', name: 'prevY', value: { op: 'at', args: [{ query: { kind: 'self', field: 'feet_cell' } }, 1] } },
          { op: 'let', name: 'headroom', value: { op: 'vec_add', args: [{ query: { kind: 'self', field: 'feet_cell' } }, { array: [0, 2, 0] }] } },
          { op: 'assert', predicate: { op: '==', args: [{ query: { kind: 'block_prop', pos: { var: 'headroom' }, prop: 'is_air' } }, true] }, message: 'no headroom above player', onFail: 'abort' },
          { op: 'call', action: 'act.inv.equip', args: { item: { var: 'block' } }, report: 'compact' },
          { op: 'call', action: 'body.motion.aim', args: { target: { object: { yaw: { query: { kind: 'self', field: 'yaw' } }, pitch: 90 } } }, report: 'compact' },
          {
            op: 'call',
            action: 'body.motion.stream',
            args: {
              streamId: 'stack_up_step',
              holdTail: false,
              chunks: {
                array: [
                  { object: { ticks: 5, keys: { object: { jump: true } } } },
                  { object: { ticks: 2, keys: { object: { jump: true } }, hand: 'use' } },
                  { object: { ticks: 5, keys: { object: {} } } },
                ],
              },
            },
            report: 'compact',
          },
          { op: 'assert', predicate: { op: '==', args: [{ op: 'at', args: [{ query: { kind: 'self', field: 'feet_cell' } }, 1] }, { op: '+', args: [{ var: 'prevY' }, 1] }] }, message: 'stackUp did not ascend one block', onFail: 'abort' },
        ],
      }],
    },
  ],
};

export const BRIDGE_FORWARD: FlowProgram = {
  name: 'lib.std.bridgeForward',
  description: 'Declarative forward crouch-edge bridging along a cardinal direction.',
  params: {
    dir: { kind: 'cardinal_dir', required: true },
    maxBlocks: { kind: 'integer', min: 1, max: 64, required: true },
    block: { kind: 'string', default: 'minecraft:cobblestone' },
    extraGuards: { kind: 'array', items: { kind: 'guard_spec' }, default: [] },
  },
  steps: [
    { op: 'let', name: 'fwd', value: { op: 'at', args: [{ op: 'basis', args: [{ var: 'dir' }] }, 'fwd'] } },
    {
      op: 'let',
      name: 'backYaw',
      value: {
        op: '*',
        args: [
          { op: 'atan2', args: [{ op: 'at', args: [{ var: 'fwd' }, 0] }, { op: '*', args: [{ op: 'at', args: [{ var: 'fwd' }, 2] }, -1] }] },
          180 / Math.PI,
        ],
      },
    },
    { op: 'let', name: 'done', value: false },
    {
      op: 'guard',
      invariants: [],
      extraInvariants: { var: 'extraGuards' },
      body: [{
        op: 'loop',
        maxIters: { var: 'maxBlocks' },
        until: { op: '==', args: [{ var: 'done' }, true] },
        body: [
          { op: 'let', name: 'curCell', value: { query: { kind: 'self', field: 'feet_cell' } } },
          { op: 'let', name: 'aheadCell', value: { op: 'vec_add', args: [{ var: 'curCell' }, { var: 'fwd' }] } },
          { op: 'let', name: 'supportCell', value: { op: 'vec_sub', args: [{ var: 'aheadCell' }, { array: [0, 1, 0] }] } },
          { op: 'let', name: 'curFloor', value: { op: 'vec_sub', args: [{ var: 'curCell' }, { array: [0, 1, 0] }] } },
          {
            op: 'branch',
            cond: { op: '==', args: [{ query: { kind: 'block_prop', pos: { var: 'supportCell' }, prop: 'is_solid' } }, true] },
            then: [
              { op: 'let', name: 'done', value: true },
            ],
            else: [
              { op: 'assert', predicate: { op: '>=', args: [{ query: { kind: 'inv_count', item: { var: 'block' } } }, 1] }, message: 'out of bridging blocks', onFail: 'abort' },
              { op: 'call', action: 'act.inv.equip', args: { item: { var: 'block' } }, report: 'compact' },
              { op: 'call', action: 'body.motion.aim', args: { target: { object: { yaw: { var: 'backYaw' }, pitch: 78 } } }, report: 'compact' },
              {
                op: 'call',
                action: 'body.motion.steer',
                args: {
                  controls: { object: { sneak: true, back: true } },
                  ticks: 12,
                  until: {
                    op: 'and',
                    args: [
                      { op: '!=', args: [{ query: { kind: 'crosshair' } }, null] },
                      { op: '==', args: [{ op: 'at', args: [{ query: { kind: 'crosshair' } }, 'face'] }, { var: 'dir' }] },
                    ],
                  },
                },
                report: 'compact',
              },
              { op: 'call', action: 'body.hand.use_block', args: { pos: { var: 'curFloor' }, face: { var: 'dir' }, sneak: true }, report: 'compact' },
              { op: 'assert', predicate: { op: '==', args: [{ query: { kind: 'block_prop', pos: { var: 'supportCell' }, prop: 'is_solid' } }, true] }, message: 'bridged block did not place', onFail: 'abort' },
              { op: 'call', action: 'body.motion.steer', args: { controls: { object: { sneak: true, back: true } }, ticks: 2 }, report: 'compact' },
            ],
          },
        ],
      }],
    },
  ],
};

export const TRACK_ENDER_EYE: FlowProgram = {
  name: 'lib.std.track_ender_eye',
  description: 'Throw an Eye of Ender, sample two visible positions, and compute flight heading.',
  params: {
    item: { kind: 'string', default: 'minecraft:ender_eye' },
  },
  steps: [
    { op: 'call', action: 'act.inv.equip', args: { item: { var: 'item' } }, report: 'compact' },
    { op: 'call', action: 'body.motion.aim', args: { target: { object: { yaw: { query: { kind: 'self', field: 'yaw' } }, pitch: -35 } } }, report: 'compact' },
    { op: 'call', action: 'body.hand.hold', args: { hand: 'main', ticks: 2 }, report: 'compact' },
    {
      op: 'call',
      action: 'watch.await',
      args: {
        until: { op: '>', args: [{ op: 'len', args: [{ query: { kind: 'entities', filter: { type: 'minecraft:eye_of_ender', radius: 24 } } }] }, 0] },
        maxTicks: 20,
      },
      report: 'compact',
    },
    { op: 'let', name: 'e1', value: { op: 'at', args: [{ query: { kind: 'entities', filter: { type: 'minecraft:eye_of_ender', radius: 32 }, sortBy: 'dist' } }, 0] } },
    { op: 'assert', predicate: { op: '!=', args: [{ var: 'e1' }, null] }, message: 'eye_of_ender not observed after throw', onFail: 'abort' },
    { op: 'call', action: 'watch.await', args: { maxTicks: 10 }, report: 'compact' },
    { op: 'let', name: 'e2', value: { op: 'at', args: [{ query: { kind: 'entities', filter: { type: 'minecraft:eye_of_ender', radius: 48 }, sortBy: 'dist' } }, 0] } },
    { op: 'assert', predicate: { op: '!=', args: [{ var: 'e2' }, null] }, message: 'eye_of_ender lost before second sample', onFail: 'abort' },
    { op: 'let', name: 'dx', value: { op: '-', args: [{ op: 'at', args: [{ op: 'at', args: [{ var: 'e2' }, 'pos'] }, 0] }, { op: 'at', args: [{ op: 'at', args: [{ var: 'e1' }, 'pos'] }, 0] }] } },
    { op: 'let', name: 'dz', value: { op: '-', args: [{ op: 'at', args: [{ op: 'at', args: [{ var: 'e2' }, 'pos'] }, 2] }, { op: 'at', args: [{ op: 'at', args: [{ var: 'e1' }, 'pos'] }, 2] }] } },
    { op: 'let', name: 'headingDeg', value: { op: '*', args: [{ op: 'atan2', args: [{ op: '*', args: [{ var: 'dx' }, -1] }, { var: 'dz' }] }, 180 / Math.PI] } },
  ],
};

export const AIM_MOVING_TARGET: FlowProgram = {
  name: 'lib.std.aim_moving_target',
  description: 'Continuously aim at a moving entity predicted intercept point while holding/drawing bow.',
  params: {
    entityId: { kind: 'integer', required: true },
    holdTicks: { kind: 'integer', min: 1, max: 60, default: 22 },
    projectileSpeed: { kind: 'number', min: 0.1, default: 3.0 },
    gravity: { kind: 'number', min: 0, default: 0.05 },
    extraGuards: { kind: 'array', items: { kind: 'guard_spec' }, default: [] },
  },
  steps: [
    { op: 'assert', predicate: { op: '==', args: [{ query: { kind: 'entity_alive', entityId: { var: 'entityId' } } }, true] }, message: 'target entity is not alive or observed', onFail: 'abort' },
    {
      op: 'guard',
      invariants: [],
      extraInvariants: { var: 'extraGuards' },
      body: [
        { op: 'let', name: 'predictedPos', value: { query: { kind: 'predict_aim', entityId: { var: 'entityId' }, projectileSpeed: { var: 'projectileSpeed' }, gravity: { var: 'gravity' } } } },
        { op: 'call', action: 'body.motion.aim', args: { target: { object: { pos: { var: 'predictedPos' } } } }, report: 'compact' },
        {
          op: 'call',
          action: 'body.hand.hold',
          args: {
            hand: 'main',
            ticks: { var: 'holdTicks' },
            aim: {
              object: {
                entityId: { var: 'entityId' },
                aimMode: 'lead',
                projectileSpeed: { var: 'projectileSpeed' },
                gravity: { var: 'gravity' },
              },
            },
          },
          report: 'compact',
        },
      ],
    },
  ],
};

export const TRAVEL_TO: FlowProgram = {
  name: 'lib.std.travelTo',
  description: 'Segmented long-distance overland navigation over overviewMap waypoints.',
  params: {
    target: { kind: 'vec3', required: true },
    maxSegments: { kind: 'integer', min: 1, max: 128, default: 32 },
    extraGuards: { kind: 'array', items: { kind: 'guard_spec' }, default: [] },
  },
  steps: [
    {
      op: 'call',
      action: 'act.nav.goto',
      args: {
        target: { object: { kind: 'cell', pos: { var: 'target' } } },
        mode: 'travelTo',
        maxSteps: { var: 'maxSegments' },
        guards: { var: 'extraGuards' },
      },
    },
  ],
};

export const MLG_WATER: FlowProgram = {
  name: 'lib.std.mlg_water',
  description: 'MLG water-bucket fall arrest: equips water_bucket, aims straight down, streams 20Hz right-click underfoot before landing, and optionally scoops it back.',
  params: {
    pickupAfter: { kind: 'boolean', default: true },
  },
  steps: [
    {
      op: 'branch',
      cond: { op: '==', args: [{ query: { kind: 'self', field: 'held_item' } }, 'minecraft:water_bucket'] },
      then: [],
      onUnknown: 'else',
      else: [{ op: 'call', action: 'act.inv.equip', args: { item: 'minecraft:water_bucket', dest: 'hand' }, report: 'compact' }],
    },
    { op: 'call', action: 'body.motion.aim', args: { target: { object: { yaw: 0, pitch: 90 } } }, report: 'compact' },
    {
      op: 'call',
      action: 'body.motion.stream',
      args: {
        streamId: 'mlg_water_stream',
        chunks: { array: [{ object: { keys: { object: {} }, hand: 'use', ticks: 22 } }] },
        holdTail: false,
      },
      report: 'compact',
    },
    {
      op: 'branch',
      cond: {
        op: 'and',
        args: [
          { var: 'pickupAfter' },
          { op: '==', args: [{ query: { kind: 'self', field: 'held_item' } }, 'minecraft:bucket'] },
        ],
      },
      onUnknown: 'skip',
      then: [
        { op: 'call', action: 'body.motion.aim', args: { target: { object: { yaw: 0, pitch: 90 } } }, report: 'compact' },
        { op: 'call', action: 'body.hand.hold', args: { hand: 'main', ticks: 1 }, report: 'compact' },
      ],
      else: [],
    },
  ],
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
  'lib.std.stackUp': STACK_UP,
  'lib.std.bridgeForward': BRIDGE_FORWARD,
  'lib.std.track_ender_eye': TRACK_ENDER_EYE,
  'lib.std.aim_moving_target': AIM_MOVING_TARGET,
  'lib.std.travelTo': TRAVEL_TO,
  'lib.std.mlg_water': MLG_WATER,
});
