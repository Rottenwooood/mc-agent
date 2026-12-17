import { describe, expect, it } from 'vitest';
import type { ActionResult, Expr, SurvivalRuleConfig, WatchAlert } from '@mc-agent/schema';
import { KernelRuntime, evalExpr } from '@mc-agent/kernel';
import { EventBus, ObservationProjector, WorldStore } from '@mc-agent/world/v2';
import { FakeBodyPort } from '../helpers/fakeBody.js';
import { emptySnapshot, fact, selfState, FakeWorldPort } from '../helpers/fakePort.js';

const sleep = (ms = 40) => new Promise((r) => setTimeout(r, ms));
const hpQuery: Expr = { query: { kind: 'self', field: 'hp' } };
const pass = (): ActionResult => ({ tool: 'reflex', effectStatus: 'pass', controlStatus: 'completed', hud: {} as never });

async function worldWithSelf(self = selfState(), freshnessMs = 5000) {
  const port = new FakeWorldPort();
  port.tagResult = fact({ blocks: {}, entities: {}, items: {} });
  port.snapshotHandler = () => fact(emptySnapshot({
    serverTick: 100,
    self,
    inventory: [{ invSlot: 0, item: 'minecraft:stone', count: 1 }],
    window: { windowId: 0, type: 'minecraft:inventory', carried: null, slots: [] },
    entities: [],
  }));
  const bus = new EventBus(port, { retryMs: 5 });
  const store = new WorldStore(port, bus, { freshnessMs });
  await store.bootstrap();
  bus.start();
  return { port, bus, store };
}

function lowHpRule(): SurvivalRuleConfig {
  return {
    id: 'test.low_hp',
    spec: {
      kind: 'session',
      description: 'low HP reflex',
      when: { op: '<=', args: [hpQuery, 4] },
      repeat: 'untilReset',
      resetWhen: {
        op: 'or',
        args: [
          { op: '>', args: [hpQuery, 4] },
          { op: '<', args: [{ var: 'current.self.hp' }, { var: 'previous.self.hp' }] },
        ],
      },
      onTrigger: 'runFlow',
      ifBusy: 'interruptNow',
      flow: 'lib.std.reflex_survival',
    },
  };
}

