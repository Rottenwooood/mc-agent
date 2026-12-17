import { describe, expect, it } from 'vitest';
import type {
  ActionResult,
  AmbientHud,
  BlockSpec,
  InvItemStack,
  ItemStackData,
  MaybeFact,
  PlacementEvaluation,
  PlacementRequest,
  RecipesResponse,
  Target,
  Vec3,
  WatchAlert,
  WindowState,
  WorldDelta,
} from '@mc-agent/schema';
import type { WorldStore } from '@mc-agent/world/v2';
import { StdlibActions, formatReport, stripLog } from '@mc-agent/stdlib';
import { BLUEPRINT3D, COMBAT_MELEE, FARM_CYCLE, SMELT_PIPELINE, WOOD_STRIP, FlowEvaluator, type FlowActionInvoker } from '@mc-agent/flow';
import { deltaHasChange } from '@mc-agent/schema';
import { BodyLease, KernelRuntime } from '@mc-agent/kernel';
import { FakeBodyPort } from '../helpers/fakeBody.js';
import { kernelWorld } from '../helpers/fakeWorld.js';
import { defaultPlacement, fact, selfState } from '../helpers/fakePort.js';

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
  streamEpoch = 1;
  eventSeq = 1;
  entities = new Map<number, import('@mc-agent/schema').EntityFact>();
  self = { value: { feetCell: [0, 64, 0] as Vec3, pos: [0.5, 64, 0.5] as Vec3, eyeHeight: 1.62, mainHand: null as ItemStackData | null, offHand: null as ItemStackData | null, gameMode: 'survival' as 'survival' | 'creative' | 'adventure' | 'spectator', dimension: 'minecraft:overworld' } };
  inventory: { value: InvItemStack[] };
  window: { value: WindowState };
  tags = { value: { blocks: {}, entities: {}, items: { planks: ['minecraft:oak_planks'], 'minecraft:hoes': ['minecraft:wooden_hoe', 'minecraft:stone_hoe', 'minecraft:iron_hoe', 'minecraft:diamond_hoe', 'minecraft:netherite_hoe'], 'minecraft:axes': ['minecraft:wooden_axe', 'minecraft:stone_axe', 'minecraft:iron_axe', 'minecraft:diamond_axe', 'minecraft:netherite_axe'] } } };
  hazards = {
    isHazard: (b: BlockSpec) => b.fluid?.kind === 'lava' || b.id === 'minecraft:lava' || b.id === 'minecraft:flowing_lava' || b.id === 'minecraft:fire' || b.id === 'minecraft:soul_fire' || b.id === 'minecraft:cactus' || b.id === 'minecraft:magma_block',
    isFluid: (b: BlockSpec) => !!b.fluid || b.id === 'minecraft:water' || b.id === 'minecraft:flowing_water' || b.id === 'minecraft:lava' || b.id === 'minecraft:flowing_lava',
    isWater: (b: BlockSpec) => b.fluid?.kind === 'water' || b.id === 'minecraft:water' || b.id === 'minecraft:flowing_water',
    fluidFlowDir: () => undefined,
  };
  blocks = new Map<string, BlockSpec>();
  blockChanges: Array<{ seq: number; tick: number; dimension: string; pos: Vec3; before: BlockSpec; after: BlockSpec; actor?: string }> = [];
  private readonly tickListeners = new Set<(frame: { tick: number }) => void>();
  readonly eventBus = {
    on: (_kind: string, cb: (frame: { tick: number }) => void) => { this.tickListeners.add(cb); return () => this.tickListeners.delete(cb); },
  };
  emitTick(tick: number): void { this.serverTick = tick; for (const cb of this.tickListeners) cb({ tick }); }
  blockChangesSince(seq: number) {
    return { changes: this.blockChanges.filter((c) => c.seq > seq) };
  }
  messagesSince() { return []; }
  recipes(): Promise<MaybeFact<{ recipes: []; fuelTicks: Record<string, number> }>> {
    return Promise.resolve({ value: { recipes: [], fuelTicks: {} }, source: 'authoritative', observedTick: 100, coverage: { loaded: true, truncated: false } });
  }
  async toolCapability(targets: ReadonlyArray<Vec3 | { pos: Vec3; expected?: BlockSpec }>) {
    const tierOf = (id: string) => (id.includes('diamond') ? 5 : id.includes('iron') ? 4 : id.includes('stone') ? 3 : id.includes('wooden') ? 1 : 0);
    const out = [];
    for (const entry of targets) {
      const pos = 'pos' in entry ? entry.pos : entry;
      const spec = this.blocks.get(pos.join(',')) ?? { id: 'minecraft:air' };
      const id = spec.id.includes(':') ? spec.id : `minecraft:${spec.id}`;
      const blockTags = this.tags.value.blocks as Record<string, string[]>;
      const needsDiamond = (blockTags['minecraft:needs_diamond_tool'] ?? []).includes(id);
      const needsIron = (blockTags['minecraft:needs_iron_tool'] ?? []).includes(id) || id === 'minecraft:diamond_ore';
      const needsStone = (blockTags['minecraft:needs_stone_tool'] ?? []).includes(id);
      const isPickBlock = (blockTags['minecraft:mineable/pickaxe'] ?? []).includes(id) || id === 'minecraft:stone' || id.endsWith('_ore');
      const isLog = id.endsWith('_log') || id.endsWith('_wood');
      const req = needsDiamond || needsIron || needsStone || isPickBlock;
      const tools: Array<{ invSlot: number | null; correctForDrops: boolean; baseDestroySpeed: number }> = this.inventory.value.map((s) => {
        const isPick = s.item.endsWith('_pickaxe');
        const isAxe = s.item.endsWith('_axe');
        const tier = tierOf(s.item);
        const minTier = needsDiamond ? 5 : needsIron ? 4 : needsStone ? 3 : 0;
        const correct = req ? isPick && tier >= minTier : true;
        const speed = (isPick && isPickBlock) || (isAxe && isLog) ? 2 + tier : 1;
        return { invSlot: s.invSlot, correctForDrops: correct, baseDestroySpeed: speed };
      });
      tools.push({ invSlot: null, correctForDrops: !req, baseDestroySpeed: 1 });
      out.push({ pos, spec, requiresCorrectToolForDrops: req, tools });
    }
    return {
      value: { cursor: { epoch: this.streamEpoch, seq: this.eventSeq }, dimension: 'minecraft:overworld', serverTick: this.serverTick, inventory: this.inventory.value, targets: out, caveat: 'base_destroy_speed_only' as const },
      source: 'authoritative' as const,
      observedTick: this.serverTick,
      coverage: { loaded: true, truncated: false },
    };
  }
  async placeCapability(req: Omit<PlacementRequest, 'dimension' | 'current'>): Promise<MaybeFact<PlacementEvaluation>> {
    return defaultPlacement({ ...req, dimension: this.self.value.dimension, current: { id: 'minecraft:air' } });
  }
  isFresh(): boolean { return true; }
  blockAt(pos: Vec3): MaybeFact<BlockSpec> {
    const spec = this.blocks.get(pos.join(',')) ?? { id: 'minecraft:air' };
    return { value: spec, source: 'authoritative', observedTick: 100, coverage: { loaded: true, truncated: false } };
  }
  solidAt(pos: Vec3): boolean | undefined {
    const id = this.blocks.get(pos.join(','))?.id ?? 'minecraft:air';
    if (id.includes('torch')) return false;
    return !id.includes('air');
  }
  raycast(): Promise<MaybeFact<unknown>> {
    return Promise.resolve({ value: {}, source: 'authoritative', observedTick: 100, coverage: { loaded: true, truncated: false } });
  }
  entityList(): import('@mc-agent/schema').EntityFact[] { return [...this.entities.values()]; }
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
  recipes(): Promise<ActionResult> {
    return Promise.resolve(actionOk('obs.recipes', {
      recipes: [
        { id: 'minecraft:iron_ingot_from_smelting_raw_iron', kind: 'smelting', result: { item: 'minecraft:iron_ingot', count: 1 }, requiresTable: false, ingredients: [], cookingTicks: 200 },
        { id: 'minecraft:iron_ingot_from_blasting_raw_iron', kind: 'blasting', result: { item: 'minecraft:iron_ingot', count: 1 }, requiresTable: false, ingredients: [], cookingTicks: 100 },
        { id: 'minecraft:cooked_beef_from_smoking', kind: 'smoking', result: { item: 'minecraft:cooked_beef', count: 1 }, requiresTable: false, ingredients: [], cookingTicks: 100 },
      ],
      fuelTicks: {},
    }));
  }
  walk(): Promise<ActionResult> { return Promise.resolve(actionOk('body.motion.walk')); }
  mine(): Promise<ActionResult> { return Promise.resolve(actionOk('body.hand.mine')); }
  useBlock(): Promise<ActionResult> {
    const win = this.store.window.value;
    const slots = win.slots.some((s) => s.invIndex !== undefined)
      ? win.slots
      : [...win.slots, ...this.store.inventory.value.map((stack) => ({
          menuSlot: stack.invSlot < 9 ? 36 + stack.invSlot : stack.invSlot,
          section: 'main' as const,
          invIndex: stack.invSlot,
          stack: { item: stack.item, count: stack.count },
        }))];
    this.store.window.value = { ...win, windowId: win.windowId === 0 ? 1 : win.windowId, slots };
    return Promise.resolve(actionOk('body.hand.use_block'));
  }
  useEntity(): Promise<ActionResult> { return Promise.resolve(actionOk('body.hand.use_entity')); }
  select(): Promise<ActionResult> { return Promise.resolve(actionOk('body.hand.select')); }
  async click(menuSlot: number, mode: string): Promise<ActionResult> {
    this.calls.push(`${menuSlot}:${mode}`);
    const armorInv = menuSlot >= 5 && menuSlot <= 8 && this.store.window.value.windowId === 0
      ? [39, 38, 37, 36][menuSlot - 5]
      : undefined;
    const targetWindowSlot = this.store.window.value.slots.find((s) => s.menuSlot === menuSlot);
    if (targetWindowSlot && targetWindowSlot.invIndex === undefined) {
      const carried = this.store.window.value.carried;
      if (mode === 'left' && carried) {
        targetWindowSlot.stack = { ...carried };
        this.store.window.value.carried = null;
      } else if (mode === 'right' && carried) {
        if (targetWindowSlot.stack && targetWindowSlot.stack.item === carried.item) targetWindowSlot.stack.count += 1;
        else targetWindowSlot.stack = { item: carried.item, count: 1 };
        carried.count -= 1;
        if (carried.count <= 0) this.store.window.value.carried = null;
      }
      return actionOk('body.window.click');
    }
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
      names: ['act.block.place', 'act.nav.goto'],
      has: (name) => name === 'act.block.place' || name === 'act.nav.goto',
      invoke: async (name, args) => {
        if (name === 'act.nav.goto') return actionOk(name);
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

    store.blocks.set('0,64,0', { id: 'minecraft:chest', props: { type: 'left', facing: 'north' } });
    store.blocks.set('1,64,0', { id: 'minecraft:chest', props: { type: 'right', facing: 'north' } });
    const chest = { id: 'minecraft:chest', props: { facing: 'north' } };
    const joined = await flow.run('lib.std.blueprint3d', { origin: [0, 64, 0], grid: [[[chest, chest]]] });
    expect(joined.effectStatus).toBe('no_op');
    expect(placed).toHaveLength(2);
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
      'body.motion.aim', 'body.motion.steer', 'body.motion.stream', 'body.motion.walk', 'body.motion.track', 'body.motion.stop',
      'body.hand.select', 'body.hand.mine', 'body.hand.use_block', 'body.hand.use_entity', 'body.hand.attack', 'body.hand.hold',
      'body.window.click', 'body.window.button', 'body.window.rename', 'body.window.trade', 'body.window.close',
      'body.session.chat', 'body.session.command', 'body.session.respawn', 'body.session.join', 'body.session.leave',
      'watch.add', 'watch.remove', 'watch.list', 'watch.await',
    ]));
    expect(Object.keys(STDLIB_FLOWS)).toHaveLength(15);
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
        body: [{ op: 'call', action: 'body.motion.walk', args: { target: { kind: 'cell', pos: [1, 64, 0] } } }],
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
  it('keeps budget_exceeded when the physical stop is rejected', async () => {
    const store = new FakeStore([]);
    const body = new FakeBodyPort();
    body.stopError = new Error('connection lost');
    const lease = new BodyLease(body);
    const flow = new FlowEvaluator({
      store: store as unknown as WorldStore,
      actions: {
        names: ['x'], has: () => true,
        invoke: async (_name, _args, opts) => {
          await new Promise<void>((resolve) => {
            if (opts?.signal?.aborted) { resolve(); return; }
            opts?.signal?.addEventListener('abort', () => resolve(), { once: true });
          });
          return { tool: 'x', effectStatus: 'unobservable', controlStatus: 'interrupted', reason: 'budget_exceeded', hud };
        },
      },
      hud, lease, budget: { maxWallMs: 10 },
    });
    const result = await flow.run({ steps: [{ op: 'call', action: 'x' }] });
    expect(result.controlStatus).toBe('interrupted');
    expect(result.reason).toBe('budget_exceeded');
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
  it('wraps finally cleanup in the assembly internal authorization scope', async () => {
    const store = new FakeStore([]);
    let scopes = 0;
    const flow = new FlowEvaluator({
      store: store as unknown as WorldStore,
      actions: { names: ['x', 'cleanup'], has: () => true, invoke: async (name) => actionOk(name) },
      hud,
      internalScope: async (fn) => { scopes += 1; return fn(); },
    });
    await flow.run({ steps: [{ op: 'try', body: [{ op: 'call', action: 'x' }], finally: [{ op: 'call', action: 'cleanup' }] }] });
    expect(scopes).toBe(1);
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
  it('rejects armor-to-hotbar exchange before clicking when the displaced stack has no destination', async () => {
    const inv = Array.from({ length: 36 }, (_, invSlot) => ({ invSlot, item: 'minecraft:cobblestone', count: 64 }));
    inv.push({ invSlot: 38, item: 'minecraft:iron_chestplate', count: 1 });
    const store = new FakeStore(inv);
    const kernel = new FakeKernel(store);
    const stdlib = new StdlibActions(kernel as never, store as unknown as WorldStore);
    const result = await stdlib.invoke('act.inv.equip', { invSlot: 38, dest: 'hand' });
    expect(result.reason).toBe('precondition_failed');
    expect(result.reasonDetail).toMatch(/no|full/);
    expect(kernel.calls).toEqual([]);
    expect(store.window.value.carried).toBeNull();
  });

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
    override async useBlock(): Promise<ActionResult> {
      const inv = this.craftStore.inventory.value;
      this.craftStore.window.value = {
        windowId: 1, type: 'minecraft:crafting_table', carried: null,
        slots: [
          { menuSlot: 0, section: 'craft_out', stack: null },
          ...[1, 2, 3, 4, 5, 6, 7, 8, 9].map((menuSlot) => ({ menuSlot, section: 'craft_in' as const, stack: null })),
          ...inv.map((stack) => ({ menuSlot: stack.invSlot < 9 ? 36 + stack.invSlot : stack.invSlot, section: 'main' as const, invIndex: stack.invSlot, stack: { item: stack.item, count: stack.count } })),
        ],
      };
      return actionOk('body.hand.use_block');
    }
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
        const slots = this.craftStore.window.value.slots;
        let slot = slots.find((s) => s.menuSlot === menuSlot);
        if (!slot) {
          slot = { menuSlot, section: 'craft_in', stack: null };
          slots.push(slot);
        }
        if (slot.stack && slot.stack.item === this.carried.item) slot.stack.count += 1;
        else slot.stack = { item: this.carried.item, count: 1 };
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
      const cropPos: Vec3 = [pos[0], pos[1] + 1, pos[2]];
      this.farmStore.blocks.set(cropPos.join(','), { id: 'minecraft:wheat' });
      this.farmStore.blockChanges.push({
        seq: ++this.farmStore.eventSeq,
        tick: ++this.farmStore.serverTick,
        dimension: 'minecraft:overworld',
        pos: cropPos,
        before: { id: 'minecraft:air' },
        after: { id: 'minecraft:wheat' },
        actor: 'Agent',
      });
      const seeds = this.farmStore.inventory.value.find((s) => s.item === 'minecraft:wheat_seeds');
      if (seeds) {
        seeds.count -= 1;
        if (seeds.count <= 0) this.farmStore.inventory.value = this.farmStore.inventory.value.filter((s) => s !== seeds);
      }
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
    const stdlib = new StdlibActions(new FarmKernel(store) as never, store as unknown as WorldStore, undefined, 'Agent');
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

  it('returns no-op for known farmland without selecting a hoe or using the block', async () => {
    const store = new FakeStore([]);
    const kernel = new ToolKernel(store);
    store.blocks.set('0,64,1', { id: 'minecraft:farmland' });
    const stdlib = new StdlibActions(kernel as never, store as unknown as WorldStore);
    const result = await stdlib.invoke('act.farm.till', { target: { kind: 'cell', pos: [0, 64, 1] } });
    expect(result.effectStatus).toBe('no_op');
    expect(kernel.selected).toEqual([]);
    expect(store.window.value.windowId).toBe(0);
  });

  it('only mines supported mature crops using their own maximum age', async () => {
    const store = new FakeStore([]);
    const stdlib = new StdlibActions(new ToolKernel(store) as never, store as unknown as WorldStore);
    const target = { kind: 'cell', pos: [0, 64, 1] } as const;
    const key = target.pos.join(',');
    for (const spec of [
      { id: 'minecraft:wheat', props: { age: '6' }, maxAge: 7, isMature: false },
      { id: 'minecraft:beetroots', props: { age: '2' }, maxAge: 3, isMature: false },
      { id: 'minecraft:cocoa' },
      { id: 'minecraft:dirt' },
    ]) {
      store.blocks.set(key, spec);
      expect(await stdlib.invoke('act.farm.harvest', { target })).toMatchObject({
        effectStatus: 'unobservable', reason: 'precondition_failed',
      });
      expect(store.blocks.get(key)).toBe(spec);
    }
    for (const [id, age] of [['minecraft:wheat', '7'], ['minecraft:beetroots', '3'], ['minecraft:cocoa', '2'], ['farmersdelight:tomatoes', '3']]) {
      store.blocks.set(key, { id: id!, props: { age: age! }, maxAge: Number(age), isMature: true });
      expect((await stdlib.invoke('act.farm.harvest', { target })).effectStatus).toBe('pass');
      expect(store.blocks.get(key)?.id).toBe('minecraft:air');
    }
  });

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

  it('does not click a facing-sensitive placement until observed standing room is safe', async () => {
    const store = new FakeStore([{ invSlot: 0, item: 'minecraft:oak_stairs', count: 1 }]);
    const kernel = new WalkRecordKernel(store);
    store.blocks.set('0,63,0', { id: 'minecraft:stone' });
    store.placeCapability = async ({ allowMove, expected, sneak }) => fact({
      dimension: store.self.value.dimension, item: expected.id,
      plans: allowMove ? [{ refPos: [0, 63, 0], face: 'up', hitUv: [0.5, 0.5], sneak, lookDir: 'north', standAt: [0, 64, 1] }] : [],
    });
    kernel.useBlock = async () => { throw new Error('must not click from inside the placement cell'); };
    const stdlib = new StdlibActions(kernel as never, store as unknown as WorldStore);
    const args = { target: { kind: 'cell', pos: [0, 64, 0] }, block: { id: 'minecraft:oak_stairs', props: { facing: 'north' } } };
    expect((await stdlib.invoke('act.block.place', { ...args, autoApproach: false })).reason).toBe('precondition_failed');
    expect(kernel.walked).toHaveLength(0);
    expect((await stdlib.invoke('act.block.place', args)).reason).toBe('no_path');
    expect(kernel.walked[0]).toEqual([0, 64, 1]);
    expect(kernel.walked.every((pos) => pos[2] > 0)).toBe(true);
  });

  it.each([
    ['minecraft:oak_stairs', [0, 64, 2], 'north'],
    ['minecraft:furnace', [0, 64, -2], 'south'],
    ['minecraft:chest', [0, 64, -2], 'south'],
  ] as const)('uses the evaluated click and ground-level stance for elevated %s', async (id, standAt, lookDir) => {
    const expected = { id, props: { facing: 'north' } };
    const target: Vec3 = [0, 65, 0];
    const store = new FakeStore([{ invSlot: 0, item: id, count: 1 }]);
    const kernel = new WalkRecordKernel(store);
    const requests: Array<{ allowMove: boolean; expected: BlockSpec }> = [];
    store.placeCapability = async (req) => {
      requests.push(req);
      return fact({
        dimension: store.self.value.dimension, item: id,
        plans: [{
          refPos: [0, 64, 0], face: 'up', hitUv: [0.2, 0.8], sneak: true, lookDir,
          ...(req.allowMove ? { standAt } : {}),
        }],
      });
    };
    kernel.walk = async (target) => {
      expect(target).toEqual({ kind: 'cell', pos: standAt });
      store.self.value.pos = [standAt[0] + 0.5, standAt[1], standAt[2] + 0.5];
      return actionOk('body.motion.walk');
    };
    kernel.useBlock = (async (ref, face, opts) => {
      expect({ ref, face, opts }).toEqual({ ref: [0, 64, 0], face: 'up', opts: { hitUv: [0.2, 0.8], sneak: true } });
      store.blocks.set(target.join(','), expected);
      return actionOk('body.hand.use_block');
    }) as typeof kernel.useBlock;
    const stdlib = new StdlibActions(kernel as never, store as unknown as WorldStore);
    expect(await stdlib.invoke('act.block.place', { target: { kind: 'cell', pos: target }, block: expected })).toMatchObject({ effectStatus: 'pass' });
    expect(requests.map((r) => r.allowMove)).toEqual([true, false, false]);
    expect(requests.every((r) => r.expected === expected || r.expected.props?.facing === 'north')).toBe(true);
  });

  it('rejects an impossible placement before mining a replaceExisting target', async () => {
    const store = new FakeStore([{ invSlot: 0, item: 'minecraft:furnace', count: 1 }]);
    const kernel = new WalkRecordKernel(store);
    store.blocks.set('1,64,0', { id: 'minecraft:stone' });
    store.placeCapability = async (req) => {
      expect(req.clearTarget).toBe(true);
      return fact({ dimension: store.self.value.dimension, item: req.expected.id, plans: [], issue: 'no_placement' });
    };
    kernel.mine = async () => { throw new Error('invalid plan must not mine'); };
    kernel.useBlock = async () => { throw new Error('invalid plan must not click'); };
    const stdlib = new StdlibActions(kernel as never, store as unknown as WorldStore);
    expect(await stdlib.invoke('act.block.place', {
      target: { kind: 'cell', pos: [1, 64, 0] }, block: { id: 'minecraft:furnace', props: { facing: 'up' } }, replaceExisting: true,
    })).toMatchObject({ reason: 'precondition_failed' });
    expect(kernel.walked).toHaveLength(0);
    expect(store.blocks.get('1,64,0')?.id).toBe('minecraft:stone');
  });

  it('stops tracking a disappearing drop but credits it only with an inventory gain', async () => {
    for (const gained of [true, false]) {
      const store = new FakeStore([]);
      store.entities.set(7, {
        id: 7, type: 'minecraft:item', pos: [2.5, 64, 0.5], vel: [0, 0, 0],
        yaw: 0, pitch: 0, hostile: false, projectile: false, onGround: true,
        itemDrop: { item: 'minecraft:dirt', count: 1 },
      });
      const kernel = new WalkRecordKernel(store);
      kernel.walk = (async (_target, range, opts) => {
        expect(range).toBe(0.6);
        expect(opts?.until?.args[1]).toEqual({ op: 'not', args: [{ query: { kind: 'entity_alive', entityId: 7 } }] });
        store.entities.delete(7);
        if (gained) store.inventory.value.push({ invSlot: 0, item: 'minecraft:dirt', count: 1 });
        return actionOk('body.motion.walk');
      }) as typeof kernel.walk;
      const stdlib = new StdlibActions(kernel as never, store as unknown as WorldStore);
      const result = await stdlib.invoke('act.inv.collect', { radius: 8 });
      expect(result).toMatchObject({ effectStatus: gained ? 'pass' : 'no_op', data: { picked: gained ? 1 : 0 } });
    }
  });

  it('rejects out-of-reach placement with autoApproach disabled before clearing or using the block', async () => {
    const stone = 'minecraft:stone';
    const store = new FakeStore([{ invSlot: 0, item: stone, count: 1 }]);
    store.blocks.set('8,64,0', { id: 'minecraft:dirt' });
    const kernel = new WalkRecordKernel(store);
    kernel.mine = async () => { throw new Error('must not clear a distant cell'); };
    kernel.useBlock = async () => { throw new Error('must not use a distant face'); };
    const stdlib = new StdlibActions(kernel as never, store as unknown as WorldStore);
    const result = await stdlib.invoke('act.block.place', {
      target: { kind: 'cell', pos: [8, 64, 0] }, block: stone, replaceExisting: true, autoApproach: false,
    });
    expect(result.reason).toBe('out_of_reach');
    expect(kernel.walked).toHaveLength(0);
    expect(store.blocks.get('8,64,0')).toEqual({ id: 'minecraft:dirt' });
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

  it('selects explicit invSlot even when another same-id stack is in hand', async () => {
    const store = new FakeStore([
      { invSlot: 0, item: 'minecraft:iron_pickaxe', count: 1, meta: { damage: 1560, maxDamage: 1561 } },
      { invSlot: 1, item: 'minecraft:iron_pickaxe', count: 1, meta: { damage: 0, maxDamage: 1561 } },
    ]);
    store.blocks.set('0,64,0', { id: 'minecraft:stone' });
    store.self.value.mainHand = { item: 'minecraft:iron_pickaxe', count: 1, meta: { damage: 1560, maxDamage: 1561 } };
    const kernel = new ToolKernel(store);
    const stdlib = new StdlibActions(kernel as never, store as unknown as WorldStore);
    const result = await stdlib.invoke('act.inv.equip', { item: 'minecraft:iron_pickaxe', invSlot: 1, bestFor: { kind: 'cell', pos: [0, 64, 0] } });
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

  it.each([true, false])('credits an empty fuel slot only with observed burning: %s', async (burned) => {
    const store = new FakeStore([{ invSlot: 1, item: 'minecraft:coal', count: 1 }]);
    store.blocks.set('0,64,0', { id: 'minecraft:furnace' });
    store.window.value = {
      windowId: 2, type: 'minecraft:furnace', carried: null,
      slots: [
        { menuSlot: 0, section: 'input', stack: { item: 'minecraft:raw_iron', count: 4 } },
        { menuSlot: 1, section: 'fuel', stack: null },
        { menuSlot: 2, section: 'output', stack: null },
      ],
    };
    class ImmediateFuelKernel extends FakeKernel {
      override async click(menuSlot: number, mode: string): Promise<ActionResult> {
        const receipt = await super.click(menuSlot, mode);
        const current = store.window.value;
        store.window.value = {
          ...current,
          slots: current.slots.map((slot) => slot.invIndex === undefined ? slot : {
            ...slot, stack: store.inventory.value.find((item) => item.invSlot === slot.invIndex) ?? null,
          }),
        };
        if (menuSlot === 1 && mode === 'right') {
          const win = store.window.value;
          store.window.value = {
            ...win,
            slots: win.slots.map((slot) => slot.section === 'fuel' ? { ...slot, stack: null } : slot),
            ...(burned ? { furnace: { litTime: 1600, litDuration: 1600, cookProgress: 1, cookTotal: 200 } } : {}),
          };
        }
        return receipt;
      }
    }
    const kernel = new ImmediateFuelKernel(store);
    const stdlib = new StdlibActions(kernel as never, store as unknown as WorldStore);
    const result = await stdlib.invoke('act.work.smelt_load', {
      target: { kind: 'cell', pos: [0, 64, 0] },
      fuel: { item: 'minecraft:coal', count: 1 },
    });
    if (burned) {
      expect(result.effectStatus, result.reasonDetail).toBe('pass');
      expect(result.data).toMatchObject({ expectedTicks: 800, watchRegistered: true });
    } else {
      expect(result.reason).toBe('effect_not_observed');
      expect(kernel.watches).toHaveLength(0);
    }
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

describe('S15 batch4 path budgets', () => {
  class NavKernel extends FakeKernel {
    readonly walked: Vec3[] = [];
    constructor(private readonly navStore: FakeStore, private readonly firstFails = true) { super(navStore); }
    override async walk(target: Target): Promise<ActionResult> {
      if (target.kind === 'cell') this.walked.push(target.pos);
      if (this.firstFails && this.walked.length === 1) return { ...actionFail('body.motion.walk', 'pure walk blocked'), reason: 'no_path' };
      return actionOk('body.motion.walk');
    }
  }

  function navStore(): FakeStore {
    const store = new FakeStore([]);
    for (let x = 0; x <= 5; x += 1) store.blocks.set(`${x},63,0`, { id: 'minecraft:stone' });
    return store;
  }

  it('preserves a completed pure walk with no observed movement as a no-op', async () => {
    const store = navStore();
    const kernel = new (class extends FakeKernel {
      override async walk(): Promise<ActionResult> {
        return { ...actionOk('body.motion.walk'), effectStatus: 'no_op' };
      }
    })(store);
    const stdlib = new StdlibActions(kernel as never, store as unknown as WorldStore);
    const result = await stdlib.invoke('act.nav.goto', {
      target: { kind: 'cell', pos: [0, 64, 0] },
      range: 0,
    });
    expect(result).toMatchObject({
      tool: 'act.nav.goto', effectStatus: 'no_op', controlStatus: 'completed',
      data: { mode: 'pure_walk', resolvedPos: [0, 64, 0] },
    });
  });

  it('stops inside range instead of entering the target cell', async () => {
    const store = navStore();
    const kernel = new NavKernel(store);
    const stdlib = new StdlibActions(kernel as never, store as unknown as WorldStore);
    const result = await stdlib.invoke('act.nav.goto', {
      target: { kind: 'cell', pos: [3, 64, 0] },
      range: 1.1,
      allowMine: true,
    });
    expect(result.effectStatus).toBe('pass');
    expect(kernel.walked.slice(1)).toContainEqual([1, 64, 0]);
    expect(kernel.walked.slice(1)).toContainEqual([2, 64, 0]);
    expect(kernel.walked.slice(1)).not.toContainEqual([3, 64, 0]);
  });

  it('keeps search depth independent and fails when segments exceed maxSteps', async () => {
    const store = navStore();
    const kernel = new NavKernel(store);
    const stdlib = new StdlibActions(kernel as never, store as unknown as WorldStore);
    const result = await stdlib.invoke('act.nav.goto', {
      target: { kind: 'cell', pos: [3, 64, 0] },
      range: 0,
      maxSteps: 1,
      allowMine: true,
    });
    expect(result.effectStatus).not.toBe('pass');
    expect(result.reason).toBe('no_path');
  });
});

describe('S15 batch4 inventory and transfer guards', () => {
  it('waits for trailing carried=null settlement when all non-target slots are occupied', async () => {
    const store = new FakeStore([
      { invSlot: 0, item: 'minecraft:stone', count: 4 },
      ...Array.from({ length: 34 }, (_, i) => ({ invSlot: i + 2, item: 'minecraft:dirt', count: 1 })),
    ]);
    class DelayedSettleKernel extends FakeKernel {
      override async click(menuSlot: number, mode: string): Promise<ActionResult> {
        const invIdx = menuSlot >= 36 ? menuSlot - 36 : menuSlot;
        const cur = store.window.value.carried;
        if (mode === 'left' && !cur) {
          const idx = store.inventory.value.findIndex((s) => s.invSlot === invIdx);
          if (idx >= 0) {
            const [picked] = store.inventory.value.splice(idx, 1);
            store.window.value = { ...store.window.value, carried: { item: picked!.item, count: picked!.count } };
          }
        } else if (mode === 'right' && cur) {
          const existing = store.inventory.value.find((s) => s.invSlot === invIdx);
          if (existing) existing.count += 1;
          else store.inventory.value.push({ invSlot: invIdx, item: cur.item, count: 1 });
          const remaining = cur.count - 1;
          if (remaining > 0) {
            store.window.value = { ...store.window.value, carried: { item: cur.item, count: remaining } };
          } else {
            // Simulate 1-tick observer lag before carried clears to null when all non-target slots are full.
            setTimeout(() => {
              store.window.value = { ...store.window.value, carried: null };
            }, 40);
          }
        }
        return actionOk('body.window.click');
      }
      override async returnCursor(): Promise<ActionResult> {
        throw new Error('returnCursor must not be called when cursor settles naturally');
      }
    }
    const stdlib = new StdlibActions(new DelayedSettleKernel(store) as never, store as unknown as WorldStore);
    const result = await stdlib.invoke('act.inv.distribute', {
      item: 'minecraft:stone',
      layout: [{ slot: 0, count: 2 }, { slot: 1, count: 2 }],
    });
    expect(result.effectStatus).toBe('pass');
    expect(store.window.value.carried).toBeNull();
  });

  it('returns no_op with zero clicks when the requested layout already holds', async () => {
    const store = new FakeStore([
      { invSlot: 0, item: 'minecraft:stone', count: 2 },
      { invSlot: 9, item: 'minecraft:stone', count: 2 },
    ]);
    const kernel = new FakeKernel(store);
    const stdlib = new StdlibActions(kernel as never, store as unknown as WorldStore);
    const result = await stdlib.invoke('act.inv.distribute', {
      item: 'minecraft:stone',
      layout: [{ slot: 0, count: 2 }, { slot: 9, count: 2 }],
    });
    expect(result.effectStatus).toBe('no_op');
    expect(kernel.calls).toHaveLength(0);
  });

  class CapacityKernel extends FakeKernel {
    constructor(private readonly capStore: FakeStore) { super(capStore); }
    override async useBlock(): Promise<ActionResult> {
      const inv = this.capStore.inventory.value;
      this.capStore.window.value = {
        windowId: 1,
        type: 'minecraft:chest',
        carried: null,
        slots: [
          { menuSlot: 0, section: 'container', stack: { item: 'minecraft:coal', count: 16 } },
          { menuSlot: 27, section: 'main', invIndex: 9, stack: inv.find((s) => s.invSlot === 9)?.stack ?? null },
        ],
      };
      return actionOk('body.hand.use_block');
    }
    override async click(): Promise<ActionResult> {
      return actionOk('body.window.click');
    }
    override async returnCursor(): Promise<ActionResult> {
      const win = this.capStore.window.value;
      if (win.carried) {
        const inv = this.capStore.inventory.value;
        inv.push({ invSlot: 9, ...win.carried });
        this.capStore.window.value = { ...win, carried: null };
      }
      return actionOk('body.window.return_cursor');
    }
  }

  it('does not report a full non-64 destination slot as a successful transfer', async () => {
    const store = new FakeStore([{ invSlot: 9, item: 'minecraft:coal', count: 1 }]);
    // Enough floor/target data is not needed: transfer resolves a direct cell.
    const kernel = new CapacityKernel(store);
    const stdlib = new StdlibActions(kernel as never, store as unknown as WorldStore);
    const result = await stdlib.invoke('act.inv.transfer', {
      target: { kind: 'cell', pos: [0, 64, 0] },
      items: [{ item: 'minecraft:coal', count: 1 }],
      direction: 'deposit',
    });
    expect(result.effectStatus).not.toBe('pass');
  });
});


describe('S15 batch4 built-in flows', () => {
  it('asserts the authoritative stripped block instead of trusting the use receipt', async () => {
    const store = new FakeStore([]);
    store.blocks.set('0,64,0', { id: 'minecraft:oak_log' });
    (store as unknown as { objectCells: () => unknown[] }).objectCells = () => [{ pos: [0, 64, 0], spec: { id: 'minecraft:oak_log' } }];
    const invoker: FlowActionInvoker = {
      names: ['act.work.strip'],
      has: (name) => name === 'act.work.strip',
      invoke: async (name) => {
        store.blocks.set('0,64,0', { id: 'minecraft:stripped_oak_log' });
        return { ...actionOk(name), evidence: [{ claim: 'state_changed', source: 'authoritative' as const, value: true }] };
      },
    };
    const flow = new FlowEvaluator({ store: store as unknown as WorldStore, actions: invoker, hud });
    flow.define(WOOD_STRIP);
    const result = await flow.run('lib.std.wood_strip', { handle: 'obj:log:0,64,0:h:f' });
    expect(result.controlStatus).toBe('completed');
    expect(store.blocks.get('0,64,0')?.id).toBe('minecraft:stripped_oak_log');
  });

  it('harvests only mature crops, picks up, and replants the same cell', async () => {
    const store = new FakeStore([{ invSlot: 0, item: 'minecraft:wheat_seeds', count: 4 }]);
    store.blocks.set('0,65,0', { id: 'minecraft:wheat', props: { age: '7' }, maxAge: 7, isMature: true });
    store.blocks.set('1,65,0', { id: 'minecraft:wheat', props: { age: '2' }, maxAge: 7, isMature: false });
    const calls: string[] = [];
    (store as unknown as { objectCells: () => unknown[] }).objectCells = () => [
      { pos: [0, 65, 0], spec: { id: 'minecraft:wheat', props: { age: '7' }, maxAge: 7, isMature: true } },
      { pos: [1, 65, 0], spec: { id: 'minecraft:wheat', props: { age: '2' }, maxAge: 7, isMature: false } },
    ];
    const invoker: FlowActionInvoker = {
      names: ['act.farm.harvest', 'act.inv.collect', 'act.farm.plant'],
      has: (name) => ['act.farm.harvest', 'act.inv.collect', 'act.farm.plant'].includes(name),
      invoke: async (name, args) => {
        if (name === 'act.farm.harvest') {
          const pos = (args.target as { pos: Vec3 }).pos;
          calls.push(`harvest:${pos.join(',')}`);
          store.blocks.set(pos.join(','), { id: 'minecraft:air' });
        } else if (name === 'act.farm.plant') {
          const pos = (args.target as { pos: Vec3 }).pos;
          calls.push(`plant:${pos.join(',')}`);
          store.blocks.set(pos.join(','), { id: 'minecraft:wheat', props: { age: '0' } });
        } else {
          calls.push('collect');
        }
        return actionOk(name);
      },
    };
    const flow = new FlowEvaluator({ store: store as unknown as WorldStore, actions: invoker, hud });
    flow.define(FARM_CYCLE);
    const result = await flow.run('lib.std.farm_cycle', { handle: 'obj:crop:0,64,0:h:f' });
    expect(result.controlStatus).toBe('completed');
    expect(calls).toEqual(['harvest:0,65,0', 'collect', 'plant:0,64,0']);
    expect(store.blocks.get('1,65,0')?.props?.age).toBe('2');
  });

  it('splits both input and fuel totals across furnaces without remainder loss', async () => {
    const store = new FakeStore([
      { invSlot: 0, item: 'minecraft:raw_iron', count: 5 },
      { invSlot: 1, item: 'minecraft:coal', count: 3 },
    ]);
    (store as unknown as { inventoryCounts: () => Map<string, number> }).inventoryCounts = () => new Map([
      ['minecraft:raw_iron', 5],
      ['minecraft:coal', 3],
    ]);
    const loads: Array<{ pos: Vec3; input: number; fuel: number }> = [];
    const invoker: FlowActionInvoker = {
      names: ['act.work.smelt_load'],
      has: (name) => name === 'act.work.smelt_load',
      invoke: async (name, args) => {
        const target = args.target as { pos: Vec3 };
        const input = args.input as { count: number };
        const fuel = args.fuel as { count: number };
        loads.push({ pos: target.pos, input: input.count, fuel: fuel.count });
        return actionOk(name);
      },
    };
    const flow = new FlowEvaluator({ store: store as unknown as WorldStore, actions: invoker, hud });
    flow.define(SMELT_PIPELINE);
    const result = await flow.run('lib.std.smelt_pipeline', {
      furnaces: [[0, 64, 0], [2, 64, 0]],
      input: 'minecraft:raw_iron',
      fuel: 'minecraft:coal',
    });
    expect(result.controlStatus).toBe('completed');
    expect(loads).toEqual([
      { pos: [0, 64, 0], input: 3, fuel: 2 },
      { pos: [2, 64, 0], input: 2, fuel: 1 },
    ]);
  });

  it('attacks only after the cooldown threshold is observed', async () => {
    const store = new FakeStore([]);
    (store.self.value as unknown as { hp: number }).hp = 20;
    (store.self.value as unknown as { attackCooldown: number }).attackCooldown = 0;
    (store as unknown as { entities: Map<number, unknown> }).entities = new Map([[7, { id: 7, type: 'minecraft:zombie', hp: 20 }]]);
    let attacked = 0;
    const invoker: FlowActionInvoker = {
      names: ['body.motion.walk', 'body.hand.attack', 'watch.await'],
      has: (name) => name === 'body.motion.walk' || name === 'body.hand.attack' || name === 'watch.await',
      invoke: async (name) => {
        if (name === 'body.motion.walk') (store.self.value as unknown as { attackCooldown: number }).attackCooldown = 0.95;
        if (name === 'watch.await') (store.self.value as unknown as { attackCooldown: number }).attackCooldown = 0.95;
        if (name === 'body.hand.attack') {
          attacked += 1;
          (store as unknown as { entities: Map<number, unknown> }).entities.set(7, { id: 7, type: 'minecraft:zombie', hp: 0 });
        }
        return actionOk(name);
      },
    };
    const flow = new FlowEvaluator({ store: store as unknown as WorldStore, actions: invoker, hud });
    flow.define(COMBAT_MELEE);
    const result = await flow.run('lib.std.combat_melee', { entityId: 7 });
    expect(result.controlStatus).toBe('completed');
    expect(attacked).toBe(1);
  });


  class FurnaceKernel extends FakeKernel {
    constructor(private readonly furnaceStore: FakeStore) { super(furnaceStore); }
    override async useBlock(): Promise<ActionResult> {
      const inv = this.furnaceStore.inventory.value;
      this.furnaceStore.window.value = {
        windowId: 3, type: 'minecraft:furnace', carried: null,
        slots: [
          { menuSlot: 0, section: 'input', stack: null },
          { menuSlot: 1, section: 'fuel', stack: null },
          { menuSlot: 2, section: 'output', stack: null },
          ...inv.map((stack) => ({ menuSlot: stack.invSlot, section: 'main' as const, invIndex: stack.invSlot, stack: { item: stack.item, count: stack.count } })),
        ],
      };
      return actionOk('body.hand.use_block');
    }
    override async click(menuSlot: number, mode: string): Promise<ActionResult> {
      const inv = this.furnaceStore.inventory.value;
      const win = this.furnaceStore.window.value;
      const player = win.slots.find((s) => s.menuSlot === menuSlot && s.invIndex !== undefined);
      const slot = win.slots.find((s) => s.menuSlot === menuSlot);
      const carried = win.carried;
      const takeFromInv = (invSlot: number) => {
        const index = inv.findIndex((s) => s.invSlot === invSlot);
        if (index < 0) return null;
        const [stack] = inv.splice(index, 1);
        return { item: stack!.item, count: stack!.count };
      };
      if (mode === 'left' && player) {
        if (carried) {
          const existing = inv.find((s) => s.invSlot === player.invIndex);
          if (existing) existing.count += carried.count;
          else inv.push({ invSlot: player.invIndex!, ...carried });
          win.carried = null;
        } else {
          const stack = takeFromInv(player.invIndex!);
          if (stack) win.carried = stack;
        }
        return actionOk('body.window.click');
      }
      if (slot && mode === 'right' && carried) {
        if (slot.stack && slot.stack.item === carried.item) slot.stack.count += 1;
        else slot.stack = { item: carried.item, count: 1 };
        carried.count -= 1;
        if (carried.count <= 0) win.carried = null;
        return actionOk('body.window.click');
      }
      if (slot && mode === 'left' && carried) {
        slot.stack = { ...carried };
        win.carried = null;
        return actionOk('body.window.click');
      }
      return actionOk('body.window.click');
    }
  }

  it('fills one furnace input from two 2-count stacks and confirms the count with an empty cursor', async () => {
    const store = new FakeStore([
      { invSlot: 9, item: 'minecraft:raw_iron', count: 2 },
      { invSlot: 10, item: 'minecraft:raw_iron', count: 2 },
      { invSlot: 11, item: 'minecraft:coal', count: 1 },
    ]);
    store.blocks.set('0,64,0', { id: 'minecraft:furnace', props: { lit: 'false' } });
    const kernel = new FurnaceKernel(store);
    const stdlib = new StdlibActions(kernel as never, store as unknown as WorldStore);
    const result = await stdlib.invoke('act.work.smelt_load', {
      target: { kind: 'cell', pos: [0, 64, 0] },
      input: { item: 'minecraft:raw_iron', count: 4 },
      fuel: { item: 'minecraft:coal', count: 1 },
    });
    expect(result.effectStatus).toBe('pass');
    const input = store.window.value.slots.find((s) => s.menuSlot === 0)?.stack;
    const fuel = store.window.value.slots.find((s) => s.menuSlot === 1)?.stack;
    expect(input).toMatchObject({ item: 'minecraft:raw_iron', count: 4 });
    expect(fuel).toMatchObject({ item: 'minecraft:coal', count: 1 });
    expect(store.window.value.carried).toBeNull();
  });


  class EnchantKernel extends FakeKernel {
    constructor(private readonly enchantStore: FakeStore) { super(enchantStore); }
    override async useBlock(): Promise<ActionResult> {
      const inv = this.enchantStore.inventory.value;
      this.enchantStore.window.value = {
        windowId: 4, type: 'minecraft:enchanting_table', carried: null,
        enchant: { options: [{ cost: 1 }, { cost: 2 }, { cost: 3 }] },
        slots: [
          { menuSlot: 0, section: 'enchant_item', stack: null },
          { menuSlot: 1, section: 'enchant_lapis', stack: null },
          ...inv.map((stack) => ({ menuSlot: stack.invSlot, section: 'main' as const, invIndex: stack.invSlot, stack: { item: stack.item, count: stack.count } })),
        ],
      };
      return actionOk('body.hand.use_block');
    }
    override async click(menuSlot: number, mode: string): Promise<ActionResult> {
      const inv = this.enchantStore.inventory.value;
      const win = this.enchantStore.window.value;
      const player = win.slots.find((s) => s.menuSlot === menuSlot && s.invIndex !== undefined);
      const slot = win.slots.find((s) => s.menuSlot === menuSlot);
      const carried = win.carried;
      if (mode === 'left' && player) {
        if (carried) {
          const existing = inv.find((s) => s.invSlot === player.invIndex);
          if (existing) existing.count += carried.count;
          else inv.push({ invSlot: player.invIndex!, ...carried });
          win.carried = null;
        } else {
          const index = inv.findIndex((s) => s.invSlot === player.invIndex);
          if (index >= 0) {
            const [stack] = inv.splice(index, 1);
            win.carried = { item: stack!.item, count: stack!.count };
          }
        }
        return actionOk('body.window.click');
      }
      if (slot && mode === 'right' && carried) {
        if (slot.stack && slot.stack.item === carried.item) slot.stack.count += 1;
        else slot.stack = { item: carried.item, count: 1 };
        carried.count -= 1;
        if (carried.count <= 0) win.carried = null;
        return actionOk('body.window.click');
      }
      if (slot && mode === 'left' && carried) {
        slot.stack = { ...carried };
        win.carried = null;
        return actionOk('body.window.click');
      }
      return actionOk('body.window.click');
    }
    override async button(option: number): Promise<ActionResult> {
      const win = this.enchantStore.window.value;
      const lapis = win.slots.find((s) => s.section === 'enchant_lapis')?.stack;
      const item = win.slots.find((s) => s.section === 'enchant_item')?.stack;
      if (!lapis || lapis.count < option + 1) return actionFail('body.window.button', 'not enough lapis');
      lapis.count -= option + 1;
      if (lapis.count <= 0) lapis.count = 0;
      if (!item) return actionFail('body.window.button', 'no item');
      item.meta = { ...(item.meta ?? {}), enchants: { 'minecraft:sharpness': 1 } };
      // The server applies the result on the next window update.
      await new Promise((r) => setTimeout(r, 30));
      return actionOk('body.window.button');
    }
  }

  it('loads the selected option lapis and waits for the delayed enchantment metadata', async () => {
    const store = new FakeStore([
      { invSlot: 9, item: 'minecraft:diamond_sword', count: 1 },
      { invSlot: 10, item: 'minecraft:lapis_lazuli', count: 3 },
    ]);
    store.blocks.set('0,64,0', { id: 'minecraft:enchanting_table' });
    const kernel = new EnchantKernel(store);
    const stdlib = new StdlibActions(kernel as never, store as unknown as WorldStore);
    const result = await stdlib.invoke('act.work.enchant', {
      target: { kind: 'cell', pos: [0, 64, 0] },
      item: 'minecraft:diamond_sword',
      lapis: 'minecraft:lapis_lazuli',
      option: 1,
    });
    expect(result.effectStatus).toBe('pass');
    expect(store.window.value.slots.find((s) => s.section === 'enchant_lapis')?.stack?.count).toBe(0);
  });

});

  it('returns the remainder to its own source slot when filling a single target', async () => {
    const store = new FakeStore([
      { invSlot: 0, item: 'minecraft:stone', count: 9 },
      { invSlot: 1, item: 'minecraft:stone', count: 1 },
    ]);
    const kernel = new FakeKernel(store);
    const stdlib = new StdlibActions(kernel as never, store as unknown as WorldStore);
    const result = await stdlib.invoke('act.inv.distribute', {
      item: 'minecraft:stone',
      layout: [{ slot: 1, count: 2 }],
    });
    expect(result.effectStatus).toBe('pass');
    expect(store.inventory.value.find((s) => s.invSlot === 1)?.count).toBe(2);
    expect(store.inventory.value.find((s) => s.invSlot === 0)?.count).toBe(8);
    expect(store.inventory.value.reduce((n, s) => n + s.count, 0)).toBe(10);
  });

  it('does not plan through a lava floor even when mining is allowed', async () => {
    const store = new FakeStore([]);
    for (let x = 0; x <= 2; x += 1) store.blocks.set(`${x},63,0`, { id: 'minecraft:stone' });
    store.blocks.set('1,63,0', { id: 'minecraft:lava', fluid: true });
    let calls = 0;
    const kernel = new (class extends FakeKernel {
      override async walk(): Promise<ActionResult> {
        calls += 1;
        return calls === 1 ? { ...actionFail('body.motion.walk', 'pure walk blocked'), reason: 'no_path' } : actionOk('body.motion.walk');
      }
    })(store);
    const stdlib = new StdlibActions(kernel as never, store as unknown as WorldStore);
    const result = await stdlib.invoke('act.nav.goto', {
      target: { kind: 'cell', pos: [2, 64, 0] },
      range: 0,
      allowMine: true,
    });
    expect(result.effectStatus).not.toBe('pass');
    expect(result.reason).toBe('no_path');
  });

  it('locates the crop above a farmland handle cell', async () => {
    const store = new FakeStore([{ invSlot: 0, item: 'minecraft:wheat_seeds', count: 1 }]);
    store.blocks.set('0,64,0', { id: 'minecraft:farmland' });
    store.blocks.set('0,65,0', { id: 'minecraft:wheat', props: { age: '7' }, maxAge: 7, isMature: true });
    (store as unknown as { objectCells: () => unknown[] }).objectCells = () => [
      { pos: [0, 64, 0], spec: { id: 'minecraft:farmland' } },
    ];
    const calls: string[] = [];
    const invoker: FlowActionInvoker = {
      names: ['act.farm.harvest', 'act.inv.collect', 'act.farm.plant'],
      has: (name) => ['act.farm.harvest', 'act.inv.collect', 'act.farm.plant'].includes(name),
      invoke: async (name, args) => {
        if (name === 'act.farm.harvest') calls.push(`harvest:${(args.target as { pos: Vec3 }).pos.join(',')}`);
        else if (name === 'act.farm.plant') calls.push(`plant:${(args.target as { pos: Vec3 }).pos.join(',')}`);
        else calls.push('collect');
        return actionOk(name);
      },
    };
    const flow = new FlowEvaluator({ store: store as unknown as WorldStore, actions: invoker, hud });
    flow.define(FARM_CYCLE);
    const result = await flow.run('lib.std.farm_cycle', { handle: 'obj:farmland:0,64,0:h:f' });
    expect(result.controlStatus).toBe('completed');
    expect(calls).toEqual(['harvest:0,65,0', 'collect', 'plant:0,64,0']);
  });

  class TransferKernel extends FakeKernel {
    constructor(private readonly transferStore: FakeStore) { super(transferStore); }
    override async useBlock(): Promise<ActionResult> {
      this.transferStore.window.value = {
        windowId: 5, type: 'minecraft:chest', carried: null,
        slots: [
          { menuSlot: 0, section: 'container', stack: { item: 'minecraft:ender_pearl', count: 16 } },
          { menuSlot: 1, section: 'container', stack: null },
          { menuSlot: 9, section: 'main', invIndex: 9, stack: { item: 'minecraft:coal', count: 1 } },
        ],
      };
      return actionOk('body.hand.use_block');
    }
    override async click(menuSlot: number, mode: string): Promise<ActionResult> {
      const win = this.transferStore.window.value;
      const slot = win.slots.find((s) => s.menuSlot === menuSlot);
      const carried = win.carried;
      if (slot && slot.invIndex !== undefined && mode === 'left') {
        const inv = this.transferStore.inventory.value;
        if (carried) {
          const existing = inv.find((s) => s.invSlot === slot.invIndex);
          if (existing) existing.count += carried.count;
          else inv.push({ invSlot: slot.invIndex!, ...carried });
          win.carried = null;
        } else {
          const index = inv.findIndex((s) => s.invSlot === slot.invIndex);
          if (index >= 0) {
            const [stack] = inv.splice(index, 1);
            win.carried = { item: stack!.item, count: stack!.count };
          }
        }
        return actionOk('body.window.click');
      }
      if (slot && mode === 'right' && carried) {
        if (slot.stack && slot.stack.item === carried.item) slot.stack.count += 1;
        else slot.stack = { item: carried.item, count: 1 };
        carried.count -= 1;
        if (carried.count <= 0) win.carried = null;
        return actionOk('body.window.click');
      }
      if (slot && mode === 'left' && carried) {
        slot.stack = { ...carried };
        win.carried = null;
        return actionOk('body.window.click');
      }
      return actionOk('body.window.click');
    }
    override async returnCursor(): Promise<ActionResult> {
      const win = this.transferStore.window.value;
      if (win.carried) {
        this.transferStore.inventory.value.push({ invSlot: 9, ...win.carried });
        win.carried = null;
      }
      return actionOk('body.window.return_cursor');
    }
  }

  it('uses an empty destination when a matching non-64 stack is full', async () => {
    const store = new FakeStore([{ invSlot: 9, item: 'minecraft:coal', count: 1 }]);
    const kernel = new TransferKernel(store);
    const stdlib = new StdlibActions(kernel as never, store as unknown as WorldStore);
    const result = await stdlib.invoke('act.inv.transfer', {
      target: { kind: 'cell', pos: [0, 64, 0] },
      items: [{ item: 'minecraft:coal', count: 1 }],
      direction: 'deposit',
    });
    expect(result.effectStatus).toBe('pass');
    expect(store.window.value.slots.find((s) => s.menuSlot === 0)?.stack?.count).toBe(16);
    expect(store.window.value.slots.find((s) => s.menuSlot === 1)?.stack).toMatchObject({ item: 'minecraft:coal', count: 1 });
  });

  it('adds the requested share to an already loaded furnace input', async () => {
    const store = new FakeStore([
      { invSlot: 0, item: 'minecraft:raw_iron', count: 2 },
      { invSlot: 1, item: 'minecraft:coal', count: 1 },
    ]);
    store.blocks.set('0,64,0', { id: 'minecraft:furnace', props: { lit: 'true' } });
    store.window.value = {
      windowId: 2, type: 'minecraft:furnace', carried: null,
      slots: [
        { menuSlot: 0, section: 'input', stack: { item: 'minecraft:raw_iron', count: 2 } },
        { menuSlot: 1, section: 'fuel', stack: { item: 'minecraft:coal', count: 1 } },
        { menuSlot: 2, section: 'output', stack: null },
      ],
    };
    const kernel = new FakeKernel(store);
    const stdlib = new StdlibActions(kernel as never, store as unknown as WorldStore);
    const result = await stdlib.invoke('act.work.smelt_load', {
      target: { kind: 'cell', pos: [0, 64, 0] },
      input: { item: 'minecraft:raw_iron', count: 2 },
      fuel: { item: 'minecraft:coal', count: 1 },
      mode: 'add',
    });
    expect(result.effectStatus).toBe('pass');
    expect(store.window.value.slots.find((s) => s.section === 'input')?.stack?.count).toBe(4);
  });

  it('passes watch.await until as an unevaluated expression', async () => {
    const store = new FakeStore([]);
    let seen: unknown;
    const invoker: FlowActionInvoker = {
      names: ['watch.await'],
      has: (name) => name === 'watch.await',
      invoke: async (name, args) => {
        seen = args.until;
        return actionOk(name);
      },
    };
    const flow = new FlowEvaluator({ store: store as unknown as WorldStore, actions: invoker, hud });
    const result = await flow.run({
      steps: [
        { op: 'let', name: 'threshold', value: 0.92 },
        { op: 'call', action: 'watch.await', args: {
          until: { op: '>=', args: [{ query: { kind: 'self', field: 'attack_cooldown' } }, { var: 'threshold' }] },
          maxTicks: 5,
        } },
      ],
    });
    expect(result.controlStatus).toBe('completed');
    expect(seen).toMatchObject({ op: '>=', args: [expect.any(Object), 0.92] });
  });


describe('S15 batch4 strip completion boundary', () => {
  class StripStore extends FakeStore {
    override raycast(): Promise<MaybeFact<unknown>> {
      return Promise.resolve({ value: { block: { pos: [0, 64, 0], face: 'up', block: { id: 'minecraft:oak_log' }, dist: 1 } }, source: 'authoritative', observedTick: 100, coverage: { loaded: true, truncated: false } });
    }
  }

  class StripKernel extends FakeKernel {
    result: ActionResult = actionOk('body.hand.use_block');
    onUse: (() => void) | undefined;
    useDelay = true;
    constructor(private readonly stripStore: StripStore) { super(stripStore); }
    override async useBlock(): Promise<ActionResult> {
      if (this.onUse) {
        if (this.useDelay) setTimeout(this.onUse, 60);
        else this.onUse();
      }
      return this.result;
    }
    override async select(): Promise<ActionResult> {
      this.stripStore.self.value.mainHand = { item: 'minecraft:iron_axe', count: 1 };
      return actionOk('body.hand.select');
    }
  }

  function makeStrip() {
    const store = new StripStore([{ invSlot: 0, item: 'minecraft:iron_axe', count: 1 }]);
    store.blocks.set('0,64,0', { id: 'minecraft:oak_log' });
    store.tags.value.blocks['minecraft:logs'] = ['minecraft:oak_log', 'minecraft:stripped_oak_log'];
    store.tags.value.items['minecraft:axes'] = ['minecraft:iron_axe'];
    const kernel = new StripKernel(store);
    const signal = new AbortController();
    const diff = {
      checkpoint: () => ({}),
      diff: () => ({ span: { fromTick: 0, toTick: 1, elapsedMs: 1 }, blocks: { changes: [] }, inventory: { slotDiffs: [], netCounts: {} }, drops: { spawned: [], remainingNearby: [] }, entities: { damaged: [], killed: [] }, self: { hpDelta: 0, foodDelta: 0, airTicksDelta: 0 } }),
    };
    const ctx = { kernel, store, signal: signal.signal, selfName: 'Agent', hud: () => hud, diff } as never;
    return { store, kernel, signal, ctx, diff };
  }

  function event(actor: string | undefined, after = 'minecraft:stripped_oak_log') {
    return { blocks: { changes: [{ pos: [0, 64, 0] as Vec3, before: { id: 'minecraft:oak_log' }, after: { id: after }, ...(actor !== undefined ? { actor } : {}) }] } };
  }

  it('covers immediate, delayed, replaced, gap, stale, external, guard, budget, cancel and L1 interruption', async () => {
    const immediate = makeStrip();
    immediate.kernel.useDelay = false;
    immediate.kernel.onUse = () => {
      immediate.store.blocks.set('0,64,0', { id: 'minecraft:stripped_oak_log' });
      (immediate.ctx as { diff: { diff: () => unknown } }).diff.diff = () => event('Agent');
    };
    expect((await stripLog(immediate.ctx, { target: { kind: 'cell', pos: [0, 64, 0] }, autoApproach: false })).effectStatus).toBe('pass');

    const delayed = makeStrip();
    delayed.kernel.onUse = () => {
      delayed.store.blocks.set('0,64,0', { id: 'minecraft:stripped_oak_log' });
      (delayed.ctx as { diff: { diff: () => unknown } }).diff.diff = () => event('Agent');
    };
    expect((await stripLog(delayed.ctx, { target: { kind: 'cell', pos: [0, 64, 0] }, autoApproach: false })).effectStatus).toBe('pass');

    const replaced = makeStrip();
    replaced.kernel.useDelay = false;
    replaced.kernel.onUse = () => {
      replaced.store.blocks.set('0,64,0', { id: 'minecraft:stone' });
      (replaced.ctx as { diff: { diff: () => unknown } }).diff.diff = () => event('Agent');
    };
    const replacedResult = await stripLog(replaced.ctx, { target: { kind: 'cell', pos: [0, 64, 0] }, autoApproach: false });
    expect(replacedResult.effectStatus).toBe('fail');

    const gap = makeStrip();
    gap.kernel.useDelay = false;
    gap.kernel.onUse = () => {
      gap.store.blocks.set('0,64,0', { id: 'minecraft:stripped_oak_log' });
      (gap.ctx as { diff: { diff: () => unknown } }).diff.diff = () => ({ ...event('Agent'), incomplete: 'evidence_gap' });
    };
    expect((await stripLog(gap.ctx, { target: { kind: 'cell', pos: [0, 64, 0] }, autoApproach: false })).reason).toBe('insufficient_evidence');

    const stale = makeStrip();
    stale.kernel.useDelay = false;
    stale.kernel.onUse = () => {
      stale.store.blocks.set('0,64,0', { id: 'minecraft:stripped_oak_log' });
      (stale.ctx as { diff: { diff: () => unknown } }).diff.diff = () => ({ ...event('Agent'), incomplete: 'stale_recovery' });
    };
    expect((await stripLog(stale.ctx, { target: { kind: 'cell', pos: [0, 64, 0] }, autoApproach: false })).reason).toBe('insufficient_evidence');

    const external = makeStrip();
    external.kernel.useDelay = false;
    external.kernel.onUse = () => {
      external.store.blocks.set('0,64,0', { id: 'minecraft:stripped_oak_log' });
      (external.ctx as { diff: { diff: () => unknown } }).diff.diff = () => event('OtherPlayer');
    };
    expect((await stripLog(external.ctx, { target: { kind: 'cell', pos: [0, 64, 0] }, autoApproach: false })).reason).toBe('attribution_uncertain');

    for (const reason of ['guard_tripped', 'budget_exceeded', 'cancelled'] as const) {
      const interrupted = makeStrip();
      interrupted.kernel.onUse = () => undefined;
      setTimeout(() => interrupted.signal.abort({ reason, detail: `${reason} detail` }), 20);
      const result = await stripLog(interrupted.ctx, { target: { kind: 'cell', pos: [0, 64, 0] }, autoApproach: false });
      expect(result.controlStatus).toBe('interrupted');
      expect(result.reason).toBe(reason);
      expect(result.reasonDetail).toBe(`${reason} detail`);
    }

    const child = makeStrip();
    child.kernel.result = { tool: 'body.hand.use_block', effectStatus: 'unobservable', controlStatus: 'interrupted', reason: 'guard_tripped', reasonDetail: 'original detail', hud };
    const childResult = await stripLog(child.ctx, { target: { kind: 'cell', pos: [0, 64, 0] }, autoApproach: false });
    expect(childResult.controlStatus).toBe('interrupted');
    expect(childResult.reason).toBe('guard_tripped');
    expect(childResult.reasonDetail).toBe('original detail');
  });

  it('uses the flow priority when the tick budget preempts a P0 reflex', async () => {
    const store = new FakeStore([]);
    const body = new FakeBodyPort();
    const lease = new BodyLease(body);
    let aborted = false;
    let entered!: () => void;
    const started = new Promise<void>((resolve) => { entered = resolve; });
    const flow = new FlowEvaluator({
      store: store as unknown as WorldStore,
      actions: {
        names: ['x'], has: () => true,
        invoke: async (_name, _args, opts) => new Promise((resolve) => {
          entered();
          let settled = false;
          const finish = (interrupted: boolean): void => {
            if (settled) return;
            settled = true;
            aborted = interrupted;
            resolve({
              tool: 'x',
              effectStatus: interrupted ? 'unobservable' : 'pass',
              controlStatus: interrupted ? 'interrupted' : 'completed',
              ...(interrupted ? { reason: 'budget_exceeded' as const } : {}),
              hud,
            });
          };
          opts?.signal?.addEventListener('abort', () => finish(true), { once: true });
          // A P3 preempt is rejected by the lease; this fallback turns that bug into a
          // completed result instead of hanging the test.
          setTimeout(() => finish(false), 300);
        }),
      },
      hud, lease,
    });
    const running = flow.run({ steps: [{ op: 'call', action: 'x' }] }, {}, 'detail', { maxTicks: 1 }, hud, 0);
    await started;
    store.emitTick(101);
    const result = await running;
    expect(result.reason).toBe('budget_exceeded');
    expect(result.controlStatus).toBe('interrupted');
    expect(aborted).toBe(true);
  });

});
