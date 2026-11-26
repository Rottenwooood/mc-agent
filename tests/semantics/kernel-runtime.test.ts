import { describe, expect, it } from 'vitest';
import type { EntityFact, GuardSpec } from '@mc-agent/schema';
import {
  AlertMailbox,
  BodyLease,
  GuardEngine,
  IdleReflex,
  KernelRuntime,
  L1Kernel,
  ProgressWatchdog,
  WatcherManager,
} from '@mc-agent/kernel';
import { ObservationProjector, StateDiffEngine } from '@mc-agent/world/v2';
import { FakeBodyPort } from '../helpers/fakeBody.js';
import { kernelWorld } from '../helpers/fakeWorld.js';
import { selfState } from '../helpers/fakePort.js';

const sleep = (ms = 30) => new Promise((r) => setTimeout(r, ms));

async function boot(opts: { freshnessMs?: number } = {}) {
  const world = kernelWorld(opts);
  await world.store.bootstrap();
  world.bus.start();
  const body = new FakeBodyPort();
  const lease = new BodyLease(body);
  return { ...world, body, lease };
}

async function holdP3(lease: BodyLease): Promise<{ aborted: () => boolean; done: Promise<void> }> {
  let aborted = false;
  const done = lease.acquire(3, 'held', async (signal) => {
    await new Promise<void>((resolve) => signal.addEventListener('abort', () => {
      aborted = true;
      resolve();
    }, { once: true }));
  });
  await sleep(5);
  return { aborted: () => aborted, done };
}

describe('GuardEngine', () => {
  it('preempts the body through BodyLease when the base safety floor breaks', async () => {
    const { port, bus, store, body, lease } = await boot();
    const guards = new GuardEngine(store, lease);
    guards.start();
    const held = await holdP3(lease);
    port.frames.push({ kind: 'self_tick', tick: 101, dimension: 'minecraft:overworld', self: selfState({ hp: 2 }) });
    await sleep(50);
    expect(held.aborted()).toBe(true);
    expect(body.stopCalls).toBe(1);
    const next = await holdP3(lease);
    port.frames.push({ kind: 'self_tick', tick: 102, dimension: 'minecraft:overworld', self: selfState({ hp: 2 }) });
    await sleep(50);
    expect(next.aborted()).toBe(true);
    guards.stop();
    bus.stop();
    store.stop();
  });

  it('allows only the bounded cursor-return primitive under a persistent false guard', async () => {
    const { port, bus, store, body } = await boot();
    const runtime = new KernelRuntime({ store, body });
    runtime.start();
    const remove = runtime.guards.pushScope({
      id: 'persistent-false',
      guards: [{ id: 'hp>99', when: { op: '>', args: [{ query: { kind: 'self', field: 'hp' } }, 99] } }],
    });
    expect(runtime.guards.safetyCheck().safe).toBe(false);
    port.frames.push({
      kind: 'window_changed',
      seq: 1,
      tick: 101,
      window: {
        windowId: 0,
        type: 'minecraft:inventory',
        carried: { item: 'minecraft:stone', count: 4 },
        slots: [{ menuSlot: 9, section: 'main', invIndex: 9, stack: null }],
      },
    });
    await sleep(15);
    const timer = setInterval(() => {
      port.frames.push({
        kind: 'window_changed', seq: 2, tick: 102,
        window: {
          windowId: 0,
          type: 'minecraft:inventory',
          carried: null,
          slots: [{ menuSlot: 9, section: 'main', invIndex: 9, stack: { item: 'minecraft:stone', count: 4 } }],
        },
      });
    }, 5);
    const result = await runtime.l1.returnCursor(9);
    clearInterval(timer);
    expect(result.effectStatus).toBe('pass');
    expect(body.calls).toContain('click');
    expect(store.window?.value.carried).toBeNull();
    remove();
    runtime.stop();
    bus.stop();
    store.stop();
  });

  it('trips a scope guard on false and after three unknown ticks', async () => {
    const falseGuard: GuardSpec = { id: 'hp>10', when: { op: '>', args: [{ query: { kind: 'self', field: 'hp' } }, 10] } };
    const unknownGuard: GuardSpec = { id: 'crosshair', when: { query: { kind: 'crosshair' } } };

    const world = await boot();
    const guards = new GuardEngine(world.store, world.lease, { minHp: 1, minAirPct: 0, forbidLava: false, unknownTicks: 3 });
    guards.start();
    const remove = guards.pushScope({ id: 'flow', guards: [falseGuard, unknownGuard] });
    const held = await holdP3(world.lease);
    world.port.frames.push({ kind: 'self_tick', tick: 101, dimension: 'minecraft:overworld', self: selfState({ hp: 5 }) });
    await sleep(60);
    expect(held.aborted()).toBe(true);
    expect(world.body.stopCalls).toBe(1);
    remove();
    guards.stop();
    world.bus.stop();
    world.store.stop();
  });
});

  it('evaluates scope guards with the owning flow lexical variables', async () => {
    const { store, lease } = await boot();
    const guards = new GuardEngine(store, lease);
    const remove = guards.pushScope({
      id: 'flow:vars',
      vars: new Map([['need', 10]]),
      guards: [{ id: 'enough', when: { op: '>=', args: [{ var: 'need' }, 10] } }],
    });
    expect(guards.safetyCheck().safe).toBe(true);
    remove();
    const removeBad = guards.pushScope({
      id: 'flow:vars-bad',
      vars: new Map([['need', 5]]),
      guards: [{ id: 'enough', when: { op: '>=', args: [{ var: 'need' }, 10] } }],
    });
    expect(guards.safetyCheck().safe).toBe(false);
    removeBad();
    store.stop();
  });

