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

  it('runs a bare coordinate matrix and rejects a non-array literal at its source path', async () => {
    const positions: unknown[] = [];
    const actions: FlowActionInvoker = {
      names: ['body.motion.walk'],
      has: () => true,
      invoke: async (tool, args) => {
        positions.push(args.target);
        return { tool, effectStatus: 'pass', controlStatus: 'completed', hud: { alerts: [] } as never };
      },
    };
    const flow = new FlowEvaluator({ store: { serverTick: 1 } as never, actions, hud: { alerts: [] } as never });
    const steps = [{
      op: 'for_each', source: [[1, 64, 2], [3, 64, 4]], as: 'p',
      body: [{ op: 'call', action: 'body.motion.walk', args: { target: { kind: 'cell', pos: { var: 'p' } } } }],
    }];
    await flow.run({ steps } as unknown as FlowProgram);
    expect(positions).toEqual([{ kind: 'cell', pos: [1, 64, 2] }, { kind: 'cell', pos: [3, 64, 4] }]);
    const validator = new StaticValidator(new Set(actions.names));
    expect(() => validator.validate({ steps: [{ ...steps[0], source: { x: 1 } }] }))
      .toThrow(/steps\[0\]\.source.*must evaluate to an array/);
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
    const b: FlowProgram = { name: 'lib.agent.b', steps: [{ op: 'call', action: 'body.motion.walk', args: { target: { kind: 'cell', pos: [1, 64, 0] } } }] };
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
    expect((normalizedSeed.steps[0] as unknown as { action: string }).action).toBe('lib.std.mine_cluster');

    const mineBlock = seed.actions.find((a) => a.name === 'lib.agent.mine_block')!.versions[0]!.program;
    const normalizedBlock = normalizeFlowProgram(mineBlock);
    const blockTarget = (normalizedBlock.steps[0] as unknown as { args: { target: unknown } }).args.target;
    expect(blockTarget).toEqual({
      object: { kind: 'block', match: { object: { kind: 'block', id: { var: 'block' } } }, radius: 8 },
    });

    const getWood = JSON.parse(readFileSync('scenarios/actions/get_wood.v2.json', 'utf8')) as FlowProgram;
    const normalizedWood = normalizeFlowProgram(getWood);
    const seedValidator = new StaticValidator(new Set(['lib.std.mine_cluster']));
    const validator = new StaticValidator(new Set(['act.block.mine', 'act.inv.collect']));
    expect(() => seedValidator.validate(normalizedSeed)).not.toThrow();
    expect(() => validator.validate(normalizedBlock)).not.toThrow();
    expect(() => validator.validate(normalizedWood)).not.toThrow();
  });
});
describe('Session watch normalization', () => {
  const wrap = (spec: unknown): FlowProgram => ({
    steps: [{ op: 'call', action: 'watch.add', args: { id: 'rule', spec } as never }],
  });

  it('preserves previous/current in resetWhen and validates the reflex flow', () => {
    const program = wrap({
      kind: 'session',
      description: 'low hp reflex',
      when: { op: '<=', args: [{ query: { kind: 'self', field: 'hp' } }, 4] },
      repeat: 'untilReset',
      resetWhen: { op: '<', args: [{ var: 'current.self.hp' }, { var: 'previous.self.hp' }] },
      onTrigger: 'runFlow',
      ifBusy: 'interruptNow',
      flow: 'lib.std.reflex_survival',
      params: { threshold: { var: 'previous.self.hp' } },
    });
    const normalized = normalizeFlowProgram(program);
    const spec = (normalized.steps[0] as unknown as { args: { spec: unknown } }).args.spec;
    expect(spec).toMatchObject({ kind: 'session', resetWhen: { op: '<' }, onTrigger: 'runFlow', ifBusy: 'interruptNow' });
    const validator = new StaticValidator(new Set(['watch.add', 'lib.std.reflex_survival']));
    expect(() => validator.validate(normalized)).not.toThrow();
  });

  it('rejects unknown onTrigger and illegal ifBusy instead of downgrading', () => {
    expect(() => normalizeFlowProgram(wrap({
      kind: 'session',
      when: true,
      repeat: 'untilReset',
      resetWhen: false,
      onTrigger: 'dance',
      flow: 'lib.std.reflex_survival',
    }))).toThrow(/onTrigger/);
    expect(() => normalizeFlowProgram(wrap({
      kind: 'session',
      when: true,
      repeat: 'untilReset',
      resetWhen: false,
      onTrigger: 'runFlow',
      flow: 'lib.std.reflex_survival',
      ifBusy: 'sometimes',
    }))).toThrow(/ifBusy/);
    expect(() => normalizeFlowProgram(wrap({
      kind: 'session',
      when: true,
      repeat: 'untilReset',
      resetWhen: false,
      onTrigger: 'runFlow',
      flow: '',
      ifBusy: 'keepRunning',
    }))).toThrow(/flow/);
  });

  it('rejects an unbound resetWhen variable while allowing previous/current', () => {
    const validator = new StaticValidator(new Set(['watch.add', 'lib.std.reflex_survival']));
    const bad = wrap({
      kind: 'session',
      when: true,
      repeat: 'untilReset',
      resetWhen: { var: 'notLexical' },
      onTrigger: 'runFlow',
      ifBusy: 'keepRunning',
      flow: 'lib.std.reflex_survival',
    });
    expect(() => validator.validate(bad)).toThrow(/unbound variable notLexical/);
  });
});
describe('Session watch lexical binding', () => {
  it('keeps previous/current in runFlow params for later Session evaluation', async () => {
    let captured: unknown;
    const flow = new FlowEvaluator({
      store: {} as never,
      actions: {
        names: ['watch.add', 'lib.test'],
        has: () => true,
        invoke: async (name, args: Record<string, unknown>) => {
          if (name === 'watch.add') captured = args.spec;
          return { tool: name, effectStatus: 'pass', controlStatus: 'completed', hud: {} as never };
        },
      },
      hud: {} as never,
    });
    await flow.run({
      steps: [{
        op: 'call',
        action: 'watch.add',
        args: {
          id: 'rule',
          spec: {
            kind: 'session',
            when: true,
            repeat: 'untilReset',
            resetWhen: true,
            onTrigger: 'runFlow',
            ifBusy: 'keepRunning',
            flow: 'lib.test',
            params: { threshold: { var: 'previous.self.hp' } },
          },
        } as never,
      }],
    });
    expect(captured).toMatchObject({
      params: { threshold: { var: 'previous.self.hp' } },
    });
  });
});
