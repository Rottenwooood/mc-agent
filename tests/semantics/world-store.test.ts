import { describe, expect, it } from 'vitest';
import { EventBus, StateDiffEngine, WorldStore } from '@mc-agent/world/v2';
import type { SnapshotRequest, StreamFrame, WorldSnapshot } from '@mc-agent/schema';
import { isUnknown } from '@mc-agent/schema';
import { FakeWorldPort, emptySnapshot, fact, floorCells, selfState } from '../helpers/fakePort.js';

const settle = (ms = 20) => new Promise((r) => setTimeout(r, ms));

function blockFact(req: SnapshotRequest, cells: ReturnType<typeof floorCells>, tick = 100) {
  const box = req.scope.kind === 'box' ? req.scope : { min: [-24, 48, -24] as const, max: [24, 80, 24] as const };
  const inside = cells.filter(
    (c) =>
      c.pos[0] >= box.min[0] && c.pos[0] <= box.max[0] &&
      c.pos[1] >= box.min[1] && c.pos[1] <= box.max[1] &&
      c.pos[2] >= box.min[2] && c.pos[2] <= box.max[2],
  );
  return fact(
    emptySnapshot({
      serverTick: tick,
      blocks: inside.map((c) => ({ pos: c.pos, spec: c.spec, exposed: true, ...(c.solid !== undefined ? { solid: c.solid } : {}) })) as WorldSnapshot['blocks'],
    }),
    tick,
  );
}

function resyncFact(snap: Partial<WorldSnapshot>): ReturnType<typeof fact<WorldSnapshot>> {
  return fact(
    emptySnapshot({
      serverTick: 100,
      self: selfState(),
      inventory: [
        { invSlot: 0, item: 'minecraft:iron_pickaxe', count: 1 },
        { invSlot: 9, item: 'minecraft:stone', count: 12 },
      ],
      window: { windowId: 0, type: 'minecraft:inventory', carried: null, slots: [] },
      entities: [
        {
          id: 7,
          type: 'minecraft:zombie',
          pos: [3, 64, 0],
          vel: [0, 0, 0],
          yaw: 0,
          pitch: 0,
          hp: 20,
          hostile: true,
          projectile: false,
          onGround: true,
        },
      ],
      ...snap,
    }),
  );
}

function makeStore(cells = floorCells(-30, 30, 64, -30, 30), opts: { freshnessMs?: number } = {}) {
  const port = new FakeWorldPort();
  let blockCalls = 0;
  port.snapshotHandler = (req) => {
    if (req.want.includes('blocks')) {
      blockCalls += 1;
      return blockFact(req, cells);
    }
    return resyncFact({});
  };
  const bus = new EventBus(port, { retryMs: 5 });
  const store = new WorldStore(port, bus, { shellRadius: 24, shellHalfHeight: 16, ...opts });
  return { port, bus, store, blockCalls: () => blockCalls };
}