describe('WatcherManager', () => {
  it('fires predicate and timer watches once, and writes notify alerts', async () => {
    const { port, bus, store, lease } = await boot();
    const alerts = new AlertMailbox();
    const watchers = new WatcherManager(store, lease, alerts);
    watchers.start();
    watchers.add('lowhp', { kind: 'predicate', predicate: { op: '<', args: [{ query: { kind: 'self', field: 'hp' } }, 20] } });
    watchers.add('timer', { kind: 'timer', afterTicks: 3 });
    port.frames.push({ kind: 'self_tick', tick: 101, dimension: 'minecraft:overworld', self: selfState({ hp: 19 }) });
    await sleep(40);
    expect(alerts.drain().map((a) => a.watchId)).toContain('lowhp');
    expect(watchers.list().map((w) => w.id)).not.toContain('lowhp');

    port.frames.push({ kind: 'self_tick', tick: 102, dimension: 'minecraft:overworld', self: selfState() });
    await sleep(30);
    expect(alerts.size).toBe(0);
    port.frames.push({ kind: 'self_tick', tick: 103, dimension: 'minecraft:overworld', self: selfState() });
    await sleep(30);
    expect(alerts.drain().map((a) => a.watchId)).toContain('timer');
    watchers.stop();
    bus.stop();
    store.stop();
  });

  it('arms a composite watch at its current level so an already-dark furnace does not fire immediately', async () => {
    const { port, bus, store, lease } = await boot();
    const alerts = new AlertMailbox();
    const watchers = new WatcherManager(store, lease, alerts);
    watchers.start();
    // Predicate is already true at registration (the "initially dark" furnace case);
    // the timer is not yet due. The one-shot must wait for a real transition, not fire now.
    watchers.add('composite', {
      kind: 'any_of',
      branches: [
        { kind: 'timer', afterTicks: 5 },
        { kind: 'predicate', predicate: { op: '==', args: [{ query: { kind: 'self', field: 'hp' } }, 20] } },
      ],
    });
    await sleep(15);
    expect(alerts.drain()).toHaveLength(0);
    port.frames.push({ kind: 'self_tick', tick: 101, dimension: 'minecraft:overworld', self: selfState({ hp: 19 }) });
    await sleep(15);
    expect(alerts.drain()).toHaveLength(0);
    port.frames.push({ kind: 'self_tick', tick: 102, dimension: 'minecraft:overworld', self: selfState({ hp: 20 }) });
    await sleep(15);
    expect(alerts.drain().map((a) => a.watchId)).toContain('composite');

    // A timer branch must still expire while the predicate is already true and stays true.
    watchers.add('timer-composite', {
      kind: 'any_of',
      branches: [
        { kind: 'timer', afterTicks: 2 },
        { kind: 'predicate', predicate: { op: '==', args: [{ query: { kind: 'self', field: 'hp' } }, 20] } },
      ],
    });
    expect(alerts.drain()).toHaveLength(0);
    port.frames.push({ kind: 'self_tick', tick: 103, dimension: 'minecraft:overworld', self: selfState({ hp: 20 }) });
    port.frames.push({ kind: 'self_tick', tick: 104, dimension: 'minecraft:overworld', self: selfState({ hp: 20 }) });
    await sleep(20);
    expect(alerts.drain().map((a) => a.watchId)).toContain('timer-composite');
    watchers.stop();
    bus.stop();
    store.stop();
  });

  it('uses P2 preemption for preempt watches and never fires unknown predicates', async () => {
    const { port, bus, store, body, lease } = await boot();
    const alerts = new AlertMailbox();
    const watchers = new WatcherManager(store, lease, alerts);
    watchers.start();
    watchers.add('unknown', { kind: 'predicate', predicate: { query: { kind: 'crosshair' } } });
    for (let i = 0; i < 5; i += 1) {
      port.frames.push({ kind: 'self_tick', tick: 101 + i, dimension: 'minecraft:overworld', self: selfState() });
    }
    await sleep(50);
    expect(alerts.size).toBe(0);

    watchers.add('preempt', { kind: 'predicate', predicate: { op: '==', args: [{ query: { kind: 'self', field: 'food' } }, 19] } }, 'preempt');
    const held = await holdP3(lease);
    port.frames.push({ kind: 'self_tick', tick: 110, dimension: 'minecraft:overworld', self: selfState({ food: 19 }) });
    await sleep(50);
    expect(held.aborted()).toBe(true);
    expect(body.stopCalls).toBe(1);
    expect(alerts.drain().some((a) => a.watchId === 'preempt' && a.policy === 'preempt')).toBe(true);
    watchers.stop();
    bus.stop();
    store.stop();
  });
});

