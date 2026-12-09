import { describe, expect, it } from 'vitest';
import { EventBus, ObservationProjector, WorldStore } from '@mc-agent/world/v2';
import type { MaybeFact, SnapshotRequest, WorldSnapshot } from '@mc-agent/schema';
import { evalExpr, resolveTarget } from '@mc-agent/kernel';
import { projectObjects, type ExposedCell } from '@mc-agent/world/v2';
import { isUnknown } from '@mc-agent/schema';
import { FakeWorldPort, emptySnapshot, fact, selfState } from '../helpers/fakePort.js';

type Cell = { pos: [number, number, number]; spec: { id: string; props?: Record<string, string>; fluid?: { amount: number; falling: boolean; source: boolean } } };

function world(): Cell[] {
  const cells: Cell[] = [];
  for (let x = -30; x <= 30; x++) {
    for (let z = -30; z <= 30; z++) cells.push({ pos: [x, 64, z], spec: { id: 'minecraft:stone' } });
  }
  const extra: Cell[] = [
    { pos: [3, 64, 0], spec: { id: 'minecraft:diamond_ore' } },
    { pos: [4, 64, 0], spec: { id: 'minecraft:diamond_ore' } },
    { pos: [-3, 64, -1], spec: { id: 'minecraft:oak_log' } },
    { pos: [-3, 65, -1], spec: { id: 'minecraft:oak_log' } },
    { pos: [0, 64, 3], spec: { id: 'minecraft:water', fluid: { amount: 8, falling: false, source: true } } },
    { pos: [1, 64, 3], spec: { id: 'minecraft:water', fluid: { amount: 4, falling: false, source: false } } },
    { pos: [2, 64, -2], spec: { id: 'minecraft:crafting_table' } },
    { pos: [1, 64, -1], spec: { id: 'minecraft:oak_stairs', props: { facing: 'north', half: 'bottom' } } },
    { pos: [-6, 64, -1], spec: { id: 'minecraft:oak_log' } },
    { pos: [-5, 64, -1], spec: { id: 'minecraft:coal_ore' } },
    { pos: [2, 65, 0], spec: { id: 'minecraft:oak_log' } },
    { pos: [3, 65, 0], spec: { id: 'minecraft:oak_log' } },
    { pos: [-27, 64, 0], spec: { id: 'minecraft:diamond_ore' } },
    { pos: [0, 65, 0], spec: { id: 'minecraft:air' } },
    { pos: [0, 63, 0], spec: { id: 'minecraft:dirt' } },
  ];
  const index = new Map(cells.map((c) => [c.pos.join(','), c]));
  for (const e of extra) index.set(e.pos.join(','), e);
  return [...index.values()];
}

function snapshotWorld(req: SnapshotRequest): MaybeFact<WorldSnapshot> {
  const box = req.scope.kind === 'box' ? req.scope : { min: [-24, 48, -24] as const, max: [24, 80, 24] as const };
  const blocks = world()
    .filter(
      (c) =>
        c.pos[0] >= box.min[0] && c.pos[0] <= box.max[0] &&
        c.pos[1] >= box.min[1] && c.pos[1] <= box.max[1] &&
        c.pos[2] >= box.min[2] && c.pos[2] <= box.max[2],
    )
    .map((c) => ({ pos: c.pos, spec: c.spec, exposed: true }));
  return fact(emptySnapshot({ serverTick: 100, blocks }));
}

function resync(): MaybeFact<WorldSnapshot> {
  return fact(
    emptySnapshot({
      serverTick: 100,
      self: selfState({
        mainHand: { item: 'minecraft:iron_pickaxe', count: 1, meta: { damage: 10, maxDamage: 250 } },
        blockLight: 4,
        light: 15,
      }),
      inventory: [
        { invSlot: 0, item: 'minecraft:iron_pickaxe', count: 1, meta: { damage: 10, maxDamage: 250 } },
        { invSlot: 1, item: 'minecraft:iron_axe', count: 1 },
        { invSlot: 9, item: 'minecraft:stone', count: 24 },
        { invSlot: 36, item: 'minecraft:diamond_boots', count: 1 },
        { invSlot: 40, item: 'minecraft:shield', count: 1 },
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
        {
          id: 8,
          type: 'minecraft:item',
          pos: [1, 64, 1],
          vel: [0, 0, 0],
          yaw: 0,
          pitch: 0,
          hostile: false,
          projectile: false,
          onGround: true,
          itemDrop: { item: 'minecraft:dirt', count: 2 },
        },
      ],
    }),
  );
}

