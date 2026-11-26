import { rmSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { BodyPort, BodyState, MaybeFact, WorldPort, WorldSnapshot } from '@mc-agent/schema';
import { ResidentRuntime } from '../../apps/agent/src/runtime.js';
import { emptySnapshot, fact, selfState } from '../helpers/fakePort.js';

const sleep = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms));

describe('ResidentRuntime startup order', () => {
  it('joins Mineflayer before the first snapshot and stream, without polling', async () => {
    const calls: string[] = [];
    let joined = false;
    const self = selfState();
    const snapshot = (): MaybeFact<WorldSnapshot> => joined
      ? fact(emptySnapshot({
        serverTick: 100,
        self,
        inventory: [],
        window: { windowId: 0, type: 'minecraft:inventory', carried: null, slots: [] },
        entities: [],
      }))
      : { unknown: true, reason: 'body offline' };
    const worldPort = {
      async health() { return { ok: joined, serverTick: 100, mc: '1.20.1', modVersion: 'test', epoch: 1, seq: 0 }; },
      async tags() { return fact({ blocks: {}, entities: {}, items: {} }); },
      async snapshot() { calls.push(`snapshot:${joined ? 'ready' : 'offline'}`); return snapshot(); },
      async events() { return { cursor: { epoch: 1, seq: 0 }, hasMore: false, events: [] }; },
      async *stream(_cursor?: unknown, signal?: AbortSignal) {
        calls.push(`stream:${joined ? 'ready' : 'offline'}`);
        if (!signal?.aborted) {
          await new Promise<void>((resolve) => signal?.addEventListener('abort', () => resolve(), { once: true }));
        }
      },
      async raycast() { return fact({ block: undefined }); },
      async recipes() { return fact({ recipes: [], fuelTicks: {} }); },
    } as unknown as WorldPort;
    const receipt = { accepted: true as const, code: 'ok' as const };
    const bodyPort = {
      motion: { stop: async () => receipt },
      session: {
        state: async (): Promise<BodyState> => {
          calls.push('state');
          return { connected: false, sessionControllable: true, backend: 'mineflayer' };
        },
        join: async () => { calls.push('join'); joined = true; return receipt; },
        leave: async () => { calls.push('leave'); return receipt; },
      },
    } as unknown as BodyPort;
    const actionsPath = `/tmp/opencode/resident-startup-actions-${process.pid}.json`;
    const skillsPath = `/tmp/opencode/resident-startup-skills-${process.pid}.json`;
    rmSync(actionsPath, { force: true });
    rmSync(skillsPath, { force: true });
    const runtime = new ResidentRuntime(worldPort, bodyPort, {
      username: 'StartupBot', actionsPath, skillsPath, freshnessMs: 5000,
    });
    try {
      await runtime.start();
      await sleep();
      expect(calls.slice(0, 5)).toEqual(['state', 'join', 'snapshot:ready', 'snapshot:ready', 'stream:ready']);
      expect(calls).not.toContain('snapshot:offline');
      expect(runtime.worldStore.self?.value.feetCell).toEqual(self.feetCell);
    } finally {
      await runtime.stop();
    }
    expect(calls).toContain('leave');
  });
});
