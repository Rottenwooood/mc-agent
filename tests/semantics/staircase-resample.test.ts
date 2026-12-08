import { describe, expect, it } from 'vitest';
import type { AmbientHud, MaybeFact, Vec3, WorldSnapshot } from '@mc-agent/schema';
import { FlowEvaluator, STDLIB_FLOWS } from '@mc-agent/flow';
import { KernelRuntime, evalTri } from '@mc-agent/kernel';
import { StdlibActions } from '@mc-agent/stdlib';
import { FakeBodyPort } from '../helpers/fakeBody.js';
import { fact, selfState } from '../helpers/fakePort.js';
import { kernelWorld } from '../helpers/fakeWorld.js';

const target: Vec3 = [1, 64, 0];
const floor: Vec3 = [1, 63, 0];
const hud: AmbientHud = {
  tick: 100,
  timeOfDay: 'day',
  weather: 'clear',
  self: { pos: [0.5, 65, 0.5], biome: 'plains', hp: 20, maxHp: 20, food: 20, airPct: 100, light: 15, onGround: true, held: null, windowOpen: null },
  threats: [],
  dropsNear: [],
  alerts: [],
};
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function setup(cells: ReturnType<typeof kernelWorld>['cells']) {
  const replace = (pos: Vec3, cell: { spec: { id: string }; solid: boolean; exposed: boolean }): void => {
    const next = cells.filter((c) => c.pos[0] !== pos[0] || c.pos[1] !== pos[1] || c.pos[2] !== pos[2]);
    next.push({ pos, ...cell });
    cells.splice(0, cells.length, ...next);
  };
  replace(target, { spec: { id: 'minecraft:stone' }, solid: true, exposed: true });
  replace(floor, { spec: { id: 'minecraft:stone' }, solid: true, exposed: false });
}

async function run(afterMine: (world: ReturnType<typeof kernelWorld>) => void) {
  const world = kernelWorld();
  setup(world.cells);
  await world.store.bootstrap();
  world.bus.start();
  world.port.frames.push({
    kind: 'self_tick', tick: 101, dimension: 'minecraft:overworld',
    self: selfState({ pos: [0.5, 65, 0.5], feetCell: [0, 65, 0] }),
  });
  await sleep(30);
  world.port.raycastResult = fact({
    block: { pos: target, face: 'up', block: { id: 'minecraft:stone' }, dist: 1.5 },
  });

  const body = new FakeBodyPort();
  body.hand.mine = async () => {
    afterMine(world);
    return { accepted: true, code: 'ok' };
  };
  const runtime = new KernelRuntime({ store: world.store, body, selfName: 'Agent' });
  const stdlib = new StdlibActions(runtime.l1, world.store, runtime.lease);
  let walks = 0;
  let places = 0;
  const flow = new FlowEvaluator({
    store: world.store,
    hud,
    actions: {
      names: ['act.block.mine', 'test.walk', 'test.place'],
      has: (name) => name === 'act.block.mine' || name === 'test.walk' || name === 'test.place',
      invoke: async (name, args, opts) => {
        if (name === 'act.block.mine') return stdlib.invoke(name, args, opts);
        if (name === 'test.walk') walks += 1;
        else places += 1;
        return { tool: name, effectStatus: 'pass', controlStatus: 'completed', hud };
      },
    },
  });
  const result = await flow.run({
    steps: [
      { op: 'call', action: 'act.block.mine', args: { target: { kind: 'cell', pos: target }, autoApproach: false, breakThrough: false, equipBest: false } },
      {
        op: 'branch',
        cond: { query: { kind: 'block_prop', pos: floor, prop: 'is_solid' } },
        then: [{ op: 'call', action: 'test.walk' }],
        else: [{
          op: 'branch',
          cond: { query: { kind: 'block_prop', pos: floor, prop: 'is_air' } },
          then: [{ op: 'call', action: 'test.place' }],
          else: [{ op: 'let', name: 'rejected', value: true }],
        }],
      },
    ],
  });
  const floorSolid = world.store.solidAt(floor);
  const targetFact = world.store.blockAt(target);
  runtime.stop();
  world.bus.stop();
  world.store.stop();
  return { result, walks, places, floorSolid, target: targetFact };
}