describe('WorldStore', () => {
  it('bootstraps tags and the atomic snapshot', async () => {
    const { port, bus, store } = makeStore();
    await store.bootstrap();
    expect(port.tagCalls).toBe(1);
    expect(store.self?.value.dimension).toBe('minecraft:overworld');
    expect(store.inventory?.value).toHaveLength(2);
    expect(store.window?.value.windowId).toBe(0);
    expect(store.entities.get(7)?.type).toBe('minecraft:zombie');
    expect(store.activeShell?.ready).toBe(true);
    expect(store.activeShell?.size).toBeGreaterThan(0);
    bus.stop();
    store.stop();
  });

  it('applies live frames and patches the shell', async () => {
    const cells = floorCells(-30, 30, 64, -30, 30);
    const { port, bus, store } = makeStore(cells);
    await store.bootstrap();
    bus.start();
    port.frames.push({
      kind: 'self_tick',
      tick: 101,
      dimension: 'minecraft:overworld',
      self: selfState({ pos: [1.5, 64, 0.5], feetCell: [1, 64, 0] }),
    });
    port.frames.push({
      kind: 'block_changed',
      seq: 9,
      tick: 101,
      dimension: 'minecraft:overworld',
      pos: [0, 64, 0],
      before: { id: 'minecraft:stone' },
      after: { id: 'minecraft:air' },
      actor: 'Agent',
    });
    port.frames.push({
      kind: 'inventory_changed',
      seq: 10,
      tick: 101,
      slotDiffs: [{ invSlot: 9, before: { item: 'minecraft:stone', count: 12 }, after: { item: 'minecraft:stone', count: 10 } }],
    });
    port.frames.push({
      kind: 'entity_delta',
      seq: 11,
      tick: 101,
      dimension: 'minecraft:overworld',
      spawned: [],
      updated: [],
      removed: [7],
    });
    // The shell patch removes the mined cell: the fake scan now reports a hole.
    port.snapshotHandler = (req) => {
      if (!req.want.includes('blocks')) return resyncFact({});
      const filtered = cells.filter((c) => !(c.pos[0] === 0 && c.pos[1] === 64 && c.pos[2] === 0));
      return blockFact(req, filtered);
    };
    port.frames.push({
      kind: 'block_changed',
      seq: 12,
      tick: 102,
      dimension: 'minecraft:overworld',
      pos: [0, 64, 0],
      before: { id: 'minecraft:stone' },
      after: { id: 'minecraft:air' },
      actor: 'Agent',
    });
    await settle(80);
    expect(store.inventory?.value.find((s) => s.invSlot === 9)?.count).toBe(10);
    expect(store.entities.has(7)).toBe(false);
    expect(store.eventSeq).toBe(12);
    expect(store.activeShell?.get([0, 64, 0])).toBeUndefined();
    bus.stop();
    store.stop();
  });

  it('buffers live frames across a reset and drops those the snapshot already covers', async () => {
    const { port, bus, store } = makeStore();
    await store.bootstrap();
    bus.start();
    const checkpoint = new StateDiffEngine(store).checkpoint();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let resyncCalls = 0;
    port.snapshotHandler = async (req) => {
      if (req.want.includes('blocks')) return blockFact(req, floorCells(-30, 30, 64, -30, 30));
      resyncCalls += 1;
      if (resyncCalls === 1) {
        await gate;
        return resyncFact({
          serverTick: 200,
          inventory: [{ invSlot: 9, item: 'minecraft:stone', count: 3 }],
        });
      }
      return resyncFact({});
    };
    port.frames.push({ kind: 'stream_reset', epoch: 1, seq: 50, reason: 'surface_dirty' });
    await settle(10);
    // Buffered while the snapshot is in flight: tick <= 200 must be dropped, > 200 applied.
    port.frames.push({
      kind: 'block_changed',
      seq: 51,
      tick: 100,
      dimension: 'minecraft:overworld',
      pos: [0, 64, 0],
      before: { id: 'minecraft:stone' },
      after: { id: 'minecraft:air' },
      actor: 'Agent',
    });
    port.frames.push({
      kind: 'inventory_changed',
      seq: 52,
      tick: 100,
      slotDiffs: [{ invSlot: 9, before: { item: 'minecraft:stone', count: 12 }, after: { item: 'minecraft:dirt', count: 5 } }],
    });
    release();
    await settle(60);
    port.frames.push({
      kind: 'inventory_changed',
      seq: 53,
      tick: 201,
      slotDiffs: [{ invSlot: 9, before: { item: 'minecraft:stone', count: 3 }, after: { item: 'minecraft:dirt', count: 1 } }],
    });
    await settle(30);
    expect(store.inventory?.value).toEqual([{ invSlot: 9, item: 'minecraft:dirt', count: 1 }]);
    // The snapshot carries state, not evidence history: the replayed block at tick<=snapshot
    // still appears in the diff for a checkpoint taken before the reconnect.
    const delta = new StateDiffEngine(store).diff(checkpoint);
    expect(delta.blocks.changes.some((c) => c.pos[0] === 0 && c.pos[1] === 64 && c.pos[2] === 0)).toBe(true);
    bus.stop();
    store.stop();
  });

  it('marks evidence incomplete when the server could not replay the gap', async () => {
    const { port, bus, store } = makeStore();
    await store.bootstrap();
    bus.start();
    const checkpoint = new StateDiffEngine(store).checkpoint();
    port.frames.push({ kind: 'stream_reset', epoch: 1, seq: 50, reason: 'slow_consumer' });
    await settle(80);
    const delta = new StateDiffEngine(store).diff(checkpoint);
    expect(delta.blocks.truncated).toBeDefined();
    bus.stop();
    store.stop();
  });

  it('keeps shells dimension-isolated', async () => {
    const overworld = floorCells(-30, 30, 64, -30, 30);
    const nether = floorCells(-30, 30, 64, -30, 30).map((c) => ({ ...c, spec: { id: 'minecraft:netherrack' } }));
    const port = new FakeWorldPort();
    const blockBoxes: Array<{ dimension?: string; min: readonly number[]; max: readonly number[] }> = [];
    port.snapshotHandler = (req) => {
      if (req.want.includes('blocks')) {
        blockBoxes.push({ dimension: req.dimension, min: req.scope.kind === 'box' ? req.scope.min : [], max: req.scope.kind === 'box' ? req.scope.max : [] });
        return blockFact(req, req.dimension === 'minecraft:the_nether' ? nether : overworld);
      }
      return resyncFact({});
    };
    const bus = new EventBus(port, { retryMs: 5 });
    const store = new WorldStore(port, bus);
    await store.bootstrap();
    bus.start();
    const before = blockBoxes.length;
    port.frames.push({
      kind: 'block_changed',
      seq: 20,
      tick: 101,
      dimension: 'minecraft:the_nether',
      pos: [0, 64, 0],
      before: { id: 'minecraft:netherrack' },
      after: { id: 'minecraft:air' },
      actor: 'Agent',
    });
    await settle(40);
    expect(blockBoxes.length).toBe(before);
    expect(store.activeShell?.get([0, 64, 0])?.spec.id).toBe('minecraft:stone');
    expect(store.shells.has('minecraft:the_nether')).toBe(false);
    bus.stop();
    store.stop();
  });

  it('reads inside the shell without HTTP and marks larger scans extended/unknown', async () => {
    const { port, bus, store, blockCalls } = makeStore();
    await store.bootstrap();
    const before = blockCalls();
    const mem = await store.readCells({ min: [-4, 60, -4], max: [4, 68, 4] });
    expect(isUnknown(mem)).toBe(false);
    if (!isUnknown(mem)) {
      expect(mem.value.extended).toBe(false);
      expect(mem.value.cells.length).toBeGreaterThan(0);
    }
    expect(blockCalls()).toBe(before);

    const ext = await store.readCells({ min: [-30, 60, -30], max: [30, 68, 30] }, { allowExtended: true });
    expect(isUnknown(ext)).toBe(false);
    if (!isUnknown(ext)) expect(ext.value.extended).toBe(true);
    expect(blockCalls()).toBeGreaterThan(before);

    port.snapshotHandler = (req) => {
      if (req.want.includes('blocks')) {
        return {
          unknown: true,
          reason: 'region not loaded',
        } as unknown as ReturnType<typeof fact<WorldSnapshot>>;
      }
      return resyncFact({});
    };
    const missing = await store.readCells({ min: [100, 60, 100], max: [101, 61, 101] });
    expect(isUnknown(missing)).toBe(true);
    bus.stop();
    store.stop();
  });
});