describe('ProgressWatchdog', () => {
  it('stalls and budget-stops only the attached lease', async () => {
    const { port, bus, store, body, lease } = await boot();
    let controller!: AbortController;
    let detach = (): void => {};
    let aborted = false;
    const running = lease.acquire(3, 'walk', async (signal, c) => {
      controller = c;
      signal.addEventListener('abort', () => { aborted = true; }, { once: true });
      detach = new ProgressWatchdog(store, { stallTicks: 3, maxTicks: 1000, mode: 'motion', expire: (reason, detail) => { void lease.preempt(3, reason, detail); } }).attach(c);
      await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }));
    });
    await sleep(5);
    for (let i = 0; i < 5; i += 1) {
      port.frames.push({ kind: 'self_tick', tick: 101 + i, dimension: 'minecraft:overworld', self: selfState() });
    }
    await sleep(60);
    expect(aborted).toBe(true);
    expect(controller.signal.aborted).toBe(true);
    expect(body.stopCalls).toBe(1);
    detach();
    await running;
    bus.stop();
    store.stop();
  });
});

describe('IdleReflex', () => {
  const creeper: EntityFact = {
    id: 9,
    type: 'minecraft:creeper',
    pos: [2, 64, 0],
    vel: [0, 0, 0],
    yaw: 0,
    pitch: 0,
    hostile: true,
    projectile: false,
    onGround: true,
  };

  it('projects the away direction through the player yaw', async () => {
    const { port, bus, store, body, lease } = await boot();
    const reflex = new IdleReflex(store, lease, body, new AlertMailbox());
    reflex.start();
    port.frames.push({ kind: 'self_tick', tick: 99, dimension: 'minecraft:overworld', self: selfState({ yaw: 90 }) });
    await sleep(20);
    port.frames.push({ kind: 'entity_delta', seq: 1, tick: 101, dimension: 'minecraft:overworld', spawned: [creeper], updated: [], removed: [] });
    await sleep(50);
    expect(body.steerControls.at(-1)).toMatchObject({ forward: true });
    reflex.stop();
    bus.stop();
    store.stop();
  });

  it('maps lateral escape to the local left/right keys', async () => {
    const { port, bus, store, body, lease } = await boot();
    const reflex = new IdleReflex(store, lease, body, new AlertMailbox());
    reflex.start();
    // Threat due west of a player facing +Z: escaping +X is the local left key.
    port.frames.push({ kind: 'self_tick', tick: 99, dimension: 'minecraft:overworld', self: selfState({ yaw: 0 }) });
    await sleep(20);
    port.frames.push({ kind: 'entity_delta', seq: 1, tick: 101, dimension: 'minecraft:overworld', spawned: [{ ...creeper, id: 9, pos: [-2, 64, 0.5] }], updated: [], removed: [] });
    await sleep(50);
    expect(body.steerControls.at(-1)).toMatchObject({ left: true });
    expect(body.steerControls.at(-1)?.right).toBeUndefined();
    reflex.stop();
    bus.stop();
    store.stop();
  });

  it('only triggers while idle and records alert plus reflex epoch', async () => {
    const { port, bus, store, body, lease } = await boot();
    const alerts = new AlertMailbox();
    const reflex = new IdleReflex(store, lease, body, alerts);
    reflex.start();
    port.frames.push({ kind: 'entity_delta', seq: 1, tick: 101, dimension: 'minecraft:overworld', spawned: [creeper], updated: [], removed: [] });
    await sleep(50);
    expect(reflex.current.epoch).toBe(1);
    expect(body.calls).toContain('steer');
    expect(alerts.drain().some((a) => a.watchId === '_idle_reflex')).toBe(true);

    const held = await holdP3(lease);
    port.frames.push({ kind: 'entity_delta', seq: 2, tick: 130, dimension: 'minecraft:overworld', spawned: [creeper], updated: [], removed: [] });
    await sleep(30);
    expect(reflex.current.epoch).toBe(1);
    expect(held.aborted()).toBe(false);
    reflex.stop();
    bus.stop();
    store.stop();
  });
});