async function make() {
  const port = new FakeWorldPort();
  port.tagResult = {
    value: {
      blocks: {
        'minecraft:fire': ['minecraft:fire'],
        'minecraft:logs': ['minecraft:oak_log', 'minecraft:birch_log'],
        'minecraft:diamond_ores': ['minecraft:diamond_ore'],
        'minecraft:coal_ores': ['minecraft:coal_ore'],
      },
      entities: {},
      items: {},
    },
    source: 'authoritative',
    observedTick: 0,
    coverage: { loaded: true, truncated: false },
  };
  port.snapshotHandler = (req) => (req.want.includes('blocks') ? snapshotWorld(req) : resync());
  const bus = new EventBus(port, { retryMs: 5 });
  const store = new WorldStore(port, bus);
  await store.bootstrap();
  return { port, bus, store, projector: new ObservationProjector(store) };
}

describe('ObservationProjector', () => {
  it('builds a budgeted HUD with threats, drops and held item', async () => {
    const { bus, store, projector } = await make();
    const hud = projector.buildHud();
    expect(JSON.stringify(hud).length).toBeLessThanOrEqual(600);
    expect(hud.timeOfDay).toBe('day 12:00');
    expect(hud.self.held).toBe('minecraft:iron_pickaxe(240/250)');
    expect(hud.self.light).toBe(15);
    expect(hud.threats[0]).toMatchObject({ id: 7, type: 'minecraft:zombie' });
    expect(hud.dropsNear[0]).toMatchObject({ id: 8, item: 'minecraft:dirt', count: 2 });
    bus.stop();
    store.stop();
  });

  it('projects brief and standard views with budgets and affordances', async () => {
    const { port, bus, store, projector } = await make();
    const brief = await projector.projectLook({ detail: 'brief' });
    expect(isUnknown(brief)).toBe(false);
    if (isUnknown(brief)) return;
    expect(brief.value.extended).toBe(false);
    expect(brief.value.text.length).toBeLessThanOrEqual(1200);
    expect(brief.value.text).toContain('look brief');
    expect(brief.value.text).toContain('ores=3');

    const standard = await projector.projectLook();
    expect(isUnknown(standard)).toBe(false);
    if (isUnknown(standard)) return;
    expect(standard.value.text.length).toBeLessThanOrEqual(3200);
    expect(JSON.stringify(standard.value).length).toBeLessThanOrEqual(3456);
    expect(standard.value.text).toContain('background:');
    expect(standard.value.text).toContain('diamond_ore');
    expect(standard.value.text).toContain('tool=unknown');
    expect(standard.value.text).toContain('state=facing=north');
    expect(standard.value.text).toContain('obj:log:');
    expect(standard.value.text).toContain('n=2');

    // After explicit authoritative toolCapability warmup, projection uses the cache with zero HTTP.
    port.toolEvalHandler = (req) => fact({
      cursor: { epoch: 1, seq: 0 },
      dimension: req.dimension,
      serverTick: 100,
      inventory: store.inventory?.value ?? [],
      targets: req.targets.map((t) => ({
        pos: t.pos,
        spec: t.expected,
        requiresCorrectToolForDrops: t.expected.id.includes('ore'),
        tools: [{ invSlot: 0, correctForDrops: true, baseDestroySpeed: 6 }],
      })),
      caveat: 'base_destroy_speed_only',
    }, 100);
    const oreMatch = standard.value.text.match(/- (obj:ore:\S+)/);
    const oreAnchor = oreMatch ? store.resolveObject(oreMatch[1]!)?.anchor : undefined;
    expect(oreAnchor).toBeDefined();
    await store.toolCapability([oreAnchor!]);
    const warmed = await projector.projectLook();
    expect(isUnknown(warmed)).toBe(false);
    if (!isUnknown(warmed)) {
      expect(warmed.value.text).toContain('tool=required(have)');
    }

    const tight = await projector.projectLook({ detail: 'standard', maxChars: 180 });
    expect(isUnknown(tight)).toBe(false);
    if (!isUnknown(tight)) {
      expect(tight.value.text.length).toBeLessThanOrEqual(180);
      expect(JSON.stringify(tight.value).length).toBeLessThanOrEqual(436);
      expect(tight.value.omittedCount ?? 0).toBeGreaterThan(0);
    }
    bus.stop();
    store.stop();
  });

  it('shares one shell object identity across projection, targets and object_cells', async () => {
    const { port, bus, store, projector } = await make();
    const standard = await projector.projectLook();
    expect(isUnknown(standard)).toBe(false);
    if (isUnknown(standard)) return;
    const lines = standard.value.text.split('\n').filter((line) => line.startsWith('- obj:'));
    const handleFor = (kind: string, anchor: string): string => {
      const line = lines.find((candidate) => candidate.includes(`obj:${kind}:${anchor}`));
      expect(line).toBeDefined();
      return line!.slice(2).split(' ')[0]!;
    };
    const logHandle = handleFor('log', '-6,64,-1');
    const coalHandle = handleFor('ore', '-5,64,-1');
    expect(logHandle).not.toBe(coalHandle);

    const log = store.resolveObject(logHandle);
    expect(log?.anchor).toEqual([-6, 64, -1]);
    expect(log?.cells.map((cell) => cell.pos)).toEqual([[-6, 64, -1]]);
    const oldLogHandle = handleFor('log', '-3,64,-1');
    expect(store.resolveObject(oldLogHandle)?.cells.map((cell) => cell.pos).sort()).toEqual([[-3, 64, -1], [-3, 65, -1]]);
    const coal = store.resolveObject(coalHandle);
    expect(coal?.anchor).toEqual([-5, 64, -1]);
    expect(coal?.cells.map((cell) => cell.pos)).toEqual([[-5, 64, -1]]);

    expect(resolveTarget(store, { kind: 'object', handle: logHandle })).toEqual([-6, 64, -1]);
    const cells = evalExpr({ query: { kind: 'object_cells', handle: logHandle } }, { store });
    expect(cells).toEqual([{ pos: [-6, 64, -1], spec: { id: 'minecraft:oak_log' }, index: 0 }]);

    // An old coordinate/dimension handle is not a lookup key into fresh shell state.
    expect(store.resolveObject(coalHandle.replace('obj:ore:', 'obj:log:'))).toBeUndefined();
    expect(store.resolveObject(logHandle.replace(/:[^:]+$/, ':stale'))).toBeUndefined();

    // A real shell refresh that removes the object invalidates its previous handle.
    const all = world();
    const original = port.snapshotHandler;
    port.snapshotHandler = (req) => {
      if (!req.want.includes('blocks')) return original(req);
      const box = req.scope.kind === 'box' ? req.scope : { min: [-24, 48, -24] as const, max: [24, 80, 24] as const };
      const blocks = all
        .filter((c) => c.pos[0] !== -6 || c.pos[1] !== 64 || c.pos[2] !== -1)
        .filter((c) => c.pos[0] >= box.min[0] && c.pos[0] <= box.max[0] && c.pos[1] >= box.min[1] && c.pos[1] <= box.max[1] && c.pos[2] >= box.min[2] && c.pos[2] <= box.max[2])
        .map((c) => ({ pos: c.pos, spec: c.spec, exposed: true }));
      return fact(emptySnapshot({ serverTick: 100, blocks }));
    };
    await store.activeShell!.refresh(store.self!.value.feetCell);
    expect(store.resolveObject(logHandle)).toBeUndefined();
    bus.start();
    port.frames.push({ kind: 'self_tick', tick: 101, dimension: 'minecraft:the_nether', self: selfState({ dimension: 'minecraft:the_nether' }) });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(store.activeShell?.dimension).toBe('minecraft:the_nether');
    expect(store.resolveObject(oldLogHandle)).toBeUndefined();
    bus.stop();
    store.stop();
  });

  it('binds handles to the full shell while the view radius only selects display', async () => {
    const { port, bus, store, projector } = await make();
    const narrow = await projector.projectLook({ detail: 'standard', radius: 2 });
    expect(isUnknown(narrow)).toBe(false);
    if (isUnknown(narrow)) return;
    const line = narrow.value.text.split('\n').find((candidate) => candidate.startsWith('- obj:log:2,65,0'));
    expect(line).toBeDefined();
    const handle = line!.slice(2).split(' ')[0]!;
    expect(store.resolveObject(handle)?.cells.map((cell) => cell.pos).sort()).toEqual([[2, 65, 0], [3, 65, 0]]);
    expect(evalExpr({ query: { kind: 'object_cells', handle } }, { store })).toHaveLength(2);

    const wide = await projector.projectLook({ detail: 'standard', radius: 32 });
    expect(isUnknown(wide)).toBe(false);
    if (isUnknown(wide)) return;
    expect(wide.value.text).toContain('obj:ore:-27,64,0');
    expect(store.resolveObject('obj:ore:-27,64,0:bad:bad')).toBeUndefined();
    expect(evalExpr({ query: { kind: 'object_cells', handle: 'obj:ore:-27,64,0:bad:bad' } }, { store })).toBeUndefined();

    // Replacing a one-cell oak_log with birch_log changes the identity, not just its position.
    const smallLine = wide.value.text.split('\n').find((candidate) => candidate.startsWith('- obj:log:-6,64,-1'));
    expect(smallLine).toBeDefined();
    const smallHandle = smallLine!.slice(2).split(' ')[0]!;
    const replacement = world().map((cell) => cell.pos[0] === -6 && cell.pos[1] === 64 && cell.pos[2] === -1
      ? { ...cell, spec: { id: 'minecraft:birch_log' } }
      : cell);
    const originalHandler = port.snapshotHandler;
    port.snapshotHandler = (req) => {
      if (!req.want.includes('blocks')) return originalHandler(req);
      const box = req.scope.kind === 'box' ? req.scope : { min: [-24, 48, -24] as const, max: [24, 80, 24] as const };
      const blocks = replacement
        .filter((c) => c.pos[0] >= box.min[0] && c.pos[0] <= box.max[0] && c.pos[1] >= box.min[1] && c.pos[1] <= box.max[1] && c.pos[2] >= box.min[2] && c.pos[2] <= box.max[2])
        .map((c) => ({ pos: c.pos, spec: c.spec, exposed: true }));
      return fact(emptySnapshot({ serverTick: 100, blocks }));
    };
    await store.activeShell!.refresh(store.self!.value.feetCell);
    expect(store.resolveObject(smallHandle)).toBeUndefined();
    bus.stop();
    store.stop();
  });

  it('builds one object index instead of one map per disconnected component', () => {
    const cells: ExposedCell[] = Array.from({ length: 625 }, (_, i) => ({
      pos: [i * 2, 64, 0],
      spec: { id: 'minecraft:stone' },
      faces: [],
      solid: true,
    }));
    const stats = { indexBuilds: 0, componentVisits: 0 };
    const objects = projectObjects(
      cells,
      { pos: [0, 64, 0], feetCell: [0, 64, 0], dimension: 'minecraft:overworld' },
      [],
      { isHazard: () => false },
      () => false,
      'general',
      undefined,
      stats,
    );
    expect(objects).toHaveLength(625);
    expect(stats.indexBuilds).toBe(1);
    expect(stats.componentVisits).toBe(625);
  });

  it('serves the default standard view after walking five cells inside one chunk', async () => {
    const { port, bus, store, projector } = await make();
    bus.start();
    const blocks = () => port.snapshotRequests.filter((r) => r.want.includes('blocks')).length;
    const before = blocks();
    port.frames.push({
      kind: 'self_tick',
      tick: 101,
      dimension: 'minecraft:overworld',
      self: selfState({ pos: [5.5, 64, 0.5], feetCell: [5, 64, 0] }),
    });
    await new Promise((r) => setTimeout(r, 60));
    await store.activeShell?.whenIdle();
    expect(blocks()).toBe(before);

    const standard = await projector.projectLook();
    expect(isUnknown(standard)).toBe(false);
    if (!isUnknown(standard)) {
      expect(standard.value.extended).toBe(false);
      expect(standard.value.text).toContain('look standard');
    }
    expect(blocks()).toBe(before);
    bus.stop();
    store.stop();
  });

  it('projects a voxel slice with state overrides and fluid flow', async () => {
    const { bus, store, projector } = await make();
    const voxel = await projector.projectLook({ detail: 'voxel', radius: 5, height: 3 });
    expect(isUnknown(voxel)).toBe(false);
    if (isUnknown(voxel)) return;
    expect(voxel.value.text.split('\n').filter((line) => line.startsWith('y='))).toEqual(['y=65', 'y=64', 'y=63']);
    expect(voxel.value.text).toContain('dirt');
    expect(voxel.value.text).toContain('legend:');
    expect(voxel.value.text).toContain('#');
    expect(voxel.value.text).toContain('stateOverrides:');
    expect(voxel.value.text).toContain('facing=north');
    expect(voxel.value.text).toContain('fluid=');
    expect(voxel.value.text).toContain('@');
    // y=65 includes one explicitly observed air cell at x=0,z=0; missing cells stay unknown.
    const lines = voxel.value.text.split('\n');
    const layerStart = lines.indexOf('y=65');
    expect(layerStart).toBeGreaterThan(0);
    expect(lines[layerStart + 1]?.[2]).toBe('#');
    expect(lines[layerStart + 6]?.[7]).toBe('.');
    const even = await projector.projectLook({ detail: 'voxel', radius: 2, height: 4 });
    expect(isUnknown(even) ? [] : even.value.text.split('\n').filter((line) => line.startsWith('y=')))
      .toEqual(['y=66', 'y=65', 'y=64', 'y=63']);
    bus.stop();
    store.stop();
  });

  it('projects filtered objects from outside the active shell', async () => {
    const { bus, store, projector } = await make();
    try {
      const result = await projector.projectLook({ detail: 'standard', radius: 28, filter: { kind: 'block', id: 'minecraft:diamond_ore' } });
      expect(result).toMatchObject({ value: { extended: true, text: expect.stringContaining('-27,64,0') } });
    } finally {
      bus.stop();
      store.stop();
    }
  });

  it('keeps the whole HUD within budget even with one long alert', async () => {
    const { bus, store, projector } = await make();
    const original = {
      watchId: 'w',
      tick: 1,
      policy: 'notify' as const,
      reason: 'A'.repeat(2000),
      data: { big: 'B'.repeat(2000) },
    };
    const hud = projector.buildHud([original]);
    expect(JSON.stringify(hud).length).toBeLessThanOrEqual(600);
    expect(hud.alerts.every((a) => a.reason.length <= 140)).toBe(true);
    // Trimming happens on the projection copy, not on the caller's mailbox entry.
    expect(original.reason).toHaveLength(2000);
    expect(original.data).toBeDefined();
    bus.stop();
    store.stop();
  });

  it('marks a radius beyond the shell as extended and projects the inventory', async () => {
    const { bus, store, projector } = await make();
    const extended = await projector.projectLook({ detail: 'brief', radius: 30 });
    expect(isUnknown(extended)).toBe(false);
    if (!isUnknown(extended)) expect(extended.value.extended).toBe(true);

    const summary = projector.projectInventory();
    expect(isUnknown(summary)).toBe(false);
    if (!isUnknown(summary) && summary.value.detail === 'summary') {
      expect(summary.value.summary.counts['minecraft:stone']).toBe(24);
      expect(summary.value.summary.tools.some((t) => t.item === 'minecraft:iron_pickaxe')).toBe(true);
      expect(summary.value.summary.offhand).toEqual({ item: 'minecraft:shield', count: 1 });
      expect(summary.value.summary.text.length).toBeGreaterThan(0);
    }
    const slots = projector.projectInventory('slots');
    expect(isUnknown(slots)).toBe(false);
    if (!isUnknown(slots) && slots.value.detail === 'slots') {
      expect(slots.value.slots.map((s) => s.invSlot)).toEqual([0, 1, 9, 36, 40]);
    }
    bus.stop();
    store.stop();
  });
});
