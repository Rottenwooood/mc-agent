import { describe, expect, it } from 'vitest';
import type {
  ActionResult,
  AmbientHud,
  BlockSpec,
  InvItemStack,
  ItemStackData,
  MaybeFact,
  RecipesResponse,
  Target,
  Vec3,
  WatchAlert,
  WindowState,
  WorldDelta,
} from '@mc-agent/schema';
import type { WorldStore } from '@mc-agent/world/v2';
import { StdlibActions, formatReport } from '@mc-agent/stdlib';
import { BLUEPRINT3D, FlowEvaluator, type FlowActionInvoker } from '@mc-agent/flow';
import { deltaHasChange } from '@mc-agent/schema';
import { BodyLease, KernelRuntime } from '@mc-agent/kernel';
import { FakeBodyPort } from '../helpers/fakeBody.js';
import { kernelWorld } from '../helpers/fakeWorld.js';
import { selfState } from '../helpers/fakePort.js';

const hud: AmbientHud = {
  tick: 100,
  timeOfDay: 'day',
  weather: 'clear',
  self: { pos: [0.5, 64, 0.5], biome: 'plains', hp: 20, maxHp: 20, food: 20, airPct: 100, light: 15, onGround: true, held: null, windowOpen: null },
  threats: [],
  dropsNear: [],
  alerts: [],
};

const actionOk = (tool: string, data?: unknown): ActionResult => ({ tool, effectStatus: 'pass', controlStatus: 'completed', data, hud });
const actionFail = (tool: string, detail: string): ActionResult => ({ tool, effectStatus: 'unobservable', controlStatus: 'blocked', reason: 'precondition_failed', reasonDetail: detail, hud });
const hudAt = (tick: number, alerts: WatchAlert[]): AmbientHud => ({ ...hud, tick, alerts });
const alert = (watchId: string, tick: number): WatchAlert => ({ watchId, tick, policy: 'notify', reason: watchId });
const worldDelta = (pos: Vec3, before: string, after: string): WorldDelta => ({
  span: { fromTick: 100, toTick: 101, elapsedMs: 1 },
  blocks: { changes: [{ pos, before: { id: before }, after: { id: after }, actor: 'Agent' }] },
  inventory: { slotDiffs: [], netCounts: {} },
  drops: { spawned: [], remainingNearby: [] },
  entities: { damaged: [], killed: [] },
  self: { hpDelta: 0, foodDelta: 0, airTicksDelta: 0 },
});

class FakeStore {
  serverTick = 100;
  self = { value: { feetCell: [0, 64, 0] as Vec3, pos: [0.5, 64, 0.5] as Vec3, mainHand: null, offHand: null } };
  inventory: { value: InvItemStack[] };
  window: { value: WindowState };
  tags = { value: { blocks: {}, entities: {}, items: { planks: ['minecraft:oak_planks'] } } };
  hazards = { isHazard: () => false, isFluid: (b: BlockSpec) => !!b.fluid };
  blocks = new Map<string, BlockSpec>();
  private readonly tickListeners = new Set<(frame: { tick: number }) => void>();
  readonly eventBus = {
    on: (_kind: string, cb: (frame: { tick: number }) => void) => { this.tickListeners.add(cb); return () => this.tickListeners.delete(cb); },
  };
  emitTick(tick: number): void { this.serverTick = tick; for (const cb of this.tickListeners) cb({ tick }); }
  recipes(): Promise<MaybeFact<{ recipes: []; fuelTicks: Record<string, number> }>> {
    return Promise.resolve({ value: { recipes: [], fuelTicks: {} }, source: 'authoritative', observedTick: 100, coverage: { loaded: true, truncated: false } });
  }
  isFresh(): boolean { return true; }
  blockAt(pos: Vec3): MaybeFact<BlockSpec> {
    const spec = this.blocks.get(pos.join(',')) ?? { id: 'minecraft:air' };
    return { value: spec, source: 'authoritative', observedTick: 100, coverage: { loaded: true, truncated: false } };
  }
  raycast(): Promise<MaybeFact<unknown>> {
    return Promise.resolve({ value: {}, source: 'authoritative', observedTick: 100, coverage: { loaded: true, truncated: false } });
  }
  entityList(): [] { return []; }
  inventoryCounts(): Map<string, number> { return new Map(); }
  constructor(inv: InvItemStack[]) {
    this.inventory = { value: inv };
    this.window = { value: { windowId: 0, type: 'minecraft:inventory', carried: null, slots: [] } };
  }
}

class FakeKernel {
  readonly calls: string[] = [];
  readonly watches: Array<{ id: string; spec: unknown }> = [];
  constructor(private readonly store: FakeStore) {}
  look(): Promise<ActionResult> { return Promise.resolve(actionOk('obs.look')); }
  inventory(): ActionResult { return actionOk('obs.inventory', this.store.inventory.value); }
  inspect(): ActionResult { return actionOk('obs.inspect'); }
  raycast(): Promise<ActionResult> { return Promise.resolve(actionOk('obs.raycast')); }
  recipes(): Promise<ActionResult> { return Promise.resolve(actionOk('obs.recipes')); }
  walk(): Promise<ActionResult> { return Promise.resolve(actionOk('body.motion.walk')); }
  mine(): Promise<ActionResult> { return Promise.resolve(actionOk('body.hand.mine')); }
  useBlock(): Promise<ActionResult> {
    if (this.store.window.value.windowId === 0) this.store.window.value = { ...this.store.window.value, windowId: 1 };
    return Promise.resolve(actionOk('body.hand.use_block'));
  }
  useEntity(): Promise<ActionResult> { return Promise.resolve(actionOk('body.hand.use_entity')); }
  select(): Promise<ActionResult> { return Promise.resolve(actionOk('body.hand.select')); }
  async click(menuSlot: number, mode: string): Promise<ActionResult> {
    this.calls.push(`${menuSlot}:${mode}`);
    const armorInv = menuSlot >= 5 && menuSlot <= 8 && this.store.window.value.windowId === 0
      ? [39, 38, 37, 36][menuSlot - 5]
      : undefined;
    const invSlot = armorInv ?? (menuSlot >= 36 && menuSlot <= 44 ? menuSlot - 36 : menuSlot);
    const inv = this.store.inventory.value;
    const stack = inv.find((s) => s.invSlot === invSlot);
    const carried = this.store.window.value.carried;
    if (mode === 'left') {
      if (!carried && stack) {
        this.store.window.value.carried = { item: stack.item, count: stack.count, ...(stack.meta ? { meta: stack.meta } : {}) };
        this.store.inventory.value = inv.filter((s) => s.invSlot !== invSlot);
      } else if (carried) {
        if (stack) stack.count += carried.count;
        else this.store.inventory.value = [...inv, { invSlot, item: carried.item, count: carried.count }];
        this.store.window.value.carried = null;
      }
    } else if (mode === 'right' && carried) {
      if (stack) stack.count += 1;
      else this.store.inventory.value = [...inv, { invSlot, item: carried.item, count: 1 }];
      carried.count -= 1;
      if (carried.count <= 0) this.store.window.value.carried = null;
    }
    return actionOk('body.window.click');
  }
  close(): Promise<ActionResult> { this.store.window.value = { ...this.store.window.value, windowId: 0 }; return Promise.resolve(actionOk('body.window.close')); }
  stop(): Promise<ActionResult> { return Promise.resolve(actionOk('body.motion.stop')); }
  addWatch(id: string, spec: unknown): ActionResult { this.watches.push({ id, spec }); return actionOk('watch.add'); }
  awaitWatch(): Promise<ActionResult> { return Promise.resolve(actionOk('watch.await')); }
}

