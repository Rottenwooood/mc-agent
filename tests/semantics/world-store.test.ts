import { describe, expect, it } from 'vitest';
import { EventBus, WorldStore } from '@mc-agent/world/v2';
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
      blocks: inside.map((c) => ({ pos: c.pos, spec: c.spec, exposed: true })),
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

function makeStore(cells = floorCells(-30, 30, 64, -30, 30)) {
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
  const store = new WorldStore(port, bus, { shellRadius: 24, shellHalfHeight: 16 });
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
      kind: 'inventory_changed',
      seq: 51,
      tick: 100,
      slotDiffs: [{ invSlot: 9, before: { item: 'minecraft:stone', count: 12 }, after: { item: 'minecraft:dirt', count: 5 } }],
    });
    release();
    await settle(60);
    port.frames.push({
      kind: 'inventory_changed',
      seq: 52,
      tick: 201,
      slotDiffs: [{ invSlot: 9, before: { item: 'minecraft:stone', count: 3 }, after: { item: 'minecraft:dirt', count: 1 } }],
    });
    await settle(30);
    expect(store.inventory?.value).toEqual([{ invSlot: 9, item: 'minecraft:dirt', count: 1 }]);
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

    const ext = await store.readCells({ min: [-30, 60, -30], max: [30, 68, 30] });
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
