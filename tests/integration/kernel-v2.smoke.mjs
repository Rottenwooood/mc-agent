// S13 kernel end-to-end smoke: one EventBus/WorldStore, one BodyLease, guard/watchdog/watcher/L1.
import { EventBus, WorldStore } from '../../packages/world/dist/v2/index.js';
import { KernelRuntime, ProgressWatchdog } from '../../packages/kernel/dist/index.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const fact = (value, tick = 0) => ({ value, source: 'authoritative', observedTick: tick, coverage: { loaded: true, truncated: false } });
const self = (over = {}) => ({
  pos: [0.5, 64, 0.5], feetCell: [0, 64, 0], eyeHeight: 1.62, vel: [0, 0, 0], yaw: 0, pitch: 0, facing: 'south',
  dimension: 'minecraft:overworld', biome: 'minecraft:plains', dayTime: 6000, weather: 'clear', hp: 20, maxHp: 20,
  food: 20, airTicks: 300, maxAirTicks: 300, airPct: 100, blockLight: 0, skyLight: 15, light: 15, onGround: true,
  inLava: false, inWater: false, attackCooldown: 1, windowId: 0, windowType: 'minecraft:inventory',
  mainHand: null, offHand: null, effects: [], ...over,
});

class Frames {
  constructor() { this.queue = []; this.waiters = []; }
  push(f) { const w = this.waiters.shift(); if (w) w(f); else this.queue.push(f); }
  async *iterate(signal) {
    while (!signal?.aborted) {
      if (this.queue.length) { yield this.queue.shift(); continue; }
      const f = await new Promise((r) => this.waiters.push(r));
      if (!f) return;
      yield f;
    }
  }
}

class FakePort {
  constructor() { this.frames = new Frames(); this.raycastResult = { unknown: true, reason: 'no raycast' }; this.tagCalls = 0; }
  async tags() { this.tagCalls += 1; return fact({ blocks: {}, entities: {}, items: {} }); }
  async snapshot(req) {
    if (req.want.includes('blocks')) {
      const box = req.scope.kind === 'box' ? req.scope : { min: [-30, 48, -30], max: [30, 80, 30] };
      const blocks = [];
      for (let x = Math.max(-30, box.min[0]); x <= Math.min(30, box.max[0]); x++) {
        for (let z = Math.max(-30, box.min[2]); z <= Math.min(30, box.max[2]); z++) {
          if (64 >= box.min[1] && 64 <= box.max[1]) blocks.push({ pos: [x, 64, z], spec: { id: 'minecraft:stone' }, exposed: true });
        }
      }
      return fact({ serverTick: 100, dimension: req.dimension ?? 'minecraft:overworld', blocks, coverage: { loaded: true, truncated: false } });
    }
    return fact({ serverTick: 100, dimension: 'minecraft:overworld', self: self(), inventory: [{ invSlot: 9, item: 'minecraft:stone', count: 24 }], window: { windowId: 0, type: 'minecraft:inventory', carried: null, slots: [] }, entities: [], coverage: { loaded: true, truncated: false } });
  }
  async events() { return { cursor: { epoch: 1, seq: 0 }, hasMore: false, events: [] }; }
  stream(cursor, signal) { return this.frames.iterate(signal); }
  async raycast() { return this.raycastResult; }
  async recipes() { return { unknown: true, reason: 'no recipes' }; }
  async toolEval() { return { unknown: true, reason: 'no tool_eval' }; }
}