describe('Phase 4A safety rules', () => {
  it('rate-limits ongoing danger without delaying a new episode or replaying an old edge', async () => {
    const world = await worldWithSelf(selfState({ hp: 4 }));
    const runtime = new KernelRuntime({ store: world.store, body: new FakeBodyPort() });
    let calls = 0;
    const config = lowHpRule();
    config.spec.cooldownTicks = 100;
    runtime.configureReflex(async () => { calls++; return pass(); }, () => true);
    runtime.sessionRules.install([config]);
    runtime.start();
    const sample = async (tick: number, hp: number) => {
      world.port.frames.push({ kind: 'self_tick', tick, dimension: 'minecraft:overworld', self: selfState({ hp }) });
      await sleep();
      await runtime.sessionRules.flush();
    };
    try {
      await runtime.sessionRules.flush();
      expect(calls).toBe(1);
      await sample(120, 3);
      await sample(200, 3);
      expect(calls).toBe(1);
      await sample(201, 2);
      expect(calls).toBe(2);
      await sample(202, 8);
      await sample(203, 4);
      expect(calls).toBe(3);
    } finally {
      runtime.stop();
      world.bus.stop();
      world.store.stop();
    }
  });

  it('rejects controls on death, but not respawn, and discards cross-dimension zero samples', async () => {
    const world = await worldWithSelf();
    const body = new FakeBodyPort();
    const runtime = new KernelRuntime({ store: world.store, body });
    runtime.configureReflex(async () => pass(), () => true);
    runtime.sessionRules.install([lowHpRule()]);
    runtime.start();
    const dimension = 'minecraft:the_nether';
    const sample = async (tick: number, hp: number, pos: [number, number, number]) => {
      world.port.frames.push({ kind: 'self_tick', tick, dimension, self: selfState({ dimension, hp, pos }) });
      await sleep();
    };
    try {
      await sample(101, 0, [0, 0, 0]);
      expect(world.store.self).toBeUndefined();
      expect((await runtime.l1.select(0)).reason).toBe('insufficient_evidence');
      expect(runtime.reflex.intervention).toBe(0);
      await sample(102, 20, [1, 60, 1]);
      expect(world.store.self?.value.dimension).toBe(dimension);
      runtime.sessionRules.remove('test.low_hp');
      await sample(103, 0, [0, 0, 0]);
      expect(await runtime.l1.select(0)).toMatchObject({ effectStatus: 'unobservable', reason: 'precondition_failed', reasonDetail: expect.stringContaining('dead') });
      expect((await runtime.l1.hold()).reason).toBe('precondition_failed');
      expect(body.calls).not.toContain('select');
      expect(body.calls).not.toContain('hold');
      await runtime.l1.respawn();
      expect(body.calls).toContain('respawn');
      await sample(104, 20, [1, 60, 1]);
      expect((await runtime.l1.select(0)).effectStatus).toBe('pass');
    } finally {
      runtime.stop();
      world.bus.stop();
      world.store.stop();
    }
  });

  it('triggers the first fresh dangerous sample once and never repeats while latched', async () => {
    const world = await worldWithSelf(selfState({ hp: 4 }));
    const body = new FakeBodyPort();
    const runtime = new KernelRuntime({ store: world.store, body });
    let calls = 0;
    const ticket = runtime.reflex.ticket();
    runtime.configureReflex(async () => { calls += 1; return pass(); }, () => true);
    runtime.sessionRules.install([lowHpRule()]);
    runtime.start();
    await sleep();
    expect(calls).toBe(1);
    expect(runtime.reflex.intervention).toBe(2);

    for (let i = 0; i < 20; i += 1) {
      world.port.frames.push({ kind: 'self_tick', tick: 101 + i, dimension: 'minecraft:overworld', self: selfState({ hp: 4 }) });
    }
    await sleep(80);
    expect(calls).toBe(1);
    expect(runtime.reflex.staleSince(ticket)).toBe(true);
    runtime.sessionRules.remove('test.low_hp');
    runtime.stop();
    world.bus.stop();
    world.store.stop();
  });

  it('uses ifBusy to interruptNow stop without running a flow when onTrigger is stop', async () => {
    const world = await worldWithSelf(selfState({ hp: 20 }));
    const body = new FakeBodyPort();
    const runtime = new KernelRuntime({ store: world.store, body });
    let calls = 0;
    runtime.configureReflex(async () => { calls += 1; return pass(); }, () => true);
    runtime.sessionRules.install([{
      id: 'test.low_hp_stop',
      spec: {
        kind: 'session',
        description: 'stop on low hp',
        when: { op: '<=', args: [hpQuery, 4] },
        repeat: 'untilReset',
        resetWhen: { op: '>', args: [hpQuery, 4] },
        onTrigger: 'stop',
        ifBusy: 'interruptNow',
      },
    }]);
    runtime.start();
    let aborted = false;
    const held = runtime.lease.acquire(3, 'held', async (signal) => {
      await new Promise<void>((resolve) => signal.addEventListener('abort', () => { aborted = true; resolve(); }, { once: true }));
    });
    await sleep(10);
    world.port.frames.push({ kind: 'self_tick', tick: 101, dimension: 'minecraft:overworld', self: selfState({ hp: 4 }) });
    await sleep(60);
    expect(aborted).toBe(true);
    expect(calls).toBe(0);
    const busyHud = (await runtime.l1.look()).hud;
    expect(busyHud.alerts.some((a) => a.watchId === 'test.low_hp_stop' && a.policy === 'preempt')).toBe(true);
    world.port.frames.push({ kind: 'self_tick', tick: 102, dimension: 'minecraft:overworld', self: selfState({ hp: 20 }) });
    await sleep(40);
    expect(calls).toBe(0);
    await held;
    runtime.stop();
    world.bus.stop();
    world.store.stop();
  });

  it('rearms on a fresh lower hp sample and resets only after remove/add', async () => {
    const world = await worldWithSelf(selfState({ hp: 4 }));
    const body = new FakeBodyPort();
    const runtime = new KernelRuntime({ store: world.store, body });
    let calls = 0;
    runtime.configureReflex(async () => { calls += 1; return pass(); }, () => true);
    runtime.sessionRules.install([lowHpRule()]);
    runtime.start();
    await sleep();
    expect(calls).toBe(1);
    world.port.frames.push({ kind: 'self_tick', tick: 101, dimension: 'minecraft:overworld', self: selfState({ hp: 3 }) });
    await sleep();
    expect(calls).toBe(2);
    // A non-self frame must not consume the same hp pair again.
    world.port.frames.push({ kind: 'entity_delta', seq: 2, tick: 101, dimension: 'minecraft:overworld', spawned: [], updated: [], removed: [] });
    await sleep();
    expect(calls).toBe(2);
    expect(() => runtime.sessionRules.add('test.low_hp', lowHpRule().spec)).toThrow(/already exists/);
  });

  it('preserves the HUD observation version and intervention independently of world ticks', async () => {
    const world = await worldWithSelf();
    const body = new FakeBodyPort();
    const runtime = new KernelRuntime({ store: world.store, body, selfName: 'Bot' });
    runtime.start();
    const first = await runtime.l1.look();
    expect(first.hud.observationVersion.intervention).toBe(0);
    runtime.reflex.bumpIntervention();
    const second = await runtime.l1.look();
    expect(second.hud.observationVersion.intervention).toBe(1);
    expect(second.hud.observationVersion.epoch).toBe(first.hud.observationVersion.epoch);
    runtime.stop();
    world.bus.stop();
    world.store.stop();
  });

  it('rejects duplicate session ids and keeps ordinary watches separate', async () => {
    const world = await worldWithSelf();
    const body = new FakeBodyPort();
    const runtime = new KernelRuntime({ store: world.store, body });
    runtime.sessionRules.install([lowHpRule()]);
    expect(() => runtime.sessionRules.add('test.low_hp', lowHpRule().spec)).toThrow(/already exists/);
    expect(runtime.sessionRules.requiredFlows()).toEqual(['lib.std.reflex_survival']);
    const added = runtime.l1.addWatch('p', { kind: 'predicate', predicate: { op: '==', args: [hpQuery, 20] } });
    expect(added.effectStatus).toBe('pass');
    expect(runtime.l1.listWatches().data).toHaveLength(2);
    runtime.stop();
    world.bus.stop();
    world.store.stop();
  });
});
describe('Phase 4A HUD and self observation', () => {
  it('reads authoritative sneaking/gameMode/effects and keeps short alert data', async () => {
    const world = await worldWithSelf(selfState({
      sneaking: true,
      gameMode: 'creative',
      effects: [{ id: 'minecraft:speed', amplifier: 1, durationTicks: 20 }],
    }));
    expect(evalExpr({ query: { kind: 'self', field: 'sneaking' } }, { store: world.store })).toBe(true);
    expect(evalExpr({ query: { kind: 'self', field: 'game_mode' } }, { store: world.store })).toBe('creative');
    expect(evalExpr({ query: { kind: 'self', field: 'effects' } }, { store: world.store })).toHaveLength(1);

    const projector = new ObservationProjector(world.store, { hudMaxChars: 600 });
    const alert: WatchAlert = { watchId: 'w', tick: 100, policy: 'notify', reason: 'short', data: { value: 1 } };
    const hud = projector.buildHud([alert], 7);
    expect(JSON.stringify(hud).length).toBeLessThanOrEqual(600);
    expect(hud.observationVersion).toMatchObject({ intervention: 7 });
    expect(hud.alerts[0]?.data).toEqual({ value: 1 });
    expect(alert.data).toEqual({ value: 1 });
    world.bus.stop();
    world.store.stop();
  });

  it('only trims the output copy when the HUD budget is exceeded', async () => {
    const world = await worldWithSelf();
    const projector = new ObservationProjector(world.store, { hudMaxChars: 600 });
    const alert: WatchAlert = { watchId: 'w', tick: 100, policy: 'notify', reason: 'long', data: { value: 'x'.repeat(1000) } };
    const hud = projector.buildHud([alert], 0);
    expect(hud.alerts[0]?.data).toBeUndefined();
    expect(hud.alerts[0]?.reason).toContain('data omitted');
    expect(alert.data).toBeDefined();
    world.bus.stop();
    world.store.stop();
  });

  it('filters extra HUD entities only from facts already in the store', async () => {
    const world = await worldWithSelf();
    world.port.frames.push({
      kind: 'entity_delta', seq: 1, tick: 101, dimension: 'minecraft:overworld',
      spawned: [{ id: 7, type: 'minecraft:item', pos: [1, 64, 1], vel: [0, 0, 0], yaw: 0, pitch: 0, hostile: false, projectile: false, onGround: true }],
      updated: [], removed: [],
    });
    await sleep();
    const projector = new ObservationProjector(world.store, { hudRadius: 12, hudEntityIds: [7] });
    expect(projector.buildHud().threats.map((t) => t.id)).toContain(7);
    const outside = new ObservationProjector(world.store, { hudRadius: 0.1, hudEntityIds: [7] });
    expect(outside.buildHud().threats.map((t) => t.id)).not.toContain(7);
    world.bus.stop();
    world.store.stop();
  });
});