describe('L1Kernel', () => {
  function l1(world: Awaited<ReturnType<typeof boot>>, selfName = 'Bot') {
    const alerts = new AlertMailbox();
    const guards = new GuardEngine(world.store, world.lease);
    const reflex = new IdleReflex(world.store, world.lease, world.body, alerts);
    const watchers = new WatcherManager(world.store, world.lease, alerts);
    return new L1Kernel({
      store: world.store,
      body: world.body,
      lease: world.lease,
      guards,
      reflex,
      watchers,
      alerts,
      projector: new ObservationProjector(world.store),
      diff: new StateDiffEngine(world.store),
    }, { selfName });
  }

  it('resolves the projected object handle through obs.inspect and action targets', async () => {
    const world = kernelWorld();
    world.cells.push({ pos: [2, 64, 0], spec: { id: 'minecraft:oak_log' }, solid: true, exposed: true });
    await world.store.bootstrap();
    world.bus.start();
    const body = new FakeBodyPort();
    const lease = new BodyLease(body);
    const kernel = l1({ ...world, body, lease });
    const look = await kernel.look({ detail: 'standard' });
    const text = String((look.data as { text?: string } | undefined)?.text ?? '');
    const handle = text.split('\n').find((line) => line.startsWith('- obj:log:'))!.slice(2).split(' ')[0]!;
    const inspected = kernel.inspect({ kind: 'object', handle });
    expect(inspected.effectStatus).toBe('pass');
    expect((inspected.data as { pos?: number[] }).pos).toEqual([2, 64, 0]);
    expect((inspected.data as { block?: { id?: string } }).block?.id).toBe('minecraft:oak_log');
    world.bus.stop();
    world.store.stop();
  });

  it('returns HUD/delta consistently and refuses wall mining at the raycast precheck', async () => {
    const world = await boot();
    const kernel = l1(world);
    const look = await kernel.look({ detail: 'brief' });
    expect(look.tool).toBe('obs.look');
    expect(look.controlStatus).toBe('completed');
    expect(look.hud).toBeDefined();

    world.port.raycastResult = {
      value: { block: { pos: [1, 64, 0], face: 'west', block: { id: 'minecraft:stone' }, dist: 2 } },
      source: 'authoritative',
      observedTick: 100,
      coverage: { loaded: true, truncated: false },
    };
    const blocked = await kernel.mine([0, 64, 0]);
    expect(blocked.reason).toBe('blocked_by_obstacle');
    expect(world.body.calls).not.toContain('mine');

    world.port.raycastResult = {
      value: { block: { pos: [0, 64, 0], face: 'up', block: { id: 'minecraft:stone' }, dist: 2 } },
      source: 'authoritative',
      observedTick: 100,
      coverage: { loaded: true, truncated: false },
    };
    const mined = await kernel.mine([0, 64, 0]);
    expect(mined.controlStatus).toBe('completed');
    expect(mined.effectStatus).toBe('fail');
    expect(mined.reason).toBe('effect_not_observed');
    expect(world.body.calls).toContain('mine');
    world.bus.stop();
    world.store.stop();
  });


  it('binds the requested mining face to the authoritative raycast and driver', async () => {
    const world = await boot();
    const kernel = l1(world);
    const hit = (face: 'north' | 'east' | 'up', clearToTarget = true) => ({
      value: { block: { pos: [0, 64, 0] as [number, number, number], face, block: { id: 'minecraft:stone' }, dist: 2 }, clearToTarget },
      source: 'authoritative' as const,
      observedTick: 100,
      coverage: { loaded: true, truncated: false },
    });
    world.port.raycastResult = hit('east');
    await kernel.mine([0, 64, 0], 'east');
    expect(world.port.raycastRequests.at(-1)).toMatchObject({ targetPos: [0, 64, 0], face: 'east', maxDistance: 4.5 });
    expect(world.body.mineFaces.at(-1)).toBe('east');

    const before = world.body.mineFaces.length;
    world.port.raycastResult = hit('east', false);
    const blocked = await kernel.mine([0, 64, 0], 'east');
    expect(blocked.reason).toBe('blocked_by_obstacle');
    expect(world.body.mineFaces).toHaveLength(before);

    world.port.raycastResult = hit('north');
    const wrongFace = await kernel.mine([0, 64, 0], 'east');
    expect(wrongFace.reason).toBe('blocked_by_obstacle');
    expect(world.body.mineFaces).toHaveLength(before);

    world.port.raycastResult = hit('north');
    await kernel.mine([0, 64, 0]);
    expect(world.port.raycastRequests.at(-1)).toMatchObject({ targetPos: [0, 64, 0] });
    expect(world.port.raycastRequests.at(-1)?.face).toBeUndefined();
    expect(world.body.mineFaces.at(-1)).toBe('north');
    world.bus.stop();
    world.store.stop();
  });

  it('does not claim an external or unattributed target change as its own mine effect', async () => {
    const world = await boot();
    const kernel = l1(world);
    world.port.raycastResult = {
      value: { block: { pos: [0, 64, 0], face: 'up', block: { id: 'minecraft:stone' }, dist: 2 } },
      source: 'authoritative',
      observedTick: 100,
      coverage: { loaded: true, truncated: false },
    };
    world.body.holdOpen = true;
    const running = kernel.mine([0, 64, 0]);
    await sleep(10);
    world.port.frames.push({
      kind: 'block_changed', seq: 9, tick: 101, dimension: 'minecraft:overworld', pos: [0, 64, 0],
      before: { id: 'minecraft:stone' }, after: { id: 'minecraft:air' }, actor: 'Other',
    });
    await sleep(20);
    world.body.release();
    const result = await running;
    expect(result.effectStatus).toBe('fail');
    expect(result.reason).toBe('attribution_uncertain');

    world.port.raycastResult = {
      value: { block: { pos: [1, 64, 0], face: 'up', block: { id: 'minecraft:stone' }, dist: 2 } },
      source: 'authoritative',
      observedTick: 101,
      coverage: { loaded: true, truncated: false },
    };
    world.body.holdOpen = true;
    const own = kernel.mine([1, 64, 0]);
    await sleep(10);
    world.port.frames.push({
      kind: 'block_changed', seq: 10, tick: 102, dimension: 'minecraft:overworld', pos: [1, 64, 0],
      before: { id: 'minecraft:stone' }, after: { id: 'minecraft:air' }, actor: 'Bot',
    });
    await sleep(20);
    world.body.release();
    const ownResult = await own;
    expect(ownResult.effectStatus).toBe('pass');
    world.body.holdOpen = false;
    world.bus.stop();
    world.store.stop();
  });

  it('blocks a non-defensive body action after an idle reflex changed safety state', async () => {
    const world = await boot();
    const alerts = new AlertMailbox();
    const guards = new GuardEngine(world.store, world.lease, { minHp: 1, minAirPct: 0, forbidLava: false, unknownTicks: 3 });
    const reflex = new IdleReflex(world.store, world.lease, world.body, alerts);
    const watchers = new WatcherManager(world.store, world.lease, alerts);
    const kernel = new L1Kernel({
      store: world.store,
      body: world.body,
      lease: world.lease,
      guards,
      reflex,
      watchers,
      alerts,
      projector: new ObservationProjector(world.store),
      diff: new StateDiffEngine(world.store),
    });
    reflex.start();
    world.port.frames.push({ kind: 'self_tick', tick: 101, dimension: 'minecraft:overworld', self: selfState({ hp: 2 }) });
    await sleep(60);
    expect(reflex.current.epoch).toBe(1);
    const blocked = await kernel.walk({ kind: 'cell', pos: [4, 64, 0] });
    expect(blocked.controlStatus).toBe('blocked');
    expect(blocked.reason).toBe('stale_intent');
    expect(world.body.calls).not.toContain('walk');

    reflex.stop();
    world.bus.stop();
    world.store.stop();
  });

  it('stops a steer when its until expression becomes true in the event stream', async () => {
    const world = await boot();
    const kernel = l1(world);
    world.body.holdOpen = true;
    const running = kernel.steer({ forward: true }, 100, 'generic', { op: '==', args: [{ query: { kind: 'self', field: 'food' } }, 19] });
    await sleep(20);
    world.port.frames.push({ kind: 'self_tick', tick: 101, dimension: 'minecraft:overworld', self: selfState({ food: 19 }) });
    const result = await running;
    expect(result.controlStatus).toBe('completed');
    expect(result.reasonDetail).toBe('until satisfied');
    world.body.holdOpen = false;
    world.bus.stop();
    world.store.stop();
  });


  it('refuses a normal body action when observation is stale before dispatch', async () => {
    const world = await boot({ freshnessMs: 1 });
    const kernel = l1(world);
    await sleep(10);
    const result = await kernel.select(0);
    expect(result.reason).toBe('insufficient_evidence');
    expect(world.body.calls).not.toContain('select');
    world.bus.stop();
    world.store.stop();
  });
  it('completes a step-level until without aborting the parent flow lease', async () => {
    const world = await boot();
    const runtime = new KernelRuntime({ store: world.store, body: world.body });
    runtime.start();
    world.body.holdOpen = true;
    let outerAborted = false;
    const running = runtime.lease.runScoped(3, 'flow:until', async (signal) => {
      const result = await runtime.l1.steer(
        { forward: true },
        100,
        'generic',
        { op: '==', args: [{ query: { kind: 'self', field: 'food' } }, 19] },
      );
      outerAborted = signal.aborted;
      return result;
    });
    await sleep(20);
    world.port.frames.push({ kind: 'self_tick', tick: 101, dimension: 'minecraft:overworld', self: selfState({ food: 19 }) });
    const result = await running;
    expect(result.effectStatus).toBe('pass');
    expect(result.controlStatus).toBe('completed');
    expect(outerAborted).toBe(false);
    expect(world.body.stopCalls).toBeGreaterThan(0);
    runtime.stop();
    world.bus.stop();
    world.store.stop();
  });

  it('does not stall a slow mine without intermediate block evidence but keeps maxTicks', async () => {
    const world = await boot();
    world.port.raycastResult = {
      value: { block: { pos: [0, 64, 0], face: 'up', block: { id: 'minecraft:stone' }, dist: 2 } },
      source: 'authoritative',
      observedTick: 100,
      coverage: { loaded: true, truncated: false },
    };
    world.body.holdOpen = true;
    const runtime = new KernelRuntime({ store: world.store, body: world.body, l1: { stallTicks: 2, maxTicks: 6 } });
    runtime.start();
    const running = runtime.l1.mine([0, 64, 0]);
    for (let i = 0; i < 4; i += 1) {
      world.port.frames.push({ kind: 'self_tick', tick: 101 + i, dimension: 'minecraft:overworld', self: selfState() });
      await sleep(10);
    }
    const stillRunning = await Promise.race([running.then(() => false), sleep(20).then(() => true)]);
    expect(stillRunning).toBe(true);
    for (let i = 4; i < 8; i += 1) {
      world.port.frames.push({ kind: 'self_tick', tick: 101 + i, dimension: 'minecraft:overworld', self: selfState() });
      await sleep(10);
    }
    const result = await running;
    expect(result.reason).toBe('budget_exceeded');
    expect(world.body.stopCalls).toBeGreaterThan(0);
    runtime.stop();
    world.bus.stop();
    world.store.stop();
  });

  it('holds a single-step stop barrier until the driver acknowledges', async () => {
    const world = await boot();
    const kernel = l1(world);
    world.body.holdOpen = true;
    let releaseStop!: () => void;
    world.body.stopGate = new Promise<void>((resolve) => { releaseStop = resolve; });
    const first = kernel.steer(
      { forward: true },
      100,
      'generic',
      { op: '==', args: [{ query: { kind: 'self', field: 'food' } }, 19] },
    );
    await sleep(20);
    world.port.frames.push({ kind: 'self_tick', tick: 101, dimension: 'minecraft:overworld', self: selfState({ food: 19 }) });
    await sleep(30);
    const completedEarly = await Promise.race([first.then(() => true), sleep(20).then(() => false)]);
    expect(completedEarly).toBe(false);
    expect(world.body.stopCalls).toBe(1);
    const second = await kernel.steer({ forward: true }, 100, 'generic');
    expect(second.reason).toBe('precondition_failed');
    expect(world.body.steerControls).toHaveLength(1);
    releaseStop();
    const result = await first;
    expect(result.effectStatus).toBe('pass');
    world.body.stopGate = null;
    world.body.holdOpen = false;
    const next = await kernel.steer({ forward: true }, 100, 'generic');
    expect(next.controlStatus).toBe('completed');
    world.bus.stop();
    world.store.stop();
  });

  it('does not dispatch the next step when P0 revokes the scope during barrier crossing', async () => {
    const world = await boot();
    const kernel = l1(world);
    world.body.holdOpen = true;
    let stopPromise: Promise<void> | undefined;
    const flow = world.lease.runScoped(3, 'flow:stop-race', async () => {
      const first = await kernel.steer(
        { forward: true },
        100,
        'generic',
        { op: '==', args: [{ query: { kind: 'self', field: 'food' } }, 19] },
      );
      expect(first.controlStatus).toBe('completed');
      queueMicrotask(() => { stopPromise = world.lease.stop(); });
      return kernel.select(0);
    });
    await sleep(20);
    world.port.frames.push({ kind: 'self_tick', tick: 101, dimension: 'minecraft:overworld', self: selfState({ food: 19 }) });
    const result = await flow;
    if (stopPromise) await stopPromise;
    expect(result.reason).toBe('cancelled');
    expect(world.body.calls).not.toContain('select');
    world.body.holdOpen = false;
    world.bus.stop();
    world.store.stop();
  });

  it('keeps a rejected stop barrier closed until a later stop succeeds', async () => {
    const world = await boot();
    const kernel = l1(world);
    world.body.holdOpen = true;
    world.body.stopError = new Error('no stop ack');
    const first = kernel.steer(
      { forward: true },
      100,
      'generic',
      { op: '==', args: [{ query: { kind: 'self', field: 'food' } }, 19] },
    );
    await sleep(20);
    world.port.frames.push({ kind: 'self_tick', tick: 101, dimension: 'minecraft:overworld', self: selfState({ food: 19 }) });
    const failed = await first;
    expect(failed.reason).toBe('backend_error');
    const steers = world.body.steerControls.length;
    const blocked = await kernel.steer({ forward: true }, 100, 'generic');
    expect(blocked.reason).toBe('backend_error');
    expect(world.body.steerControls).toHaveLength(steers);
    world.body.stopError = null;
    world.body.holdOpen = false;
    const next = await kernel.steer({ forward: true }, 100, 'generic');
    expect(next.controlStatus).toBe('completed');
    world.bus.stop();
    world.store.stop();
  });

  it('awaits a false guard without holding the lease and wakes on cancellation', async () => {
    const world = await boot();
    const runtime = new KernelRuntime({ store: world.store, body: world.body });
    runtime.start();
    const started = Date.now();
    const guarded = await runtime.l1.awaitWatch({ maxTicks: 1000, guards: [{ id: 'never', when: false }] });
    expect(guarded.reason).toBe('guard_tripped');
    expect(Date.now() - started).toBeLessThan(200);
    expect(runtime.lease.idle).toBe(true);
    const controller = new AbortController();
    const waiting = runtime.l1.awaitWatch({ maxTicks: 1000, until: false }, controller.signal);
    controller.abort();
    const cancelled = await waiting;
    expect(cancelled.reason).toBe('cancelled');
    expect(runtime.lease.idle).toBe(true);
    runtime.stop();
    world.bus.stop();
    world.store.stop();
  });

  it('stops an in-flight body after the stream disconnects and freshness expires', async () => {
    const world = await boot({ freshnessMs: 80 });
    const guards = new GuardEngine(world.store, world.lease);
    guards.start();
    let aborted = false;
    const done = world.lease.acquire(3, 'held', async (signal) => {
      await new Promise<void>((resolve) => signal.addEventListener('abort', () => {
        aborted = true;
        resolve();
      }, { once: true }));
    });
    world.bus.stop();
    await sleep(200);
    expect(aborted).toBe(true);
    expect(world.body.stopCalls).toBeGreaterThan(0);
    guards.stop();
    await done;
    world.store.stop();
  });

  it('re-arms the stale stop for a second lease after a successful resync', async () => {
    const world = await boot({ freshnessMs: 80 });
    const guards = new GuardEngine(world.store, world.lease);
    guards.start();
    const first = await holdP3(world.lease);
    await sleep(150);
    expect(first.aborted()).toBe(true);
    expect(world.body.stopCalls).toBe(1);
    await first.done;
    world.port.frames.push({ kind: 'stream_reset', epoch: 1, seq: 50, reason: 'subscribed' });
    await sleep(40);
    expect(world.store.isFresh()).toBe(true);
    const second = await holdP3(world.lease);
    await sleep(150);
    expect(second.aborted()).toBe(true);
    expect(world.body.stopCalls).toBe(2);
    guards.stop();
    await second.done;
    world.bus.stop();
    world.store.stop();
  });

  it('does not abort when observations resume before the freshness deadline', async () => {
    const world = await boot({ freshnessMs: 80 });
    const guards = new GuardEngine(world.store, world.lease);
    guards.start();
    let aborted = false;
    const done = world.lease.acquire(3, 'held', async (signal) => {
      await new Promise<void>((resolve) => signal.addEventListener('abort', () => {
        aborted = true;
        resolve();
      }, { once: true }));
    });
    await sleep(40);
    world.port.frames.push({ kind: 'self_tick', tick: 101, dimension: 'minecraft:overworld', self: selfState() });
    await sleep(60);
    expect(aborted).toBe(false);
    expect(world.lease.idle).toBe(false);
    await world.lease.stop();
    guards.stop();
    await done;
    world.bus.stop();
    world.store.stop();
  });

  it('ends a watch.await on a guard unknown-tick trip without a body lease', async () => {
    const world = await boot();
    const runtime = new KernelRuntime({ store: world.store, body: world.body });
    runtime.start();
    const waiting = runtime.l1.awaitWatch({
      maxTicks: 1000,
      until: false,
      guards: [{ id: 'crosshair-known', when: { query: { kind: 'crosshair' } } }],
    });
    for (let i = 0; i < 3; i += 1) {
      world.port.frames.push({ kind: 'self_tick', tick: 101 + i, dimension: 'minecraft:overworld', self: selfState() });
    }
    const result = await waiting;
    expect(result.reason).toBe('guard_tripped');
    expect(runtime.lease.idle).toBe(true);
    runtime.stop();
    world.bus.stop();
    world.store.stop();
  });

  it('ends a watch.await when the observation stream goes stale without a Flow signal', async () => {
    const world = await boot({ freshnessMs: 80 });
    const runtime = new KernelRuntime({ store: world.store, body: world.body });
    runtime.start();
    const started = Date.now();
    const result = await runtime.l1.awaitWatch({ maxTicks: 1000, until: false });
    expect(result.reason).toBe('insufficient_evidence');
    expect(Date.now() - started).toBeLessThan(300);
    expect(runtime.lease.idle).toBe(true);
    runtime.stop();
    world.bus.stop();
    world.store.stop();
  });

  it('aborts an attached lease when the observation freshness deadline expires', async () => {
    const world = await boot({ freshnessMs: 80 });
    const guards = new GuardEngine(world.store, world.lease);
    guards.start();
    let aborted = false;
    const done = world.lease.acquire(3, 'held', async (signal) => {
      await new Promise<void>((resolve) => signal.addEventListener('abort', () => {
        aborted = true;
        resolve();
      }, { once: true }));
    });
    await sleep(200);
    expect(aborted).toBe(true);
    expect(world.body.stopCalls).toBeGreaterThan(0);
    guards.stop();
    await done;
    world.bus.stop();
    world.store.stop();
  });

  it('keeps the last determined predicate across Unknown and lets timer(0) fire', async () => {
    const { port, bus, store, lease } = await boot();
    const alerts = new AlertMailbox();
    const watchers = new WatcherManager(store, lease, alerts);
    watchers.start();
    port.frames.push({ kind: 'self_tick', tick: 110, dimension: 'minecraft:overworld', self: selfState({ hp: 19 }) });
    await sleep(10);
    watchers.add('after-unknown', {
      kind: 'any_of',
      branches: [{ kind: 'predicate', predicate: { op: '==', args: [{ query: { kind: 'self', field: 'hp' } }, 20] } }],
    });
    port.frames.push({ kind: 'self_tick', tick: 111, dimension: 'minecraft:overworld', self: selfState({ hp: undefined as unknown as number }) });
    await sleep(10);
    expect(alerts.drain()).toHaveLength(0);
    port.frames.push({ kind: 'self_tick', tick: 112, dimension: 'minecraft:overworld', self: selfState({ hp: 20 }) });
    await sleep(15);
    expect(alerts.drain().map((a) => a.watchId)).toContain('after-unknown');

    watchers.add('immediate-timer', {
      kind: 'any_of',
      branches: [
        { kind: 'timer', afterTicks: 0 },
        { kind: 'predicate', predicate: { op: '==', args: [{ query: { kind: 'self', field: 'hp' } }, 20] } },
      ],
    });
    await sleep(15);
    expect(alerts.drain().map((a) => a.watchId)).toContain('immediate-timer');
    watchers.stop();
    bus.stop();
    store.stop();
  });

  it('routes body.motion.stop through the P0 lease entry and keeps watch state instance-local', async () => {
    const world = await boot();
    const kernel = l1(world);
    const stopped = await kernel.stop();
    expect(stopped.tool).toBe('body.motion.stop');
    expect(world.body.stopCalls).toBe(1);
    const added = kernel.addWatch('w', { kind: 'timer', afterTicks: 1 });
    expect(added.effectStatus).toBe('pass');
    expect(kernel.listWatches().data).toHaveLength(1);
    expect(kernel.removeWatch('w').effectStatus).toBe('pass');
    world.bus.stop();
    world.store.stop();
  });
});

