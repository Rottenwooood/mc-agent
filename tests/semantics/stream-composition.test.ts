import { expect, it } from 'vitest';
import { validateOpArgs, validateStaticOpArgs } from '@mc-agent/schema';
import { evalExpr, type ExprContext } from '@mc-agent/kernel';

it('defers dynamic streams to runtime without skipping evaluated budgets or ambiguous aim', () => {
  const name = 'body.motion.stream';
  const args = { streamId: 'sample', chunks: { var: 'generated' } };
  expect(validateStaticOpArgs(name, args)).toBeNull();
  const frame = { ticks: 1, keys: {}, slot: 8, aim: { pos: [1.5, 64, 2] }, hand: 'use', press: true };
  const valid = (chunks: unknown[]) => validateOpArgs(name, { ...args, chunks }).ok;
  expect(valid(Array(80).fill(frame))).toBe(true);
  expect(valid(Array(3).fill({ ...frame, ticks: 30 }))).toBe(false);
  expect(valid([{ ...frame, yawDelta: 30 }])).toBe(false);
  expect(valid([{ ...frame, hand: 'none' }])).toBe(false);
  expect(valid([{ ...frame, aim: { entityId: 3, pos: [1, 2, 3] } }])).toBe(false);
});

it('shuffle is repeatable, preserves inputs and propagates unknown seeds', () => {
  const src = [1, 2, 3, 4, 5];
  const ctx = { vars: new Map([['src', src]]) } as ExprContext;
  const shuffled = (seed: number) => evalExpr({ op: 'shuffle', args: [{ var: 'src' }, seed] }, ctx);
  expect(shuffled(7)).toEqual(shuffled(7));
  expect(shuffled(7)).not.toEqual(shuffled(12345));
  expect((shuffled(7) as number[]).sort()).toEqual([1, 2, 3, 4, 5]);
  expect(src).toEqual([1, 2, 3, 4, 5]);
  expect(evalExpr({ op: 'shuffle', args: [{ var: 'src' }, { var: 'missing' }] }, ctx)).toBeUndefined();
});
