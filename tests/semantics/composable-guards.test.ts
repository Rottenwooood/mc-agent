import { rmSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { ActionResult, MaybeFact, Vec3, WorldSnapshot } from '@mc-agent/schema';
import { ActionLibrary } from '@mc-agent/knowledge';
import { EventBus, WorldStore } from '@mc-agent/world/v2';
import { KernelRuntime, evalExpr, evalTri } from '@mc-agent/kernel';
import { FlowEvaluator, KernelActionInvoker, STDLIB_FLOWS, STDLIB_GUARDS } from '@mc-agent/flow';
import { ResidentRuntime } from '../../apps/agent/src/runtime.js';
import { FakeBodyPort } from '../helpers/fakeBody.js';
import { FakeWorldPort, FrameSource, emptySnapshot, fact, selfState } from '../helpers/fakePort.js';

function createWorldHarness() {
  const worldPort = new FakeWorldPort();
  const blocks: Array<{ pos: Vec3; spec: { id: string }; solid: boolean; exposed: boolean }> = [];
  for (let x = -4; x <= 8; x += 1) {
    for (let z = -2; z <= 4; z += 1) {
      blocks.push({ pos: [x, 63, z], spec: { id: 'minecraft:stone' }, solid: true, exposed: true });
      blocks.push({ pos: [x, 64, z], spec: { id: 'minecraft:air' }, solid: false, exposed: true });
    }
  }
  worldPort.tagResult = fact({
    blocks: { 'minecraft:coal_ores': ['minecraft:coal_ore', 'minecraft:deepslate_coal_ore'] },
    entities: {},
    items: {},
  });
  let tick = 100;
  let pos: Vec3 = [0.5, 64, 0.5];
  let feetCell: Vec3 = [0, 64, 0];
  let facing: 'north' | 'east' | 'south' | 'west' = 'east';
  let entities: WorldSnapshot['entities'] = [];

  worldPort.snapshotHandler = () => fact(emptySnapshot({
    serverTick: tick,
    self: selfState({ pos, feetCell, yaw: facing === 'east' ? -90 : 0 }),
    blocks,
    entities,
  }), tick);

  const bus = new EventBus(worldPort);
  const store = new WorldStore(worldPort, bus);
  const setBlocks = (next: typeof blocks) => { blocks.splice(0, blocks.length, ...next); };
  const setEntities = (next: WorldSnapshot['entities']) => { entities = next; };
  const setTick = (next: number) => { tick = next; };
  const setPos = (nextPos: Vec3, nextFeet: Vec3) => { pos = nextPos; feetCell = nextFeet; };
  return { worldPort, bus, store, blocks, setBlocks, setEntities, setTick, setPos };
}

describe('Composable guards, Kleene quantifiers, TagSelector, and watch trigger', () => {
  it('evaluates any/every with 3-valued Kleene semantics', async () => {
    const { store, blocks } = createWorldHarness();
    // Carve an unobserved hole at [2, 62, 0] and air at [2, 63, 0] to test short-circuit vs unknown.
    const idxAir = blocks.findIndex((b) => b.pos[0] === 2 && b.pos[1] === 63 && b.pos[2] === 0);
    blocks[idxAir] = { pos: [2, 63, 0], spec: { id: 'minecraft:air' }, solid: false, exposed: true };
    await store.bootstrap();

    const anyDepth = {
      op: 'any' as const,
      source: { array: [1, 2] },
      as: 'd',
      expr: {
        query: {
          kind: 'block_prop' as const,
          pos: { array: [2, { op: '-' as const, args: [64, { var: 'd' }] }, 0] },
          prop: 'is_solid' as const,
        },
      },
    };
    // d=1 -> false (air), d=2 -> unknown => any returns undefined (not false!).
    expect(evalTri(anyDepth, { store })).toBeUndefined();

    // Add solid at d=2 -> short-circuits true even if d=1 was unknown or false.
    blocks.push({ pos: [2, 62, 0], spec: { id: 'minecraft:stone' }, solid: true, exposed: true });
    await store.bootstrap();
    expect(evalTri(anyDepth, { store })).toBe(true);

    // Every over empty array -> true; any over empty array -> false.
    expect(evalTri({ op: 'every', source: { array: [] }, as: 'x', expr: { var: 'x' } }, { store })).toBe(true);
    expect(evalTri({ op: 'any', source: { array: [] }, as: 'x', expr: { var: 'x' } }, { store })).toBe(false);
  });

  it('supports TagSelector in match_block, exposed_blocks query, and nullable entities filters', async () => {
    const { store, blocks, setEntities } = createWorldHarness();
    blocks.push({ pos: [2, 64, 0], spec: { id: 'minecraft:deepslate_coal_ore' }, solid: true, exposed: true });
    setEntities([
      { id: 7, type: 'minecraft:zombie', pos: [4.5, 64, 0.5], vel: [0, 0, 0], yaw: 0, pitch: 0, hostile: true },
      { id: 8, type: 'minecraft:villager', pos: [3.5, 64, 0.5], vel: [0, 0, 0], yaw: 0, pitch: 0, hostile: false },
    ]);
    await store.bootstrap();

    expect(evalTri({
      query: { kind: 'match_block', pos: { array: [2, 64, 0] }, expect: { kind: 'tag', tag: 'minecraft:coal_ores' } },
    }, { store })).toBe(true);

    const exposed = evalExpr({
      query: { kind: 'exposed_blocks', match: { kind: 'tag', tag: 'minecraft:coal_ores' }, radius: 5 },
    }, { store }) as Array<{ pos: Vec3; spec: { id: string } }>;
    expect(exposed).toHaveLength(1);
    expect(exposed[0]?.pos).toEqual([2, 64, 0]);

    const ents = evalExpr({
      query: { kind: 'entities', filter: { type: null, hostile: true, radius: 6, inFovDeg: null } },
    }, { store }) as Array<{ id: number }>;
    expect(ents.map((e) => e.id)).toEqual([7]);
  });

  it('evaluates lib.guard.cliff_ahead declaratively for 3-block vs 5-block cliffs without kernel hardcoding', async () => {
    const { store, blocks } = createWorldHarness();
    // Create a 3-block drop at x=1.. (63,62,61 air, 60 stone) east of feet [0,64,0].
    for (const x of [1, 2]) {
      const idx = blocks.findIndex((b) => b.pos[0] === x && b.pos[1] === 63 && b.pos[2] === 0);
      blocks[idx] = { pos: [x, 63, 0], spec: { id: 'minecraft:air' }, solid: false, exposed: true };
      blocks.push({ pos: [x, 62, 0], spec: { id: 'minecraft:air' }, solid: false, exposed: true });
      blocks.push({ pos: [x, 61, 0], spec: { id: 'minecraft:air' }, solid: false, exposed: true });
      blocks.push({ pos: [x, 60, 0], spec: { id: 'minecraft:stone' }, solid: true, exposed: true });
    }
    await store.bootstrap();

    const lib = new ActionLibrary();
    lib.installBuiltinGuard(STDLIB_GUARDS['lib.guard.cliff_ahead']);

    const tightCliff = lib.resolveGuard({ ref: 'lib.guard.cliff_ahead', params: { facing: 'east', maxDrop: 2, ahead: 1 } });
    expect(evalTri(tightCliff.when, { store })).toBe(false);

    const relaxedCliff = lib.resolveGuard({ ref: 'lib.guard.cliff_ahead', params: { facing: 'east', maxDrop: 5, ahead: 1 } });
    expect(evalTri(relaxedCliff.when, { store })).toBe(true);
  });

  it('halts act__nav cleanly on mode:"halt" guard and interrupts on mode:"trip" guard', async () => {
    const actionsPath = `/tmp/opencode/cg-nav-${process.pid}.json`;
    const skillsPath = `/tmp/opencode/cg-nav-skills-${process.pid}.json`;
    rmSync(actionsPath, { force: true });
    rmSync(skillsPath, { force: true });

    let tick = 100;
    const inv = [{ invSlot: 0, item: 'minecraft:stone', count: 4 }];
    const blocks: Array<{ pos: Vec3; spec: { id: string }; solid: boolean; exposed: boolean }> = [
      { pos: [0, 63, 0], spec: { id: 'minecraft:stone' }, solid: true, exposed: true },
      { pos: [1, 64, 0], spec: { id: 'minecraft:air' }, solid: false, exposed: true },
      { pos: [2, 64, 0], spec: { id: 'minecraft:air' }, solid: false, exposed: true },
      { pos: [5, 64, 0], spec: { id: 'minecraft:stone' }, solid: true, exposed: true },
    ];
    const stream = new FrameSource();
    const fakeWorld: import('@mc-agent/schema').WorldPort = {
      async health() { return { ok: true, serverTick: tick, mc: '1.20.1', modVersion: 'test', epoch: 1, seq: 1 }; },
      async tags() { return fact({ blocks: { 'minecraft:coal_ores': ['minecraft:coal_ore'] }, entities: {}, items: {} }); },
      async snapshot() {
        return fact(emptySnapshot({ serverTick: tick, self: selfState({ pos: [0.5, 64, 0.5], feetCell: [0, 64, 0] }), inventory: inv, blocks }), tick);
      },
      async events() { return { cursor: { epoch: 1, seq: 1 }, hasMore: false, events: [] }; },
      stream(_c?: unknown, signal?: AbortSignal) { return stream.iterate(signal); },
      async raycast() { return fact({ block: null, entity: null, clearToTarget: false }); },
      async recipes() { return fact({ item: 'minecraft:stick', recipes: [] }); },
      async toolEval() { return fact({ destroySpeed: 1, correctForDrops: true }); },
      async placeEval() { return { unknown: true, reason: 'placement not configured' }; },
    };
    const body = new FakeBodyPort();
    body.holdOpen = true;
    const runtime = new ResidentRuntime(fakeWorld, body, { username: 'Bot', actionsPath, skillsPath, autoJoin: false, survivalRules: [] });
    await runtime.start();
    try {
      // 1. Clean halt when coal ore becomes exposed mid-walk.
      const navHaltPromise = runtime.call('act__nav', {
        target: { kind: 'cell', pos: [6, 64, 0] },
        guards: [{ ref: 'lib.guard.exposed_block', params: { block: { kind: 'tag', tag: 'minecraft:coal_ores' }, radius: 6 }, mode: 'halt' }],
      });
      await new Promise((r) => setTimeout(r, 20));
      const oreIdx = blocks.findIndex((b) => b.pos[0] === 2 && b.pos[1] === 64 && b.pos[2] === 0);
      blocks[oreIdx] = { pos: [2, 64, 0], spec: { id: 'minecraft:coal_ore' }, solid: true, exposed: true };
      tick += 1;
      stream.push({ kind: 'block_changed', seq: tick, tick, dimension: 'minecraft:overworld', pos: [2, 64, 0], before: { id: 'minecraft:air' }, after: { id: 'minecraft:coal_ore' }, actor: 'Bot' });
      stream.push({ kind: 'self_tick', tick, dimension: 'minecraft:overworld', self: selfState({ pos: [1.5, 64, 0.5], feetCell: [1, 64, 0] }) });
      await new Promise((r) => setTimeout(r, 20));
      tick += 1;
      stream.push({ kind: 'self_tick', tick, dimension: 'minecraft:overworld', self: selfState({ pos: [1.5, 64, 0.5], feetCell: [1, 64, 0] }) });
      const haltRes = await navHaltPromise as ActionResult;
      expect(haltRes.controlStatus).toBe('completed');
      expect(haltRes.effectStatus).toBe('pass');
      expect((haltRes.data as { haltedBy?: { guardId: string } })?.haltedBy?.guardId).toBe('exposed_block');
      expect(body.stopCalls).toBeGreaterThanOrEqual(1);

      // Clean up coal_ore for next check.
      blocks[oreIdx] = { pos: [2, 64, 0], spec: { id: 'minecraft:air' }, solid: false, exposed: true };
      tick += 1;
      stream.push({ kind: 'block_changed', seq: tick, tick, dimension: 'minecraft:overworld', pos: [2, 64, 0], before: { id: 'minecraft:coal_ore' }, after: { id: 'minecraft:air' }, actor: 'Bot' });
      stream.push({ kind: 'self_tick', tick, dimension: 'minecraft:overworld', self: selfState({ pos: [0.5, 64, 0.5], feetCell: [0, 64, 0] }) });
      await new Promise((r) => setTimeout(r, 20));

      // 2. Hard trip when overriding exposed_block to mode:'trip'.
      const navTripPromise = runtime.call('act__nav', {
        target: { kind: 'cell', pos: [6, 64, 0] },
        guards: [{ ref: 'lib.guard.exposed_block', params: { block: { kind: 'tag', tag: 'minecraft:coal_ores' }, radius: 6 }, mode: 'trip' }],
      });
      await new Promise((r) => setTimeout(r, 20));
      blocks[oreIdx] = { pos: [2, 64, 0], spec: { id: 'minecraft:coal_ore' }, solid: true, exposed: true };
      tick += 1;
      stream.push({ kind: 'block_changed', seq: tick, tick, dimension: 'minecraft:overworld', pos: [2, 64, 0], before: { id: 'minecraft:air' }, after: { id: 'minecraft:coal_ore' }, actor: 'Bot' });
      stream.push({ kind: 'self_tick', tick, dimension: 'minecraft:overworld', self: selfState({ pos: [0.5, 64, 0.5], feetCell: [0, 64, 0] }) });
      await new Promise((r) => setTimeout(r, 20));
      tick += 1;
      stream.push({ kind: 'self_tick', tick, dimension: 'minecraft:overworld', self: selfState({ pos: [0.5, 64, 0.5], feetCell: [0, 64, 0] }) });
      const tripRes = await navTripPromise as ActionResult;
      expect(tripRes.controlStatus).toBe('interrupted');
      expect(tripRes.reason).toBe('guard_tripped');
    } finally {
      body.holdOpen = false;
      body.release();
      stream.end();
      await runtime.stop();
      rmSync(actionsPath, { force: true });
      rmSync(skillsPath, { force: true });
    }
  });

  it('continues outer sequential Flow after a nested guard(mode:"halt") stops its inner loop', async () => {
    const actionsPath = `/tmp/opencode/cg-flow-${process.pid}.json`;
    const skillsPath = `/tmp/opencode/cg-flow-skills-${process.pid}.json`;
    rmSync(actionsPath, { force: true });
    rmSync(skillsPath, { force: true });

    let tick = 100;
    const inv = [{ invSlot: 0, item: 'minecraft:stone', count: 4 }];
    const blocks = [
      { pos: [0, 63, 0] as Vec3, spec: { id: 'minecraft:stone' }, solid: true, exposed: true },
      { pos: [2, 64, 0] as Vec3, spec: { id: 'minecraft:air' }, solid: false, exposed: true },
    ];
    const stream = new FrameSource();
    const fakeWorld: import('@mc-agent/schema').WorldPort = {
      async health() { return { ok: true, serverTick: tick, mc: '1.20.1', modVersion: 'test', epoch: 1, seq: 1 }; },
      async tags() { return fact({ blocks: { 'minecraft:coal_ores': ['minecraft:coal_ore'] }, entities: {}, items: {} }); },
      async snapshot() {
        return fact(emptySnapshot({ serverTick: tick, self: selfState({ pos: [0.5, 64, 0.5], feetCell: [0, 64, 0] }), inventory: inv, blocks }), tick);
      },
      async events() { return { cursor: { epoch: 1, seq: 1 }, hasMore: false, events: [] }; },
      stream(_c?: unknown, signal?: AbortSignal) { return stream.iterate(signal); },
      async raycast() { return fact({ block: null, entity: null, clearToTarget: false }); },
      async recipes() { return fact({ item: 'minecraft:stick', recipes: [] }); },
      async toolEval() { return fact({ destroySpeed: 1, correctForDrops: true }); },
      async placeEval() { return { unknown: true, reason: 'placement not configured' }; },
    };
    const body = new FakeBodyPort();
    body.holdOpen = true;
    const runtime = new ResidentRuntime(fakeWorld, body, { username: 'Bot', actionsPath, skillsPath, autoJoin: false, survivalRules: [] });
    await runtime.start();
    try {
      // Custom guard defined via flow__lib (immediate activation, no 3-run gate!) and referenced in sequential flow.
      const defGuard = await runtime.call('flow__lib', {
        op: 'define',
        args: {
          guard: {
            name: 'lib.guard.custom_coal',
            params: { radius: { kind: 'number', default: 5 } },
            guard: {
              id: 'custom_coal',
              mode: 'halt',
              when: { op: '==', args: [{ op: 'len', args: [{ query: { kind: 'exposed_blocks', match: { kind: 'tag', tag: 'minecraft:coal_ores' }, radius: { var: 'radius' } } }] }, 0] },
            },
          },
        },
      }) as ActionResult & { data?: { status?: string } };
      expect(defGuard.effectStatus).toBe('pass');
      expect(defGuard.data?.status).toBe('active');

      const program = {
        steps: [
          {
            op: 'guard' as const,
            invariants: [{ ref: 'lib.guard.custom_coal', params: { radius: 6 } }],
            body: [{ op: 'call' as const, action: 'body.motion.walk', args: { target: { kind: 'cell', pos: [4, 64, 0] } } }],
          },
          { op: 'call' as const, action: 'body.hand.select', args: { slot: 0 } },
        ],
      };

      const flowPromise = runtime.call('flow__run', { program });
      await new Promise((r) => setTimeout(r, 20));
      blocks[1] = { pos: [2, 64, 0], spec: { id: 'minecraft:coal_ore' }, solid: true, exposed: true };
      tick += 1;
      stream.push({ kind: 'block_changed', seq: tick, tick, dimension: 'minecraft:overworld', pos: [2, 64, 0], before: { id: 'minecraft:air' }, after: { id: 'minecraft:coal_ore' }, actor: 'Bot' });
      stream.push({ kind: 'self_tick', tick, dimension: 'minecraft:overworld', self: selfState({ pos: [0.5, 64, 0.5], feetCell: [0, 64, 0] }) });
      await new Promise((r) => setTimeout(r, 20));
      body.holdOpen = false;
      tick += 1;
      stream.push({ kind: 'self_tick', tick, dimension: 'minecraft:overworld', self: selfState({ pos: [0.5, 64, 0.5], feetCell: [0, 64, 0] }) });

      const res = await flowPromise as ActionResult;
      expect(res.controlStatus).toBe('completed');
      expect(body.stopCalls).toBeGreaterThanOrEqual(1);
      expect(body.calls).toEqual(['walk', 'select']);
    } finally {
      body.holdOpen = false;
      body.release();
      stream.end();
      await runtime.stop();
      rmSync(actionsPath, { force: true });
      rmSync(skillsPath, { force: true });
    }
  });

  it('exposes extraGuards on lib.std.staircase_down / mine_cluster / combat_melee', () => {
    for (const key of ['lib.std.staircase_down', 'lib.std.mine_cluster', 'lib.std.combat_melee', 'lib.std.blueprint3d'] as const) {
      expect(STDLIB_FLOWS[key].params?.extraGuards).toBeDefined();
    }
  });

  it('supports trigger:"level" vs "edge" on watch.add for already-true conditions', async () => {
    const { worldPort, bus, store } = createWorldHarness();
    const body = new FakeBodyPort();
    await store.bootstrap();
    const kernel = new KernelRuntime({ store, body });

    const edgeRes = kernel.l1.addWatch(
      'edge_hp',
      { kind: 'predicate', predicate: { op: '>=', args: [{ query: { kind: 'self', field: 'hp' } }, 10] } },
      'notify',
      true,
      'edge',
    );
    expect(edgeRes.effectStatus).toBe('pass');
    // Still pending because condition was already true when armed as edge.
    expect((kernel.l1.listWatches().data as Array<{ id: string }>).some((w) => w.id === 'edge_hp')).toBe(true);

    const levelRes = kernel.l1.addWatch(
      'level_hp',
      { kind: 'predicate', predicate: { op: '>=', args: [{ query: { kind: 'self', field: 'hp' } }, 10] } },
      'notify',
      true,
      'level',
    );
    expect(levelRes.effectStatus).toBe('pass');
    // Fired immediately and delivered in levelRes.hud.alerts (watch.add drains alerts).
    expect((kernel.l1.listWatches().data as Array<{ id: string }>).some((w) => w.id === 'level_hp')).toBe(false);
    expect(levelRes.hud.alerts.some((a) => a.watchId === 'level_hp')).toBe(true);

    const anyLevelRes = kernel.l1.addWatch(
      'level_any',
      {
        kind: 'any_of',
        branches: [
          { kind: 'predicate', predicate: { op: '>=', args: [{ query: { kind: 'self', field: 'hp' } }, 10] } },
        ],
      },
      'notify',
      true,
      'level',
    );
    expect(anyLevelRes.effectStatus).toBe('pass');
    expect((kernel.l1.listWatches().data as Array<{ id: string }>).some((w) => w.id === 'level_any')).toBe(false);
    expect(anyLevelRes.hud.alerts.some((a) => a.watchId === 'level_any')).toBe(true);

    void bus;
    void worldPort;
  });
});
