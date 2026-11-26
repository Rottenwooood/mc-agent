import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { FlowProgram } from '@mc-agent/schema';
import { ExprNormalizationError, normalizeExpr, normalizeFlowProgram } from '@mc-agent/schema';
import { evalExpr } from '@mc-agent/kernel';
import { FlowEvaluator, StaticValidator, type FlowActionInvoker } from '@mc-agent/flow';

const evalNoWorld = (expr: Parameters<typeof evalExpr>[0]) => evalExpr(expr, { store: {} as never });

describe('Flow Expr normalization', () => {
  it('rewrites bare objects and arrays recursively and evaluates them', () => {
    const normalized = normalizeExpr({ kind: 'cell', pos: [1, 2, 3] });
    expect(normalized).toEqual({
      object: {
        kind: 'cell',
        pos: { array: [1, 2, 3] },
      },
    });
    expect(evalNoWorld({ kind: 'cell', pos: [1, 2, 3] })).toEqual({ kind: 'cell', pos: [1, 2, 3] });
  });

  it('rejects an unbound variable nested in a bare object', () => {
    const validator = new StaticValidator(new Set());
    expect(() => validator.validate({
      steps: [{ op: 'let', name: 'x', value: { kind: 'cell', pos: { var: 'missing' } } }],
    })).toThrow(/unbound variable missing/);
  });

  it('rejects reserved keys mixed with ordinary keys', () => {
    expect(() => normalizeExpr({ var: 'x', extra: true })).toThrow(ExprNormalizationError);
    expect(() => normalizeExpr({ op: '+', args: [1, 2], extra: true })).toThrow(ExprNormalizationError);
    expect(() => normalizeExpr({ object: {}, extra: true })).toThrow(ExprNormalizationError);
  });

  it('supports range(end) and range(start, end)', () => {
    expect(evalNoWorld({ op: 'range', args: [6] })).toEqual([0, 1, 2, 3, 4, 5]);
    expect(evalNoWorld({ op: 'range', args: [2, 6] })).toEqual([2, 3, 4, 5]);
    expect(evalNoWorld({ op: 'range', args: [6, 2] })).toEqual([]);
  });

  it('validates flow call depth across definitions and rejects cycles', () => {
    const chain: Record<string, FlowProgram> = {};
    for (let i = 0; i < 10; i += 1) {
      chain[`lib.agent.f${i}`] = {
        name: `lib.agent.f${i}`,
        steps: [{ op: 'call', action: i === 9 ? 'body.motion.walk' : `lib.agent.f${i + 1}` }],
      };
    }
    const names = new Set([...Object.keys(chain), 'body.motion.walk']);
    const validator = new StaticValidator(names, (name) => chain[name]);
    expect(() => validator.validate(chain['lib.agent.f0']!)).toThrow(/depth exceeds 8/);

    const a: FlowProgram = { name: 'lib.agent.a', steps: [{ op: 'call', action: 'lib.agent.b' }] };
    const b: FlowProgram = { name: 'lib.agent.b', steps: [{ op: 'call', action: 'lib.agent.a' }] };
    const cyclic = new StaticValidator(new Set(['lib.agent.a', 'lib.agent.b']), (name) => ({ 'lib.agent.a': a, 'lib.agent.b': b })[name]);
    expect(() => cyclic.validate(a)).toThrow(/cyclic flow call/);
  });

  it('validates a complete active A->B set independently of dictionary order', () => {
    const actions: FlowActionInvoker = {
      names: ['body.motion.walk'],
      has: () => true,
      invoke: async (name) => ({ tool: name, effectStatus: 'pass', controlStatus: 'completed', hud: {} as never }),
    };
    const flow = new FlowEvaluator({ store: {} as never, actions, hud: {} as never });
    const b: FlowProgram = { name: 'lib.agent.b', steps: [{ op: 'call', action: 'body.motion.walk' }] };
    const a: FlowProgram = { name: 'lib.agent.a', steps: [{ op: 'call', action: 'lib.agent.b' }] };
    expect(() => flow.replaceFlows([a, b])).not.toThrow();
    expect(flow.get('lib.agent.a')).toBeDefined();

    const draft = new FlowEvaluator({ store: {} as never, actions, hud: {} as never });
    expect(() => draft.replaceFlows([a])).toThrow(/unknown action lib.agent.b/);
    const incremental = new FlowEvaluator({ store: {} as never, actions, hud: {} as never });
    expect(() => incremental.define(a)).toThrow(/unknown action lib.agent.b/);
    incremental.define(b);
    expect(() => incremental.define(a)).not.toThrow();
    const rejectedDraft = new FlowEvaluator({ store: {} as never, actions, hud: {} as never });
    expect(() => rejectedDraft.replaceFlows([b, a])).not.toThrow();
    expect(() => rejectedDraft.replaceFlows([a])).toThrow(/unknown action lib.agent.b/);
  });

  it('rejects a call that omits a required subflow argument', () => {
    const actions: FlowActionInvoker = {
      names: ['body.motion.walk'],
      has: () => true,
      invoke: async (name) => ({ tool: name, effectStatus: 'pass', controlStatus: 'completed', hud: {} as never }),
    };
    const b1: FlowProgram = { name: 'lib.agent.b', steps: [{ op: 'let', name: 'x', value: 1 }] };
    const b2: FlowProgram = {
      name: 'lib.agent.b',
      params: { newArg: { kind: 'string', required: true } },
      steps: [{ op: 'let', name: 'x', value: { var: 'newArg' } }],
    };
    const a: FlowProgram = { name: 'lib.agent.a', steps: [{ op: 'call', action: 'lib.agent.b' }] };
    const flow = new FlowEvaluator({ store: {} as never, actions, hud: {} as never });
    expect(() => flow.replaceFlows([a, b1])).not.toThrow();
    expect(() => flow.replaceFlows([a, b2])).toThrow(/missing required argument newArg/);
    expect(flow.get('lib.agent.b')).toEqual(b1);
  });

  it('normalizes the real seed and get_wood assets before validation', () => {
    const seed = JSON.parse(readFileSync('scenarios/actions.seed.json', 'utf8')) as {
      actions: Array<{ name: string; versions: Array<{ program: FlowProgram }> }>;
    };
    const mineObject = seed.actions.find((a) => a.name === 'lib.agent.mine_object')!.versions[0]!.program;
    const normalizedSeed = normalizeFlowProgram(mineObject);
    const target = (normalizedSeed.steps[0] as unknown as {
      body: Array<{ args: { target: unknown } }>;
    }).body[0]!.args.target;
    expect(target).toEqual({ object: { kind: 'cell', pos: { var: 'c.pos' } } });

    const getWood = JSON.parse(readFileSync('scenarios/actions/get_wood.v2.json', 'utf8')) as FlowProgram;
    const normalizedWood = normalizeFlowProgram(getWood);
    const validator = new StaticValidator(new Set(['act.block.mine', 'act.inv.collect']));
    expect(() => validator.validate(normalizedSeed)).not.toThrow();
    expect(() => validator.validate(normalizedWood)).not.toThrow();
  });
});