describe('KernelRuntime', () => {
  it('assembles one lease and one set of subscriptions', async () => {
    const { port, bus, store } = await boot();
    const runtime = new KernelRuntime({ store, body: new FakeBodyPort() });
    runtime.start();
    port.frames.push({ kind: 'self_tick', tick: 101, dimension: 'minecraft:overworld', self: selfState() });
    await sleep(20);
    expect(runtime.lease.idle).toBe(true);
    runtime.stop();
    bus.stop();
    store.stop();
  });
});

describe('S15 batch4 window close', () => {
  it('reports no_op for an empty player inventory menu and waits for a confirmed container close', async () => {
    const { port, bus, store, body } = await boot();
    const runtime = new KernelRuntime({ store, body });
    runtime.start();
    port.frames.push({
      kind: 'window_changed', seq: 1, tick: 101,
      window: { windowId: 0, type: 'minecraft:inventory', carried: null, slots: [] },
    });
    await sleep(15);
    const empty = await runtime.l1.close();
    expect(empty.effectStatus).toBe('no_op');
    expect(empty.controlStatus).toBe('completed');
    expect(store.window?.value.windowId).toBe(0);

    port.frames.push({
      kind: 'window_changed', seq: 2, tick: 102,
      window: { windowId: 1, type: 'minecraft:furnace', carried: null, slots: [] },
    });
    await sleep(15);
    body.window.close = async () => {
      port.frames.push({
        kind: 'window_changed', seq: 3, tick: 103,
        window: { windowId: 0, type: 'minecraft:inventory', carried: null, slots: [] },
      });
      await sleep(10);
      return { accepted: true, code: 'ok' };
    };
    const closed = await runtime.l1.close();
    expect(closed.effectStatus).toBe('pass');
    expect(closed.controlStatus).toBe('completed');
    expect(store.window?.value.windowId).toBe(0);

    port.frames.push({
      kind: 'window_changed', seq: 4, tick: 104,
      window: { windowId: 2, type: 'minecraft:chest', carried: null, slots: [] },
    });
    await sleep(15);
    body.window.close = async () => ({ accepted: true, code: 'ok' });
    const lost = await runtime.l1.close();
    expect(lost.effectStatus).not.toBe('pass');
    expect(lost.reasonDetail).toBe('window close not confirmed');
    runtime.stop();
    bus.stop();
    store.stop();
  });

  it('returns a held player-menu stack and reports the authoritative cursor change', async () => {
    const { port, bus, store, body } = await boot();
    const runtime = new KernelRuntime({ store, body });
    runtime.start();
    const slots = [{ menuSlot: 9, section: 'main' as const, invIndex: 9, stack: null }];
    port.frames.push({
      kind: 'window_changed', seq: 10, tick: 110,
      window: { windowId: 0, type: 'minecraft:inventory', carried: { item: 'minecraft:stone', count: 4 }, slots },
    });
    await sleep(15);
    body.window.click = async (menuSlot) => {
      if (menuSlot === 9) {
        port.frames.push({
          kind: 'window_changed', seq: 11, tick: 111,
          window: {
            windowId: 0, type: 'minecraft:inventory', carried: null,
            slots: [{ menuSlot: 9, section: 'main', invIndex: 9, stack: { item: 'minecraft:stone', count: 4 } }],
          },
        });
        await sleep(10);
      }
      return { accepted: true, code: 'ok' };
    };
    const result = await runtime.l1.close();
    expect(result.effectStatus).toBe('pass');
    expect(store.window?.value.carried).toBeNull();
    runtime.stop();
    bus.stop();
    store.stop();
  });


  it('does not send close after a P0 stop arrives during cursor cleanup', async () => {
    const { port, bus, store, body } = await boot();
    const runtime = new KernelRuntime({ store, body });
    runtime.start();
    port.frames.push({
      kind: 'window_changed', seq: 20, tick: 120,
      window: {
        windowId: 0, type: 'minecraft:inventory',
        carried: { item: 'minecraft:stone', count: 4 },
        slots: [{ menuSlot: 9, section: 'main', invIndex: 9, stack: null }],
      },
    });
    await sleep(15);
    let release!: () => void;
    body.window.click = async () => {
      await new Promise<void>((resolve) => { release = resolve; });
      return { accepted: true, code: 'ok' };
    };
    const closing = runtime.l1.close();
    await sleep(10);
    const preempting = runtime.lease.preempt(1, 'guard_tripped', 'test preempt');
    await sleep(10);
    release();
    await preempting;
    const result = await closing;
    expect(result.controlStatus).toBe('interrupted');
    expect(result.reason).toBe('guard_tripped');
    expect(body.calls).not.toContain('close');
    runtime.stop();
    bus.stop();
    store.stop();
  });

});
