// A ready-to-boot WorldStore over the fake port, used by kernel tests.

import type { SnapshotRequest, WorldSnapshot } from '@mc-agent/schema';
import { EventBus, WorldStore } from '@mc-agent/world/v2';
import { FakeWorldPort, emptySnapshot, fact, floorCells, selfState } from './fakePort.js';

export function kernelWorld(opts: { freshnessMs?: number } = {}) {
  const port = new FakeWorldPort();
  const cells = floorCells(-40, 40, 64, -40, 40);
  port.tagResult = {
    value: {
      blocks: {
        'minecraft:logs': ['minecraft:oak_log', 'minecraft:birch_log', 'minecraft:spruce_log', 'minecraft:stripped_oak_log'],
        'minecraft:coal_ores': ['minecraft:coal_ore', 'minecraft:deepslate_coal_ore'],
        'minecraft:iron_ores': ['minecraft:iron_ore', 'minecraft:deepslate_iron_ore'],
        'minecraft:diamond_ores': ['minecraft:diamond_ore', 'minecraft:deepslate_diamond_ore'],
      },
      entities: {},
      items: {},
    },
    source: 'authoritative',
    observedTick: 0,
    coverage: { loaded: true, truncated: false },
  };
  port.snapshotHandler = (req: SnapshotRequest) => {
    if (req.want.includes('blocks')) return blockFact(req, cells);
    return fact(
      emptySnapshot({
        serverTick: 100,
        self: selfState(),
        inventory: [
          { invSlot: 0, item: 'minecraft:iron_pickaxe', count: 1 },
          { invSlot: 9, item: 'minecraft:stone', count: 24 },
        ],
        window: { windowId: 0, type: 'minecraft:inventory', carried: null, slots: [] },
        entities: [],
      }),
    );
  };
  const bus = new EventBus(port, { retryMs: 5 });
  const store = new WorldStore(port, bus, { shellRadius: 24, shellHalfHeight: 16, freshnessMs: opts.freshnessMs ?? 5000 });
  return { port, bus, store, cells };
}

function blockFact(req: SnapshotRequest, cells: ReturnType<typeof floorCells>) {
  const box = req.scope.kind === 'box' ? req.scope : { min: [-24, 48, -24] as const, max: [24, 80, 24] as const };
  const blocks = cells
    .filter((c) => c.exposed !== false)
    .filter((c) =>
      c.pos[0] >= box.min[0] && c.pos[0] <= box.max[0] &&
      c.pos[1] >= box.min[1] && c.pos[1] <= box.max[1] &&
      c.pos[2] >= box.min[2] && c.pos[2] <= box.max[2])
    .map((c) => ({ pos: c.pos, spec: c.spec, exposed: true, ...(c.solid !== undefined ? { solid: c.solid } : {}) }));
  return fact(emptySnapshot({ serverTick: 100, blocks: blocks as WorldSnapshot['blocks'] }));
}