describe('S15 batch3 staircase floor resample', () => {
  it.each([
    [[2, 63, 0], [2, 64, 0]],
    [[1, 64, 0], [1, 65, 0]],
    [[0, 64, -1], [0, 65, -1]],
    [[0, 65, 1], [0, 66, 1]],
  ] as const)('halts only on a known air pair at %j and %j', async (lower, upper) => {
    const world = kernelWorld();
    const air = (pos: Vec3) => {
      const existing = world.cells.findIndex((cell) => cell.pos.join(',') === pos.join(','));
      if (existing >= 0) world.cells.splice(existing, 1);
      world.cells.push({ pos, spec: { id: 'minecraft:air' }, exposed: true, solid: false });
    };
    air(lower);
    const upperIdx = world.cells.findIndex((cell) => cell.pos.join(',') === upper.join(','));
    if (upperIdx >= 0) world.cells.splice(upperIdx, 1);
    air([-1, 64, 0]);
    air([-1, 65, 0]);
    await world.store.bootstrap();
    const step = STDLIB_FLOWS['lib.std.staircase_down'].steps.find((stmt) => stmt.op === 'guard');
    if (step?.op !== 'guard') throw new Error('expected staircase guard scope');
    const cave = step.invariants.find((guard) => 'id' in guard && guard.id === 'open_cavity');
    if (!cave || !('when' in cave)) throw new Error('missing cavity guard');
    const vars = new Map<string, unknown>([['stopOnCave', true], ['cutFrom', []], ['b', { fwd: [1, 0, 0], right: [0, 0, 1], up: [0, 1, 0] }]]);
    try {
      expect(evalTri(cave.when, { store: world.store, vars })).not.toBe(false);
      air(upper);
      await world.store.activeShell?.refresh([0, 64, 0]);
      expect(evalTri(cave.when, { store: world.store, vars })).toBe(false);
      if (lower[0] === 1) {
        vars.set('cutFrom', [0, 64, 0]);
        expect(evalTri(cave.when, { store: world.store, vars })).not.toBe(false);
      }
      vars.set('stopOnCave', false);
      expect(evalTri(cave.when, { store: world.store, vars })).toBe(true);
    } finally {
      world.bus.stop();
      world.store.stop();
    }
  });

  it('does not trip open_cavity on open-sky air when starting staircase_down at the surface', async () => {
    const world = kernelWorld();
    const air = (pos: Vec3) => {
      const existing = world.cells.findIndex((cell) => cell.pos.join(',') === pos.join(','));
      if (existing >= 0) world.cells.splice(existing, 1);
      world.cells.push({ pos, spec: { id: 'minecraft:air' }, exposed: true, solid: false });
    };
    for (let x = -1; x <= 2; x++) {
      for (let z = -1; z <= 1; z++) {
        for (let y = 65; y <= 68; y++) air([x, y, z]);
      }
    }
    air([1, 64, 0]);
    air([0, 64, -1]);
    air([0, 64, 1]);
    await world.store.bootstrap();
    const step = STDLIB_FLOWS['lib.std.staircase_down'].steps.find((stmt) => stmt.op === 'guard');
    if (step?.op !== 'guard') throw new Error('expected staircase guard scope');
    const cave = step.invariants.find((guard) => 'id' in guard && guard.id === 'open_cavity');
    if (!cave || !('when' in cave)) throw new Error('missing cavity guard');
    const vars = new Map<string, unknown>([['stopOnCave', true], ['cutFrom', []], ['b', { fwd: [1, 0, 0], right: [0, 0, 1], up: [0, 1, 0] }]]);
    try {
      expect(evalTri(cave.when, { store: world.store, vars })).not.toBe(false);
    } finally {
      world.bus.stop();
      world.store.stop();
    }
  });
  it('reads the newly exposed floor from the same delayed patch before walking', async () => {
    const out = await run((world) => {
      const original = world.port.snapshotHandler;
      world.port.snapshotHandler = async (req) => {
        if (req.want.includes('blocks')) await sleep(40);
        return original(req);
      };
      const next = world.cells.filter((c) => c.pos[0] !== target[0] || c.pos[1] !== target[1] || c.pos[2] !== target[2]);
      const floorCell = next.find((c) => c.pos[0] === floor[0] && c.pos[1] === floor[1] && c.pos[2] === floor[2]);
      if (floorCell) floorCell.exposed = true;
      world.cells.splice(0, world.cells.length, ...next);
      world.port.frames.push({
        kind: 'block_changed', seq: 1, tick: 101, dimension: 'minecraft:overworld',
        pos: target, before: { id: 'minecraft:stone' }, after: { id: 'minecraft:air' }, actor: 'Agent',
      });
    });
    expect(out.result.effectStatus).toBe('pass');
    expect(out.walks).toBe(1);
    expect(out.floorSolid).toBe(true);
    expect(out.target).toMatchObject({ value: { id: 'minecraft:air' } });
  });

  it('places a block when the resampled floor is known air, without walking', async () => {
    const out = await run((world) => {
      const next = world.cells.filter((c) => c.pos[0] !== target[0] || c.pos[1] !== target[1] || c.pos[2] !== target[2]);
      const floorCell = next.find((c) => c.pos[0] === floor[0] && c.pos[1] === floor[1] && c.pos[2] === floor[2]);
      if (floorCell) {
        floorCell.exposed = true;
        floorCell.spec = { id: 'minecraft:air' };
        floorCell.solid = false;
      }
      world.cells.splice(0, world.cells.length, ...next);
      world.port.frames.push({
        kind: 'block_changed', seq: 1, tick: 101, dimension: 'minecraft:overworld',
        pos: target, before: { id: 'minecraft:stone' }, after: { id: 'minecraft:air' }, actor: 'Agent',
      });
    });
    expect(out.result.effectStatus).toBe('pass');
    expect(out.walks).toBe(0);
    expect(out.places).toBe(1);
    expect(out.floorSolid).toBe(false);
  });

  it('does not issue walk when the resample fails and the floor stays unknown', async () => {
    const out = await run((world) => {
      world.port.snapshotHandler = async (req) => {
        if (req.want.includes('blocks')) return { unknown: true, reason: 'resample failed' } as MaybeFact<WorldSnapshot>;
        return fact({ serverTick: 101, dimension: 'minecraft:overworld', coverage: { loaded: true, truncated: false } });
      };
      const next = world.cells.filter((c) => c.pos[0] !== target[0] || c.pos[1] !== target[1] || c.pos[2] !== target[2]);
      world.cells.splice(0, world.cells.length, ...next);
      world.port.frames.push({
        kind: 'block_changed', seq: 1, tick: 101, dimension: 'minecraft:overworld',
        pos: target, before: { id: 'minecraft:stone' }, after: { id: 'minecraft:air' }, actor: 'Agent',
      });
    });
    expect(out.result.effectStatus).toBe('unobservable');
    expect(out.walks).toBe(0);
    expect(out.floorSolid).toBeUndefined();
  });

  it('does not issue walk when the patch omits the newly exposed floor', async () => {
    const out = await run((world) => {
      const next = world.cells.filter((c) => c.pos[0] !== target[0] || c.pos[1] !== target[1] || c.pos[2] !== target[2]);
      world.cells.splice(0, world.cells.length, ...next);
      world.port.frames.push({
        kind: 'block_changed', seq: 1, tick: 101, dimension: 'minecraft:overworld',
        pos: target, before: { id: 'minecraft:stone' }, after: { id: 'minecraft:air' }, actor: 'Agent',
      });
    });
    expect(out.result.effectStatus).toBe('unobservable');
    expect(out.walks).toBe(0);
    expect(out.floorSolid).toBeUndefined();
  });
});