describe('S14 four special acceptance paths', () => {
  it('act.inv.distribute places an exact non-uniform 64-stone layout with an empty cursor', async () => {
    const store = new FakeStore([{ invSlot: 9, item: 'minecraft:stone', count: 64 }]);
    const kernel = new FakeKernel(store);
    const stdlib = new StdlibActions(kernel as never, store as unknown as WorldStore);
    const layout = Array.from({ length: 28 }, (_, slot) => ({ slot, count: 2 }))
      .concat(Array.from({ length: 8 }, (_, i) => ({ slot: 28 + i, count: 1 })));
    const result = await stdlib.invoke('act.inv.distribute', { item: 'minecraft:stone', layout });
    expect(result.effectStatus).toBe('pass');
    expect(store.window.value.carried).toBeNull();
    for (const entry of layout) expect(store.inventory.value.find((s) => s.invSlot === entry.slot)?.count).toBe(entry.count);
    expect(store.inventory.value.reduce((n, s) => n + s.count, 0)).toBe(64);
  });

  it('lib.std.blueprint3d expands y/z/x and conditionally places each asserted cell', async () => {
    const store = new FakeStore([]);
    store.blocks.set('0,64,0', { id: 'minecraft:air' });
    store.blocks.set('1,64,0', { id: 'minecraft:air' });
    const placed: string[] = [];
    const invoker: FlowActionInvoker = {
      names: ['act.block.place'],
      has: (name) => name === 'act.block.place',
      invoke: async (name, args) => {
        if (name !== 'act.block.place') return actionFail(name, 'unsupported');
        const target = args.target as { pos: Vec3 };
        const block = args.block as BlockSpec;
        placed.push(target.pos.join(','));
        store.blocks.set(target.pos.join(','), block);
        return { ...actionOk(name), delta: worldDelta(target.pos, 'minecraft:air', block.id) };
      },
    };
    const flow = new FlowEvaluator({ store: store as unknown as WorldStore, actions: invoker, hud });
    flow.define(BLUEPRINT3D);
    const result = await flow.run('lib.std.blueprint3d', {
      origin: [0, 64, 0],
      grid: [[[{ id: 'minecraft:stone' }, { id: 'minecraft:stone' }]]],
    });
    expect(result.effectStatus).toBe('pass');
    expect(placed).toEqual(['0,64,0', '1,64,0']);

    const sparse = await flow.run('lib.std.blueprint3d', {
      origin: [0, 64, 0],
      grid: [[[null]]],
    });
    expect(sparse.controlStatus).toBe('completed');
    expect(placed).toEqual(['0,64,0', '1,64,0']);
  });

  it('act.work.smelt_load registers an async timer-or-dark watcher without holding the body', async () => {
    const store = new FakeStore([{ invSlot: 0, item: 'minecraft:raw_iron', count: 4 }, { invSlot: 1, item: 'minecraft:oak_log', count: 1 }]);
    const kernel = new FakeKernel(store);
    store.blocks.set('0,64,0', { id: 'minecraft:furnace', props: { lit: 'false' } });
    store.window.value = {
      windowId: 2, type: 'minecraft:furnace', carried: null,
      slots: [
        { menuSlot: 0, section: 'input', stack: null },
        { menuSlot: 1, section: 'fuel', stack: null },
        { menuSlot: 2, section: 'output', stack: null },
      ],
    };
    const stdlib = new StdlibActions(kernel as never, store as unknown as WorldStore);
    const result = await stdlib.invoke('act.work.smelt_load', {
      target: { kind: 'cell', pos: [0, 64, 0] },
      input: { item: 'minecraft:raw_iron', count: 4 },
      fuel: { item: 'minecraft:oak_log', count: 1 },
    });
    expect(result.effectStatus).toBe('pass');
    expect(kernel.watches).toHaveLength(1);
    expect((kernel.watches[0]!.spec as { kind: string }).kind).toBe('any_of');
  });

  it('compact report stays compact on clean success and escalates on failure', () => {
    const clean = formatReport({ tool: 'act.work.craft', effectStatus: 'pass', controlStatus: 'completed', hud }, 'compact');
    expect(clean.reportMode).toBe('compact');
    expect(clean.escalatedFrom).toBeUndefined();
    const failed = formatReport({
      tool: 'act.work.craft', effectStatus: 'fail', controlStatus: 'completed', reason: 'effect_not_observed',
      failedPhase: 'open_and_craft', trace: [], hud,
    }, 'compact');
    expect(failed.reportMode).toBe('detail');
    expect(failed.escalatedFrom).toBe('compact');
    expect(failed.failedPhase).toBe('open_and_craft');
  });
});

import { StaticValidator, STDLIB_FLOWS, registerStdlibFlows, FlowValidationError } from '@mc-agent/flow';
import { L2_ACTIONS } from '@mc-agent/stdlib';

describe('S14 Flow static validation', () => {
  it('validates all eight built-in lib.std flows', () => {
    const validator = new StaticValidator(new Set([
      ...L2_ACTIONS,
      'obs.look', 'obs.inventory', 'obs.inspect', 'obs.raycast', 'obs.recipes', 'obs.memory',
      'body.motion.aim', 'body.motion.steer', 'body.motion.walk', 'body.motion.track', 'body.motion.stop',
      'body.hand.select', 'body.hand.mine', 'body.hand.use_block', 'body.hand.use_entity', 'body.hand.attack', 'body.hand.hold',
      'body.window.click', 'body.window.button', 'body.window.rename', 'body.window.trade', 'body.window.close',
      'body.session.chat', 'body.session.command', 'body.session.respawn', 'body.session.join', 'body.session.leave',
      'watch.add', 'watch.remove', 'watch.list', 'watch.await',
    ]));
    expect(Object.keys(STDLIB_FLOWS)).toHaveLength(8);
    for (const flow of Object.values(STDLIB_FLOWS)) expect(() => validator.validate(flow)).not.toThrow();
  });

  it('rejects an unbound loop variable and a missing recover body', () => {
    const validator = new StaticValidator(new Set(['body.motion.walk']));
    expect(() => validator.validate({
      steps: [{ op: 'for_each', source: { array: [1] }, as: 'cell', body: [{ op: 'let', name: 'x', value: { var: 'missing' } }] }],
    })).toThrow(FlowValidationError);
    expect(() => validator.validate({
      steps: [{ op: 'assert', predicate: true, onFail: 'recover' }],
    })).toThrow(FlowValidationError);
  });

  it('runs a guard body and returns interrupted with onTrip after a guard trip', async () => {
    const store = new FakeStore([]);
    let tripped = false;
    const invoker: FlowActionInvoker = {
      names: ['body.motion.walk'],
      has: () => true,
      invoke: async () => ({
        tool: 'body.motion.walk', effectStatus: 'unobservable', controlStatus: 'interrupted', reason: 'guard_tripped', hud,
      }),
    };
    const flow = new FlowEvaluator({ store: store as unknown as WorldStore, actions: invoker, hud });
    const result = await flow.run({
      steps: [{
        op: 'guard',
        invariants: [{ id: 'hp', when: { op: '>=', args: [{ query: { kind: 'self', field: 'hp' } }, 8] } }],
        body: [{ op: 'call', action: 'body.motion.walk' }],
        onTrip: [{ op: 'let', name: 'x', value: 1 }],
      }],
    });
    expect(result.controlStatus).toBe('interrupted');
    expect(result.reason).toBe('guard_tripped');
    tripped = true;
    expect(tripped).toBe(true);
  });
});

