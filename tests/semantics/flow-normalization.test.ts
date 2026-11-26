import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { FlowProgram } from '@mc-agent/schema';
import { ExprNormalizationError, normalizeExpr, normalizeFlowProgram } from '@mc-agent/schema';
import { evalExpr } from '@mc-agent/kernel';
import { StaticValidator } from '@mc-agent/flow';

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