describe('Phase 4A stale intent and state machine', () => {
  it('blocks the first post-reflex drive once, then allows recovery after the new HUD', async () => {
    const world = await worldWithSelf(selfState({ hp: 20 }));
    const body = new FakeBodyPort();
    const runtime = new KernelRuntime({ store: world.store, body });
    let calls = 0;
    runtime.configureReflex(async () => { calls += 1; return pass(); }, () => true);
    runtime.sessionRules.install([lowHpRule()]);
    runtime.start();
    world.port.frames.push({ kind: 'self_tick', tick: 101, dimension: 'minecraft:overworld', self: selfState({ hp: 4 }) });
    await sleep();
    expect(calls).toBe(1);
    const first = await runtime.l1.steer({ forward: true }, 5, 'generic');
    expect(first.reason).toBe('stale_intent');
    expect(body.calls).not.toContain('steer');
    const second = await runtime.l1.steer({ forward: true }, 5, 'generic');
    expect(second.reason).not.toBe('stale_intent');
    expect(body.calls).toContain('steer');
    runtime.stop();
    world.bus.stop();
    world.store.stop();
  });

  it('does not report stale merely because the world advanced naturally', async () => {
    const world = await worldWithSelf();
    const body = new FakeBodyPort();
    const runtime = new KernelRuntime({ store: world.store, body });
    runtime.configureReflex(async () => pass(), () => true);
    runtime.start();
    for (let i = 0; i < 5; i += 1) {
      world.port.frames.push({ kind: 'self_tick', tick: 101 + i, dimension: 'minecraft:overworld', self: selfState() });
    }
    await sleep();
    const result = await runtime.l1.steer({ forward: true }, 5, 'generic');
    expect(result.reason).not.toBe('stale_intent');
    expect(body.calls).toContain('steer');
    runtime.stop();
    world.bus.stop();
    world.store.stop();
  });

  it('does not acknowledge a safety intervention on a nested read', async () => {
    const world = await worldWithSelf();
    const body = new FakeBodyPort();
    const runtime = new KernelRuntime({ store: world.store, body });
    runtime.start();
    try {
      runtime.reflex.bumpIntervention();
      const run = () => runtime.l1.runExternal(async () => {
        await runtime.l1.look({ detail: 'brief' });
        return runtime.l1.steer({ forward: true }, 2, 'generic');
      });
      expect(await run()).toMatchObject({ reason: 'stale_intent' });
      expect(body.calls).not.toContain('steer');
      runtime.l1.noteDelivery();
      expect((await run()).reason).not.toBe('stale_intent');
      expect(body.calls).toContain('steer');
    } finally {
      runtime.stop();
      world.bus.stop();
      world.store.stop();
    }
  });

  it('reload preserves an unchanged latch and rebuilds a changed spec', async () => {
    const world = await worldWithSelf(selfState({ hp: 4 }));
    const body = new FakeBodyPort();
    const runtime = new KernelRuntime({ store: world.store, body });
    let calls = 0;
    runtime.configureReflex(async () => { calls += 1; return pass(); }, () => true);
    const rule = lowHpRule();
    runtime.sessionRules.install([rule]);
    runtime.start();
    await sleep();
    expect(calls).toBe(1);
    runtime.sessionRules.reload([rule]);
    world.port.frames.push({ kind: 'self_tick', tick: 101, dimension: 'minecraft:overworld', self: selfState({ hp: 4 }) });
    await sleep();
    expect(calls).toBe(1);
    runtime.sessionRules.reload([{ ...rule, spec: { ...rule.spec, onTrigger: 'record', ifBusy: 'keepRunning' } }]);
    world.port.frames.push({ kind: 'self_tick', tick: 102, dimension: 'minecraft:overworld', self: selfState({ hp: 4 }) });
    await sleep();
    expect(calls).toBe(1);
    runtime.stop();
    world.bus.stop();
    world.store.stop();
  });

  it('wakes a pending watch.await on instance stop', async () => {
    const world = await worldWithSelf();
    const body = new FakeBodyPort();
    const runtime = new KernelRuntime({ store: world.store, body });
    runtime.start();
    const waiting = runtime.l1.awaitWatch({ maxTicks: 1000, until: false });
    await sleep();
    await runtime.stop();
    const result = await waiting;
    expect(result.reason).toBe('cancelled');
    world.bus.stop();
    world.store.stop();
  });
});
describe('Phase 4A reflex arbitration', () => {
  it('returns busy while reflex is active and requires a new HUD after its terminal sample', async () => {
    const world = await worldWithSelf(selfState({ hp: 4 }));
    const body = new FakeBodyPort();
    const runtime = new KernelRuntime({ store: world.store, body });
    let release!: () => void;
    let entered!: () => void;
    const started = new Promise<void>((resolve) => { entered = resolve; });
    runtime.configureReflex(async (_request, signal) => {
      entered();
      await new Promise<void>((resolve) => {
        release = resolve;
        signal.addEventListener('abort', resolve, { once: true });
      });
      return pass();
    }, () => true);
    runtime.sessionRules.install([lowHpRule()]);
    runtime.start();
    await started;
    expect(runtime.reflex.current.active).toBe(true);
    const busy = await runtime.l1.steer({ forward: true }, 2, 'generic');
    expect(busy.reason).toBe('precondition_failed');
    expect(body.calls).not.toContain('steer');
    release();
    await sleep(50);
    const stale = await runtime.l1.steer({ forward: true }, 2, 'generic');
    expect(stale.reason).toBe('stale_intent');
    const recovered = await runtime.l1.steer({ forward: true }, 2, 'generic');
    expect(recovered.reason).not.toBe('stale_intent');
    expect(body.calls).toContain('steer');
    runtime.stop();
    world.bus.stop();
    world.store.stop();
  });
});
describe('Phase 4A session registration', () => {
  it('rejects mixed policy/once and invalid reflex dependencies', async () => {
    const world = await worldWithSelf();
    const body = new FakeBodyPort();
    const runtime = new KernelRuntime({ store: world.store, body });
    runtime.configureReflex(async () => pass(), () => false);
    expect(() => runtime.sessionRules.install([lowHpRule()])).toThrow(/not active/);
    const invalid = runtime.l1.addWatch('bad-session', lowHpRule().spec, 'notify');
    expect(invalid.effectStatus).toBe('unobservable');
    const valid = runtime.l1.addWatch('normal', { kind: 'predicate', predicate: { op: '==', args: [hpQuery, 20] } });
    expect(valid.effectStatus).toBe('pass');
    runtime.stop();
    world.bus.stop();
    world.store.stop();
  });
});
describe('Phase 4A stop arbitration', () => {
  it('revokes an in-flight reflex and does not let its completion reacquire the body', async () => {
    const world = await worldWithSelf(selfState({ hp: 4 }));
    const body = new FakeBodyPort();
    const runtime = new KernelRuntime({ store: world.store, body });
    let calls = 0;
    let entered!: () => void;
    const started = new Promise<void>((resolve) => { entered = resolve; });
    runtime.configureReflex(async (_request, signal) => {
      calls += 1;
      entered();
      await new Promise<void>((resolve) => signal.addEventListener('abort', resolve, { once: true }));
      return pass();
    }, () => true);
    runtime.sessionRules.install([lowHpRule()]);
    runtime.start();
    await started;
    const stopped = await runtime.l1.stop();
    expect(stopped.controlStatus).toBe('completed');
    await sleep(30);
    expect(runtime.reflex.current.active).toBe(false);
    expect(calls).toBe(1);
    expect(body.stopCalls).toBeGreaterThan(0);
    runtime.stop();
    world.bus.stop();
    world.store.stop();
  });
});
describe('Phase 4A session state edges', () => {
  it('does not consume Unknown or same-tick frames, and rearms after escape', async () => {
    const world = await worldWithSelf(selfState({ hp: 4 }));
    const body = new FakeBodyPort();
    const runtime = new KernelRuntime({ store: world.store, body });
    let calls = 0;
    runtime.configureReflex(async () => { calls += 1; return pass(); }, () => true);
    runtime.sessionRules.install([lowHpRule()]);
    runtime.start();
    await sleep();
    expect(calls).toBe(1);
    world.port.frames.push({ kind: 'self_tick', tick: 101, dimension: 'minecraft:overworld', self: selfState({ hp: undefined as unknown as number }) });
    await sleep();
    expect(calls).toBe(1);
    world.port.frames.push({ kind: 'self_tick', tick: 102, dimension: 'minecraft:overworld', self: selfState({ hp: 4 }) });
    await sleep();
    expect(calls).toBe(1);
    world.port.frames.push({ kind: 'self_tick', tick: 102, dimension: 'minecraft:overworld', self: selfState({ hp: 3 }) });
    await sleep();
    expect(calls).toBe(1);
    world.port.frames.push({ kind: 'self_tick', tick: 103, dimension: 'minecraft:overworld', self: selfState({ hp: 20 }) });
    await sleep();
    world.port.frames.push({ kind: 'self_tick', tick: 104, dimension: 'minecraft:overworld', self: selfState({ hp: 4 }) });
    await sleep();
    expect(calls).toBe(2);
    runtime.stop();
    world.bus.stop();
    world.store.stop();
  });

  it('merges multiple hit rules into one body response while keeping both reasons', async () => {
    const world = await worldWithSelf(selfState({ hp: 4 }));
    const body = new FakeBodyPort();
    const runtime = new KernelRuntime({ store: world.store, body });
    let calls = 0;
    runtime.configureReflex(async () => { calls += 1; return pass(); }, () => true);
    runtime.sessionRules.install([
      lowHpRule(),
      {
        id: 'test.low_air',
        spec: {
          kind: 'session',
          when: { op: '<=', args: [{ query: { kind: 'self', field: 'air_pct' } }, 100] },
          repeat: 'untilReset',
          resetWhen: { op: '>', args: [{ query: { kind: 'self', field: 'air_pct' } }, 100] },
          onTrigger: 'runFlow',
          ifBusy: 'interruptNow',
          flow: 'lib.std.reflex_survival',
        },
      },
    ]);
    runtime.start();
    await sleep();
    expect(calls).toBe(1);
    expect(runtime.sessionRules.list().every((r) => r.latched)).toBe(true);
    runtime.stop();
    world.bus.stop();
    world.store.stop();
  });

  it('lets a terminal read-only HUD observation reauthorize recovery', async () => {
    const world = await worldWithSelf(selfState({ hp: 20 }));
    const body = new FakeBodyPort();
    const runtime = new KernelRuntime({ store: world.store, body });
    runtime.configureReflex(async () => pass(), () => true);
    runtime.sessionRules.install([lowHpRule()]);
    runtime.start();
    world.port.frames.push({ kind: 'self_tick', tick: 101, dimension: 'minecraft:overworld', self: selfState({ hp: 4 }) });
    await sleep();
    const look = await runtime.l1.look();
    expect(look.reason).not.toBe('stale_intent');
    const steer = await runtime.l1.steer({ forward: true }, 2, 'generic');
    expect(steer.reason).not.toBe('stale_intent');
    expect(body.calls).toContain('steer');
    runtime.stop();
    world.bus.stop();
    world.store.stop();
  });
});
describe('Phase 4A rule sample boundaries', () => {
  it('does not carry previous across a dimension boundary', async () => {
    const world = await worldWithSelf(selfState({ hp: 4 }));
    const body = new FakeBodyPort();
    const runtime = new KernelRuntime({ store: world.store, body });
    let calls = 0;
    runtime.configureReflex(async () => { calls += 1; return pass(); }, () => true);
    runtime.sessionRules.install([lowHpRule()]);
    runtime.start();
    await sleep();
    expect(calls).toBe(1);
    world.port.frames.push({ kind: 'self_tick', tick: 101, dimension: 'minecraft:overworld', self: selfState({ hp: 3 }) });
    await sleep();
    expect(calls).toBe(2);
    world.port.frames.push({ kind: 'self_tick', tick: 102, dimension: 'minecraft:the_nether', self: selfState({ hp: 2 }) });
    await sleep();
    expect(calls).toBe(2);
    world.port.frames.push({ kind: 'self_tick', tick: 103, dimension: 'minecraft:the_nether', self: selfState({ hp: 1 }) });
    await sleep();
    expect(calls).toBe(3);
    runtime.stop();
    world.bus.stop();
    world.store.stop();
  });

  it('keeps session latch state instance-local', async () => {
    const a = await worldWithSelf(selfState({ hp: 4 }));
    const b = await worldWithSelf(selfState({ hp: 4 }));
    const runtimeA = new KernelRuntime({ store: a.store, body: new FakeBodyPort() });
    const runtimeB = new KernelRuntime({ store: b.store, body: new FakeBodyPort() });
    let callsA = 0;
    let callsB = 0;
    runtimeA.configureReflex(async () => { callsA += 1; return pass(); }, () => true);
    runtimeB.configureReflex(async () => { callsB += 1; return pass(); }, () => true);
    runtimeA.sessionRules.install([lowHpRule()]);
    runtimeB.sessionRules.install([lowHpRule()]);
    runtimeA.start();
    runtimeB.start();
    await sleep();
    expect(callsA).toBe(1);
    expect(callsB).toBe(1);
    expect(runtimeA.sessionRules.list()[0]?.latched).toBe(true);
    expect(runtimeB.sessionRules.list()[0]?.latched).toBe(true);
    runtimeA.stop();
    runtimeB.stop();
    a.bus.stop();
    b.bus.stop();
    a.store.stop();
    b.store.stop();
  });
});