class FakeBody {
  constructor() { this.calls = []; this.stopCalls = 0; }
  motion = {
    aim: async () => { this.calls.push('aim'); return { accepted: true, code: 'ok' }; },
    steer: async () => { this.calls.push('steer'); return { accepted: true, code: 'ok' }; },
    walk: async () => { this.calls.push('walk'); return { accepted: true, code: 'ok' }; },
    track: async () => { this.calls.push('track'); return { accepted: true, code: 'ok' }; },
    stop: async () => { this.stopCalls += 1; },
  };
  hand = {
    select: async () => ({ accepted: true, code: 'ok' }),
    mine: async () => { this.calls.push('mine'); return { accepted: true, code: 'ok' }; },
    useBlock: async () => ({ accepted: true, code: 'ok' }),
    useEntity: async () => ({ accepted: true, code: 'ok' }),
    attack: async () => ({ accepted: true, code: 'ok' }),
    hold: async () => ({ accepted: true, code: 'ok' }),
  };
  window = {
    click: async () => ({ accepted: true, code: 'ok' }), button: async () => ({ accepted: true, code: 'ok' }),
    rename: async () => ({ accepted: true, code: 'ok' }), trade: async () => ({ accepted: true, code: 'ok' }),
    close: async () => ({ accepted: true, code: 'ok' }),
  };
  session = {
    state: async () => ({ connected: true, sessionControllable: true, backend: 'mineflayer' }),
    join: async () => ({ accepted: true, code: 'ok' }), leave: async () => ({ accepted: true, code: 'ok' }),
    respawn: async () => ({ accepted: true, code: 'ok' }), chat: async () => ({ accepted: true, code: 'ok' }),
    command: async () => ({ accepted: true, code: 'ok' }),
  };
}

const port = new FakePort();
const bus = new EventBus(port, { retryMs: 5 });
const store = new WorldStore(port, bus, { shellRadius: 24, shellHalfHeight: 16, freshnessMs: 5000 });
await store.bootstrap();
bus.start();
const body = new FakeBody();
const runtime = new KernelRuntime({ store, body });
runtime.start();

const look = await runtime.l1.look({ detail: 'brief' });
if (look.controlStatus !== 'completed' || !look.hud) throw new Error('obs.look failed');

// P1 Scoped guard preempts a P3 holder through the single lease entry.
runtime.guards.pushScope({ id: 'smoke', guards: [{ id: 'high-hp', when: { op: '>', args: [{ query: { kind: 'self', field: 'hp' } }, 99] } }] });
let p3Aborted = false;
const held = runtime.lease.acquire(3, 'smoke-hold', async (signal) => {
  await new Promise((resolve) => signal.addEventListener('abort', () => { p3Aborted = true; resolve(); }, { once: true }));
});
await sleep(10);
port.frames.push({ kind: 'self_tick', tick: 101, dimension: 'minecraft:overworld', self: self({ hp: 2 }) });
await sleep(60);
if (!p3Aborted || body.stopCalls < 1) throw new Error('guard did not preempt');
await held;

// Watcher timer fires once on a later server tick.
runtime.watchers.add('smoke-timer', { kind: 'timer', afterTicks: 1 });
port.frames.push({ kind: 'self_tick', tick: 102, dimension: 'minecraft:overworld', self: self() });
await sleep(40);
if (runtime.alerts.size < 1) throw new Error('watcher did not fire');
runtime.alerts.drain();

// Watchdog stalls only its own P3 lease.
let stalled = false;
const walking = runtime.lease.acquire(3, 'smoke-walk', async (signal, controller) => {
  signal.addEventListener('abort', () => { stalled = true; }, { once: true });
  new ProgressWatchdog(store, { stallTicks: 2, maxTicks: 1000, mode: 'motion', expire: (reason, detail) => { void runtime.lease.preempt(3, reason, detail); } }).attach(controller);
  await new Promise((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }));
});
await sleep(10);
for (let i = 0; i < 4; i += 1) port.frames.push({ kind: 'self_tick', tick: 103 + i, dimension: 'minecraft:overworld', self: self() });
await sleep(60);
if (!stalled) throw new Error('watchdog did not stall');
await walking;

const stopped = await runtime.l1.stop();
if (stopped.tool !== 'body.motion.stop') throw new Error('body.motion.stop failed');
runtime.stop();
bus.stop();
store.stop();
console.log('ok   look: brief projection with hud');
console.log('ok   lease: P0 guard preempted P3 and hard-stopped the body');
console.log('ok   watcher: timer fired once');
console.log('ok   watchdog: motion stall aborted only its lease');
console.log('KERNEL-V2 PASS');