describe('S14 review regressions', () => {
  it('fails an empty flow and stops a single over-budget action', async () => {
    const store = new FakeStore([]);
    const empty = new FlowEvaluator({
      store: store as unknown as WorldStore,
      actions: { names: [], has: () => false, invoke: async () => actionFail('x', 'unused') },
      hud,
    });
    expect((await empty.run({ steps: [] })).effectStatus).toBe('unobservable');

    const slow = new FlowEvaluator({
      store: store as unknown as WorldStore,
      actions: { names: ['x'], has: () => true, invoke: async () => { await new Promise((r) => setTimeout(r, 25)); return actionOk('x'); } },
      hud,
      budget: { maxWallMs: 5 },
    });
    const result = await slow.run({ steps: [{ op: 'call', action: 'x' }] });
    expect(result.reason).toBe('budget_exceeded');

    const programBudget = new FlowEvaluator({
      store: store as unknown as WorldStore,
      actions: { names: ['x'], has: () => true, invoke: async () => { await new Promise((r) => setTimeout(r, 25)); return actionOk('x'); } },
      hud,
    });
    const fromProgram = await programBudget.run({ budget: { maxWallMs: 5 }, steps: [{ op: 'call', action: 'x' }] });
    expect(fromProgram.reason).toBe('budget_exceeded');
  });


  it('aborts an over-budget body action through BodyLease and reports interrupted progress', async () => {
    const store = new FakeStore([]);
    const body = new FakeBodyPort();
    const lease = new BodyLease(body);
    let aborted = false;
    const flow = new FlowEvaluator({
      store: store as unknown as WorldStore,
      actions: {
        names: ['x'], has: () => true,
        invoke: async (_name, _args, opts) => {
          await new Promise<void>((resolve) => {
            if (opts?.signal?.aborted) { aborted = true; resolve(); return; }
            opts?.signal?.addEventListener('abort', () => { aborted = true; resolve(); }, { once: true });
          });
          return { tool: 'x', effectStatus: 'unobservable', controlStatus: 'interrupted', reason: 'budget_exceeded', hud };
        },
      },
      hud, lease, budget: { maxWallMs: 10 },
    });
    const result = await flow.run({ steps: [{ op: 'call', action: 'x' }] });
    expect(result.controlStatus).toBe('interrupted');
    expect(result.reason).toBe('budget_exceeded');
    expect(aborted).toBe(true);
    expect(body.stopCalls).toBeGreaterThan(0);
  });


  it('aborts the current action on maxTicks through the same BodyLease path', async () => {
    const store = new FakeStore([]);
    const body = new FakeBodyPort();
    const lease = new BodyLease(body);
    let aborted = false;
    let cleanupRan = false;
    const flow = new FlowEvaluator({
      store: store as unknown as WorldStore,
      actions: {
        names: ['x', 'cleanup'], has: () => true,
        invoke: async (name, _args, opts) => {
          if (name === 'cleanup') { cleanupRan = true; return actionOk(name); }
          return new Promise((resolve) => {
            if (opts?.signal?.aborted) { aborted = true; resolve({ tool: 'x', effectStatus: 'unobservable', controlStatus: 'interrupted', reason: 'budget_exceeded', hud }); return; }
            opts?.signal?.addEventListener('abort', () => {
              aborted = true;
              resolve({ tool: 'x', effectStatus: 'unobservable', controlStatus: 'interrupted', reason: 'budget_exceeded', hud });
            }, { once: true });
          });
        },
      },
      hud, lease, budget: { maxTicks: 1, maxWallMs: 1000 },
    });
    const running = flow.run({
      steps: [{
        op: 'guard', invariants: [{ id: 'healthy', when: true }],
        body: [{ op: 'call', action: 'x' }],
        onTrip: [{ op: 'call', action: 'cleanup' }],
      }],
    });
    await new Promise((r) => setTimeout(r, 20));
    store.emitTick(101);
    const result = await running;
    expect(result.controlStatus).toBe('interrupted');
    expect(result.reason).toBe('budget_exceeded');
    expect(aborted).toBe(true);
    expect(cleanupRan).toBe(false);
    expect(body.stopCalls).toBeGreaterThan(0);
  });

  it('skips cleanup when the physical stop is rejected', async () => {
    const store = new FakeStore([]);
    const body = new FakeBodyPort();
    body.stopError = new Error('connection lost');
    const lease = new BodyLease(body);
    let cleanupRan = false;
    const flow = new FlowEvaluator({
      store: store as unknown as WorldStore,
      actions: {
        names: ['x', 'cleanup'], has: () => true,
        invoke: async (name, _args, opts) => {
          if (name === 'cleanup') { cleanupRan = true; return actionOk(name); }
          await new Promise<void>((resolve) => {
            if (opts?.signal?.aborted) { resolve(); return; }
            opts?.signal?.addEventListener('abort', () => resolve(), { once: true });
          });
          return { tool: 'x', effectStatus: 'unobservable', controlStatus: 'interrupted', reason: 'guard_tripped', hud };
        },
      },
      hud, lease,
    });
    const trip = setTimeout(() => { void lease.preempt(1, 'guard_tripped', 'test guard').catch(() => {}); }, 10);
    const result = await flow.run({
      steps: [{
        op: 'guard', invariants: [{ id: 'hp', when: true }],
        body: [{ op: 'call', action: 'x' }],
        onTrip: [{ op: 'call', action: 'cleanup' }],
      }],
    });
    clearTimeout(trip);
    expect(result.controlStatus).toBe('interrupted');
    expect(result.reason).toBe('guard_tripped');
    expect(cleanupRan).toBe(false);
    expect(body.stopCalls).toBeGreaterThan(0);
  });
  it('gives guard onTrip a fresh non-aborted cleanup signal', async () => {
    const store = new FakeStore([]);
    const body = new FakeBodyPort();
    body.stopGate = new Promise((resolve) => setTimeout(resolve, 60));
    const lease = new BodyLease(body);
    let cleanupAborted: boolean | undefined;
    let cleanupAt = 0;
    const flow = new FlowEvaluator({
      store: store as unknown as WorldStore,
      actions: {
        names: ['x', 'cleanup'], has: () => true,
        invoke: async (name, _args, opts) => {
          if (name === 'x') {
            await new Promise<void>((resolve) => {
              if (opts?.signal?.aborted) { resolve(); return; }
              opts?.signal?.addEventListener('abort', () => resolve(), { once: true });
            });
            return { tool: 'x', effectStatus: 'unobservable', controlStatus: 'interrupted', reason: 'guard_tripped', hud };
          }
          cleanupAborted = opts?.signal?.aborted ?? true;
          cleanupAt = Date.now();
          return actionOk(name);
        },
      },
      hud, lease,
    });
    const t0 = Date.now();
    const trip = setTimeout(() => { void lease.preempt(1, 'guard_tripped', 'test guard').catch(() => {}); }, 10);
    const result = await flow.run({
      steps: [{
        op: 'guard', invariants: [{ id: 'hp', when: true }],
        body: [{ op: 'call', action: 'x' }],
        onTrip: [{ op: 'call', action: 'cleanup' }],
      }],
    });
    clearTimeout(trip);
    expect(result.controlStatus).toBe('interrupted');
    expect(result.reason).toBe('guard_tripped');
    expect(cleanupAborted).toBe(false);
    expect(cleanupAt - t0).toBeGreaterThanOrEqual(40);
  });
  it('runs finally even when a child action throws', async () => {
    const store = new FakeStore([]);
    const calls: string[] = [];
    const flow = new FlowEvaluator({
      store: store as unknown as WorldStore,
      actions: {
        names: ['x', 'cleanup'], has: () => true,
        invoke: async (name) => { calls.push(name); if (name === 'x') throw new Error('boom'); return actionOk(name); },
      },
      hud,
    });
    await flow.run({ steps: [{ op: 'try', body: [{ op: 'call', action: 'x' }], finally: [{ op: 'call', action: 'cleanup' }] }] });
    expect(calls).toEqual(['x', 'cleanup']);
  });
});

describe('S15 execution interruption', () => {
  it('does not let for_each continue swallow an interruption', async () => {
    const store = new FakeStore([]);
    let calls = 0;
    const flow = new FlowEvaluator({
      store: store as unknown as WorldStore,
      actions: {
        names: ['x'], has: () => true,
        invoke: async () => {
          calls += 1;
          return { tool: 'x', effectStatus: 'unobservable', controlStatus: 'interrupted', reason: 'guard_tripped', hud };
        },
      },
      hud,
    });
    const result = await flow.run({
      steps: [{
        op: 'for_each', source: { array: [1, 2, 3] }, as: 'item', onItemFail: 'continue',
        body: [{ op: 'call', action: 'x' }],
      }],
    });
    expect(calls).toBe(1);
    expect(result.controlStatus).toBe('interrupted');
    expect(result.reason).toBe('guard_tripped');
  });

  it('still continues an ordinary item failure under onItemFail:continue', async () => {
    const store = new FakeStore([]);
    let calls = 0;
    const flow = new FlowEvaluator({
      store: store as unknown as WorldStore,
      actions: {
        names: ['x'], has: () => true,
        invoke: async () => {
          calls += 1;
          return { tool: 'x', effectStatus: 'fail', controlStatus: 'completed', reason: 'precondition_failed', hud };
        },
      },
      hud,
    });
    const result = await flow.run({
      steps: [{
        op: 'for_each', source: { array: [1, 2, 3] }, as: 'item', onItemFail: 'continue',
        body: [{ op: 'call', action: 'x' }],
      }],
    });
    expect(calls).toBe(3);
    expect(result.effectStatus).toBe('no_op');
    expect(result.controlStatus).toBe('completed');
  });

  it('still runs try.catch for an ordinary failure', async () => {
    const store = new FakeStore([]);
    const calls: string[] = [];
    const flow = new FlowEvaluator({
      store: store as unknown as WorldStore,
      actions: {
        names: ['x', 'catch'], has: () => true,
        invoke: async (name) => {
          calls.push(name);
          return name === 'x'
            ? { tool: 'x', effectStatus: 'fail', controlStatus: 'completed', reason: 'precondition_failed', hud }
            : actionOk('catch');
        },
      },
      hud,
    });
    const result = await flow.run({
      steps: [{ op: 'try', body: [{ op: 'call', action: 'x' }], catch: [{ op: 'call', action: 'catch' }] }],
    });
    expect(calls).toEqual(['x', 'catch']);
    expect(result.controlStatus).toBe('completed');
  });

  it('does not let try.catch turn an interruption into a pass', async () => {
    const store = new FakeStore([]);
    const calls: string[] = [];
    const flow = new FlowEvaluator({
      store: store as unknown as WorldStore,
      actions: {
        names: ['x', 'catch'], has: () => true,
        invoke: async (name) => {
          calls.push(name);
          return name === 'x'
            ? { tool: 'x', effectStatus: 'unobservable', controlStatus: 'interrupted', reason: 'guard_tripped', hud }
            : actionOk('catch');
        },
      },
      hud,
    });
    const result = await flow.run({
      steps: [{ op: 'try', body: [{ op: 'call', action: 'x' }], catch: [{ op: 'call', action: 'catch' }] }],
    });
    expect(calls).toEqual(['x']);
    expect(result.controlStatus).toBe('interrupted');
    expect(result.reason).toBe('guard_tripped');
  });
});

describe('S15 armor slot mapping', () => {
  it('clicks the player-menu armor slot instead of the inventory fact index', async () => {
    const store = new FakeStore([{ invSlot: 0, item: 'minecraft:iron_helmet', count: 1 }]);
    const kernel = new FakeKernel(store);
    const stdlib = new StdlibActions(kernel as never, store as unknown as WorldStore);
    const result = await stdlib.invoke('act.inv.equip', { item: 'minecraft:iron_helmet', dest: 'head' });
    expect(result.effectStatus).toBe('pass');
    expect(kernel.calls).toEqual(['36:left', '5:left']);
    expect(store.inventory.value.find((s) => s.invSlot === 39)?.item).toBe('minecraft:iron_helmet');
  });
});

describe('S15 stdlib no-op regressions', () => {
  it('reports no_op for an empty collect and when the target item is already equipped', async () => {
    const store = new FakeStore([{ invSlot: 0, item: 'minecraft:stone', count: 8 }]);
    store.self.value.mainHand = { item: 'minecraft:stone', count: 8 };
    const stdlib = new StdlibActions(new FakeKernel(store) as never, store as unknown as WorldStore);
    const collected = await stdlib.invoke('act.inv.collect', { radius: 8 });
    expect(collected.effectStatus).toBe('no_op');
    const equipped = await stdlib.invoke('act.inv.equip', { item: 'minecraft:stone' });
    expect(equipped.effectStatus).toBe('no_op');
  });
});

