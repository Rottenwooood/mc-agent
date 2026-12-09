// S14 smoke: L2 distribute, L3 blueprint, async smelt watcher, compact escalation.
import { StdlibActions, formatReport, L2_ACTIONS } from '../../packages/stdlib/dist/index.js';
import { FlowEvaluator, StaticValidator, STDLIB_FLOWS, BLUEPRINT3D } from '../../packages/flow/dist/index.js';

const hud = {
  tick: 100, timeOfDay: 'day', weather: 'clear',
  self: { pos: [0.5, 64, 0.5], biome: 'plains', hp: 20, maxHp: 20, food: 20, airPct: 100, light: 15, onGround: true, held: null, windowOpen: null },
  threats: [], dropsNear: [], alerts: [],
};
const ok = (tool, data) => ({ tool, effectStatus: 'pass', controlStatus: 'completed', data, hud });
const worldDelta = (pos, before, after) => ({
  span: { fromTick: 100, toTick: 101, elapsedMs: 1 },
  blocks: { changes: [{ pos, before: { id: before }, after: { id: after }, actor: 'SmokeBot' }] },
  inventory: { slotDiffs: [], netCounts: {} },
  drops: { spawned: [], remainingNearby: [] },
  entities: { damaged: [], killed: [] },
  self: { hpDelta: 0, foodDelta: 0, airTicksDelta: 0 },
});
const fail = (tool, detail) => ({ tool, effectStatus: 'unobservable', controlStatus: 'blocked', reason: 'precondition_failed', reasonDetail: detail, hud });

class Store {
  constructor(inv) {
    this.serverTick = 100;
    this.self = { value: { feetCell: [0, 64, 0], pos: [0.5, 64, 0.5], mainHand: null, offHand: null } };
    this.inventory = { value: inv };
    this.window = { value: { windowId: 0, type: 'minecraft:inventory', carried: null, slots: [] } };
    this.tags = { value: { blocks: {}, entities: {}, items: {} } };
    this.hazards = { isHazard: () => false, isFluid: (b) => !!b.fluid };
    this.blocks = new Map();
  }
  isFresh() { return true; }
  blockAt(pos) {
    return { value: this.blocks.get(pos.join(',')) ?? { id: 'minecraft:air' }, source: 'authoritative', observedTick: 100, coverage: { loaded: true, truncated: false } };
  }
  solidAt(pos) {
    const id = this.blocks.get(pos.join(','))?.id ?? 'minecraft:air';
    if (id.includes('torch')) return false;
    return !id.includes('air');
  }
  raycast() { return Promise.resolve({ value: {}, source: 'authoritative', observedTick: 100, coverage: { loaded: true, truncated: false } }); }
  recipes() { return Promise.resolve({ value: { recipes: [], fuelTicks: {} }, source: 'authoritative', observedTick: 100, coverage: { loaded: true, truncated: false } }); }
  entityList() { return []; }
  inventoryCounts() { return new Map(); }
}

