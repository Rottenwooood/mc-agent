import { describe, expect, it } from 'vitest';
import { EventBus, StateDiffEngine, WorldStore } from '@mc-agent/world/v2';
import type { SnapshotRequest, StreamFrame, WorldSnapshot } from '@mc-agent/schema';
import { FakeWorldPort, emptySnapshot, fact, floorCells, selfState } from '../helpers/fakePort.js';

const settle = (ms = 30) => new Promise((r) => setTimeout(r, ms));

function blockFact(req: SnapshotRequest) {
  const box = req.scope.kind === 'box' ? req.scope : { min: [-24, 48, -24] as const, max: [24, 80, 24] as const };
  const cells = floorCells(-30, 30, 64, -30, 30).filter(
    (c) =>
      c.pos[0] >= box.min[0] && c.pos[0] <= box.max[0] &&
      c.pos[1] >= box.min[1] && c.pos[1] <= box.max[1] &&
      c.pos[2] >= box.min[2] && c.pos[2] <= box.max[2],
  );
  return fact(emptySnapshot({ serverTick: 100, blocks: cells.map((c) => ({ pos: c.pos, spec: c.spec, exposed: true })) }));
}

function bootSnapshot(inventoryCount = 12): WorldSnapshot {
  return emptySnapshot({
    serverTick: 100,
    self: selfState(),
    inventory: [{ invSlot: 9, item: 'minecraft:stone', count: inventoryCount }],
    window: { windowId: 0, type: 'minecraft:inventory', carried: null, slots: [] },
    entities: [
      {
        id: 7,
        type: 'minecraft:zombie',
        pos: [4, 64, 0],
        vel: [0, 0, 0],
        yaw: 0,
        pitch: 0,
        hp: 20,
        maxHp: 20,
        hostile: true,
        projectile: false,
        onGround: true,
      },
      {
        id: 8,
        type: 'minecraft:item',
        pos: [2, 64, 2],
        vel: [0, 0, 0],
        yaw: 0,
        pitch: 0,
        hostile: false,
        projectile: false,
        onGround: true,
        itemDrop: { item: 'minecraft:dirt', count: 2 },
      },
    ],
  });
}

function makeStore(inventoryCount = 12) {
  const port = new FakeWorldPort();
  port.snapshotHandler = (req) => (req.want.includes('blocks') ? blockFact(req) : fact(bootSnapshot(inventoryCount)));
  const bus = new EventBus(port, { retryMs: 5 });
  const store = new WorldStore(port, bus);
  return { port, bus, store };
}

const frame = <K extends StreamFrame['kind']>(f: Extract<StreamFrame, { kind: K }>): StreamFrame => f;

describe('StateDiffEngine', () => {
  it('produces one standard delta across blocks, inventory, window, drops, entities and self', async () => {
    const { port, bus, store } = makeStore();
    await store.bootstrap();
    bus.start();
    const engine = new StateDiffEngine(store);
    const cp = engine.checkpoint();
    expect(cp.inventory.get(9)?.count).toBe(12);

    port.frames.push(frame({
      kind: 'self_tick',
      tick: 101,
      dimension: 'minecraft:overworld',
      self: selfState({ pos: [2.5, 64, 0.5], feetCell: [2, 64, 0], hp: 17, food: 18, airTicks: 240, airPct: 80 }),
    }));
    port.frames.push(frame({
      kind: 'block_changed',
      seq: 5,
      tick: 101,
      dimension: 'minecraft:overworld',
      pos: [0, 64, 0],
      before: { id: 'minecraft:stone' },
      after: { id: 'minecraft:air' },
      actor: 'Agent',
    }));
    port.frames.push(frame({
      kind: 'inventory_changed',
      seq: 6,
      tick: 101,
      slotDiffs: [{ invSlot: 9, before: { item: 'minecraft:stone', count: 12 }, after: { item: 'minecraft:stone', count: 5 } }],
    }));
    port.frames.push(frame({
      kind: 'window_changed',
      seq: 7,
      tick: 101,
      window: {
        windowId: 3,
        type: 'minecraft:furnace',
        carried: null,
        slots: [{ menuSlot: 0, section: 'input', stack: { item: 'minecraft:raw_iron', count: 2 } }],
        furnace: { litTime: 100, litDuration: 200, cookProgress: 40, cookTotal: 200 },
      },
    }));
    port.frames.push(frame({
      kind: 'entity_delta',
      seq: 8,
      tick: 101,
      dimension: 'minecraft:overworld',
      updated: [
        {
          id: 7,
          type: 'minecraft:zombie',
          pos: [4, 64, 0],
          vel: [0, 0, 0],
          yaw: 0,
          pitch: 0,
          hp: 12,
          maxHp: 20,
          hostile: true,
          projectile: false,
          onGround: true,
        },
      ],
      spawned: [
        {
          id: 9,
          type: 'minecraft:item',
          pos: [3, 64, 0],
          vel: [0, 0, 0],
          yaw: 0,
          pitch: 0,
          hostile: false,
          projectile: false,
          onGround: true,
          itemDrop: { item: 'minecraft:cobblestone', count: 1 },
        },
      ],
      removed: [8],
    }));
    await settle(80);

    const delta = engine.diff(cp);
    expect(delta.blocks.changes).toEqual([
      { pos: [0, 64, 0], before: { id: 'minecraft:stone' }, after: { id: 'minecraft:air' }, actor: 'Agent' },
    ]);
    expect(delta.inventory.slotDiffs).toEqual([
      { invSlot: 9, before: { item: 'minecraft:stone', count: 12 }, after: { item: 'minecraft:stone', count: 5 } },
    ]);
    expect(delta.inventory.netCounts).toEqual({ 'minecraft:stone': -7 });
    expect(delta.window).toMatchObject({
      windowId: 3,
      type: 'minecraft:furnace',
      furnace: { litTime: 100, litDuration: 200, cookProgress: 40, cookTotal: 200 },
    });
    expect(delta.drops.spawned).toEqual([{ id: 9, item: 'minecraft:cobblestone', count: 1, pos: [3, 64, 0] }]);
    expect(delta.drops.remainingNearby.map((d) => d.id)).toEqual([9]);
    expect(delta.entities.damaged).toEqual([{ id: 7, type: 'minecraft:zombie', hpDelta: -8 }]);
    expect(delta.entities.killed).toEqual([]);
    expect(delta.self.hpDelta).toBe(-3);
    expect(delta.self.foodDelta).toBe(-2);
    expect(delta.self.airTicksDelta).toBe(-60);
    expect(delta.self.movedFrom).toEqual([0.5, 64, 0.5]);
    expect(delta.self.movedTo).toEqual([2.5, 64, 0.5]);
    expect(delta.span.toTick).toBeGreaterThanOrEqual(101);

    bus.stop();
    store.stop();
  });

  it('keeps checkpoints and diffs instance-local', async () => {
    const a = makeStore(12);
    const b = makeStore(3);
    await a.store.bootstrap();
    await b.store.bootstrap();
    const cpA = new StateDiffEngine(a.store).checkpoint();
    const cpB = new StateDiffEngine(b.store).checkpoint();
    expect(cpA.inventory.get(9)?.count).toBe(12);
    expect(cpB.inventory.get(9)?.count).toBe(3);
    const deltaA = new StateDiffEngine(a.store).diff(cpA);
    const deltaB = new StateDiffEngine(b.store).diff(cpB);
    expect(deltaA.inventory.slotDiffs).toEqual([]);
    expect(deltaB.inventory.slotDiffs).toEqual([]);
    a.bus.stop();
    b.bus.stop();
    a.store.stop();
    b.store.stop();
  });
});