describe('Phase 4A stale-reflex stop', () => {
  it('stops an in-flight P0 reflex when observation goes stale', async () => {
    const world = await worldWithSelf(selfState({ hp: 4 }), 80);
    const body = new FakeBodyPort();
    const runtime = new KernelRuntime({ store: world.store, body });
    let entered!: () => void;
    const started = new Promise<void>((resolve) => { entered = resolve; });
    runtime.configureReflex(async (_request, signal) => {
      entered();
      await new Promise<void>((resolve) => signal.addEventListener('abort', resolve, { once: true }));
      return pass();
    }, () => true);
    runtime.sessionRules.install([lowHpRule()]);
    runtime.start();
    await started;
    world.bus.stop();
    await sleep(220);
    expect(runtime.reflex.current.active).toBe(false);
    expect(body.stopCalls).toBeGreaterThan(0);
    runtime.stop();
    world.store.stop();
  });
});
describe('Phase 4A stale recovery', () => {
  it('re-primes the fresh sample on recovery before the next self tick', async () => {
    const world = await worldWithSelf(selfState({ hp: 20 }), 80);
    const body = new FakeBodyPort();
    const runtime = new KernelRuntime({ store: world.store, body });
    let calls = 0;
    runtime.configureReflex(async () => { calls += 1; return pass(); }, () => true);
    runtime.sessionRules.install([lowHpRule()]);
    runtime.start();
    await sleep(180);
    expect(calls).toBe(0);
    world.port.snapshotHandler = () => fact(emptySnapshot({
      serverTick: 200,
      self: selfState({ hp: 4 }),
      inventory: [],
      window: { windowId: 0, type: 'minecraft:inventory', carried: null, slots: [] },
      entities: [],
    }));
    world.port.frames.push({ kind: 'stream_reset', epoch: 1, seq: 50, reason: 'subscribed' });
    await sleep(120);
    expect(calls).toBe(1);
    runtime.stop();
    world.bus.stop();
    world.store.stop();
  });
});
