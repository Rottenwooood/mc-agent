import { describe, expect, it } from 'vitest';
import type { Cell, QuerySpec, TagTable, Vec3 } from '@mc-agent/schema';
import { evalExpr } from '@mc-agent/kernel';
import type { WorldStore } from '@mc-agent/world/v2';
import { HazardRegistry, key } from '@mc-agent/world/v2';
import { fact, selfState } from '../helpers/fakePort.js';
import { kernelWorld } from '../helpers/fakeWorld.js';

const sleep = (ms = 30) => new Promise((resolve) => setTimeout(resolve, ms));

async function boot() {
  const world = kernelWorld();
  await world.store.bootstrap();
  world.bus.start();
  return world;
}

describe('QuerySpec observation queries', () => {
  it('reads only a cached crosshair raycast, applies maxDist, and invalidates on view change', async () => {
    const { port, bus, store } = await boot();
    const query: QuerySpec = { kind: 'crosshair' };
    expect(evalExpr({ query }, { store })).toBeUndefined();

    port.raycastResult = fact({
      block: {
        pos: [1, 64, 0],
        face: 'west',
        block: { id: 'minecraft:stone' },
        dist: 2,
      },
    });
    await store.raycast({ maxDistance: 4 });
    expect(evalExpr({ query }, { store })).toEqual({
      pos: [1, 64, 0],
      face: 'west',
      block: { id: 'minecraft:stone' },
    });
    expect(evalExpr({ query: { kind: 'crosshair', maxDist: 2 } }, { store })).not.toBeNull();
    expect(evalExpr({ query: { kind: 'crosshair', maxDist: 1.9 } }, { store })).toBeNull();

    port.frames.push({
      kind: 'self_tick',
      tick: 101,
      dimension: 'minecraft:overworld',
      self: selfState({ yaw: 90 }),
    });
    await sleep();
    expect(evalExpr({ query }, { store })).toBeUndefined();
    bus.stop();
    store.stop();
  });

  it('rejects a late crosshair result after a view change and bounds a miss by scanned distance', async () => {
    const { port, bus, store } = await boot();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    port.raycast = async () => {
      await gate;
      return fact({
        block: { pos: [1, 64, 0], face: 'west', block: { id: 'minecraft:stone' }, dist: 2 },
      });
    };
    const pending = store.raycast({ maxDistance: 4 });
    port.frames.push({ kind: 'self_tick', tick: 101, dimension: 'minecraft:overworld', self: selfState({ yaw: 90 }) });
    await sleep();
    release();
    await pending;
    expect(store.crosshair).toBeUndefined();

    // Turning back must not revive the pre-change cache.
    port.frames.push({ kind: 'self_tick', tick: 102, dimension: 'minecraft:overworld', self: selfState({ yaw: 0 }) });
    await sleep();
    expect(evalExpr({ query: { kind: 'crosshair' } }, { store })).toBeUndefined();

    port.raycast = async () => fact({});
    await store.raycast({ maxDistance: 1 });
    expect(evalExpr({ query: { kind: 'crosshair', maxDist: 4 } }, { store })).toBeUndefined();
    expect(evalExpr({ query: { kind: 'crosshair', maxDist: 1 } }, { store })).toBeNull();
    expect(evalExpr({ query: { kind: 'crosshair' } }, { store })).toBeUndefined();
    bus.stop();
    store.stop();
  });

  it('invalidates the crosshair when only eyeHeight changes', async () => {
    const { port, bus, store } = await boot();
    port.raycastResult = fact({
      block: { pos: [1, 64, 0], face: 'west', block: { id: 'minecraft:stone' }, dist: 2 },
    });
    await store.raycast({ maxDistance: 4 });
    expect(evalExpr({ query: { kind: 'crosshair' } }, { store })).not.toBeNull();
    port.frames.push({ kind: 'self_tick', tick: 101, dimension: 'minecraft:overworld', self: selfState({ eyeHeight: 1.27 }) });
    await sleep();
    expect(evalExpr({ query: { kind: 'crosshair' } }, { store })).toBeUndefined();
    bus.stop();
    store.stop();
  });

  it('filters entities by view angle and sorts by distance or angle', async () => {
    const { port, bus, store } = await boot();
    port.frames.push({
      kind: 'entity_delta', seq: 1, tick: 101, dimension: 'minecraft:overworld', spawned: [
        { id: 1, type: 'minecraft:zombie', pos: [0, 64, 3], vel: [0, 0, 0], yaw: 0, pitch: 0, hostile: true, projectile: false, onGround: true },
        { id: 2, type: 'minecraft:cow', pos: [0, 64, -3], vel: [0, 0, 0], yaw: 0, pitch: 0, hostile: false, projectile: false, onGround: true },
        { id: 3, type: 'minecraft:bat', pos: [3, 64, 0], vel: [0, 0, 0], yaw: 0, pitch: 0, hostile: false, projectile: false, onGround: false },
      ], updated: [], removed: [],
    });
    await sleep();

    const inFront = evalExpr({ query: { kind: 'entities', filter: { inFovDeg: 60 }, sortBy: 'angle' } }, { store }) as Array<{ id: number }>;
    expect(inFront.map((e) => e.id)).toEqual([1]);
    const byAngle = evalExpr({ query: { kind: 'entities', sortBy: 'angle' } }, { store }) as Array<{ id: number }>;
    expect(byAngle.map((e) => e.id)).toEqual([1, 3, 2]);
    const hostile = evalExpr({ query: { kind: 'entities', filter: { hostile: true } } }, { store }) as Array<{ id: number }>;
    expect(hostile.map((e) => e.id)).toEqual([1]);
    const type = evalExpr({ query: { kind: 'entities', filter: { type: 'minecraft:cow' } } }, { store }) as Array<{ id: number }>;
    expect(type.map((e) => e.id)).toEqual([2]);
    expect(evalExpr({ query: { kind: 'entities', filter: { hostile: { query: { kind: 'crosshair' } } } } }, { store })).toBeUndefined();
    bus.stop();
    store.stop();
  });

  it('separates container and player window slots and honors exclude', async () => {
    const { port, bus, store } = await boot();
    port.frames.push({
      kind: 'window_changed', seq: 1, tick: 101,
      window: {
        windowId: 2,
        type: 'minecraft:chest',
        carried: null,
        slots: [
          { menuSlot: 0, section: 'container', stack: { item: 'minecraft:diamond', count: 2 } },
          { menuSlot: 1, section: 'container', stack: null },
          { menuSlot: 2, section: 'container', stack: { item: 'minecraft:coal', count: 1 } },
          { menuSlot: 27, section: 'main', invIndex: 0, stack: { item: 'minecraft:diamond', count: 1 } },
          { menuSlot: 28, section: 'main', invIndex: 1, stack: null },
        ],
      },
    });
    await sleep();

    expect(evalExpr({ query: { kind: 'find_slot', scope: 'window_container', item: 'minecraft:diamond' } }, { store })).toBe(0);
    expect(evalExpr({ query: { kind: 'find_slot', scope: 'window_player', item: 'minecraft:diamond' } }, { store })).toBe(27);
    expect(evalExpr({ query: { kind: 'find_slot', scope: 'window_container', exclude: 0, empty: true } }, { store })).toBe(1);
    expect(evalExpr({ query: { kind: 'find_slot', scope: 'window_container', exclude: { array: [0, 1] }, empty: true } }, { store })).toBeNull();
    expect(evalExpr({ query: { kind: 'find_slot', scope: 'inv', item: 'minecraft:stone' } }, { store })).toBe(9);
    expect(evalExpr({ query: { kind: 'find_slot', scope: 'inv', empty: true } }, { store })).toBe(1);
    expect(evalExpr({ query: { kind: 'find_slot', scope: 'inv', empty: true, exclude: { array: [0, 1] } } }, { store })).toBe(2);
    bus.stop();
    store.stop();
  });

  it('applies hazard_adjacent kindFilter through the single hazard registry', () => {
    const tags: TagTable = {
      blocks: {
        'minecraft:fire': ['minecraft:fire', 'minecraft:soul_fire'],
        'minecraft:campfires': ['minecraft:campfire'],
      },
      entities: {},
      items: {},
    };
    const self = selfState();
    const cells = new Map<string, { id: string; fluid?: { amount: number; falling: boolean; source: boolean } }>();
    for (const pos of [[0, 64, 0], [1, 64, 0], [-1, 64, 0], [0, 65, 0], [0, 63, 0], [0, 64, 1], [0, 64, -1]] as Vec3[]) {
      cells.set(key(pos), { id: 'minecraft:stone' });
    }
    cells.set(key([1, 64, 0]), { id: 'minecraft:fire' });
    cells.set(key([0, 64, 1]), { id: 'minecraft:water', fluid: { amount: 8, falling: false, source: true } });
    const store = {
      isFresh: () => true,
      self: { value: self },
      hazards: new HazardRegistry(tags),
      blockAt: (pos: Vec3) => {
        const spec = cells.get(key(pos));
        return spec ? fact(spec) : { unknown: true, reason: 'not observed' };
      },
    } as unknown as WorldStore;
    expect(evalExpr({ query: { kind: 'hazard_adjacent', kindFilter: 'any' } }, { store })).toBe(true);
    expect(evalExpr({ query: { kind: 'hazard_adjacent', kindFilter: 'fire' } }, { store })).toBe(true);
    expect(evalExpr({ query: { kind: 'hazard_adjacent', kindFilter: 'fluid' } }, { store })).toBe(true);
    expect(evalExpr({ query: { kind: 'hazard_adjacent', kindFilter: 'lava' } }, { store })).toBe(false);
  });

  it('emits construction-order index for both grid expanders', () => {
    const g3 = evalExpr({
      op: 'grid3d_expand',
      origin: [0, 0, 0],
      grid: [[['a']], [['b']]],
      order: 'y_desc',
    }, { store: {} as WorldStore }) as Cell[];
    expect(g3.map((c) => [c.pos[1], c.index])).toEqual([[1, 1], [0, 0]]);

    const g2 = evalExpr({
      op: 'grid2d_expand',
      origin: [0, 0, 0],
      facing: 'north',
      pattern: [[2, 0, 1]],
      order: 'numeric',
    }, { store: {} as WorldStore }) as Array<Cell & { value: unknown }>;
    expect(g2.map((c) => [c.pos, c.value, c.index])).toEqual([
      [[2, 0, 0], 1, 1],
      [[0, 0, 0], 2, 0],
    ]);
  });
});
