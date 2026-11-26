import { describe, expect, it } from 'vitest';
import type { BlockSpec, SnapshotRequest, Vec3, WorldSnapshot } from '@mc-agent/schema';
import { BodyLease, GuardEngine } from '@mc-agent/kernel';
import { EventBus, WorldStore } from '@mc-agent/world/v2';
import { FakeBodyPort } from '../helpers/fakeBody.js';
import { FakeWorldPort, emptySnapshot, fact, selfState } from '../helpers/fakePort.js';

const sleep = (ms = 30) => new Promise((resolve) => setTimeout(resolve, ms));

interface Cell { pos: Vec3; spec: BlockSpec }

/**
 * Mimic the observer's real exposed-only shape: a solid floor with exactly one layer of
 * adjacent air. The cell above the player's head is deliberately absent/unknown.
 */
async function oneLayerWorld(lavaAt?: Vec3) {
  const port = new FakeWorldPort();
  const self = selfState();
  const cells: Cell[] = [];
  for (let x = -2; x <= 2; x += 1) {
    for (let z = -2; z <= 2; z += 1) {
      cells.push({ pos: [x, 63, z], spec: { id: 'minecraft:stone' } });
      cells.push({ pos: [x, 64, z], spec: { id: 'minecraft:air' } });
    }
  }
  if (lavaAt) {
    const index = cells.findIndex((c) => c.pos[0] === lavaAt[0] && c.pos[1] === lavaAt[1] && c.pos[2] === lavaAt[2]);
    if (index >= 0) cells[index] = { pos: lavaAt, spec: { id: 'minecraft:lava', fluid: { amount: 8, falling: false, source: true } } };
  }
  port.tagResult = fact({ blocks: {}, entities: {}, items: {} });
  port.snapshotHandler = (req: SnapshotRequest) => {
    if (!req.want.includes('blocks')) return fact(emptySnapshot({ serverTick: 100, self }));
    const box = req.scope.kind === 'box' ? req.scope : { min: [-24, 48, -24] as Vec3, max: [24, 80, 24] as Vec3 };
    const blocks = cells
      .filter((c) =>
        c.pos[0] >= box.min[0] && c.pos[0] <= box.max[0]
        && c.pos[1] >= box.min[1] && c.pos[1] <= box.max[1]
        && c.pos[2] >= box.min[2] && c.pos[2] <= box.max[2])
      .map((c) => ({ pos: c.pos, spec: c.spec, exposed: true }));
    return fact(emptySnapshot({ serverTick: 100, blocks: blocks as WorldSnapshot['blocks'] }));
  };
  const bus = new EventBus(port, { retryMs: 5 });
  const store = new WorldStore(port, bus, { shellRadius: 8, shellHalfHeight: 4, freshnessMs: 5000 });
  await store.bootstrap();
  bus.start();
  return { port, bus, store };
}

describe('hazard_adjacent with the observer one-air-layer shape', () => {
  it('stays safe when only the head cell is unknown', async () => {
    const { port, bus, store } = await oneLayerWorld();
    const body = new FakeBodyPort();
    const lease = new BodyLease(body);
    const guards = new GuardEngine(store, lease);
    guards.start();
    guards.pushScope({
      id: 'blueprint',
      guards: [{ id: 'no_lava', when: { op: '==', args: [{ query: { kind: 'hazard_adjacent', kindFilter: 'lava' } }, false] } }],
    });
    const held = lease.acquire(3, 'held', async (signal) => {
      await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }));
    });
    await sleep(5);
    for (let i = 0; i < 4; i += 1) {
      port.frames.push({ kind: 'self_tick', tick: 101 + i, dimension: 'minecraft:overworld', self: selfState() });
      await sleep();
    }
    expect(guards.safetyCheck().safe).toBe(true);
    expect(body.stopCalls).toBe(0);
    guards.stop();
    await lease.preempt(0, 'cancelled');
    await held;
    bus.stop();
    store.stop();
  });

  it('still trips on a real adjacent lava cell', async () => {
    const { port, bus, store } = await oneLayerWorld([1, 64, 0]);
    const body = new FakeBodyPort();
    const lease = new BodyLease(body);
    const guards = new GuardEngine(store, lease);
    guards.start();
    guards.pushScope({
      id: 'blueprint',
      guards: [{ id: 'no_lava', when: { op: '==', args: [{ query: { kind: 'hazard_adjacent', kindFilter: 'lava' } }, false] } }],
    });
    let aborted = false;
    const held = lease.acquire(3, 'held', async (signal) => {
      await new Promise<void>((resolve) => {
        signal.addEventListener('abort', () => { aborted = true; resolve(); }, { once: true });
      });
    });
    await sleep(5);
    port.frames.push({ kind: 'self_tick', tick: 101, dimension: 'minecraft:overworld', self: selfState() });
    await sleep(80);
    expect(aborted).toBe(true);
    expect(guards.safetyCheck().safe).toBe(false);
    guards.stop();
    await held;
    bus.stop();
    store.stop();
  });
});
