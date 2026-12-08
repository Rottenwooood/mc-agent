import { describe, expect, it, vi } from 'vitest';
import { HazardRegistry, SurfaceShell } from '@mc-agent/world/v2';
import type { Box, MaybeFact, TagTable } from '@mc-agent/schema';
import type { ExposedCell, ShellSnapshot, ShellSource } from '@mc-agent/world/v2';
import { key } from '@mc-agent/world/v2';

class FakeSource implements ShellSource {
  readonly requests: Box[] = [];
  constructor(private cells: Map<string, ExposedCell>) {}

  set(cells: Map<string, ExposedCell>): void {
    this.cells = cells;
  }

  async snapshotBox(_dimension: string, box: Box): Promise<MaybeFact<ShellSnapshot>> {
    this.requests.push(box);
    const out = [...this.cells.values()].filter(
      (c) =>
        c.pos[0] >= box.min[0] && c.pos[0] <= box.max[0] &&
        c.pos[1] >= box.min[1] && c.pos[1] <= box.max[1] &&
        c.pos[2] >= box.min[2] && c.pos[2] <= box.max[2],
    );
    return {
      value: { tick: 10, cells: out, truncated: false },
      source: 'authoritative',
      observedTick: 10,
      coverage: { loaded: true, truncated: false },
    };
  }
}

class GatedSource extends FakeSource {
  gate?: Promise<void>;

  override async snapshotBox(dimension: string, box: Box): Promise<MaybeFact<ShellSnapshot>> {
    if (this.gate) await this.gate;
    return super.snapshotBox(dimension, box);
  }
}

function floor(): Map<string, ExposedCell> {
  const cells = new Map<string, ExposedCell>();
  for (let x = -30; x <= 30; x++) {
    for (let z = -30; z <= 30; z++) {
      cells.set(key([x, 64, z]), { pos: [x, 64, z], spec: { id: 'minecraft:stone' }, faces: [] });
    }
  }
  return cells;
}

describe('SurfaceShell', () => {
  it('coalesces and throttles empty snapshots without rejecting observed air', async () => {
    const source = new FakeSource(new Map());
    const shell = new SurfaceShell(source, 'minecraft:the_nether');
    const time = vi.spyOn(Date, 'now').mockReturnValue(1000);
    try {
      const first = shell.recenter([0, 64, 0]);
      expect(shell.recenter([1, 64, 0])).toBe(first);
      expect(await first).toBe(false);
      expect(shell.ready).toBe(false);
      expect(await shell.recenter([1, 64, 0])).toBe(false);
      expect(source.requests).toHaveLength(1);
      source.set(new Map([['1,64,0', { pos: [1, 64, 0], spec: { id: 'minecraft:air' }, faces: [] }]]));
      time.mockReturnValue(1200);
      expect(await shell.recenter([1, 64, 0])).toBe(true);
      expect(shell.ready).toBe(true);
      expect(shell.size).toBe(0);
      expect(shell.airAt([1, 64, 0])?.id).toBe('minecraft:air');
    } finally {
      time.mockRestore();
    }
  });
  it('fills from an exposed scan, exposes faces and patches a changed cell', async () => {
    const source = new FakeSource(floor());
    const shell = new SurfaceShell(source, 'minecraft:overworld', { radius: 10, halfHeight: 5 });
    expect(await shell.refresh([0, 64, 0])).toBe(true);
    expect(shell.ready).toBe(true);
    const cell = shell.get([0, 64, 0]);
    expect(cell?.spec.id).toBe('minecraft:stone');
    expect(cell?.faces).toContain('up');

    const next = floor();
    next.delete(key([0, 64, 0]));
    next.set(key([0, 65, 0]), { pos: [0, 65, 0], spec: { id: 'minecraft:diamond_ore' }, faces: [] });
    source.set(next);
    shell.patch([0, 64, 0]);
    await shell.whenIdle();
    expect(shell.get([0, 64, 0])).toBeUndefined();
    expect(shell.get([0, 65, 0])?.spec.id).toBe('minecraft:diamond_ore');
    expect(source.requests.at(-1)).toBeDefined();
  });

  it('fills the whole current chunk plus radius and shifts on a chunk boundary', async () => {
    const source = new FakeSource(floor());
    const shell = new SurfaceShell(source, 'minecraft:overworld', { radius: 10, halfHeight: 5 });
    await shell.refresh([0, 64, 0]);
    const before = source.requests.length;
    await shell.recenter([15, 64, 0]); // same chunk: memory already covers the default view
    expect(source.requests.length).toBe(before);
    expect(shell.get([5, 64, 6])?.spec.id).toBe('minecraft:stone');
    expect(shell.get([26, 64, 6])).toBeUndefined(); // just past chunk + radius
    await shell.recenter([16, 64, 0]); // chunk boundary: batched frontier update
    expect(shell.covers({ min: [6, 64, -5], max: [26, 64, 5] })).toBe(true);
    expect(shell.get([26, 64, 6])?.spec.id).toBe('minecraft:stone');
  });

  it('resolves whenIdle after a refresh abandons a hanging patch', async () => {
    const source = new GatedSource(floor());
    const shell = new SurfaceShell(source, 'minecraft:overworld', { radius: 10, halfHeight: 5 });
    expect(await shell.refresh([0, 64, 0])).toBe(true);
    let release!: () => void;
    source.gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    shell.patch([0, 64, 0]);
    await new Promise((r) => setTimeout(r, 20)); // the patch is now awaiting the gate
    source.gate = undefined;
    expect(await shell.refresh([0, 64, 0])).toBe(true);
    await Promise.race([
      shell.whenIdle(),
      new Promise((_, reject) => setTimeout(() => reject(new Error('whenIdle hung')), 500)),
    ]);
    release();
  });

  it('slides the window on a chunk boundary without a half-empty seam', async () => {
    const source = new FakeSource(floor());
    const shell = new SurfaceShell(source, 'minecraft:overworld', { radius: 10, halfHeight: 5 });
    await shell.refresh([0, 64, 0]);
    expect(shell.get([0, 64, 0])?.spec.id).toBe('minecraft:stone');

    expect(await shell.recenter([20, 64, 0])).toBe(true);
    expect(shell.get([0, 64, 0])).toBeUndefined();
    expect(shell.get([20, 64, 0])?.spec.id).toBe('minecraft:stone');
    expect(shell.get([29, 64, 0])?.spec.id).toBe('minecraft:stone');
    expect(shell.get([30, 64, 0])?.spec.id).toBe('minecraft:stone');
    expect(shell.get([31, 64, 0])).toBeUndefined(); // outside the new window
  });
});