describe('S15 flow HUD and effect evidence regressions', () => {
  it('keeps startup and child alerts once and uses the latest child state', async () => {
    const store = new FakeStore([]);
    let calls = 0;
    const invoker: FlowActionInvoker = {
      names: ['obs.look', 'obs.inventory'],
      has: () => true,
      invoke: async (name) => {
        calls += 1;
        return name === 'obs.look'
          ? { tool: name, effectStatus: 'pass', controlStatus: 'completed', hud: hudAt(101, [alert('child', 101)]) }
          : { tool: name, effectStatus: 'pass', controlStatus: 'completed', hud: hudAt(102, []) };
      },
    };
    const flow = new FlowEvaluator({
      store: store as unknown as WorldStore,
      actions: invoker,
      hud: hudAt(100, [alert('startup', 100)]),
    });
    const result = await flow.run({ steps: [
      { op: 'call', action: 'obs.look' },
      { op: 'call', action: 'obs.inventory' },
    ] });
    expect(calls).toBe(2);
    expect(result.hud?.tick).toBe(102);
    expect(result.hud?.alerts.map((a) => a.watchId).sort()).toEqual(['child', 'startup']);
  });

  it('keeps accumulated alerts on a failed child', async () => {
    const store = new FakeStore([]);
    const invoker: FlowActionInvoker = {
      names: ['obs.look', 'obs.inventory'],
      has: () => true,
      invoke: async (name) => name === 'obs.look'
        ? { tool: name, effectStatus: 'pass', controlStatus: 'completed', hud: hudAt(101, [alert('child', 101)]) }
        : { tool: name, effectStatus: 'unobservable', controlStatus: 'blocked', reason: 'precondition_failed', reasonDetail: 'read failed', hud: hudAt(102, []) },
    };
    const flow = new FlowEvaluator({
      store: store as unknown as WorldStore,
      actions: invoker,
      hud: hudAt(100, [alert('startup', 100)]),
    });
    const result = await flow.run({ steps: [
      { op: 'call', action: 'obs.look' },
      { op: 'call', action: 'obs.inventory' },
    ] });
    expect(result.effectStatus).toBe('unobservable');
    expect(result.hud?.tick).toBe(102);
    expect(result.hud?.alerts.map((a) => a.watchId).sort()).toEqual(['child', 'startup']);
  });

  it('does not let reads or a nested no-op become positive flow evidence', async () => {
    const store = new FakeStore([]);
    const read = new FlowEvaluator({
      store: store as unknown as WorldStore,
      actions: { names: ['obs.inventory'], has: () => true, invoke: async () => actionOk('obs.inventory') },
      hud,
    });
    expect((await read.run({ steps: [{ op: 'call', action: 'obs.inventory' }] })).effectStatus).toBe('no_op');

    const nested = new FlowEvaluator({
      store: store as unknown as WorldStore,
      actions: { names: [], has: () => false, invoke: async () => actionFail('inner', 'unused') },
      hud,
    });
    nested.define({ name: 'inner', steps: [{ op: 'let', name: 'x', value: 1 }] });
    expect((await nested.run({ steps: [{ op: 'call', action: 'inner' }] })).effectStatus).toBe('no_op');
  });

  it('accepts an authoritative delta as positive evidence', async () => {
    const store = new FakeStore([]);
    const delta: WorldDelta = {
      span: { fromTick: 100, toTick: 101, elapsedMs: 1 },
      blocks: { changes: [{ pos: [0, 64, 0], before: { id: 'minecraft:stone' }, after: { id: 'minecraft:air' }, actor: 'Agent' }] },
      inventory: { slotDiffs: [], netCounts: {} },
      drops: { spawned: [], remainingNearby: [] },
      entities: { damaged: [], killed: [] },
      self: { hpDelta: 0, foodDelta: 0, airTicksDelta: 0 },
    };
    const flow = new FlowEvaluator({
      store: store as unknown as WorldStore,
      actions: {
        names: ['act.test'], has: () => true,
        invoke: async () => ({ tool: 'act.test', effectStatus: 'pass', controlStatus: 'completed', delta, hud }),
      },
      hud,
    });
    expect((await flow.run({ steps: [{ op: 'call', action: 'act.test' }] })).effectStatus).toBe('pass');
  });

  it('uses pre-compaction state evidence but not a truncated marker', async () => {
    const store = new FakeStore([]);
    const full = worldDelta([2, 64, 0], 'minecraft:air', 'minecraft:stone');
    const compact = formatReport({
      tool: 'act.test',
      effectStatus: 'pass',
      controlStatus: 'completed',
      delta: full,
      evidence: [{ claim: 'state_changed', source: 'authoritative', value: true }],
      hud,
    }, 'compact');
    expect(compact.delta?.blocks.changes).toEqual([]);
    const flow = new FlowEvaluator({
      store: store as unknown as WorldStore,
      actions: { names: ['act.test'], has: () => true, invoke: async () => compact },
      hud,
    });
    expect((await flow.run({ steps: [{ op: 'call', action: 'act.test' }] }, {}, 'compact')).effectStatus).toBe('pass');

    const truncatedOnly: WorldDelta = {
      ...full,
      blocks: { changes: [], truncated: { total: 12, summary: { 'minecraft:stone->minecraft:air': 12 } } },
    };
    expect(deltaHasChange(truncatedOnly)).toBe(false);
  });
});


describe('S15 batch3 Flow assert and full-flow delta', () => {
  it('re-evaluates an assert after recovery and only continues when it holds', async () => {
    const store = new FakeStore([]);
    const flow = new FlowEvaluator({
      store: store as unknown as WorldStore,
      actions: { names: [], has: () => false, invoke: async () => actionFail('unused', 'unused') },
      hud,
    });
    const recovered = await flow.run({ steps: [
      { op: 'let', name: 'ready', value: false },
      { op: 'assert', predicate: { var: 'ready' }, onFail: 'recover', recover: [{ op: 'let', name: 'ready', value: true }] },
      { op: 'let', name: 'continued', value: 1 },
    ] });
    expect(recovered.controlStatus).toBe('completed');
    expect(recovered.effectStatus).toBe('no_op');

    const stillFalse = await flow.run({ steps: [
      { op: 'assert', predicate: false, onFail: 'recover', recover: [{ op: 'let', name: 'x', value: 1 }] },
    ] });
    expect(stillFalse.controlStatus).toBe('completed');
    expect(stillFalse.effectStatus).toBe('fail');
    expect(stillFalse.reason).toBe('effect_not_observed');

    const unknown = await flow.run({ steps: [
      { op: 'assert', predicate: { op: 'not', args: [1] }, onFail: 'recover', recover: [{ op: 'let', name: 'x', value: 1 }] },
    ] });
    expect(unknown.controlStatus).toBe('completed');
    expect(unknown.effectStatus).toBe('unobservable');
    expect(unknown.reason).toBe('insufficient_evidence');
  });

  it('applies the same three-valued rule to a subflow postcondition', async () => {
    const store = new FakeStore([]);
    const flow = new FlowEvaluator({
      store: store as unknown as WorldStore,
      actions: { names: [], has: () => false, invoke: async () => actionFail('unused', 'unused') },
      hud,
    });
    flow.define({ name: 'inner', steps: [{ op: 'let', name: 'x', value: 1 }], postconditions: [{ op: 'not', args: [1] }] });
    const result = await flow.run({ steps: [{ op: 'call', action: 'inner' }] });
    expect(result.controlStatus).toBe('completed');
    expect(result.effectStatus).toBe('unobservable');
    expect(result.reason).toBe('insufficient_evidence');
  });

  it('keeps subflow preconditions and postconditions on the top-level tri rule', async () => {
    const store = new FakeStore([]);
    const flow = new FlowEvaluator({
      store: store as unknown as WorldStore,
      actions: { names: [], has: () => false, invoke: async () => actionFail('unused', 'unused') },
      hud,
    });
    flow.define({ name: 'inner_pre_unknown', preconditions: [{ op: 'not', args: [1] }], steps: [{ op: 'let', name: 'x', value: 1 }] });
    const preUnknown = await flow.run({ steps: [{ op: 'call', action: 'inner_pre_unknown' }] });
    expect(preUnknown.effectStatus).toBe('unobservable');
    expect(preUnknown.controlStatus).toBe('blocked');
    expect(preUnknown.reason).toBe('insufficient_evidence');

    flow.define({ name: 'inner_post_false', steps: [{ op: 'let', name: 'x', value: 1 }], postconditions: [false] });
    const postFalse = await flow.run({ steps: [{ op: 'call', action: 'inner_post_false' }] });
    expect(postFalse.effectStatus).toBe('fail');
    expect(postFalse.controlStatus).toBe('completed');
    expect(postFalse.reason).toBe('effect_not_observed');
  });

  it('uses the full StateDiffEngine delta to distinguish real change from no_op', async () => {
    const world = kernelWorld();
    await world.store.bootstrap();
    world.bus.start();
    const flow = new FlowEvaluator({
      store: world.store,
      actions: {
        names: ['test.mutate', 'test.read'],
        has: (name) => name === 'test.mutate' || name === 'test.read',
        invoke: async (name) => {
          const pos: Vec3 = name === 'test.read' ? [1, 64, 0] : [0, 64, 0];
          world.port.frames.push({
            kind: 'block_changed', seq: name === 'test.read' ? 2 : 1, tick: 101, dimension: 'minecraft:overworld',
            pos, before: { id: 'minecraft:stone' }, after: { id: 'minecraft:air' }, actor: name === 'test.read' ? 'OtherPlayer' : 'Agent',
          });
          await new Promise((resolve) => setTimeout(resolve, 30));
          if (name === 'test.read') return { ...actionOk(name), controlOnly: true };
          return { ...actionOk(name), evidence: [{ claim: 'state_changed', source: 'authoritative' as const, value: true }] };
        },
      },
      hud,
    });
    const changed = await flow.run({ steps: [{ op: 'call', action: 'test.mutate' }] });
    expect(changed.effectStatus).toBe('pass');
    expect(changed.delta?.blocks.changes.some((change) => change.pos[0] === 0 && change.pos[1] === 64)).toBe(true);

    const unchanged = await flow.run({ steps: [{ op: 'let', name: 'x', value: 1 }] });
    expect(unchanged.controlStatus).toBe('completed');
    expect(unchanged.effectStatus).toBe('no_op');

    const readOnly = await flow.run({ steps: [{ op: 'call', action: 'test.read' }] });
    expect(readOnly.controlStatus).toBe('completed');
    expect(readOnly.effectStatus).toBe('no_op');
    expect(readOnly.delta?.blocks.changes.some((change) => change.actor === 'OtherPlayer')).toBe(true);
    world.bus.stop();
    world.store.stop();
  });
});

