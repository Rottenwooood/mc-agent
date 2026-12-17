import net from 'node:net';
import { rmSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { ActionResult, BodyPort, BodyState, MaybeFact, WorldPort, WorldSnapshot } from '@mc-agent/schema';
import { startResident } from '../../apps/agent/src/resident.js';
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
    const dataDir = `/tmp/opencode/resident-startup-${process.pid}`;
    rmSync(dataDir, { recursive: true, force: true });
    const runtime = new ResidentRuntime(worldPort, bodyPort, {
      username: 'StartupBot', dataDir, freshnessMs: 5000,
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
    const dataDir = `/tmp/opencode/resident-phase4a-${process.pid}`;
    rmSync(dataDir, { recursive: true, force: true });
    const explicitLowHp = [{
      id: 'agent.low_hp',
      spec: {
        kind: 'session' as const,
        description: 'HP <= 4',
        when: { op: '<=' as const, args: [{ query: { kind: 'self' as const, field: 'hp' as const } }, 4] },
        repeat: 'untilReset' as const,
        resetWhen: { op: '>' as const, args: [{ query: { kind: 'self' as const, field: 'hp' as const } }, 4] },
        onTrigger: 'runFlow' as const,
        ifBusy: 'interruptNow' as const,
        flow: 'lib.std.reflex_survival',
      },
    }];
    const runtime = new ResidentRuntime(worldPort, bodyPort, {
      username: 'SafetyBot', dataDir, freshnessMs: 5000, survivalRules: explicitLowHp,
    });
    try {
      await runtime.start();
      const startupHud = runtime.hud();
      expect(startupHud.observationVersion.intervention).toBeGreaterThan(0);
      expect(startupHud.alerts.some((a) => a.watchId === 'agent.low_hp')).toBe(true);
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
    const dataDir = `/tmp/opencode/resident-admission-${process.pid}`;
    rmSync(dataDir, { recursive: true, force: true });
    const runtime = new ResidentRuntime(worldPort, bodyPort, {
      username: 'AdmissionBot',
      dataDir,
      freshnessMs: 5000,
      survivalRules: [{
        id: 'agent.low_hp',
        spec: {
          kind: 'session',
          when: { op: '<=', args: [{ query: { kind: 'self', field: 'hp' } }, 4] },
          repeat: 'untilReset',
          resetWhen: { op: '>', args: [{ query: { kind: 'self', field: 'hp' } }, 4] },
          onTrigger: 'runFlow',
          ifBusy: 'interruptNow',
          flow: 'lib.std.reflex_survival',
        },
      }],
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

describe('Resident cancel protocol', () => {
  it('aborts an in-flight call on op:cancel without dropping the socket', async () => {
    const self = selfState();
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
    const dataDir = `/tmp/opencode/resident-cancel-${process.pid}`;
    const sockPath = `/tmp/opencode/resident-cancel-${process.pid}.sock`;
    rmSync(dataDir, { recursive: true, force: true });
    rmSync(sockPath, { force: true });
    const runtime = new ResidentRuntime(worldPort, bodyPort, {
      username: 'CancelBot', dataDir, freshnessMs: 5000,
    });
    const res = await startResident({ runtime, sockPath, startRuntime: true });
    try {
      await sleep(80);
      bodyPort.holdOpen = true;
      const sock = net.createConnection(sockPath);
      sock.setEncoding('utf8');
      const messages: Array<Record<string, unknown>> = [];
      let buf = '';
      sock.on('data', (d) => {
        buf += d;
        let idx: number;
        while ((idx = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, idx).trim();
          buf = buf.slice(idx + 1);
          if (line) messages.push(JSON.parse(line) as Record<string, unknown>);
        }
      });
      await new Promise<void>((resolve) => sock.once('connect', () => resolve()));
      sock.write(JSON.stringify({
        id: 1,
        op: 'call',
        name: 'body__motion',
        args: { op: 'steer', args: { controls: { forward: true }, ticks: 50 } },
      }) + '\n');
      await sleep(30);
      sock.write(JSON.stringify({ id: 2, op: 'cancel', targetId: 1 }) + '\n');
      await sleep(120);
      sock.write(JSON.stringify({ id: 3, op: 'list' }) + '\n');
      await sleep(40);
      sock.destroy();

      const callReply = messages.find((m) => m.id === 1) as { ok: boolean; result: { controlStatus: string } } | undefined;
      const cancelReply = messages.find((m) => m.id === 2);
      const listReply = messages.find((m) => m.id === 3);
      expect(cancelReply).toEqual({ id: 2, ok: true });
      expect(callReply?.ok).toBe(true);
      expect(callReply?.result.controlStatus).toBe('cancelled');
      expect(listReply?.ok).toBe(true);
    } finally {
      bodyPort.holdOpen = false;
      bodyPort.release();
      await res.close();
      rmSync(sockPath, { force: true });
    }
  });
});