class Kernel {
  constructor(store) { this.store = store; this.watches = []; }
  look() { return Promise.resolve(ok('obs.look')); }
  inventory() { return ok('obs.inventory', this.store.inventory.value); }
  inspect() { return ok('obs.inspect'); }
  raycast() { return Promise.resolve(ok('obs.raycast')); }
  recipes() {
    return Promise.resolve(ok('obs.recipes', {
      recipes: [{ id: 'minecraft:iron_ingot_from_smelting_raw_iron', kind: 'smelting', result: { item: 'minecraft:iron_ingot', count: 1 }, requiresTable: false, ingredients: [], cookingTicks: 200 }],
      fuelTicks: {},
    }));
  }
  walk() { return Promise.resolve(ok('body.motion.walk')); }
  mine() { return Promise.resolve(ok('body.hand.mine')); }
  useBlock() { const win = this.store.window.value; const slots = win.slots.some((s) => s.invIndex !== undefined) ? win.slots : [...win.slots, ...this.store.inventory.value.map((stack) => ({ menuSlot: stack.invSlot < 9 ? 36 + stack.invSlot : stack.invSlot, section: 'main', invIndex: stack.invSlot, stack: { item: stack.item, count: stack.count } }))]; this.store.window.value = { ...win, windowId: 1, slots }; return Promise.resolve(ok('body.hand.use_block')); }
  useEntity() { return Promise.resolve(ok('body.hand.use_entity')); }
  select() { return Promise.resolve(ok('body.hand.select')); }
  close() { this.store.window.value = { ...this.store.window.value, windowId: 0 }; return Promise.resolve(ok('body.window.close')); }
  stop() { return Promise.resolve(ok('body.motion.stop')); }
  addWatch(id, spec) { this.watches.push({ id, spec }); return ok('watch.add'); }
  awaitWatch() { return Promise.resolve(ok('watch.await')); }
  click(menuSlot, mode) {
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
      return ok('body.window.click');
    }
    const invSlot = menuSlot >= 36 && menuSlot <= 44 ? menuSlot - 36 : menuSlot;
    const inv = this.store.inventory.value;
    const stack = inv.find((s) => s.invSlot === invSlot);
    const carried = this.store.window.value.carried;
    if (mode === 'left') {
      if (!carried && stack) {
        this.store.window.value.carried = { item: stack.item, count: stack.count };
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
    return ok('body.window.click');
  }
}

const store = new Store([{ invSlot: 9, item: 'minecraft:stone', count: 64 }]);
const kernel = new Kernel(store);
const stdlib = new StdlibActions(kernel, store);
const layout = Array.from({ length: 28 }, (_, slot) => ({ slot, count: 2 }))
  .concat(Array.from({ length: 8 }, (_, i) => ({ slot: 28 + i, count: 1 })));
const dist = await stdlib.invoke('act.inv.distribute', { item: 'minecraft:stone', layout });
if (dist.effectStatus !== 'pass' || store.window.value.carried !== null) throw new Error('distribute failed');
for (const e of layout) if ((store.inventory.value.find((s) => s.invSlot === e.slot)?.count ?? 0) !== e.count) throw new Error('layout mismatch');
console.log('ok   distribute 64 stones into 36 slots, cursor empty');

const placed = [];
const invoker = {
  names: ['act.block.place', 'act.nav.goto'],
  has: (n) => n === 'act.block.place' || n === 'act.nav.goto',
  invoke: async (n, a) => {
    if (n === 'act.nav.goto') return ok(n);
    placed.push(a.target.pos.join(','));
    store.blocks.set(a.target.pos.join(','), a.block);
    return { ...ok(n), delta: worldDelta(a.target.pos, 'minecraft:air', a.block.id) };
  },
};
const flow = new FlowEvaluator({ store, actions: invoker, hud });
flow.define(BLUEPRINT3D);
const bp = await flow.run('lib.std.blueprint3d', { origin: [0, 64, 0], grid: [[[{ id: 'minecraft:stone' }, { id: 'minecraft:stone' }]]] });
if (bp.effectStatus !== 'pass' || placed.join('|') !== '0,64,0|1,64,0') throw new Error('blueprint failed');
console.log('ok   blueprint3d expanded, placed and asserted');

const smeltStore = new Store([{ invSlot: 0, item: 'minecraft:raw_iron', count: 4 }, { invSlot: 1, item: 'minecraft:oak_log', count: 1 }]);
smeltStore.blocks.set('0,64,0', { id: 'minecraft:furnace', props: { lit: 'false' } });
smeltStore.window.value = {
  windowId: 2, type: 'minecraft:furnace', carried: null,
  slots: [
    { menuSlot: 0, section: 'input', stack: null },
    { menuSlot: 1, section: 'fuel', stack: null },
    { menuSlot: 2, section: 'output', stack: null },
  ],
};
const smeltKernel = new Kernel(smeltStore);
const smelt = await new StdlibActions(smeltKernel, smeltStore).invoke('act.work.smelt_load', {
  target: { kind: 'cell', pos: [0, 64, 0] },
  input: { item: 'minecraft:raw_iron', count: 4 },
  fuel: { item: 'minecraft:oak_log', count: 1 },
});
if (smelt.effectStatus !== 'pass' || smeltKernel.watches.length !== 1 || smeltKernel.watches[0].spec.kind !== 'any_of') throw new Error('smelt watcher failed');
console.log('ok   smelt_load returned and registered timer-or-dark watcher');

const compact = formatReport({ tool: 'act.work.craft', effectStatus: 'pass', controlStatus: 'completed', hud }, 'compact');
const escalated = formatReport({ tool: 'act.work.craft', effectStatus: 'fail', controlStatus: 'completed', reason: 'effect_not_observed', failedPhase: 'open_and_craft', trace: [], hud }, 'compact');
if (compact.reportMode !== 'compact' || escalated.reportMode !== 'detail' || escalated.escalatedFrom !== 'compact') throw new Error('report folding failed');
console.log('ok   compact stays compact on success and escalates on failure');

const validator = new StaticValidator(new Set([
  'act.block.place', ...L2_ACTIONS,
  'obs.look', 'obs.inventory', 'obs.inspect', 'obs.raycast', 'obs.recipes', 'obs.memory',
  'body.motion.aim', 'body.motion.steer', 'body.motion.walk', 'body.motion.track', 'body.motion.stop',
  'body.hand.select', 'body.hand.mine', 'body.hand.use_block', 'body.hand.use_entity', 'body.hand.attack', 'body.hand.hold',
  'body.window.click', 'body.window.button', 'body.window.rename', 'body.window.trade', 'body.window.close',
  'body.session.chat', 'body.session.command', 'body.session.respawn', 'body.session.join', 'body.session.leave',
  'watch.add', 'watch.remove', 'watch.list', 'watch.await',
]));
for (const f of Object.values(STDLIB_FLOWS)) validator.validate(f);
console.log('ok   all lib.std flows validate');
console.log('S14 PASS');