describe('S15 L2 craft and farm target regressions', () => {
  class CraftStore extends FakeStore {
    response: RecipesResponse = { fuelTicks: {}, recipes: [] };
    override recipes(): Promise<MaybeFact<RecipesResponse>> {
      return Promise.resolve({ value: this.response, source: 'authoritative', observedTick: 100, coverage: { loaded: true, truncated: false } });
    }
  }

  class CraftKernel extends FakeKernel {
    grid = new Map<number, number>();
    carried: { item: string; count: number } | null = null;
    blockedGrid = false;
    blockClose = false;
    readonly clickLog: string[] = [];
    constructor(private readonly craftStore: CraftStore) { super(craftStore); }
    override async close(): Promise<ActionResult> {
      if (this.blockClose) return actionFail('body.window.close', 'close blocked');
      return super.close();
    }
    private setCarried(carried: { item: string; count: number } | null): void {
      this.carried = carried;
      this.craftStore.window.value = { ...this.craftStore.window.value, carried };
    }
    override async returnCursor(menuSlot?: number): Promise<ActionResult> {
      const inv = this.craftStore.inventory.value;
      const invSlot = menuSlot === undefined ? 0 : menuSlot >= 36 && menuSlot <= 44 ? menuSlot - 36 : menuSlot;
      if (this.carried) {
        const existing = inv.find((s) => s.invSlot === invSlot);
        if (existing) existing.count += this.carried.count;
        else inv.push({ invSlot, ...this.carried });
        this.setCarried(null);
      }
      return actionOk('body.window.return_cursor');
    }
    override async click(menuSlot: number, mode: string): Promise<ActionResult> {
      this.clickLog.push(`${menuSlot}:${mode}`);
      if (this.blockedGrid && menuSlot >= 1 && menuSlot <= 4 && mode === 'right') {
        return actionFail('body.window.click', 'grid click blocked');
      }
      const inv = this.craftStore.inventory.value;
      if (menuSlot === 0 && mode === 'shift_left') {
        const out = inv.find((s) => s.invSlot === 2);
        if (out) out.count += 1;
        else inv.push({ invSlot: 2, item: 'minecraft:out', count: 1 });
        return actionOk('body.window.click');
      }
      if (menuSlot >= 36 && menuSlot <= 44 && mode === 'left') {
        const invSlot = menuSlot - 36;
        if (this.carried) {
          const existing = inv.find((s) => s.invSlot === invSlot);
          if (existing) existing.count += this.carried.count;
          else inv.push({ ...this.carried, invSlot });
          this.setCarried(null);
        } else {
          const index = inv.findIndex((s) => s.invSlot === invSlot);
          if (index >= 0) {
            const [stack] = inv.splice(index, 1);
            this.setCarried({ item: stack!.item, count: stack!.count });
          }
        }
        return actionOk('body.window.click');
      }
      if (menuSlot >= 1 && menuSlot <= 4 && mode === 'right' && this.carried) {
        this.grid.set(menuSlot, (this.grid.get(menuSlot) ?? 0) + 1);
        const remaining = this.carried.count - 1;
        this.setCarried(remaining > 0 ? { item: this.carried.item, count: remaining } : null);
      }
      return actionOk('body.window.click');
    }
  }

  class FailingDistributeKernel extends FakeKernel {
    carried: { item: string; count: number } | null = null;
    constructor(private readonly distributeStore: FakeStore) { super(distributeStore); }
    private setCarried(carried: { item: string; count: number } | null): void {
      this.carried = carried;
      this.distributeStore.window.value = { ...this.distributeStore.window.value, carried };
    }
    override async returnCursor(): Promise<ActionResult> {
      const inv = this.distributeStore.inventory.value;
      if (this.carried) {
        inv.push({ invSlot: 9, ...this.carried });
        this.setCarried(null);
      }
      return actionOk('body.window.return_cursor');
    }
    override async click(menuSlot: number, mode: string): Promise<ActionResult> {
      const inv = this.distributeStore.inventory.value;
      if (menuSlot === 36 && mode === 'right') throw new Error('grid rejected');
      if (menuSlot === 9 && mode === 'left') {
        if (this.carried) {
          inv.push({ invSlot: 9, ...this.carried });
          this.setCarried(null);
        } else {
          const index = inv.findIndex((s) => s.invSlot === 9);
          if (index >= 0) {
            const [stack] = inv.splice(index, 1);
            this.setCarried({ item: stack!.item, count: stack!.count });
          }
        }
      } else if (menuSlot === 36 && mode === 'left' && this.carried) {
        inv.push({ invSlot: 0, ...this.carried });
        this.setCarried(null);
      }
      return actionOk('body.window.click');
    }
  }

  it('clears the cursor in distribute even when a later grid click fails', async () => {
    const store = new FakeStore([{ invSlot: 9, item: 'minecraft:stone', count: 4 }]);
    const kernel = new FailingDistributeKernel(store);
    const stdlib = new StdlibActions(kernel as never, store as unknown as WorldStore);
    await stdlib.invoke('act.inv.distribute', { item: 'minecraft:stone', layout: [{ slot: 0, count: 2 }] });
    expect(store.window.value.carried).toBeNull();
  });

  it('stops after a blocked grid receipt and never clicks the result slot', async () => {
    const store = new CraftStore([{ invSlot: 0, item: 'minecraft:planks', count: 4 }]);
    store.response = {
      fuelTicks: {},
      recipes: [{
        kind: 'crafting_shapeless',
        result: { item: 'minecraft:out', count: 1 },
        requiresTable: false,
        ingredients: [{ items: ['minecraft:planks'], count: 4 }],
      }],
    };
    const kernel = new CraftKernel(store);
    kernel.blockedGrid = true;
    const stdlib = new StdlibActions(kernel as never, store as unknown as WorldStore);
    const result = await stdlib.invoke('act.work.craft', { item: 'minecraft:out', count: 1 });
    expect(result.controlStatus).not.toBe('completed');
    expect(kernel.clickLog.filter((entry) => entry.endsWith(':right'))).toHaveLength(1);
    expect(kernel.clickLog.some((entry) => entry === '0:shift_left')).toBe(false);
    expect(store.window.value.carried).toBeNull();
  });

  it('marks a gained craft as not closed when the close receipt is blocked', async () => {
    const store = new CraftStore([{ invSlot: 0, item: 'minecraft:planks', count: 4 }]);
    store.response = {
      fuelTicks: {},
      recipes: [{
        kind: 'crafting_shaped',
        result: { item: 'minecraft:out', count: 1 },
        requiresTable: true,
        width: 2,
        height: 2,
        ingredients: [{ slot: 0, items: ['minecraft:planks'], count: 4 }],
      }],
    };
    const kernel = new CraftKernel(store);
    kernel.blockClose = true;
    const stdlib = new StdlibActions(kernel as never, store as unknown as WorldStore);
    const result = await stdlib.invoke('act.work.craft', {
      item: 'minecraft:out',
      count: 1,
      table: { kind: 'cell', pos: [0, 64, 0] },
    });
    expect(result.effectStatus).toBe('ambiguous');
    expect(result.reasonDetail).toBe('window close not confirmed');
    expect(result.data).toMatchObject({ item: 'minecraft:out', gained: 1, windowClosed: false });
    expect(store.window.value.windowId).toBe(1);
  });

  it('fills one recipe slot from several inventory stacks', async () => {
    const store = new CraftStore([
      { invSlot: 0, item: 'minecraft:planks', count: 2 },
      { invSlot: 1, item: 'minecraft:planks', count: 2 },
    ]);
    store.response = {
      fuelTicks: {},
      recipes: [{
        kind: 'crafting_shapeless',
        result: { item: 'minecraft:out', count: 1 },
        requiresTable: false,
        ingredients: [{ items: ['minecraft:planks'], count: 4 }],
      }],
    };
    const kernel = new CraftKernel(store);
    const stdlib = new StdlibActions(kernel as never, store as unknown as WorldStore);
    const result = await stdlib.invoke('act.work.craft', { item: 'minecraft:out', count: 1 });
    expect(result.effectStatus).toBe('pass');
    expect(kernel.grid.get(1)).toBe(4);
    expect(store.window.value.carried).toBeNull();
  });

  class DelayedStopKernel extends FakeKernel {
    carried: { item: string; count: number } | null = null;
    preempted = false;
    stopAckAt = 0;
    cleanupAt = 0;
    constructor(private readonly stopStore: FakeStore, private readonly lease: BodyLease) { super(stopStore); }
    private setCarried(carried: { item: string; count: number } | null): void {
      this.carried = carried;
      this.stopStore.window.value = { ...this.stopStore.window.value, carried };
    }
    override async returnCursor(): Promise<ActionResult> {
      const inv = this.stopStore.inventory.value;
      if (this.carried) {
        this.cleanupAt = Date.now();
        inv.push({ invSlot: 9, ...this.carried });
        this.setCarried(null);
      }
      return actionOk('body.window.return_cursor');
    }
    override async click(menuSlot: number, mode: string): Promise<ActionResult> {
      const inv = this.stopStore.inventory.value;
      if (menuSlot === 9 && mode === 'left') {
        if (this.carried) {
          if (this.preempted) this.cleanupAt = Date.now();
          inv.push({ invSlot: 9, ...this.carried });
          this.setCarried(null);
        } else {
          const index = inv.findIndex((s) => s.invSlot === 9);
          if (index >= 0) {
            const [stack] = inv.splice(index, 1);
            this.setCarried({ item: stack!.item, count: stack!.count });
          }
        }
        return actionOk('body.window.click');
      }
      if (menuSlot === 36 && mode === 'right' && !this.preempted) {
        this.preempted = true;
        await this.lease.preempt(1, 'guard_tripped', 'test guard');
        return actionOk('body.window.click');
      }
      if (menuSlot === 36 && mode === 'left' && this.carried) {
        this.cleanupAt = Date.now();
        inv.push({ invSlot: 0, ...this.carried });
        this.setCarried(null);
      }
      return actionOk('body.window.click');
    }
  }

  it('waits for the physical stop acknowledgement before returning a cursor', async () => {
    const store = new FakeStore([{ invSlot: 9, item: 'minecraft:stone', count: 4 }]);
    const body = new FakeBodyPort();
    body.stopGate = new Promise<void>((resolve) => {
      setTimeout(() => { kernel.stopAckAt = Date.now(); resolve(); }, 60);
    });
    const lease = new BodyLease(body);
    const kernel = new DelayedStopKernel(store, lease);
    const stdlib = new StdlibActions(kernel as never, store as unknown as WorldStore, lease);
    await stdlib.invoke('act.inv.distribute', { item: 'minecraft:stone', layout: [{ slot: 0, count: 2 }] });
    expect(kernel.stopAckAt).toBeGreaterThan(0);
    expect(kernel.cleanupAt).toBeGreaterThanOrEqual(kernel.stopAckAt);
    expect(store.window.value.carried).toBeNull();
  });

  class FarmStore extends FakeStore {
    override blockAt(pos: Vec3): MaybeFact<BlockSpec> {
      const spec = this.blocks.get(pos.join(',')) ?? { id: 'minecraft:air' };
      return { value: spec, source: 'authoritative', observedTick: 100, coverage: { loaded: true, truncated: false } };
    }
  }

  class FarmKernel extends FakeKernel {
    constructor(private readonly farmStore: FarmStore) { super(farmStore); }
    override async select(): Promise<ActionResult> {
      this.farmStore.self.value.mainHand = { item: 'minecraft:wheat_seeds', count: 1 };
      return actionOk('body.hand.select');
    }
    override async useBlock(pos: Vec3): Promise<ActionResult> {
      this.farmStore.blocks.set(`${pos[0]},${pos[1] + 1},${pos[2]}`, { id: 'minecraft:wheat' });
      return actionOk('body.hand.use_block');
    }
  }

  it('uses the real L1 return primitive after a guard preemption and keeps guard_tripped', async () => {
    const world = kernelWorld();
    await world.store.bootstrap();
    world.bus.start();
    const rawBody = new FakeBodyPort();
    let seq = 0;
    let carried: { item: string; count: number } | null = null;
    const inv = new Map<number, { item: string; count: number }>();
    for (const stack of world.store.inventory?.value ?? []) inv.set(stack.invSlot, { item: stack.item, count: stack.count });
    const window = (): WindowState => ({
      windowId: 0,
      type: 'minecraft:inventory',
      carried,
      slots: Array.from({ length: 36 }, (_, i) => ({
        menuSlot: i < 9 ? 36 + i : i,
        section: i < 9 ? 'hotbar' as const : 'main' as const,
        invIndex: i,
        stack: inv.get(i) ?? null,
      })),
    });
    const pushWindow = (): void => {
      world.port.frames.push({ kind: 'window_changed', seq: ++seq, tick: 200 + seq, window: window() });
    };
    const pushSlot = (invSlot: number, before: { item: string; count: number } | null, after: { item: string; count: number } | null): void => {
      world.port.frames.push({ kind: 'inventory_changed', seq: ++seq, tick: 200 + seq, slotDiffs: [{ invSlot, before, after }] });
    };
    pushWindow();
    let preempted = false;
    let cleanupTickPushed = false;
    let runtime: KernelRuntime;
    let removeGuard: (() => void) | undefined;
    const body = new Proxy(rawBody, {
      get: (target, prop) => {
        if (prop === 'window') {
          return {
            ...target.window,
            click: async (menuSlot: number, mode: string): Promise<{ accepted: boolean; code: 'ok' }> => {
              if (menuSlot === 10 && mode === 'right' && !preempted) {
                preempted = true;
                removeGuard = runtime.guards.pushScope({
                  id: 'real-false',
                  guards: [{ id: 'hp>99', when: { op: '>', args: [{ query: { kind: 'self', field: 'hp' } }, 99] } }],
                });
                await new Promise((r) => setTimeout(r, 25));
              }
              if (preempted && menuSlot === 9 && mode === 'left' && carried && !cleanupTickPushed) {
                cleanupTickPushed = true;
                world.port.frames.push({ kind: 'self_tick', tick: 202, dimension: 'minecraft:overworld', self: selfState() });
                await new Promise((r) => setTimeout(r, 15));
              }
              const invSlot = menuSlot >= 36 && menuSlot <= 44 ? menuSlot - 36 : menuSlot;
              if (mode === 'left') {
                if (carried) {
                  const before = inv.get(invSlot) ?? null;
                  const after = before
                    ? { ...before, count: before.count + carried.count }
                    : { item: carried.item, count: carried.count };
                  inv.set(invSlot, after);
                  pushSlot(invSlot, before, after);
                  carried = null;
                } else {
                  const before = inv.get(invSlot) ?? null;
                  if (before) {
                    carried = { ...before };
                    inv.delete(invSlot);
                    pushSlot(invSlot, before, null);
                  }
                }
              } else if (mode === 'right' && carried) {
                const before = inv.get(invSlot) ?? null;
                const after = before ? { ...before, count: before.count + 1 } : { item: carried.item, count: 1 };
                inv.set(invSlot, after);
                pushSlot(invSlot, before, after);
                carried = { ...carried, count: carried.count - 1 };
                if (carried.count <= 0) carried = null;
              }
              pushWindow();
              return { accepted: true, code: 'ok' };
            },
          };
        }
        const value = Reflect.get(target, prop);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    runtime = new KernelRuntime({ store: world.store, body });
    runtime.start();
    const stdlib = new StdlibActions(runtime.l1 as never, world.store as unknown as WorldStore, runtime.lease);
    const result = await stdlib.invoke('act.inv.distribute', {
      item: 'minecraft:stone',
      layout: [{ slot: 10, count: 2 }],
    });
    expect(preempted).toBe(true);
    expect(cleanupTickPushed).toBe(true);
    expect(result.reason).toBe('guard_tripped');
    expect(carried).toBeNull();
    expect(world.store.inventory?.value.filter((s) => s.item === 'minecraft:stone').reduce((n, s) => n + s.count, 0)).toBe(24);
    expect(runtime.lease.idle).toBe(true);
    removeGuard?.();
    runtime.stop();
    world.bus.stop();
    world.store.stop();
  });

  it('checks the crop cell above the farmland target', async () => {
    const store = new FarmStore([{ invSlot: 0, item: 'minecraft:wheat_seeds', count: 1 }]);
    store.blocks.set('0,64,0', { id: 'minecraft:farmland' });
    const stdlib = new StdlibActions(new FarmKernel(store) as never, store as unknown as WorldStore);
    const result = await stdlib.invoke('act.farm.plant', { target: { kind: 'cell', pos: [0, 64, 0] }, seed: 'minecraft:wheat_seeds' });
    expect(result.effectStatus).toBe('pass');
    expect(result.data).toMatchObject({ crop: 'minecraft:wheat', cropPos: [0, 65, 0] });
  });
});


describe('S15 L2 interaction and furnace regressions', () => {
  class ToolKernel extends FakeKernel {
    readonly selected: number[] = [];
    constructor(private readonly toolStore: FakeStore) { super(toolStore); }
    override async select(slot: number): Promise<ActionResult> {
      this.selected.push(slot);
      const stack = this.toolStore.inventory.value.find((s) => s.invSlot === slot);
      if (stack) this.toolStore.self.value.mainHand = { item: stack.item, count: 1, ...(stack.meta ? { meta: stack.meta } : {}) };
      return actionOk('body.hand.select');
    }
    override async mine(pos: Vec3): Promise<ActionResult> {
      this.toolStore.blocks.set(pos.join(','), { id: 'minecraft:air' });
      return actionOk('body.hand.mine');
    }
  }

  it('chooses an axe for a log instead of a pickaxe', async () => {
    const store = new FakeStore([
      { invSlot: 0, item: 'minecraft:iron_pickaxe', count: 1 },
      { invSlot: 1, item: 'minecraft:iron_axe', count: 1 },
    ]);
    store.blocks.set('0,64,0', { id: 'minecraft:stripped_oak_log' });
    const kernel = new ToolKernel(store);
    const stdlib = new StdlibActions(kernel as never, store as unknown as WorldStore);
    const result = await stdlib.invoke('act.block.mine', { target: { kind: 'cell', pos: [0, 64, 0] } });
    expect(result.effectStatus).toBe('pass');
    expect(kernel.selected).toContain(1);
    expect(store.self.value.mainHand?.item).toBe('minecraft:iron_axe');
  });

  it('rejects a target adjacent to a hazard before mining', async () => {
    const store = new FakeStore([]);
    store.blocks.set('0,64,0', { id: 'minecraft:stone' });
    store.blocks.set('0,65,0', { id: 'minecraft:lava' });
    store.hazards = { isHazard: (b) => b.id.includes('lava'), isFluid: (b) => !!b.fluid };
    const kernel = new ToolKernel(store);
    const stdlib = new StdlibActions(kernel as never, store as unknown as WorldStore);
    const result = await stdlib.invoke('act.block.mine', { target: { kind: 'cell', pos: [0, 64, 0] } });
    expect(result.reason).toBe('blocked_by_obstacle');
    expect(kernel.selected).toHaveLength(0);
  });

  class ApproachKernel extends FakeKernel {
    readonly walked: Vec3[] = [];
    constructor(private readonly approachStore: FakeStore) { super(approachStore); }
    override async walk(target: Target): Promise<ActionResult> {
      if (target.kind === 'cell') this.walked.push(target.pos);
      return actionOk('body.motion.walk');
    }
  }

  it('approaches a distant furnace before opening it', async () => {
    const store = new FakeStore([{ invSlot: 0, item: 'minecraft:raw_iron', count: 1 }, { invSlot: 1, item: 'minecraft:oak_log', count: 1 }]);
    store.blocks.set('10,64,0', { id: 'minecraft:furnace', props: { lit: 'false' } });
    store.window.value = {
      windowId: 2, type: 'minecraft:furnace', carried: null,
      slots: [
        { menuSlot: 0, section: 'input', stack: null },
        { menuSlot: 1, section: 'fuel', stack: null },
        { menuSlot: 2, section: 'output', stack: null },
      ],
    };
    const kernel = new ApproachKernel(store);
    const stdlib = new StdlibActions(kernel as never, store as unknown as WorldStore);
    const result = await stdlib.invoke('act.work.smelt_load', {
      target: { kind: 'cell', pos: [10, 64, 0] },
      input: { item: 'minecraft:raw_iron', count: 1 },
    });
    expect(result.effectStatus).toBe('pass');
    expect(kernel.walked).toContainEqual([10, 64, 0]);
  });

  it('uses blast-furnace recipe timing and matches its own lit predicate', async () => {
    const store = new FakeStore([{ invSlot: 0, item: 'minecraft:raw_iron', count: 1 }, { invSlot: 1, item: 'minecraft:coal', count: 1 }]);
    store.blocks.set('0,64,0', { id: 'minecraft:blast_furnace', props: { lit: 'false' } });
    store.window.value = {
      windowId: 2, type: 'minecraft:blast_furnace', carried: null,
      slots: [
        { menuSlot: 0, section: 'input', stack: null },
        { menuSlot: 1, section: 'fuel', stack: null },
        { menuSlot: 2, section: 'output', stack: null },
      ],
    };
    const kernel = new FakeKernel(store);
    const stdlib = new StdlibActions(kernel as never, store as unknown as WorldStore);
    const result = await stdlib.invoke('act.work.smelt_load', {
      target: { kind: 'cell', pos: [0, 64, 0] },
      input: { item: 'minecraft:raw_iron', count: 1 },
    });
    expect(result.effectStatus).toBe('pass');
    expect(result.data).toMatchObject({ expectedTicks: 100, furnace: 'minecraft:blast_furnace', recipeKind: 'blasting' });
    const spec = kernel.watches[0]!.spec as { branches: Array<{ predicate?: { query?: { expect?: { object?: { id?: string } } } } }> };
    expect(spec.branches[1]!.predicate?.query?.expect?.object?.id).toBe('minecraft:blast_furnace');
  });

  class WalkRecordKernel extends FakeKernel {
    readonly walked: Vec3[] = [];
    constructor(private readonly walkStore: FakeStore) { super(walkStore); }
    override async walk(target: Target): Promise<ActionResult> {
      if (target.kind === 'cell') this.walked.push(target.pos);
      return actionOk('body.motion.walk');
    }
    override async select(slot: number): Promise<ActionResult> {
      const stack = this.walkStore.inventory.value.find((s) => s.invSlot === slot);
      if (stack) this.walkStore.self.value.mainHand = { item: stack.item, count: 1, ...(stack.meta ? { meta: stack.meta } : {}) };
      return actionOk('body.hand.select');
    }
  }

  it('does not walk for a mine target already within the 4.5 reach trigger', async () => {
    const store = new FakeStore([{ invSlot: 0, item: 'minecraft:iron_axe', count: 1 }]);
    store.blocks.set('4,64,0', { id: 'minecraft:stripped_oak_log' });
    const kernel = new WalkRecordKernel(store);
    kernel.mine = async (pos: Vec3) => { store.blocks.set(pos.join(','), { id: 'minecraft:air' }); return actionOk('body.hand.mine'); };
    const stdlib = new StdlibActions(kernel as never, store as unknown as WorldStore);
    const result = await stdlib.invoke('act.block.mine', { target: { kind: 'cell', pos: [4, 64, 0] } });
    expect(result.effectStatus).toBe('pass');
    expect(kernel.walked).toHaveLength(0);
  });

  it('returns no_op for an already matching distant placement without walking', async () => {
    const store = new FakeStore([]);
    store.blocks.set('8,64,0', { id: 'minecraft:stone' });
    const kernel = new WalkRecordKernel(store);
    const stdlib = new StdlibActions(kernel as never, store as unknown as WorldStore);
    const result = await stdlib.invoke('act.block.place', { target: { kind: 'cell', pos: [8, 64, 0] }, block: { id: 'minecraft:stone' } });
    expect(result.effectStatus).toBe('no_op');
    expect(kernel.walked).toHaveLength(0);
  });

  class TradeStore extends FakeStore {
    entities = new Map<number, { id: number; type: string; pos: Vec3; dist: number }>([[7, { id: 7, type: 'minecraft:villager', pos: [8.5, 64, 0.5], dist: 8 }]]);
    override entityList(): never[] { return []; }
  }

  class TradeKernel extends WalkRecordKernel {
    override async useEntity(): Promise<ActionResult> {
      this.tradeStore.window.value = { windowId: 1, type: 'minecraft:merchant', carried: null, slots: [] };
      return actionOk('body.hand.use_entity');
    }
    constructor(private readonly tradeStore: TradeStore) { super(tradeStore); }
  }

  it('approaches an observed distant villager before useEntity', async () => {
    const store = new TradeStore([]);
    const kernel = new TradeKernel(store);
    const stdlib = new StdlibActions(kernel as never, store as unknown as WorldStore);
    await stdlib.invoke('act.work.trade', { entityId: 7, index: 0 });
    expect(kernel.walked).toContainEqual([8, 64, 0]);
  });

  class TransitionKernel extends WalkRecordKernel {
    override async walk(target: Target): Promise<ActionResult> {
      const result = await super.walk(target);
      this.transitionStore.blocks.set('8,64,0', { id: 'minecraft:stone' });
      return result;
    }
    constructor(private readonly transitionStore: FakeStore) { super(transitionStore); }
  }

  it('re-reads a distant placement target after walking and keeps a now-matching no_op', async () => {
    const store = new FakeStore([]);
    store.blocks.set('8,64,0', { id: 'minecraft:dirt' });
    const kernel = new TransitionKernel(store);
    const stdlib = new StdlibActions(kernel as never, store as unknown as WorldStore);
    const result = await stdlib.invoke('act.block.place', {
      target: { kind: 'cell', pos: [8, 64, 0] },
      block: { id: 'minecraft:stone' },
      replaceExisting: true,
    });
    expect(result.effectStatus).toBe('no_op');
    expect(kernel.walked).toHaveLength(1);
  });

  it('walks to a 4-block furnace instead of using the 4.5 mine trigger', async () => {
    const store = new FakeStore([{ invSlot: 0, item: 'minecraft:raw_iron', count: 1 }, { invSlot: 1, item: 'minecraft:coal', count: 1 }]);
    store.blocks.set('4,64,0', { id: 'minecraft:furnace', props: { lit: 'false' } });
    store.window.value = {
      windowId: 2, type: 'minecraft:furnace', carried: null,
      slots: [
        { menuSlot: 0, section: 'input', stack: null },
        { menuSlot: 1, section: 'fuel', stack: null },
        { menuSlot: 2, section: 'output', stack: null },
      ],
    };
    const kernel = new WalkRecordKernel(store);
    const stdlib = new StdlibActions(kernel as never, store as unknown as WorldStore);
    await stdlib.invoke('act.work.smelt_load', { target: { kind: 'cell', pos: [4, 64, 0] }, input: { item: 'minecraft:raw_iron', count: 1 } });
    expect(kernel.walked).toContainEqual([4, 64, 0]);
  });

  it('falls back to hand mining a log when no axe exists', async () => {
    const store = new FakeStore([{ invSlot: 0, item: 'minecraft:bread', count: 1 }]);
    store.blocks.set('0,64,0', { id: 'minecraft:stripped_oak_log' });
    const kernel = new ToolKernel(store);
    const stdlib = new StdlibActions(kernel as never, store as unknown as WorldStore);
    const result = await stdlib.invoke('act.block.mine', { target: { kind: 'cell', pos: [0, 64, 0] } });
    expect(result.effectStatus).toBe('pass');
    expect(kernel.selected).toHaveLength(0);
  });

  it('keeps a pickaxe requirement when no pickaxe exists', async () => {
    const store = new FakeStore([]);
    store.blocks.set('0,64,0', { id: 'minecraft:stone' });
    const kernel = new ToolKernel(store);
    const stdlib = new StdlibActions(kernel as never, store as unknown as WorldStore);
    const result = await stdlib.invoke('act.block.mine', { target: { kind: 'cell', pos: [0, 64, 0] } });
    expect(result.reason).toBe('precondition_failed');
  });

  it('filters by required tier before preferring remaining durability', async () => {
    const store = new FakeStore([
      { invSlot: 0, item: 'minecraft:iron_pickaxe', count: 1, meta: { damage: 1560, maxDamage: 1561 } },
      { invSlot: 1, item: 'minecraft:stone_pickaxe', count: 1, meta: { damage: 0, maxDamage: 131 } },
    ]);
    store.tags.value.blocks = {
      'minecraft:mineable/pickaxe': ['minecraft:diamond_ore'],
      'minecraft:needs_iron_tool': ['minecraft:diamond_ore'],
    };
    store.blocks.set('0,64,0', { id: 'minecraft:diamond_ore' });
    const kernel = new ToolKernel(store);
    const stdlib = new StdlibActions(kernel as never, store as unknown as WorldStore);
    const result = await stdlib.invoke('act.block.mine', { target: { kind: 'cell', pos: [0, 64, 0] } });
    expect(result.effectStatus).toBe('pass');
    expect(kernel.selected).toEqual([0]);
  });

  it('re-equips a fresh same-id tool when the held stack is damaged', async () => {
    const store = new FakeStore([
      { invSlot: 0, item: 'minecraft:iron_pickaxe', count: 1, meta: { damage: 1560, maxDamage: 1561 } },
      { invSlot: 1, item: 'minecraft:iron_pickaxe', count: 1, meta: { damage: 0, maxDamage: 1561 } },
    ]);
    store.self.value.mainHand = { item: 'minecraft:iron_pickaxe', count: 1, meta: { damage: 1560, maxDamage: 1561 } };
    const kernel = new ToolKernel(store);
    const stdlib = new StdlibActions(kernel as never, store as unknown as WorldStore);
    const result = await stdlib.invoke('act.inv.equip', { item: 'minecraft:iron_pickaxe', bestForBlock: 'minecraft:stone' });
    expect(result.effectStatus).toBe('pass');
    expect(kernel.selected).toEqual([1]);
    expect(store.self.value.mainHand?.meta?.damage).toBe(0);
  });

  class RecipeKernel extends FakeKernel {
    query: { item: string; opts?: { includeSmelting?: boolean; byIngredient?: boolean } } | undefined;
    override async recipes(item: string, opts?: { includeSmelting?: boolean; byIngredient?: boolean }): Promise<ActionResult> {
      this.query = { item, ...(opts ? { opts } : {}) };
      return actionOk('obs.recipes', { recipes: [
        { kind: 'smelting', result: { item: 'minecraft:iron_ingot', count: 1 }, requiresTable: false, ingredients: [], cookingTicks: 200 },
        { kind: 'blasting', result: { item: 'minecraft:iron_ingot', count: 1 }, requiresTable: false, ingredients: [], cookingTicks: 37 },
      ], fuelTicks: {} });
    }
    constructor(private readonly recipeStore: FakeStore) { super(recipeStore); }
  }

  it('queries cooking recipes by ingredient and uses the returned non-default timing', async () => {
    const store = new FakeStore([{ invSlot: 0, item: 'minecraft:raw_iron', count: 1 }]);
    store.blocks.set('0,64,0', { id: 'minecraft:blast_furnace', props: { lit: 'false' } });
    store.window.value = {
      windowId: 2, type: 'minecraft:blast_furnace', carried: null,
      slots: [
        { menuSlot: 0, section: 'input', stack: null },
        { menuSlot: 1, section: 'fuel', stack: null },
        { menuSlot: 2, section: 'output', stack: null },
      ],
    };
    const kernel = new RecipeKernel(store);
    const stdlib = new StdlibActions(kernel as never, store as unknown as WorldStore);
    const result = await stdlib.invoke('act.work.smelt_load', { target: { kind: 'cell', pos: [0, 64, 0] }, input: { item: 'minecraft:raw_iron', count: 1 } });
    expect(kernel.query).toMatchObject({ item: 'minecraft:raw_iron', opts: { includeSmelting: true, byIngredient: true } });
    expect(result.data).toMatchObject({ expectedTicks: 37, recipeKind: 'blasting' });
  });

  it('uses the already-loaded input item when only fuel is supplied', async () => {
    const store = new FakeStore([{ invSlot: 1, item: 'minecraft:coal', count: 1 }]);
    store.blocks.set('0,64,0', { id: 'minecraft:blast_furnace', props: { lit: 'false' } });
    store.window.value = {
      windowId: 2, type: 'minecraft:blast_furnace', carried: null,
      slots: [
        { menuSlot: 0, section: 'input', stack: { item: 'minecraft:raw_iron', count: 2 } },
        { menuSlot: 1, section: 'fuel', stack: null },
        { menuSlot: 2, section: 'output', stack: null },
      ],
    };
    const kernel = new RecipeKernel(store);
    const stdlib = new StdlibActions(kernel as never, store as unknown as WorldStore);
    const result = await stdlib.invoke('act.work.smelt_load', {
      target: { kind: 'cell', pos: [0, 64, 0] },
      fuel: { item: 'minecraft:coal', count: 1 },
    });
    expect(kernel.query?.item).toBe('minecraft:raw_iron');
    expect(result.data).toMatchObject({ expectedTicks: 74, recipeKind: 'blasting' });
  });

  class BreakStore extends FakeStore {
    ray = { block: { pos: [1, 64, 0] as Vec3, face: 'west' as const, block: { id: 'minecraft:dirt' } } } as unknown;
    override async raycast(): Promise<MaybeFact<{ block?: unknown }>> {
      return { value: this.ray as { block?: unknown }, source: 'authoritative', observedTick: 100, coverage: { loaded: true, truncated: false } };
    }
  }

  it('checks known fluid neighbours around each breakThrough blocker', async () => {
    const store = new BreakStore([{ invSlot: 0, item: 'minecraft:iron_pickaxe', count: 1 }]);
    store.blocks.set('0,64,0', { id: 'minecraft:stone' });
    store.blocks.set('1,64,0', { id: 'minecraft:dirt' });
    store.blocks.set('2,64,0', { id: 'minecraft:water', fluid: { amount: 8, falling: false, source: true } });
    const kernel = new ToolKernel(store);
    const stdlib = new StdlibActions(kernel as never, store as unknown as WorldStore);
    const result = await stdlib.invoke('act.block.mine', { target: { kind: 'cell', pos: [0, 64, 0] }, breakThrough: true });
    expect(result.reason).toBe('blocked_by_obstacle');
    expect(store.blocks.get('1,64,0')?.id).toBe('minecraft:dirt');
  });
});
