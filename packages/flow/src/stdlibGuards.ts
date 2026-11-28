import type { GuardTemplate } from '@mc-agent/schema';

// Declarative built-in guards (`lib.guard.*`). They contain zero hardcoded heuristics in the
// kernel: each guard compiles to normal Expr queries/ops and may be customized or replaced.

export const GUARD_CLIFF_AHEAD: GuardTemplate = {
  name: 'lib.guard.cliff_ahead',
  description: 'Keep moving safe while every step up to `ahead` has solid ground within `maxDrop` blocks below feet.',
  params: {
    facing: { kind: 'cardinal_dir', nullable: true, description: 'Cardinal direction to check (null = self.facing)' },
    maxDrop: { kind: 'integer', min: 0, max: 16, default: 2, description: 'Max safe drop depth below feet before tripping' },
    ahead: { kind: 'integer', min: 1, max: 6, default: 1, description: 'Horizontal steps ahead to verify' },
  },
  guard: {
    id: 'cliff_ahead',
    mode: 'trip',
    onUnknown: 'trip',
    when: {
      op: 'every',
      source: {
        array: [{
          op: 'basis',
          args: [{
            op: 'coalesce',
            args: [{ var: 'facing' }, { query: { kind: 'self', field: 'facing' } }],
          }],
        }],
      },
      as: 'b',
      expr: {
        op: 'every',
        source: { op: 'range', args: [1, { op: '+', args: [{ var: 'ahead' }, 1] }] },
        as: 'step',
        expr: {
          op: 'any',
          source: { op: 'range', args: [1, { op: '+', args: [{ var: 'maxDrop' }, 2] }] },
          as: 'd',
          expr: {
            query: {
              kind: 'block_prop',
              pos: {
                op: 'vec_add',
                args: [
                  {
                    op: 'vec_add',
                    args: [
                      { query: { kind: 'self', field: 'feet_cell' } },
                      { op: 'vec_scale', args: [{ var: 'b.fwd' }, { var: 'step' }] },
                    ],
                  },
                  { op: 'vec_scale', args: [{ var: 'b.up' }, { op: '*', args: [-1, { var: 'd' }] }] },
                ],
              },
              prop: 'is_solid',
            },
          },
        },
      },
    },
  },
};

export const GUARD_EXPOSED_BLOCK: GuardTemplate = {
  name: 'lib.guard.exposed_block',
  description: 'Trigger when an exposed block matching `block` (TagSelector) is visible within `radius` (defaults to clean halt).',
  params: {
    block: { kind: 'selector', required: true, description: 'Target block TagSelector (block/tag/any_of)' },
    radius: { kind: 'number', min: 0.5, max: 32, default: 6, description: 'SurfaceShell radius in blocks' },
  },
  guard: {
    id: 'exposed_block',
    mode: 'halt',
    onUnknown: 'trip',
    when: {
      op: '==',
      args: [
        {
          op: 'len',
          args: [{
            query: {
              kind: 'exposed_blocks',
              match: { var: 'block' },
              radius: { var: 'radius' },
            },
          }],
        },
        0,
      ],
    },
  },
};

export const GUARD_ENTITY_NEAR: GuardTemplate = {
  name: 'lib.guard.entity_near',
  description: 'Trigger when an observed entity matching filters enters `radius` (defaults to preempting trip).',
  params: {
    type: { kind: 'string', nullable: true, description: 'Optional entity type id (null = any)' },
    hostile: { kind: 'boolean', nullable: true, description: 'Optional hostile filter (null = any)' },
    radius: { kind: 'number', min: 0.5, max: 32, default: 8, description: 'Maximum distance from self in blocks' },
    inFovDeg: { kind: 'number', min: 1, max: 180, nullable: true, description: 'Optional view cone angle limit' },
  },
  guard: {
    id: 'entity_near',
    mode: 'trip',
    onUnknown: 'trip',
    when: {
      op: '==',
      args: [
        {
          op: 'len',
          args: [{
            query: {
              kind: 'entities',
              filter: {
                type: { var: 'type' },
                hostile: { var: 'hostile' },
                radius: { var: 'radius' },
                inFovDeg: { var: 'inFovDeg' },
              },
            },
          }],
        },
        0,
      ],
    },
  },
};

export const STDLIB_GUARDS = Object.freeze({
  'lib.guard.cliff_ahead': GUARD_CLIFF_AHEAD,
  'lib.guard.exposed_block': GUARD_EXPOSED_BLOCK,
  'lib.guard.entity_near': GUARD_ENTITY_NEAR,
});
