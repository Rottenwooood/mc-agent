import { rmSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { ActionResult, BodyPort, BodyState, MaybeFact, WorldPort, WorldSnapshot } from '@mc-agent/schema';
import { ResidentRuntime } from '../../apps/agent/src/runtime.js';
import { emptySnapshot, fact, selfState } from '../helpers/fakePort.js';
import { FakeBodyPort } from '../helpers/fakeBody.js';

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
describe('ResidentRuntime Phase 4A safety startup', () => {
  it('evaluates the first dangerous snapshot, arms the reflex, and blocks one stale drive', async () => {
    const self = selfState({ hp: 4 });
    const worldPort = {
      async health() { return { ok: true, serverTick: 100, mc: '1.20.1', modVersion: 'test', epoch: 1, seq: 0 }; },
      async tags() { return fact({ blocks: {}, entities: {}, items: {} }); },
      async snapshot() {
        return fact(emptySnapshot({
          serverTick: 100,
          self,
          inventory: [],
          window: { windowId: 0, type: 'minecraft:inventory', carried: null, slots: [] },
          entities: [],
        }));
      },
      async events() { return { cursor: { epoch: 1, seq: 0 }, hasMore: false, events: [] }; },
      async *stream(_cursor?: unknown, signal?: AbortSignal) {
        if (!signal?.aborted) await new Promise<void>((resolve) => signal?.addEventListener('abort', () => resolve(), { once: true }));
      },
      async raycast() { return fact({ block: undefined }); },
      async recipes() { return fact({ recipes: [], fuelTicks: {} }); },
    } as unknown as WorldPort;
    const bodyPort = new FakeBodyPort();
    const actionsPath = `/tmp/opencode/resident-phase4a-actions-${process.pid}.json`;
    const skillsPath = `/tmp/opencode/resident-phase4a-skills-${process.pid}.json`;
    rmSync(actionsPath, { force: true });
    rmSync(skillsPath, { force: true });
    const runtime = new ResidentRuntime(worldPort, bodyPort, {
      username: 'SafetyBot', actionsPath, skillsPath, freshnessMs: 5000,
    });
    try {
      await runtime.start();
      const startupHud = runtime.hud();
      expect(startupHud.observationVersion.intervention).toBeGreaterThan(0);
      expect(startupHud.alerts.some((a) => a.watchId === 'sys.low_hp')).toBe(true);
      expect(await runtime.call('body__motion', { op: 'steer', args: { typo: true } }))
        .toMatchObject({ reason: 'precondition_failed' });
      const first = await runtime.call('body__motion', { op: 'steer', args: { controls: { forward: true }, ticks: 2 } });
      expect(first).toMatchObject({ reason: 'stale_intent' });
      expect(bodyPort.calls).not.toContain('steer');
      const second = await runtime.call('body__motion', { op: 'steer', args: { controls: { forward: true }, ticks: 2 } });
      expect(second).not.toMatchObject({ reason: 'stale_intent' });
      expect(bodyPort.calls).toContain('steer');
    } finally {
      await runtime.stop();
    }
  });
});
describe('ResidentRuntime Phase 4A reflex admission', () => {
  it('returns busy immediately for external body tools while P0 is active', async () => {
    const self = selfState({ hp: 4 });
    const worldPort = {
      async health() { return { ok: true, serverTick: 100, mc: '1.20.1', modVersion: 'test', epoch: 1, seq: 0 }; },
      async tags() { return fact({ blocks: {}, entities: {}, items: {} }); },
      async snapshot() {
        return fact(emptySnapshot({
          serverTick: 100,
          self,
          inventory: [],
          window: { windowId: 0, type: 'minecraft:inventory', carried: null, slots: [] },
          entities: [],
        }));
      },
      async events() { return { cursor: { epoch: 1, seq: 0 }, hasMore: false, events: [] }; },
      async *stream(_cursor?: unknown, signal?: AbortSignal) {
        if (!signal?.aborted) await new Promise<void>((resolve) => signal?.addEventListener('abort', () => resolve(), { once: true }));
      },
      async raycast() { return fact({ block: undefined }); },
      async recipes() { return fact({ recipes: [], fuelTicks: {} }); },
    } as unknown as WorldPort;
    const bodyPort = new FakeBodyPort();
    const actionsPath = `/tmp/opencode/resident-admission-actions-${process.pid}.json`;
    const skillsPath = `/tmp/opencode/resident-admission-skills-${process.pid}.json`;
    rmSync(actionsPath, { force: true });
    rmSync(skillsPath, { force: true });
    const runtime = new ResidentRuntime(worldPort, bodyPort, {
      username: 'AdmissionBot', actionsPath, skillsPath, freshnessMs: 5000,
    });
    let entered!: () => void;
    const started = new Promise<void>((resolve) => { entered = resolve; });
    let release!: () => void;
    const released = new Promise<void>((resolve) => { release = resolve; });
    runtime.kernel.configureReflex(async (_request, signal) => {
      entered();
      await new Promise<void>((resolve) => {
        signal.addEventListener('abort', resolve, { once: true });
        void released.then(resolve);
      });
      return { tool: 'reflex', effectStatus: 'pass', controlStatus: 'completed', hud: {} as never } as ActionResult;
    }, () => true);
    const startup = runtime.start();
    try {
      await started;
      const flow = await runtime.call('flow__run', { name: 'lib.std.reflex_survival' }) as { reason?: string; controlStatus?: string };
      expect(flow.controlStatus).toBe('blocked');
      expect(flow.reason).toBe('precondition_failed');
      const act = await runtime.call('act__nav', { target: { kind: 'cell', pos: [1, 64, 1] } }) as { reason?: string; controlStatus?: string };
      expect(act.controlStatus).toBe('blocked');
      expect(act.reason).toBe('precondition_failed');
    } finally {
      release();
      await startup.catch(() => {});
      await runtime.stop();
    }
  });
});