describe('WorldStore dimension and freshness boundaries', () => {
  it('serves a default brief box from memory after walking and reports a gap without HTTP', async () => {
    const { port, bus, store, blockCalls } = makeStore();
    await store.bootstrap();
    bus.start();
    port.frames.push({
      kind: 'self_tick',
      tick: 101,
      dimension: 'minecraft:overworld',
      self: selfState({ pos: [15.5, 64, 0.5], feetCell: [15, 64, 0] }),
    });
    await settle(60);
    await store.activeShell?.whenIdle();
    const before = blockCalls();
    // Same chunk: the chunk-wide coverage already includes the default view, so walking
    // does not refetch the frontier and the read stays on memory.
    const mem = await store.readCells({ min: [-9, 52, -24], max: [39, 76, 24] });
    expect(isUnknown(mem)).toBe(false);
    if (!isUnknown(mem)) expect(mem.value.extended).toBe(false);
    expect(blockCalls()).toBe(before);

    port.frames.push({
      kind: 'self_tick',
      tick: 102,
      dimension: 'minecraft:overworld',
      self: selfState({ pos: [16.5, 64, 0.5], feetCell: [16, 64, 0] }),
    });
    await settle(60);
    await store.activeShell?.whenIdle();
    const beforeRead = blockCalls();
    const res = await store.readCells({ min: [-8, 53, -24], max: [40, 77, 24] });
    expect(isUnknown(res)).toBe(false);
    if (!isUnknown(res)) expect(res.value.extended).toBe(false);
    expect(blockCalls()).toBe(beforeRead);
    const far = await store.readCells({ min: [200, 60, 200], max: [201, 61, 201] });
    expect(isUnknown(far)).toBe(true);
    expect(blockCalls()).toBe(beforeRead);
    bus.stop();
    store.stop();
  });

  it('isolates same-coordinate blocks by dimension on shells and blockAt', async () => {
    const port = new FakeWorldPort();
    port.snapshotHandler = (req) => {
      if (req.want.includes('blocks')) {
        const dimension = req.dimension ?? 'minecraft:overworld';
        const id = dimension === 'minecraft:the_nether' ? 'minecraft:netherrack' : 'minecraft:stone';
        const box = req.scope.kind === 'box' ? req.scope : { min: [-24, 48, -24] as const, max: [24, 80, 24] as const };
        const blocks = [];
        for (let x = Math.max(-30, box.min[0]); x <= Math.min(30, box.max[0]); x++) {
          for (let z = Math.max(-30, box.min[2]); z <= Math.min(30, box.max[2]); z++) {
            if (64 >= box.min[1] && 64 <= box.max[1]) blocks.push({ pos: [x, 64, z], spec: { id }, exposed: true });
          }
        }
        return fact(emptySnapshot({ serverTick: 100, dimension, blocks }));
      }
      return resyncFact({});
    };
    const bus = new EventBus(port, { retryMs: 5 });
    const store = new WorldStore(port, bus);
    await store.bootstrap();
    bus.start();
    port.frames.push({
      kind: 'self_tick',
      tick: 101,
      dimension: 'minecraft:overworld',
      self: selfState({ pos: [0.5, 64, 0.5], feetCell: [0, 64, 0] }),
    });
    await settle(40);
    expect(store.blockAt([0, 64, 0]).value).toEqual({ id: 'minecraft:stone' });

    port.frames.push({
      kind: 'self_tick',
      tick: 102,
      dimension: 'minecraft:the_nether',
      self: selfState({ dimension: 'minecraft:the_nether', pos: [0.5, 64, 0.5], feetCell: [0, 64, 0] }),
    });
    await settle(80);
    expect(store.blockAt([0, 64, 0]).value).toEqual({ id: 'minecraft:netherrack' });

    // A late overworld frame must patch the overworld shell with overworld data only.
    port.frames.push({
      kind: 'block_changed',
      seq: 30,
      tick: 103,
      dimension: 'minecraft:overworld',
      pos: [1, 64, 0],
      before: { id: 'minecraft:stone' },
      after: { id: 'minecraft:air' },
      actor: 'world',
    });
    await settle(60);
    const overworld = store.shells.get('minecraft:overworld');
    const nether = store.shells.get('minecraft:the_nether');
    expect(overworld?.get([1, 64, 0])?.spec.id ?? 'minecraft:air').not.toBe('minecraft:netherrack');
    expect(nether?.get([0, 64, 0])?.spec.id).toBe('minecraft:netherrack');

    // Cross-dimension entity_delta must be ignored; returning to overworld refreshes shell.
    port.frames.push({
      kind: 'entity_delta',
      seq: 31,
      tick: 104,
      dimension: 'minecraft:overworld',
      spawned: [{ id: 99, type: 'minecraft:pig', pos: [1, 64, 0], vel: [0, 0, 0], yaw: 0, pitch: 0, hostile: false, projectile: false, onGround: true }],
      updated: [],
      removed: [],
    });
    await settle(20);
    expect(store.entities.has(99)).toBe(false);

    bus.stop();
    store.stop();
  });

  it('makes stale facts unreadable and accepts a lower tick in a new epoch', async () => {
    const { port, bus, store } = makeStore(floorCells(-30, 30, 64, -30, 30), { freshnessMs: 80 });
    await store.bootstrap();
    bus.start();
    port.frames.push({ kind: 'self_tick', tick: 101, dimension: 'minecraft:overworld', self: selfState() });
    await settle(20);
    expect(store.self).toBeDefined();
    await settle(120);
    expect(store.self).toBeUndefined();
    expect(isUnknown(store.blockAt([0, 64, 0]))).toBe(true);

    // New epoch snapshot at a much lower tick must replace, not max with, the old tick.
    port.snapshotHandler = (req) => {
      if (req.want.includes('blocks')) return blockFact(req, floorCells(-30, 30, 64, -30, 30), 10);
      return resyncFact({ serverTick: 10 });
    };
    port.frames.push({ kind: 'stream_reset', epoch: 2, seq: 0, reason: 'epoch_changed' });
    await settle(40);
    expect(store.serverTick).toBe(10);
    expect(store.self).toBeDefined();
    bus.stop();
    store.stop();
  });
});

