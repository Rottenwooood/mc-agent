// Regression found in the S16 review of e795aad: a clean `mode:'halt'` receipt must survive
// the interrupted programme's own postconditions (spec §6.1-3).
import { rmSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { ActionResult, Vec3, WorldPort } from '@mc-agent/schema';
import { ResidentRuntime } from '../../apps/agent/src/runtime.js';
import { FakeBodyPort } from '../helpers/fakeBody.js';
import { FrameSource, emptySnapshot, fact, selfState } from '../helpers/fakePort.js';

function streamWorld(get: () => { tick: number; blocks: Array<{ pos: Vec3; spec: { id: string }; solid: boolean; exposed: boolean }> }) {
  const stream = new FrameSource();
  const world: WorldPort = {
    async health() { return { ok: true, serverTick: get().tick, mc: '1.20.1', modVersion: 'test', epoch: 1, seq: 1 }; },
    async tags() { return fact({ blocks: {}, entities: {}, items: {} }); },
    async snapshot() {
      const { tick, blocks } = get();
      return fact(emptySnapshot({ serverTick: tick, self: selfState({ pos: [0.5, 64, 0.5], feetCell: [0, 64, 0] }), blocks }), tick);
    },
    async events() { return { cursor: { epoch: 1, seq: 1 }, hasMore: false, events: [] }; },
    stream(_c?: unknown, signal?: AbortSignal) { return stream.iterate(signal); },
    async raycast() { return fact({ block: null, entity: null, clearToTarget: false }); },
    async recipes() { return fact({ recipes: [] }); },
    async toolEval() { return fact({ destroySpeed: 1, correctForDrops: true }); },
  };
  return { world, stream };
}

describe('guard halt receipt', () => {
  it('keeps a mode:"halt" Flow receipt completed even when its postconditions cannot hold', async () => {
    const actionsPath = `/tmp/opencode/halt-post-${process.pid}.json`;
    const skillsPath = `/tmp/opencode/halt-post-skills-${process.pid}.json`;
    rmSync(actionsPath, { force: true });
    rmSync(skillsPath, { force: true });

    const state = {
      tick: 100,
      blocks: [
        { pos: [0, 63, 0] as Vec3, spec: { id: 'minecraft:stone' }, solid: true, exposed: true },
        { pos: [0, 64, 0] as Vec3, spec: { id: 'minecraft:air' }, solid: false, exposed: true },
      ],
    };
    const { world, stream } = streamWorld(() => state);
    const body = new FakeBodyPort();
    const runtime = new ResidentRuntime(world, body, { username: 'Bot', actionsPath, skillsPath, autoJoin: false, survivalRules: [] });
    await runtime.start();
    try {
      const res = await runtime.call('flow__run', {
        program: {
          steps: [{ op: 'call', action: 'body.hand.select', args: { slot: 0 } }],
          postconditions: [{ op: '==', args: [{ query: { kind: 'self', field: 'hp' } }, -1] }],
        },
        guards: [{ id: 'always_unsafe', mode: 'halt', when: false }],
      }) as ActionResult;
      expect(res.controlStatus).toBe('completed');
      expect(res.effectStatus).toBe('no_op');
      expect((res.data as { haltedBy?: { guardId: string } } | undefined)?.haltedBy?.guardId).toBe('always_unsafe');
      expect(body.calls).toEqual([]);
    } finally {
      stream.end();
      await runtime.stop();
      rmSync(actionsPath, { force: true });
      rmSync(skillsPath, { force: true });
    }
  });
});
