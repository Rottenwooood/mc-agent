import { existsSync, readFileSync, rmSync } from 'node:fs';
import { gzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import type { ActionResult, OverviewMapFact, WorldPort, WorldSnapshot } from '@mc-agent/schema';
import { predictInterceptPoint } from '@mc-agent/schema';
import { DEFAULT_SURVIVAL_RULES, evalExpr, KernelRuntime } from '@mc-agent/kernel';
import { EventBus, WorldStore } from '@mc-agent/world/v2';
import { pickNextTravelWaypoint } from '@mc-agent/stdlib';
import {
  compileLayerBlueprint,
  compileObjBlueprint,
  compileSchemBlueprint,
  renderBlueprintViewsPng,
  StaticValidator,
  STDLIB_FLOWS,
} from '@mc-agent/flow';
import { ResidentRuntime } from '../../apps/agent/src/runtime.js';
import { startResident } from '../../apps/agent/src/resident.js';
import { FakeBodyPort } from '../helpers/fakeBody.js';
import { emptySnapshot, fact, FakeWorldPort, selfState } from '../helpers/fakePort.js';

const sleep = (ms = 40) => new Promise((r) => setTimeout(r, ms));

function makeWorld(opts: {
  self?: ReturnType<typeof selfState>;
  entities?: WorldSnapshot['entities'];
  blocks?: WorldSnapshot['blocks'];
  overviewMap?: OverviewMapFact;
} = {}) {
  const port = new FakeWorldPort();
  port.tagResult = fact({ blocks: {}, entities: {}, items: {} });
  let curSelf = opts.self ?? selfState();
  let curEntities = opts.entities ?? [];
  const curBlocks = opts.blocks ?? [
    { pos: [0, 63, 0], spec: { id: 'minecraft:stone' }, solid: true, exposed: true },
    { pos: [0, 64, 0], spec: { id: 'minecraft:air' }, solid: false, exposed: true },
  ];
  port.snapshotHandler = () => fact(emptySnapshot({
    serverTick: 100,
    self: curSelf,
    inventory: [
      { invSlot: 0, item: 'minecraft:bow', count: 1 },
      { invSlot: 1, item: 'minecraft:cobblestone', count: 64 },
      { invSlot: 2, item: 'minecraft:ender_eye', count: 4 },
    ],
    window: { windowId: 0, type: 'minecraft:inventory', carried: null, slots: [] },
    entities: curEntities,
    blocks: curBlocks,
  }));
  if (opts.overviewMap) {
    (port as unknown as WorldPort).overviewMap = async () => fact(opts.overviewMap!);
  }
  const bus = new EventBus(port, { retryMs: 5 });
  const store = new WorldStore(port, bus, { freshnessMs: 60000 });
  return {
    port,
    bus,
    store,
    setSelf(next: ReturnType<typeof selfState>) { curSelf = next; },
    setEntities(next: NonNullable<WorldSnapshot['entities']>) { curEntities = next; },
  };
}

describe('v3 capabilities: zero black-box rules, physics observables, and scheduling', () => {
  it('starts with zero default survival rules and evaluates self.vel, ground_dist, dot, sqrt, atan2, projectile', async () => {
    expect(DEFAULT_SURVIVAL_RULES).toEqual([]);
    const w = makeWorld({
      self: selfState({ pos: [0.5, 70.0, 0.5], feetCell: [0, 70, 0], vel: [0.2, -0.8, 0.1] }),
      entities: [
        { id: 11, type: 'minecraft:eye_of_ender', pos: [4, 72, 0.5], vel: [0.4, 0.1, 0], yaw: 0, pitch: 0, hostile: false, projectile: true, onGround: false },
        { id: 12, type: 'minecraft:zombie', pos: [5, 70, 0.5], vel: [0.2, 0, 0], yaw: 0, pitch: 0, hostile: true, projectile: false, onGround: true },
      ],
      blocks: [
        { pos: [0, 63, 0], spec: { id: 'minecraft:stone' }, solid: true, exposed: true },
        { pos: [0, 64, 0], spec: { id: 'minecraft:air' }, solid: false, exposed: true },
        { pos: [0, 65, 0], spec: { id: 'minecraft:air' }, solid: false, exposed: true },
        { pos: [0, 66, 0], spec: { id: 'minecraft:air' }, solid: false, exposed: true },
        { pos: [0, 67, 0], spec: { id: 'minecraft:air' }, solid: false, exposed: true },
        { pos: [0, 68, 0], spec: { id: 'minecraft:air' }, solid: false, exposed: true },
        { pos: [0, 69, 0], spec: { id: 'minecraft:air' }, solid: false, exposed: true },
        { pos: [0, 70, 0], spec: { id: 'minecraft:air' }, solid: false, exposed: true },
      ],
    });
    await w.store.bootstrap();
    w.bus.start();
    try {
      expect(evalExpr({ query: { kind: 'self', field: 'vel' } }, { store: w.store })).toEqual([0.2, -0.8, 0.1]);
      expect(evalExpr({ query: { kind: 'ground_dist', maxDist: 20 } }, { store: w.store })).toBeCloseTo(6.0, 5);
      expect(evalExpr({ op: 'dot', args: [[1, 2, 3], [4, -1, 2]] }, { store: w.store })).toBe(8);
      expect(evalExpr({ op: 'sqrt', args: [9] }, { store: w.store })).toBe(3);
      expect(evalExpr({ op: 'atan2', args: [1, 0] }, { store: w.store })).toBeCloseTo(Math.PI / 2, 5);
      const projectiles = evalExpr({ query: { kind: 'entities', filter: { projectile: true } } }, { store: w.store }) as Array<{ id: number }>;
      expect(projectiles.map((p) => p.id)).toEqual([11]);
    } finally {
      w.bus.stop();
      w.store.stop();
    }
  });

  it('supports interruptNow + runFlow in isolated reflexFlow and emits structured post-reflex receipt', async () => {
    const w = makeWorld({ self: selfState({ hp: 20 }) });
    const body = new FakeBodyPort();
    const dataDir = `/tmp/opencode/v3-reflex-${process.pid}`;
    rmSync(dataDir, { recursive: true, force: true });
    const origSteer = body.motion.steer.bind(body.motion);
    let steerCalls = 0;
    body.motion.steer = async (controls, ticks, opts) => {
      steerCalls += 1;
      const r = await origSteer(controls, ticks, opts);
      if (steerCalls >= 2) {
        w.port.frames.push({ kind: 'self_tick', tick: 102, dimension: 'minecraft:overworld', self: selfState({ hp: 3, pos: [0.5, 64, 1.5], feetCell: [0, 64, 1] }) });
      }
      return r;
    };
    const runtime = new ResidentRuntime(w.port, body, {
      username: 'ReflexBot',
      dataDir,
      autoJoin: false,
      freshnessMs: 60000,
    });
    const events: string[] = [];
    let completedEvent: Record<string, unknown> | undefined;
    runtime.onRuntimeEvent((ev) => {
      events.push(ev.kind);
      if (ev.kind === 'reflex_completed') completedEvent = ev as unknown as Record<string, unknown>;
    });
    await runtime.start();
    try {
      const defRes = await runtime.call('flow__lib', {
        op: 'define',
        args: {
          program: {
            name: 'lib.agent.quick_shield',
            steps: [{ op: 'call', action: 'body.motion.steer', args: { controls: { object: { back: true } }, ticks: 1 } }],
          },
        },
      }) as ActionResult;
      expect(defRes.effectStatus).toBe('pass');

      const addRes = await runtime.call('watch', {
        op: 'add',
        args: {
          id: 'agent.low_hp_save',
          spec: {
            kind: 'session',
            description: 'HP dropped critically low',
            when: { op: '<=', args: [{ query: { kind: 'self', field: 'hp' } }, 4] },
            repeat: 'once',
            onTrigger: 'runFlow',
            ifBusy: 'interruptNow',
            flow: 'lib.agent.quick_shield',
          },
        },
      }) as ActionResult;
      expect(addRes.effectStatus).toBe('pass');

      // Start a busy P3 steer that holds the body open
      body.holdOpen = true;
      const busyCall = runtime.call('body__motion', { op: 'steer', args: { controls: { forward: true }, ticks: 50 } }) as Promise<ActionResult>;
      await sleep(20);
      expect(runtime.kernel.lease.busy).toBe(true);

      // Push dangerous low-HP frame while busy -> interruptNow preempts P3 and runs lib.agent.quick_shield in isolated reflexFlow!
      body.holdOpen = false;
      w.port.frames.push({ kind: 'self_tick', tick: 101, dimension: 'minecraft:overworld', self: selfState({ hp: 3 }) });
      const busyRes = await busyCall;
      await runtime.kernel.sessionRules.flush();
      await sleep(120);

      expect(busyRes.controlStatus).toBe('interrupted');
      expect(events).toEqual(['interrupt_started', 'reflex_completed']);
      expect(completedEvent).toMatchObject({
        ruleId: 'agent.low_hp_save',
        description: 'HP dropped critically low',
        flow: 'lib.agent.quick_shield',
        effectStatus: 'pass',
        controlStatus: 'completed',
      });
      // repeat: 'once' auto-removed the rule after firing
      expect(runtime.kernel.sessionRules.has('agent.low_hp_save')).toBe(false);
    } finally {
      body.holdOpen = false;
      body.release();
      w.port.frames.end();
      await runtime.stop();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('supports ifBusy queueAfter on normal completion and clears queue on urgent interrupt', async () => {
    const w = makeWorld({ self: selfState({ hp: 20, food: 20 }) });
    const body = new FakeBodyPort();
    const runtime = new KernelRuntime({ store: w.store, body });
    const ran: string[] = [];
    runtime.configureReflex(async (req) => {
      ran.push(req.flow);
      return { tool: req.flow, effectStatus: 'pass', controlStatus: 'completed', hud: {} as never };
    }, () => true);
    await w.store.bootstrap();
    w.bus.start();
    runtime.start();
    try {
      runtime.sessionRules.add('queued.eat', {
        kind: 'session',
        description: 'eat after current action',
        when: { op: '<=', args: [{ query: { kind: 'self', field: 'food' } }, 10] },
        repeat: 'once',
        onTrigger: 'runFlow',
        ifBusy: 'queueAfter',
        flow: 'lib.agent.eat',
      });

      // Scenario A: normal completion drains queueAfter
      body.holdOpen = true;
      const steerPromise = runtime.l1.steer({ forward: true }, 5);
      await sleep(20);
      w.port.frames.push({ kind: 'self_tick', tick: 101, dimension: 'minecraft:overworld', self: selfState({ hp: 20, food: 8 }) });
      await sleep(30);
      expect(ran).toEqual([]);
      expect(runtime.sessionRules.queuedCount()).toBe(1);

      body.holdOpen = false;
      body.release();
      await steerPromise;
      await sleep(50);
      expect(ran).toEqual(['lib.agent.eat']);
      expect(runtime.sessionRules.queuedCount()).toBe(0);

      // Scenario B: urgent interrupt clears pending queueAfter task
      runtime.sessionRules.add('queued.cleanup', {
        kind: 'session',
        when: { op: '<=', args: [{ query: { kind: 'self', field: 'food' } }, 10] },
        repeat: 'once',
        onTrigger: 'runFlow',
        ifBusy: 'queueAfter',
        flow: 'lib.agent.cleanup',
      });
      runtime.sessionRules.add('urgent.stop', {
        kind: 'session',
        when: { op: '<=', args: [{ query: { kind: 'self', field: 'hp' } }, 4] },
        repeat: 'once',
        onTrigger: 'stop',
        ifBusy: 'interruptNow',
      });
      body.holdOpen = true;
      const steer2 = runtime.l1.steer({ forward: true }, 5);
      await sleep(20);
      w.port.frames.push({ kind: 'self_tick', tick: 102, dimension: 'minecraft:overworld', self: selfState({ hp: 20, food: 8 }) });
      await sleep(30);
      expect(runtime.sessionRules.queuedCount()).toBe(1);
      w.port.frames.push({ kind: 'self_tick', tick: 103, dimension: 'minecraft:overworld', self: selfState({ hp: 3, food: 8 }) });
      const steer2Res = await steer2;
      await sleep(40);
      expect(ran).toEqual(['lib.agent.eat']);
      expect(runtime.sessionRules.queuedCount()).toBe(0);
      const allAlerts = [...(steer2Res.hud?.alerts ?? []), ...runtime.alerts.drain()];
      expect(allAlerts.some((a) => a.reason.startsWith('queued_flows_cleared'))).toBe(true);
    } finally {
      body.holdOpen = false;
      body.release();
      runtime.stop();
      w.port.frames.end();
      w.bus.stop();
      w.store.stop();
    }
  });
});

describe('v3 capabilities: moving target predicted point & continuous aiming', () => {
  it('computes accurate ballistic intercept point and wires predict_aim + hold/track lead mode', async () => {
    const eye: [number, number, number] = [0, 65.62, 0];
    const target: [number, number, number] = [30, 65.9, 0];
    const vel: [number, number, number] = [0, 0, 0.3];
    const pred = predictInterceptPoint(eye, target, vel, 3.0, 0.05);
    // ~10 ticks flight -> z ~ 3.0, y raised by ~0.5*0.05*10^2 = +2.5
    expect(pred[2]).toBeGreaterThan(2.9);
    expect(pred[2]).toBeLessThan(3.4);
    expect(pred[1]).toBeGreaterThan(68.0);

    const w = makeWorld({
      self: selfState({ pos: [0, 64, 0], feetCell: [0, 64, 0] }),
      entities: [
        { id: 77, type: 'minecraft:skeleton', pos: [30, 65, 0], vel: [0, 0, 0.3], yaw: 0, pitch: 0, hostile: true, projectile: false, onGround: true },
      ],
    });
    const body = new FakeBodyPort();
    const recordedHoldOpts: unknown[] = [];
    const recordedTrackOpts: unknown[] = [];
    const origHold = body.hand.hold.bind(body.hand);
    body.hand.hold = async (hand, ticks, opts) => {
      recordedHoldOpts.push(opts?.aim);
      return origHold(hand, ticks, opts);
    };
    const origTrack = body.motion.track.bind(body.motion);
    body.motion.track = async (id, ticks, opts) => {
      recordedTrackOpts.push({ id, aimMode: opts?.aimMode, projectileSpeed: opts?.projectileSpeed, gravity: opts?.gravity });
      return origTrack(id, ticks, opts);
    };

    const dataDir = `/tmp/opencode/v3-aim-${process.pid}`;
    rmSync(dataDir, { recursive: true, force: true });
    const runtime = new ResidentRuntime(w.port, body, {
      username: 'ArcherBot',
      dataDir,
      autoJoin: false,
      freshnessMs: 60000,
    });
    await runtime.start();
    try {
      const exprPred = evalExpr({ query: { kind: 'predict_aim', entityId: 77 } }, { store: runtime.worldStore }) as number[];
      expect(exprPred[2]).toBeGreaterThan(2.9);

      const flowRes = await runtime.call('flow__run', {
        name: 'lib.std.aim_moving_target',
        params: { entityId: 77, holdTicks: 10 },
      }) as ActionResult;
      expect(flowRes.controlStatus).toBe('completed');
      expect(['pass', 'no_op']).toContain(flowRes.effectStatus);
      expect(recordedHoldOpts[0]).toMatchObject({ entityId: 77, aimMode: 'lead', projectileSpeed: 3.0, gravity: 0.05 });

      const trackRes = await runtime.call('body__motion', {
        op: 'track',
        args: { entityId: 77, ticks: 5, aimMode: 'lead', projectileSpeed: 3.0, gravity: 0.05 },
      }) as ActionResult;
      expect(trackRes.effectStatus).toBe('pass');
      expect(recordedTrackOpts[0]).toMatchObject({ id: 77, aimMode: 'lead', projectileSpeed: 3.0, gravity: 0.05 });
    } finally {
      w.port.frames.end();
      await runtime.stop();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
});

describe('v3 capabilities: OpenCode interrupt plugin, parallel reflex, overrideReflex, and watch join', () => {
  it('interrupts active OpenCode session immediately on interrupt_started while reflex runs concurrently, and supports overrideReflex takeover', async () => {
    const w = makeWorld({ self: selfState({ hp: 20 }) });
    const body = new FakeBodyPort();
    const dataDir = `/tmp/opencode/v3-plugin-${process.pid}`;
    const sockPath = `/tmp/opencode/v3-plugin-${process.pid}.sock`;
    rmSync(dataDir, { recursive: true, force: true });
    rmSync(sockPath, { force: true });

    let releaseReflexSteer!: () => void;
    let reflexSteerAborted = false;
    const reflexSteerStarted = new Promise<void>((resolve) => {
      const origSteer = body.motion.steer.bind(body.motion);
      let first = true;
      body.motion.steer = async (controls, ticks, opts) => {
        if (first) {
          first = false;
          resolve();
          await new Promise<void>((done) => {
            releaseReflexSteer = done;
            opts?.signal?.addEventListener('abort', () => {
              reflexSteerAborted = true;
              done();
            }, { once: true });
          });
          return opts?.signal?.aborted
            ? { accepted: false, code: 'cancelled', detail: 'overridden' }
            : { accepted: true, code: 'ok' };
        }
        return origSteer(controls, ticks, opts);
      };
    });

    const runtime = new ResidentRuntime(w.port, body, {
      username: 'PluginBot',
      dataDir,
      autoJoin: false,
      freshnessMs: 60000,
      reflexHardLimit: { maxSteps: 20, maxTicks: 200, maxWallMs: 5000 },
    });
    await runtime.start();
    const server = await startResident({ runtime, sockPath, startRuntime: false });

    const { createMcAgentInterruptPlugin } = await import('../../plugins/opencode/mc-agent-interrupt.js');
    const eventQueue: Array<{ type: string; data?: Record<string, unknown> }> = [];
    let notifyEvent: (() => void) | undefined;
    const pushOcEvent = (ev: { type: string; data?: Record<string, unknown> }) => {
      eventQueue.push(ev);
      notifyEvent?.();
      notifyEvent = undefined;
    };

    const interruptCalls: Array<{ sessionID: string; resume?: boolean }> = [];
    const promptCalls: Array<{ sessionID: string; text: string; delivery?: string; resume?: boolean }> = [];
    let promptReceivedResolve!: () => void;
    const promptReceived = new Promise<void>((r) => { promptReceivedResolve = r; });

    const mockCtx = {
      options: { sockPath, agents: ['mc-agent'], sharedState: { handledEvents: new Set() } },
      event: {
        async *subscribe({ signal }: { signal: AbortSignal }) {
          while (!signal.aborted) {
            if (eventQueue.length === 0) {
              await new Promise<void>((resolve) => {
                const onAbort = () => resolve();
                signal.addEventListener('abort', onAbort, { once: true });
                notifyEvent = () => {
                  signal.removeEventListener('abort', onAbort);
                  resolve();
                };
              });
            }
            while (eventQueue.length > 0 && !signal.aborted) {
              yield eventQueue.shift()!;
            }
          }
        },
      },
      session: {
        async get({ sessionID }: { sessionID: string }) {
          return { id: sessionID, agent: 'mc-agent', parentID: null };
        },
        async interrupt(args: { sessionID: string; resume?: boolean }) {
          interruptCalls.push(args);
          return { interrupted: true };
        },
        async prompt(args: { sessionID: string; text: string; delivery?: string; resume?: boolean }) {
          promptCalls.push(args);
          promptReceivedResolve();
          return { ok: true };
        },
      },
    };

    const plugin = createMcAgentInterruptPlugin();
    const cleanup = await plugin.setup(mockCtx as never);

    try {
      await runtime.call('flow__lib', {
        op: 'define',
        args: {
          program: {
            name: 'lib.agent.long_reflex',
            steps: [{ op: 'call', action: 'body.motion.steer', args: { controls: { object: { back: true } }, ticks: 20 } }],
            budget: { maxSteps: 10, maxTicks: 100, maxWallMs: 4000 },
          },
        },
      });
      await runtime.call('watch', {
        op: 'add',
        args: {
          id: 'agent.plugin_hp_guard',
          spec: {
            kind: 'session',
            description: 'HP dropped below 8',
            when: { op: '<=', args: [{ query: { kind: 'self', field: 'hp' } }, 8] },
            repeat: 'once',
            onTrigger: 'runFlow',
            ifBusy: 'interruptNow',
            flow: 'lib.agent.long_reflex',
          },
        },
      });

      // Simulate active OpenCode thinking turn streaming reasoning deltas
      pushOcEvent({ type: 'session.execution.started', data: { sessionID: 'sess-1', agent: 'mc-agent' } });
      pushOcEvent({ type: 'session.reasoning.delta', data: { sessionID: 'sess-1', delta: 'Planning to mine deep iron vein north' } });
      await sleep(40);

      // Trigger HP drop -> reflex starts running AND plugin aborts + re-prompts concurrently!
      w.port.frames.push({ kind: 'self_tick', tick: 105, dimension: 'minecraft:overworld', self: selfState({ hp: 5 }) });
      await reflexSteerStarted;
      await promptReceived;

      // Critical invariant: plugin re-invoked the LLM WHILE the reflex is STILL active!
      expect(runtime.kernel.reflex.current.active).toBe(true);
      expect(interruptCalls).toEqual([{ sessionID: 'sess-1', resume: false }]);
      expect(promptCalls.length).toBe(1);
      expect(promptCalls[0]!.delivery).toBe('steer');
      expect(promptCalls[0]!.resume).toBe(true);
      expect(promptCalls[0]!.text).toContain('rule=agent.plugin_hp_guard');
      expect(promptCalls[0]!.text).toContain('lib.agent.long_reflex');
      expect(promptCalls[0]!.text).toContain('Planning to mine deep iron vein north');
      expect(promptCalls[0]!.text).toContain('overrideReflex');

      // Without overrideReflex: true, body tool is blocked while reflex is running
      const blocked = await runtime.call('body__hand', { op: 'select', args: { slot: 1 } }) as ActionResult;
      expect(blocked.controlStatus).toBe('blocked');
      expect(blocked.reasonDetail).toContain('overrideReflex:true');

      // With overrideReflex: true, reflex is forcibly cancelled and new action executes immediately!
      const tookOver = await runtime.call('body__hand', { op: 'select', args: { slot: 1 }, overrideReflex: true }) as ActionResult & { reflexOverridden?: boolean };
      expect(reflexSteerAborted).toBe(true);
      expect(runtime.kernel.reflex.current.active).toBe(false);
      expect(tookOver.reflexOverridden).toBe(true);
      expect(tookOver.controlStatus).toBe('completed');

      // Calling with overrideReflex: true when NO reflex is active executes directly without error
      const directAfter = await runtime.call('body__hand', { op: 'select', args: { slot: 2 }, overrideReflex: true }) as ActionResult & { reflexOverridden?: boolean };
      expect(directAfter.reflexOverridden).toBeUndefined();
      expect(directAfter.controlStatus).toBe('completed');
    } finally {
      releaseReflexSteer?.();
      cleanup();
      w.port.frames.end();
      await server.close();
      rmSync(dataDir, { recursive: true, force: true });
      rmSync(sockPath, { force: true });
    }
  });

  it('supports watch(op="await") join on async flow jobs (running, timeout without cancel, and already-done)', async () => {
    const w = makeWorld({ self: selfState({ hp: 20 }) });
    const body = new FakeBodyPort();
    const dataDir = `/tmp/opencode/v3-join-${process.pid}`;
    rmSync(dataDir, { recursive: true, force: true });

    let releaseSteer!: () => void;
    const steerStarted = new Promise<void>((resolve) => {
      body.motion.steer = async (_controls, _ticks, opts) => {
        resolve();
        await new Promise<void>((done) => {
          releaseSteer = done;
          opts?.signal?.addEventListener('abort', () => done(), { once: true });
        });
        return opts?.signal?.aborted
          ? { accepted: false, code: 'cancelled', detail: 'aborted' }
          : { accepted: true, code: 'ok' };
      };
    });

    const runtime = new ResidentRuntime(w.port, body, {
      username: 'JoinBot',
      dataDir,
      autoJoin: false,
      freshnessMs: 60000,
    });
    await runtime.start();
    try {
      const started = await runtime.call('flow__run', {
        async: true,
        program: {
          name: 'lib.agent.joinable_walk',
          steps: [{ op: 'call', action: 'body.motion.steer', args: { controls: { forward: true }, ticks: 10 } }],
        },
      }) as ActionResult<{ jobId: string }>;
      expect(started.effectStatus).toBe('pass');
      const jobId = started.data!.jobId;
      await steerStarted;

      // 1. Short timeout returns joined:false without cancelling the running background flow
      const timedOut = await runtime.call('watch', {
        op: 'await',
        args: { jobId, maxTicks: 2 },
      }) as ActionResult<{ joined: boolean; job: { jobId: string; status: string } }>;
      expect(timedOut.effectStatus).toBe('fail');
      expect(timedOut.reason).toBe('budget_exceeded');
      expect(timedOut.data?.joined).toBe(false);
      expect(timedOut.data?.job.status).toBe('running');

      // 2. Join with sufficient budget resolves as soon as background job finishes
      const joinPromise = runtime.call('watch', {
        op: 'await',
        args: { jobId, maxTicks: 200 },
      }) as Promise<ActionResult<{ joined: boolean; alreadyDone: boolean; job: { jobId: string; status: string; effectStatus?: string } }>>;
      await sleep(30);
      releaseSteer();
      w.port.frames.push({ kind: 'self_tick', tick: 108, dimension: 'minecraft:overworld', self: selfState({ hp: 20, pos: [0.5, 64, 1.5], feetCell: [0, 64, 1] }) });
      const joined = await joinPromise;
      expect(joined.effectStatus).toBe('pass');
      expect(joined.controlStatus).toBe('completed');
      expect(joined.data?.joined).toBe(true);
      expect(joined.data?.alreadyDone).toBe(false);
      expect(joined.data?.job.status).toBe('done');

      // 3. Re-joining an already-done job via ids:["flow:<jobId>"] returns immediately
      const reJoined = await runtime.call('watch', {
        op: 'await',
        args: { ids: [`flow:${jobId}`] },
      }) as ActionResult<{ joined: boolean; alreadyDone: boolean; job: { jobId: string; status: string } }>;
      expect(reJoined.effectStatus).toBe('pass');
      expect(reJoined.data?.joined).toBe(true);
      expect(reJoined.data?.alreadyDone).toBe(true);
      expect(reJoined.data?.job.jobId).toBe(jobId);

      // 4. Unknown jobId fails cleanly
      const unknown = await runtime.call('watch', {
        op: 'await',
        args: { jobId: 'job-999' },
      }) as ActionResult;
      expect(unknown.controlStatus).toBe('blocked');
      expect(unknown.reasonDetail).toContain('unknown background flow job');
    } finally {
      releaseSteer?.();
      w.port.frames.end();
      await runtime.stop();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
});

describe('v3 capabilities: overviewMap, travelTo, and 3D blueprint compiler', () => {
  it('projects overviewMap PNG, keeps underground non-xray boundary, and blocks travelTo on ocean without auto-bridging', async () => {
    const overview: OverviewMapFact = {
      serverTick: 100,
      dimension: 'minecraft:overworld',
      cellSize: 4,
      skyVisible: true,
      cells: [
        { cx: 0, cz: 0, surfaceY: 63, biome: 'minecraft:plains', terrain: 'land' },
        { cx: 15, cz: 0, surfaceY: 63, biome: 'minecraft:plains', terrain: 'land' },
        { cx: 20, cz: 0, surfaceY: 62, biome: 'minecraft:ocean', terrain: 'water' },
      ],
    };
    const w = makeWorld({ self: selfState({ pos: [0.5, 64, 0.5], feetCell: [0, 64, 0], skyLight: 15 }), overviewMap: overview });
    const body = new FakeBodyPort();
    const dataDir = `/tmp/opencode/v3-map-${process.pid}`;
    rmSync(dataDir, { recursive: true, force: true });
    const runtime = new ResidentRuntime(w.port, body, {
      username: 'MapBot',
      dataDir,
      autoJoin: false,
      freshnessMs: 60000,
    });
    await runtime.start();
    try {
      const res = await runtime.call('obs__look', { detail: 'overviewMap', radius: 96, renderImage: true }) as {
        effectStatus: string;
        data: { text: string; imagePath?: string; overviewMap: OverviewMapFact };
      };
      expect(res.effectStatus).toBe('pass');
      expect(res.data.text).toContain('look overviewMap');
      expect(res.data.imagePath).toBeTruthy();
      expect(existsSync(res.data.imagePath!)).toBe(true);
      rmSync(res.data.imagePath!, { force: true });

      const picked = pickNextTravelWaypoint([0.5, 64, 0.5], [250, 64, 0], overview);
      expect(picked.waypoint).toEqual([62, 64, 2]);

      const oceanOnly: OverviewMapFact = {
        ...overview,
        cells: [{ cx: 15, cz: 0, surfaceY: 62, biome: 'minecraft:ocean', terrain: 'water' }],
      };
      const blocked = pickNextTravelWaypoint([0.5, 64, 0.5], [250, 64, 0], oceanOnly);
      expect(blocked.waypoint).toBeUndefined();
      expect(blocked.blockedReason).toContain('water');
    } finally {
      w.port.frames.end();
      await runtime.stop();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('compiles palette+layers, .obj, and .schem into standard grids and renders multi-view PNG', () => {
    const layered = compileLayerBlueprint({
      palette: {
        '#': 'cobblestone',
        S: 'oak_stairs[facing=north,half=bottom]',
      },
      layers: [
        { rows: ['###', '# #', '###'] },
        { rows: ['S S', '   ', '###'] },
      ],
    });
    expect(layered.dims).toEqual([3, 2, 3]);
    expect(layered.grid[0]?.[0]?.[0]).toEqual({ id: 'minecraft:cobblestone' });
    expect(layered.grid[1]?.[0]?.[0]).toEqual({ id: 'minecraft:oak_stairs', props: { facing: 'north', half: 'bottom' } });

    const obj = compileObjBlueprint([
      'usemtl mat_oak_planks',
      'v 0 0 0',
      'v 1 0 0',
      'v 1 1 0',
      'v 0 1 0',
      'v 0 0 1',
      'v 1 0 1',
      'v 1 1 1',
      'v 0 1 1',
      'f 1 2 3 4',
      'usemtl window_glass',
      'f 5 6 7 8',
    ].join('\n'), {
      targetHeight: 4,
      material: 'minecraft:stone_bricks',
      mtlText: 'newmtl window_glass\nKd 0.7 0.9 1.0\nd 0.4\n',
    });
    expect(obj.dims[1]).toBe(4);
    expect(obj.blockCount).toBeGreaterThan(8);
    expect(obj.materials['minecraft:oak_planks']).toBeGreaterThan(0);
    expect(obj.materials['minecraft:glass']).toBeGreaterThan(0);

    // Build minimal gzipped Sponge .schem NBT (2x1x2: stone, air, oak_planks, stone)
    const strBytes = (s: string) => {
      const b = Buffer.from(s, 'utf8');
      const len = Buffer.alloc(2);
      len.writeUInt16BE(b.length, 0);
      return Buffer.concat([len, b]);
    };
    const tag = (t: number, name: string, payload: Buffer) => Buffer.concat([Buffer.from([t]), strBytes(name), payload]);
    const i16 = (n: number) => { const b = Buffer.alloc(2); b.writeInt16BE(n, 0); return b; };
    const i32 = (n: number) => { const b = Buffer.alloc(4); b.writeInt32BE(n, 0); return b; };
    const paletteCompound = Buffer.concat([
      tag(3, 'minecraft:stone', i32(0)),
      tag(3, 'minecraft:air', i32(1)),
      tag(3, 'minecraft:oak_planks', i32(2)),
      Buffer.from([0]),
    ]);
    const blockData = Buffer.from([0, 1, 2, 0]);
    const dataPrefix = Buffer.concat([i32(blockData.length), blockData]);
    const nbt = Buffer.concat([
      Buffer.from([10]),
      strBytes('Schematic'),
      tag(2, 'Width', i16(2)),
      tag(2, 'Height', i16(1)),
      tag(2, 'Length', i16(2)),
      tag(10, 'Palette', paletteCompound),
      tag(7, 'BlockData', dataPrefix),
      Buffer.from([0]),
    ]);
    const schem = compileSchemBlueprint(gzipSync(nbt));
    expect(schem.dims).toEqual([2, 1, 2]);
    expect(schem.blockCount).toBe(3);
    expect(schem.grid[0]?.[1]?.[0]).toEqual({ id: 'minecraft:oak_planks' });

    const pngOut = `/tmp/opencode/blueprint-preview-${process.pid}.png`;
    rmSync(pngOut, { force: true });
    renderBlueprintViewsPng(layered.grid, pngOut);
    expect(existsSync(pngOut)).toBe(true);
    expect(readFileSync(pngOut).subarray(0, 4)).toEqual(Buffer.from([137, 80, 78, 71]));
    rmSync(pngOut, { force: true });

    const validator = new StaticValidator(new Set([
      'act.inv.equip', 'act.nav.goto', 'body.motion.aim', 'body.motion.stream', 'body.motion.steer',
      'body.hand.use_block', 'body.hand.hold', 'watch.await',
    ]));
    for (const flow of [
      STDLIB_FLOWS['lib.std.stackUp'],
      STDLIB_FLOWS['lib.std.bridgeForward'],
      STDLIB_FLOWS['lib.std.track_ender_eye'],
      STDLIB_FLOWS['lib.std.aim_moving_target'],
      STDLIB_FLOWS['lib.std.travelTo'],
    ]) {
      expect(() => validator.validate(flow)).not.toThrow();
    }
  });

  it('supports async flow__run while non-body tools run concurrently and delivers completion alert', async () => {
    const w = makeWorld({ self: selfState({ hp: 20 }) });
    const body = new FakeBodyPort();
    const dataDir = `/tmp/opencode/v3-async-${process.pid}`;
    rmSync(dataDir, { recursive: true, force: true });

    let releaseSteer!: () => void;
    const steerStarted = new Promise<void>((resolve) => {
      body.motion.steer = async (_controls, _ticks, opts) => {
        resolve();
        await new Promise<void>((done) => {
          releaseSteer = done;
          opts?.signal?.addEventListener('abort', () => done(), { once: true });
        });
        return opts?.signal?.aborted
          ? { accepted: false, code: 'cancelled', detail: 'aborted' }
          : { accepted: true, code: 'ok' };
      };
    });

    const runtime = new ResidentRuntime(w.port, body, {
      username: 'AsyncBot',
      dataDir,
      autoJoin: false,
      freshnessMs: 60000,
    });
    await runtime.start();
    try {
      const started = await runtime.call('flow__run', {
        async: true,
        program: {
          name: 'lib.agent.long_walk',
          steps: [{ op: 'call', action: 'body.motion.steer', args: { controls: { forward: true }, ticks: 20 } }],
        },
      }) as ActionResult<{ async: boolean; jobId: string; status: string }>;
      expect(started.effectStatus).toBe('pass');
      expect(started.data?.async).toBe(true);
      expect(started.data?.status).toBe('running');
      expect(started.hud.activeFlow?.jobId).toBe(started.data?.jobId);

      await steerStarted;

      // Non-body tools stay fully usable while body lock is held by async flow
      const lookWhileRunning = await runtime.call('obs__look', { detail: 'brief' }) as ActionResult;
      expect(lookWhileRunning.effectStatus).toBe('pass');
      expect(lookWhileRunning.hud.activeFlow?.jobId).toBe(started.data?.jobId);

      const memoryWhileRunning = await runtime.call('memory', {
        op: 'put',
        args: { id: 'async-note', title: 'Async planning note', note: 'planning next step', capture: 'none' },
      }) as ActionResult;
      expect(memoryWhileRunning.effectStatus).toBe('pass');
      const knowledgeWhileRunning = await runtime.call('knowledge', { op: 'list' }) as ActionResult;
      expect(knowledgeWhileRunning.effectStatus).toBe('pass');

      // Second body-locking flow is rejected cleanly while busy
      const secondFlow = await runtime.call('flow__run', {
        async: true,
        program: { steps: [{ op: 'call', action: 'body.motion.steer', args: { controls: { back: true }, ticks: 2 } }] },
      }) as ActionResult;
      expect(secondFlow.controlStatus).toBe('blocked');
      expect(secondFlow.reasonDetail).toContain('body busy');

      // Finish the background flow and wait for L1 settleMs (80ms) to confirm completion
      releaseSteer();
      w.port.frames.push({ kind: 'self_tick', tick: 105, dimension: 'minecraft:overworld', self: selfState({ hp: 20, pos: [0.5, 64, 1.5], feetCell: [0, 64, 1] }) });
      await sleep(220);

      const listRes = await runtime.call('flow__lib', { op: 'list' }) as ActionResult<{ jobs?: Array<{ jobId: string; status: string }> }>;
      expect(listRes.hud.activeFlow).toBeUndefined();
      expect(listRes.hud.alerts.some((a) => a.watchId === `flow:${started.data?.jobId}`)).toBe(true);
      expect(listRes.data?.jobs?.find((j) => j.jobId === started.data?.jobId)?.status).toBe('done');
    } finally {
      w.port.frames.end();
      await runtime.stop();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('exposes obs__query(op="blueprint") with Layer DSL, BOM diff, world capture, MCP _images, and symmetric .obj', async () => {
    const w = makeWorld({
      self: selfState({ pos: [0.5, 64, 0.5], feetCell: [0, 64, 0], skyLight: 15 }),
      blocks: [
        { pos: [2, 64, 2], spec: { id: 'minecraft:stone_bricks' }, solid: true, exposed: true },
        { pos: [3, 64, 2], spec: { id: 'minecraft:stone_bricks' }, solid: true, exposed: true },
        { pos: [2, 65, 2], spec: { id: 'minecraft:oak_planks' }, solid: true, exposed: true },
        { pos: [3, 65, 2], spec: { id: 'minecraft:glass' }, solid: true, exposed: true },
      ],
      overviewMap: {
        serverTick: 100,
        dimension: 'minecraft:overworld',
        cellSize: 4,
        skyVisible: true,
        cells: [
          { cx: 0, cz: 0, surfaceY: 63, biome: 'minecraft:plains', terrain: 'land' },
          { cx: 1, cz: 0, surfaceY: 64, biome: 'minecraft:forest', terrain: 'forest' },
        ],
      },
    });
    const dataDir = `/tmp/opencode/v3-bp-${process.pid}`;
    const savedBp = `/tmp/opencode/v3-captured-bp-${process.pid}.json`;
    rmSync(dataDir, { recursive: true, force: true });
    rmSync(savedBp, { force: true });

    const runtime = new ResidentRuntime(w.port, new FakeBodyPort(), {
      username: 'BpBot',
      dataDir,
      autoJoin: false,
      freshnessMs: 60000,
    });
    await runtime.start();
    try {
      // 1. overviewMap renderImage attaches real base64 PNG in _images
      const ov = await runtime.call('obs__look', { detail: 'overviewMap', radius: 32, renderImage: true }) as ActionResult<{ imagePath?: string }> & { _images?: string[] };
      expect(ov.effectStatus).toBe('pass');
      expect(Array.isArray(ov._images) && ov._images.length === 1).toBe(true);
      expect(Buffer.from(ov._images![0]!, 'base64').subarray(0, 4)).toEqual(Buffer.from([137, 80, 78, 71]));
      if (ov.data?.imagePath) rmSync(ov.data.imagePath, { force: true });

      // 2. obs__query(op="blueprint") compiles compact string[][] Layer DSL + BOM diff + PNG _images
      const bp = await runtime.call('obs__query', {
        op: 'blueprint',
        args: {
          name: 'test_arch',
          palette: { C: 'cobblestone', P: 'oak_planks' },
          layers: [
            ['CCC', 'C.C'],
            ['PPP', 'P.P'],
          ],
          renderImage: true,
        },
      }) as ActionResult<{ dims: number[]; blockCount: number; missingInInventory: Record<string, number>; readyToBuild: boolean; imagePath?: string }> & { _images?: string[] };
      expect(bp.effectStatus).toBe('pass');
      expect(bp.data?.dims).toEqual([3, 2, 2]);
      expect(bp.data?.blockCount).toBe(10);
      expect(bp.data?.missingInInventory['minecraft:cobblestone']).toBeUndefined(); // inventory has 64 cobble
      expect(bp.data?.missingInInventory['minecraft:oak_planks']).toBe(5);
      expect(bp.data?.readyToBuild).toBe(false);
      expect(Array.isArray(bp._images) && bp._images.length === 1).toBe(true);
      if (bp.data?.imagePath) rmSync(bp.data.imagePath, { force: true });

      // 3. Capture observed world structure (non-xray) into reusable compact Layer DSL JSON
      const cap = await runtime.call('obs__query', {
        op: 'blueprint',
        args: {
          name: 'captured_wall',
          capture: { from: [2, 64, 2], to: [3, 65, 3] },
          saveTo: savedBp,
        },
      }) as ActionResult<{ blockCount: number; unknownCount: number; palette?: Record<string, string>; layers?: string[][]; savedTo?: string }>;
      expect(cap.effectStatus).toBe('pass');
      expect(cap.data?.blockCount).toBe(4);
      expect(cap.data?.unknownCount).toBe(4); // z=3 cells were unobserved -> counted as unknown, never x-rayed
      expect(cap.data?.palette && cap.data?.layers).toBeTruthy();
      expect(existsSync(savedBp)).toBe(true);

      // 4. Symmetric .obj stays mirror-symmetric after voxelization
      const symObj = compileObjBlueprint([
        'v -0.6 0 -0.6', 'v 6.6 0 -0.6', 'v 6.6 0 6.6', 'v -0.6 0 6.6',
        'v 0 0 0', 'v 6 0 0', 'v 6 4 0', 'v 0 4 0',
        'v 0 0 6', 'v 6 0 6', 'v 6 4 6', 'v 0 4 6',
        'f 1 2 3 4',
        'f 5 6 7 8',
        'f 9 10 11 12',
      ].join('\n'), { targetHeight: 5 });
      const sx = symObj.dims[0];
      const sz = symObj.dims[2];
      for (let y = 0; y < symObj.dims[1]; y += 1) {
        for (let z = 0; z < sz; z += 1) {
          for (let x = 0; x < sx; x += 1) {
            expect(Boolean(symObj.grid[y]![z]![x])).toBe(Boolean(symObj.grid[y]![z]![sx - 1 - x]));
            expect(Boolean(symObj.grid[y]![z]![x])).toBe(Boolean(symObj.grid[y]![sz - 1 - z]![x]));
          }
        }
      }
    } finally {
      w.port.frames.end();
      await runtime.stop();
      rmSync(dataDir, { recursive: true, force: true });
      rmSync(savedBp, { force: true });
    }
  });
});