describe('HazardRegistry', () => {
  const tags: TagTable = {
    blocks: {
      'minecraft:fire': ['minecraft:fire', 'minecraft:soul_fire'],
      'minecraft:campfires': ['minecraft:campfire'],
      'minecraft:wither_immune': ['minecraft:bedrock'],
    },
    entities: {},
    items: {},
  };

  it('is the single hazard/fluid authority', () => {
    const hazards = new HazardRegistry(tags);
    expect(hazards.isHazard({ id: 'minecraft:fire' })).toBe(true);
    expect(hazards.isHazard({ id: 'minecraft:lava', fluid: { amount: 8, falling: false, source: true } })).toBe(true);
    expect(hazards.isHazard({ id: 'minecraft:cactus' })).toBe(true);
    expect(hazards.isHazard({ id: 'minecraft:bedrock' })).toBe(false);
    expect(hazards.isHazard({ id: 'minecraft:stone' })).toBe(false);
    expect(hazards.isFluid({ id: 'minecraft:water', fluid: { amount: 8, falling: false, source: true } })).toBe(true);
  });

  it('derives flow only from the fluid.amount gradient', () => {
    const hazards = new HazardRegistry(tags);
    const cell = (amount: number, falling = false, source = false): ExposedCell => ({
      pos: [0, 64, 0],
      spec: { id: 'minecraft:water', props: { level: '9' }, fluid: { amount, falling, source } },
      faces: [],
    });
    const cells = new Map<string, ExposedCell>([
      [key([0, 64, 0]), cell(6)],
      [key([1, 64, 0]), cell(2)],
      [key([-1, 64, 0]), cell(5)],
    ]);
    const shell = { get: (pos: [number, number, number]) => cells.get(key(pos)) };
    expect(hazards.fluidFlowDir(shell, [0, 64, 0])).toBe('east');
    expect(hazards.fluidFlowDir({ get: () => cell(8, false, true) }, [0, 64, 0])).toBeUndefined();
    expect(hazards.fluidFlowDir({ get: () => cell(8, true, true) }, [0, 64, 0])).toBe('down');
  });
  it('keeps buried missing cells unknown and accepts only explicit air evidence', async () => {
    const cells = new Map<string, ExposedCell>();
    for (let x = -1; x <= 1; x++) for (let y = -1; y <= 1; y++) for (let z = -1; z <= 1; z++) {
      if (x === 0 && y === 0 && z === 0) continue;
      cells.set(key([x, 64 + y, z]), { pos: [x, 64 + y, z], spec: { id: 'minecraft:stone' }, faces: [] });
    }
    const source = new FakeSource(cells);
    const shell = new SurfaceShell(source, 'minecraft:overworld', { radius: 10, halfHeight: 5 });
    await shell.refresh([0, 64, 0]);
    expect(shell.get([0, 64, 0])).toBeUndefined();
    expect(shell.airAt([0, 64, 0])).toBeUndefined();

    cells.set(key([2, 64, 0]), { pos: [2, 64, 0], spec: { id: 'minecraft:air' }, faces: [] });
    source.set(cells);
    await shell.refresh([0, 64, 0]);
    expect(shell.airAt([2, 64, 0])?.id).toBe('minecraft:air');
    expect(shell.airIn({ min: [-1, 64, 0], max: [2, 64, 0] }).map((c) => c.pos)).toEqual([[2, 64, 0]]);
    expect(shell.get([2, 64, 0])).toBeUndefined();
  });

  it('allows +-2 vertical slack before triggering a recenter', async () => {
    const base = new FakeSource(floor());
    const source: ShellSource = {
      async snapshotBox(dimension, box, opts) {
        const res = await base.snapshotBox(dimension, box, opts);
        if (!('unknown' in res)) res.value.airSpans = [];
        return res;
      },
    };
    const shell = new SurfaceShell(source, 'minecraft:overworld', { radius: 10, halfHeight: 16 });
    await shell.recenter([0, 64, 0]);
    const before = base.requests.length;
    await shell.recenter([0, 66, 0]);
    await shell.recenter([0, 62, 0]);
    expect(base.requests.length).toBe(before);
    await shell.recenter([0, 67, 0]);
    expect(base.requests.length).toBe(before + 1);
  });

});
