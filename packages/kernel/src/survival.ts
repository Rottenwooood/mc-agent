// Editable default survival preset data (spec §6.1). The kernel interprets these
// records; it does not special-case IDs or action names.

import type { Expr, SurvivalRuleConfig } from '@mc-agent/schema';

const q = (field: string): Expr => ({ query: { kind: 'self', field: field as never } });

const whileAlive = (danger: Expr): Expr => ({ op: 'and', args: [{ op: '>', args: [q('hp'), 0] }, danger] });
const criticalRetriggerTicks = 100;
const lowHpRearm = {
  op: 'or',
  args: [
    { op: '>', args: [q('hp'), 4] },
    { op: '<', args: [{ var: 'current.self.hp' }, { var: 'previous.self.hp' }] },
  ],
} as Expr;

export const DEFAULT_SURVIVAL_RULES: readonly SurvivalRuleConfig[] = Object.freeze([
  {
    id: 'sys.low_hp',
    spec: {
      kind: 'session',
      when: whileAlive({ op: '<=', args: [q('hp'), 4] }),
      rearm: lowHpRearm,
      minRetriggerTicks: criticalRetriggerTicks,
      response: { kind: 'reflex', flow: 'lib.std.reflex_survival', whenBusy: 'preempt' },
    },
  },
  {
    id: 'sys.lava',
    spec: {
      kind: 'session',
      when: { query: { kind: 'self', field: 'in_lava' } },
      rearm: { op: '==', args: [{ query: { kind: 'self', field: 'in_lava' } }, false] },
      response: { kind: 'reflex', flow: 'lib.std.reflex_survival', whenBusy: 'preempt' },
    },
  },
  {
    id: 'sys.low_air',
    spec: {
      kind: 'session',
      when: whileAlive({ op: '<=', args: [q('air_pct'), 20] }),
      rearm: { op: '>', args: [q('air_pct'), 20] },
      minRetriggerTicks: criticalRetriggerTicks,
      response: { kind: 'reflex', flow: 'lib.std.reflex_survival', whenBusy: 'preempt' },
    },
  },
  {
    id: 'sys.creeper',
    spec: {
      kind: 'session',
      when: {
        op: '>',
        args: [
          {
            op: 'len',
            args: [{
              query: {
                kind: 'entities',
                filter: { type: 'minecraft:creeper', radius: 4.5 },
                sortBy: 'dist',
              },
            }],
          },
          0,
        ],
      },
      rearm: {
        op: '==',
        args: [
          {
            op: 'len',
            args: [{
              query: {
                kind: 'entities',
                filter: { type: 'minecraft:creeper', radius: 4.5 },
                sortBy: 'dist',
              },
            }],
          },
          0,
        ],
      },
      response: { kind: 'reflex', flow: 'lib.std.reflex_survival', whenBusy: 'preempt' },
    },
  },
]);
