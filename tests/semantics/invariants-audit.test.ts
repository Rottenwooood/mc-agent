import { describe, expect, it } from 'vitest';
import { deltaHasChange, type AmbientHud, type WorldDelta } from '@mc-agent/schema';
import { HazardRegistry } from '@mc-agent/world';
import { AlertMailbox, BodyLease, evalTri, KernelRuntime, ProgressWatchdog, WatcherManager } from '@mc-agent/kernel';
import { FlowEvaluator, FlowValidationError, StaticValidator } from '@mc-agent/flow';
import { FakeBodyPort } from '../helpers/fakeBody.js';
import { kernelWorld } from '../helpers/fakeWorld.js';
import { selfState } from '../helpers/fakePort.js';

const hud: AmbientHud = {
  tick: 100,
  observationVersion: 1,
  timeOfDay: 'day',
  weather: 'clear',
  self: {
    pos: [0.5, 64, 0.5],
    biome: 'plains',
    hp: 20,
    maxHp: 20,
    food: 20,
    airPct: 100,
    light: 15,
    onGround: true,
    held: null,
    windowOpen: null,
  },
  threats: [],
  dropsNear: [],
  alerts: [],
};

function emptyDelta(overrides?: Partial<WorldDelta['self']>): WorldDelta {
  return {
    span: { fromTick: 100, toTick: 101, elapsedMs: 50 },
    blocks: { changes: [] },
    inventory: { slotDiffs: [], netCounts: {} },
    drops: { spawned: [], remainingNearby: [] },
    entities: { damaged: [], killed: [] },
    self: { hpDelta: 0, foodDelta: 0, airTicksDelta: 0, ...overrides },
  };
}