describe('WorldStore recovery epochs and failed restores', () => {
  it('discards an in-flight restore when a new epoch arrives', async () => {
    const port = new FakeWorldPort();
    let egocentric = 0;
    let releaseA!: () => void;
    const gateA = new Promise<void>((resolve) => {
      releaseA = resolve;
    });
    port.snapshotHandler = (req) => {
      if (req.want.includes('blocks')) return blockFact(req, floorCells(-30, 30, 64, -30, 30), 100);
      egocentric += 1;
      if (egocentric === 1) {
        return resyncFact({ serverTick: 100, inventory: [{ invSlot: 9, item: 'minecraft:stone', count: 24 }] });
      }
      if (egocentric === 2) {
        return gateA.then(() => resyncFact({ serverTick: 200, inventory: [{ invSlot: 9, item: 'minecraft:stone', count: 99 }] }));
      }
      return resyncFact({ serverTick: 10, inventory: [{ invSlot: 9, item: 'minecraft:dirt', count: 1 }] });
    };
    const bus = new EventBus(port, { retryMs: 5 });
    const store = new WorldStore(port, bus);
    await store.bootstrap();
    bus.start();

    port.frames.push({ kind: 'stream_reset', epoch: 1, seq: 10, reason: 'subscribed' });
    await settle(20);
    // Old-epoch evidence and state while the epoch-1 snapshot is still in flight.
    port.frames.push({
      kind: 'block_changed',
      seq: 10,
      tick: 105,
      dimension: 'minecraft:overworld',
      pos: [5, 64, 5],
      before: { id: 'minecraft:stone' },
      after: { id: 'minecraft:air' },
      actor: 'Agent',
    });
    await settle(10);
    port.frames.push({ kind: 'stream_reset', epoch: 2, seq: 1, reason: 'epoch_changed' });
    await settle(20);
    port.frames.push({
      kind: 'block_changed',
      seq: 2,
      tick: 3,
      dimension: 'minecraft:overworld',
      pos: [6, 64, 6],
      before: { id: 'minecraft:stone' },
      after: { id: 'minecraft:air' },
      actor: 'Agent',
    });
    releaseA();
    await settle(250);

    expect(store.streamEpoch).toBe(2);
    expect(store.serverTick).toBe(10);
    expect(store.inventory?.value).toEqual([{ invSlot: 9, item: 'minecraft:dirt', count: 1 }]);
    expect(store.eventSeq).toBe(2);
    const positions = store.blockChangesSince(-1).changes.map((c) => c.pos.join(','));
    expect(positions).toEqual(['6,64,6']);
    bus.stop();
    store.stop();
  });

  it('keeps same-epoch action evidence across a surface_dirty reset', async () => {
    const port = new FakeWorldPort();
    let egocentric = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    port.snapshotHandler = (req) => {
      if (req.want.includes('blocks')) return blockFact(req, floorCells(-30, 30, 64, -30, 30));
      egocentric += 1;
      if (egocentric === 3) return gate.then(() => resyncFact({ serverTick: 200 }));
      return resyncFact({ serverTick: egocentric === 4 ? 200 : 100 });
    };
    const bus = new EventBus(port, { retryMs: 5 });
    const store = new WorldStore(port, bus);
    await store.bootstrap();
    bus.start();

    // Establish epoch 1 so the checkpoint is made inside a readable epoch.
    port.frames.push({ kind: 'stream_reset', epoch: 1, seq: 5, reason: 'subscribed' });
    await settle(60);
    expect(store.streamEpoch).toBe(1);
    const engine = new StateDiffEngine(store);
    const cp = engine.checkpoint();

    // A reconnect starts a slow restore, a legal action is buffered, then the server
    // appends a same-epoch surface_dirty boundary at the action's sequence.
    port.frames.push({ kind: 'stream_reset', epoch: 1, seq: 9, reason: 'subscribed' });
    await settle(20);
    port.frames.push({
      kind: 'block_changed',
      seq: 10,
      tick: 105,
      dimension: 'minecraft:overworld',
      pos: [2, 64, 2],
      before: { id: 'minecraft:stone' },
      after: { id: 'minecraft:air' },
      actor: 'Agent',
    });
    await settle(10);
    port.frames.push({ kind: 'stream_reset', epoch: 1, seq: 10, reason: 'surface_dirty' });
    await settle(20);
    release();
    await settle(250);

    expect(store.streamEpoch).toBe(1);
    const delta = engine.diff(cp);
    const positions = delta.blocks.changes.map((c) => c.pos.join(','));
    expect(positions).toContain('2,64,2');
    expect(delta.incomplete).toBeUndefined();
    bus.stop();
    store.stop();
  });

  it('retries a failed recovery on a timer without reopening readiness', async () => {
    const port = new FakeWorldPort();
    let egocentric = 0;
    port.snapshotHandler = (req) => {
      if (req.want.includes('blocks')) return blockFact(req, floorCells(-30, 30, 64, -30, 30));
      egocentric += 1;
      return { unknown: true, reason: 'observer down' } as unknown as ReturnType<typeof fact<WorldSnapshot>>;
    };
    const bus = new EventBus(port, { retryMs: 5 });
    const store = new WorldStore(port, bus, { recoveryRetryMs: 200 });
    await store.bootstrap();
    bus.start();
    for (let i = 0; i < 8; i += 1) {
      port.frames.push({
        kind: 'self_tick',
        tick: 101 + i,
        dimension: 'minecraft:overworld',
        self: selfState({ pos: [0.5 + i, 64, 0.5], feetCell: [i, 64, 0] }),
      });
    }
    await settle(60);
    expect(store.isFresh()).toBe(false);
    expect(store.self).toBeUndefined();
    expect(store.inventory).toBeUndefined();
    // Healthy ticks do not each start a restore; the timed retry is the only extra call.
    expect(egocentric).toBe(3);

    port.snapshotHandler = (req) => {
      if (req.want.includes('blocks')) return blockFact(req, floorCells(-30, 30, 64, -30, 30));
      egocentric += 1;
      return resyncFact({});
    };
    await settle(320);
    expect(egocentric).toBeGreaterThan(3);
    expect(store.isFresh()).toBe(true);
    expect(store.self).toBeDefined();
    expect(store.inventory?.value.length).toBeGreaterThan(0);
    bus.stop();
    store.stop();
  });

  it('re-arms stale notifications after a successful resync handoff', async () => {
    const { port, bus, store } = makeStore(undefined, { freshnessMs: 60 });
    await store.bootstrap();
    bus.start();
    const events: boolean[] = [];
    store.onStaleChange((stale) => events.push(stale));
    await settle(100);
    expect(store.isFresh()).toBe(false);
    expect(events).toEqual([true]);
    port.frames.push({ kind: 'stream_reset', epoch: 1, seq: 50, reason: 'subscribed' });
    await settle(30);
    expect(store.isFresh()).toBe(true);
    expect(events).toEqual([true, false]);
    await settle(100);
    expect(store.isFresh()).toBe(false);
    expect(events).toEqual([true, false, true]);
    bus.stop();
    store.stop();
  });

  it('uses entityRadius 48 by default and retries cleanly on resync buffer overflow', async () => {
    const port = new FakeWorldPort();
    const radii: number[] = [];
    const errors: unknown[] = [];
    let release!: () => void;
    let gate: Promise<void> | null = null;
    port.snapshotHandler = async (req) => {
      if (req.want.includes('blocks')) return blockFact(req, floorCells(-30, 30, 64, -30, 30));
      if (req.scope.kind === 'egocentric') radii.push(req.scope.radius);
      if (gate) await gate;
      return resyncFact({});
    };
    const bus = new EventBus(port, { retryMs: 5 });
    const store = new WorldStore(port, bus, { onError: (e) => errors.push(e) });
    await store.bootstrap();
    expect(radii).toContain(48);
    bus.start();

    gate = new Promise<void>((r) => { release = r; });
    port.frames.push({ kind: 'stream_reset', epoch: 1, seq: 1, reason: 'resync' });
    await settle(15);
    for (let i = 0; i < 4105; i += 1) {
      port.frames.push({
        kind: 'entity_delta',
        seq: 2 + i,
        tick: 101 + i,
        added: [],
        updated: [],
        removed: [],
      });
    }
    await settle(25);
    gate = null;
    release();
    await settle(60);
    expect(errors).toContain('resync buffer overflow');
    expect(store.isFresh()).toBe(true);
    bus.stop();
    store.stop();
  });

  it('rejects readCells as stale when epoch changes while awaiting shell.whenIdle', async () => {
    const port = new FakeWorldPort();
    let releaseBlocks!: () => void;
    let blockGate: Promise<void> | null = null;
    port.snapshotHandler = async (req) => {
      if (req.want.includes('blocks')) {
        if (blockGate) await blockGate;
        return blockFact(req, floorCells(-30, 30, 64, -30, 30));
      }
      return resyncFact({});
    };
    const bus = new EventBus(port, { retryMs: 5 });
    const store = new WorldStore(port, bus, { shellRadius: 24, shellHalfHeight: 16 });
    await store.bootstrap();
    bus.start();

    blockGate = new Promise<void>((r) => { releaseBlocks = r; });
    void store.activeShell!.refresh([10, 64, 0]);
    await settle(10);
    const pending = store.readCells({ min: [45, 64, 0], max: [46, 64, 0] });
    port.frames.push({ kind: 'stream_reset', epoch: 2, seq: 1, reason: 'dimension_changed' });
    await settle(15);
    blockGate = null;
    releaseBlocks();
    const res = await pending;
    expect(isUnknown(res)).toBe(true);
    if (isUnknown(res)) expect(res.reason).toBe('observation stale');
    bus.stop();
    store.stop();
  });
});