describe('Commit 2 invariant fixes', () => {
  it('deltaHasChange ignores passive hp/food/air deltas', () => {
    expect(deltaHasChange(emptyDelta({ hpDelta: -2, foodDelta: -1, airTicksDelta: -20 }))).toBe(false);
    expect(deltaHasChange(emptyDelta({ movedFrom: [0, 64, 0] }))).toBe(true);
    expect(deltaHasChange(emptyDelta({ heldChanged: [null, 'minecraft:stone'] }))).toBe(true);
  });

  it('HazardRegistry enforces Kleene tri-state when tags are absent, respects campfire lit state, and removes wither_immune exemption', () => {
    const noTags = new HazardRegistry();
    expect(noTags.isHazardTri({ id: 'minecraft:stone' })).toBeUndefined();
    expect(noTags.isHazardTri({ id: 'minecraft:lava', fluid: { kind: 'lava', level: 0 } })).toBe(true);
    expect(noTags.isHazardTri({ id: 'minecraft:water', fluid: { kind: 'water', level: 0 } })).toBe(false);

    const tags = {
      blocks: {
        'minecraft:fire': ['minecraft:fire'],
        'minecraft:campfires': ['minecraft:campfire'],
        'minecraft:wither_immune': ['minecraft:lava', 'minecraft:bedrock'],
      },
      entities: {},
      items: {},
    };
    const withTags = new HazardRegistry(tags);
    expect(withTags.isHazardTri({ id: 'minecraft:campfire', props: { lit: 'false' } })).toBe(false);
    expect(withTags.isHazardTri({ id: 'minecraft:campfire', props: { lit: 'true' } })).toBe(true);
    expect(withTags.isHazardTri({ id: 'minecraft:lava', fluid: { kind: 'lava', level: 0 } })).toBe(true);
    expect(withTags.isHazardTri({ id: 'minecraft:stone' })).toBe(false);
  });

  it('expr.ts preserves Kleene unknown for contains on non-collection and unloaded hazard tags', async () => {
    const world = kernelWorld({ freshnessMs: 999_999 });
    world.port.tagResult = { unknown: true, reason: 'not_loaded' };
    await world.store.bootstrap();
    try {
      expect(evalTri({ op: 'contains', args: [42, 'x'] }, { store: world.store })).toBeUndefined();
      expect(evalTri({ query: { kind: 'block_prop', pos: [0, 64, 0], prop: 'is_hazard' } }, { store: world.store })).toBeUndefined();
    } finally {
      world.store.stop();
    }
  });

  it('ProgressWatchdog generic mode stalls when no world progress occurs across ticks', async () => {
    const world = kernelWorld({ freshnessMs: 999_999 });
    await world.store.bootstrap();
    world.bus.start();
    let stalledReason: string | undefined;
    const watchdog = new ProgressWatchdog(world.store, {
      mode: 'generic',
      stallTicks: 3,
      maxTicks: 100,
      expire: (reason) => { stalledReason = reason; },
    });
    const controller = new AbortController();
    const detach = watchdog.attach(controller);
    try {
      for (let i = 1; i <= 5; i += 1) {
        world.port.frames.push({ kind: 'self_tick', tick: 100 + i, dimension: 'minecraft:overworld', self: selfState() });
        await new Promise((r) => setTimeout(r, 5));
      }
      expect(stalledReason).toBe('stalled');
    } finally {
      detach();
      world.port.frames.end();
      world.bus.stop();
      world.store.stop();
    }
  });

  it('WatcherManager timer returns undefined when after evaluates unknown, and once:false does not re-fire spuriously', async () => {
    const world = kernelWorld({ freshnessMs: 999_999 });
    await world.store.bootstrap();
    world.bus.start();
    const alerts = new AlertMailbox();
    const mgr = new WatcherManager(world.store, new BodyLease(new FakeBodyPort()), alerts);
    mgr.add('unknown-timer', { kind: 'timer', afterTicks: { var: 'missing_var' } }, 'notify', true);
    mgr.evaluate();
    expect(alerts.drain()).toEqual([]);

    mgr.add('repeat-low', { kind: 'predicate', predicate: { op: '<', args: [{ query: { kind: 'self', field: 'hp' } }, 10] } }, 'notify', false, 'edge');
    mgr.evaluate();
    expect(alerts.drain()).toEqual([]);
    world.port.frames.push({ kind: 'self_tick', tick: 101, dimension: 'minecraft:overworld', self: selfState({ hp: 8 }) });
    await new Promise((r) => setTimeout(r, 15));
    mgr.evaluate();
    expect(alerts.drain().map((a) => a.watchId)).toEqual(['repeat-low']);
    mgr.evaluate();
    expect(alerts.drain()).toEqual([]);
    mgr.stop();
    world.port.frames.end();
    world.bus.stop();
    world.store.stop();
  });

  it('StaticValidator rejects GuardRef missing required params even when params object is omitted', () => {
    const validator = new StaticValidator(
      new Set(),
      undefined,
      (name) => name === 'lib.guard.min_hp'
        ? {
            name: 'lib.guard.min_hp',
            id: 'min_hp',
            when: { op: '<', args: [{ query: { kind: 'self', field: 'hp' } }, { var: 'hp' }] },
            mode: 'halt',
            params: { hp: { type: 'number', required: true } },
          }
        : undefined,
    );
    expect(() => validator.validate({
      steps: [{ op: 'guard', invariants: [{ ref: 'lib.guard.min_hp' }], body: [{ op: 'wait', ticks: 1 }] }],
    })).toThrow(FlowValidationError);
  });

  it('FlowEvaluator aborts for_each when onItemFail=retry exhausts retries, propagates assert.message, and marks 0-action sub-flow as no_op', async () => {
    const world = kernelWorld({ freshnessMs: 999_999 });
    await world.store.bootstrap();
    const lease = new BodyLease(new FakeBodyPort());
    let calls = 0;
    const flow = new FlowEvaluator({
      store: world.store,
      hud,
      lease,
      actions: {
        names: ['test.fail'],
        has: (n) => n === 'test.fail',
        invoke: async () => {
          calls += 1;
          return { tool: 'test.fail', effectStatus: 'fail', controlStatus: 'completed', reason: 'effect_not_observed', hud };
        },
      },
    });
    try {
      const retryRes = await flow.run({
        steps: [{
          op: 'for_each',
          source: [1, 2],
          as: 'item',
          onItemFail: 'retry',
          maxRetries: 1,
          body: [{ op: 'call', action: 'test.fail' }],
        }],
      });
      expect(retryRes.effectStatus).toBe('fail');
      expect(calls).toBe(2);

      const assertRes = await flow.run({
        steps: [{ op: 'assert', predicate: false, message: 'custom invariant broken' }],
      });
      expect(assertRes.effectStatus).toBe('fail');
      expect(assertRes.reasonDetail).toContain('custom invariant broken');

      const noopRes = await flow.run({
        steps: [{ op: 'let', name: 'x', value: 1 }],
      });
      expect(noopRes.effectStatus).toBe('no_op');
    } finally {
      world.store.stop();
    }
  });

  it('L1Kernel populates attribution and controlOnly on action receipts', async () => {
    const world = kernelWorld({ freshnessMs: 999_999 });
    await world.store.bootstrap();
    world.bus.start();
    const runtime = new KernelRuntime({ store: world.store, body: new FakeBodyPort() });
    runtime.start();
    try {
      const res = await runtime.l1.sessionState();
      expect(res.effectStatus).toBe('pass');
      expect(res.controlOnly).toBe(true);
    } finally {
      runtime.stop();
      world.port.frames.end();
      world.bus.stop();
      world.store.stop();
    }
  });
});
