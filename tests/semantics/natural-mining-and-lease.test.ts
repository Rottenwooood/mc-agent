import { describe, expect, it } from 'vitest';
import type { AmbientHud, BlockSpec, Vec3 } from '@mc-agent/schema';
import { EventBus, WorldStore, projectObjects } from '@mc-agent/world/v2';
import { KernelRuntime, evalExpr } from '@mc-agent/kernel';
import { StdlibActions, L2_ACTIONS } from '@mc-agent/stdlib';
import { FlowEvaluator, MINE_CLUSTER, STAIRCASE_DOWN, StaticValidator, type FlowActionInvoker } from '@mc-agent/flow';
import { FakeWorldPort, emptySnapshot, fact, selfState } from '../helpers/fakePort.js';
import { FakeBodyPort } from '../helpers/fakeBody.js';
import { kernelWorld } from '../helpers/fakeWorld.js';

const hud: AmbientHud = {
  tick: 100,
  timeOfDay: 'day',
  weather: 'clear',
  self: { pos: [0.5, 64, 0.5], biome: 'plains', hp: 20, maxHp: 20, food: 20, airPct: 100, light: 15, onGround: true, held: null, windowOpen: null },
  threats: [],
  dropsNear: [],
  alerts: [],
};

const stateChanged = [{ claim: 'state_changed' as const, source: 'authoritative' as const, value: true }];

function exposedKey(pos: Vec3): string {
  return `${pos[0]},${pos[1]},${pos[2]}`;
}

async function buildUndergroundWorld(blocks: Map<string, BlockSpec>, startFeet: Vec3) {
  const port = new FakeWorldPort();
  let curFeet = startFeet;
  let tick = 100;
  let seq = 1;
  const isAir = (spec?: BlockSpec) => spec !== undefined && (spec.id === 'minecraft:air' || spec.id === 'minecraft:cave_air');
  const exposedBlocks = () => {
    const out: Array<{ pos: Vec3; spec: BlockSpec; exposed: true; solid: boolean }> = [];
    for (const [k, spec] of blocks.entries()) {
      const [x, y, z] = k.split(',').map(Number) as [number, number, number];
      if (isAir(spec)) {
        out.push({ pos: [x, y, z], spec, exposed: true, solid: false });
        continue;
      }
      const adj = [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]] as const;
      if (adj.some(([dx, dy, dz]) => isAir(blocks.get(exposedKey([x + dx, y + dy, z + dz]))))) {
        out.push({ pos: [x, y, z], spec, exposed: true, solid: spec.fluid === undefined });
      }
    }
    return out;
  };
  port.tagResult = {
    value: {
      blocks: {
        'minecraft:coal_ores': ['minecraft:coal_ore', 'minecraft:deepslate_coal_ore'],
        'minecraft:iron_ores': ['minecraft:iron_ore', 'minecraft:deepslate_iron_ore'],
        'minecraft:diamond_ores': ['minecraft:diamond_ore', 'minecraft:deepslate_diamond_ore'],
        'minecraft:logs': ['minecraft:oak_log'],
      },
      entities: {},
      items: {},
    },
    source: 'authoritative',
    observedTick: 0,
    coverage: { loaded: true, truncated: false },
  };
  port.snapshotHandler = (req) => {
    if (req.want.includes('blocks')) {
      const box = req.scope.kind === 'box' ? req.scope : { min: [-32, -64, -32] as Vec3, max: [32, 320, 32] as Vec3 };
      const inBox = exposedBlocks().filter((b) =>
        b.pos[0] >= box.min[0] && b.pos[0] <= box.max[0]
        && b.pos[1] >= box.min[1] && b.pos[1] <= box.max[1]
        && b.pos[2] >= box.min[2] && b.pos[2] <= box.max[2]);
      return fact(emptySnapshot({ serverTick: tick, blocks: inBox }));
    }
    return fact(emptySnapshot({
      serverTick: tick,
      self: selfState({
        pos: [curFeet[0] + 0.5, curFeet[1], curFeet[2] + 0.5],
        feetCell: curFeet,
        onGround: true,
      }),
      inventory: [
        { invSlot: 0, item: 'minecraft:iron_pickaxe', count: 1 },
        { invSlot: 1, item: 'minecraft:cobblestone', count: 16 },
      ],
      window: { windowId: 0, type: 'minecraft:inventory', carried: null, slots: [] },
      entities: [],
    }));
  };
  const bus = new EventBus(port, { retryMs: 5 });
  const store = new WorldStore(port, bus, { shellRadius: 16, shellHalfHeight: 16, freshnessMs: 5000 });
  await store.bootstrap();
  bus.start();
  return {
    port,
    bus,
    store,
    setFeet: async (p: Vec3) => {
      curFeet = p;
      tick += 1;
      port.frames.push({
        kind: 'self_tick',
        seq: ++seq,
        tick,
        dimension: 'minecraft:overworld',
        self: selfState({ pos: [p[0] + 0.5, p[1], p[2] + 0.5], feetCell: p, onGround: true }),
      });
      await new Promise((r) => setTimeout(r, 10));
    },
    mineCell: async (pos: Vec3) => {
      const before = blocks.get(exposedKey(pos)) ?? { id: 'minecraft:air' };
      blocks.set(exposedKey(pos), { id: 'minecraft:air' });
      tick += 1;
      port.frames.push({
        kind: 'block_changed',
        seq: ++seq,
        tick,
        dimension: 'minecraft:overworld',
        pos,
        before,
        after: { id: 'minecraft:air' },
        actor: 'Bot',
      });
      await store.activeShell?.patch(pos);
      await new Promise((r) => setTimeout(r, 10));
    },
  };
}

describe('Natural mining flows, block_prop is_ore, and standalone L2 lease release', () => {
  it('evaluates block_prop is_ore across exposed ores, stone, and unknown cells', async () => {
    const blocks = new Map<string, BlockSpec>([
      ['0,64,0', { id: 'minecraft:air' }],
      ['0,65,0', { id: 'minecraft:air' }],
      ['1,64,0', { id: 'minecraft:iron_ore' }],
      ['0,63,0', { id: 'minecraft:stone' }],
      ['2,64,0', { id: 'minecraft:coal_ore' }], // unexposed behind iron_ore; neighbor [3,64,0] absent = unexposed
    ]);
    const w = await buildUndergroundWorld(blocks, [0, 64, 0]);
    try {
      expect(evalExpr({ query: { kind: 'block_prop', pos: [1, 64, 0], prop: 'is_ore' } }, { store: w.store })).toBe(true);
      expect(evalExpr({ query: { kind: 'block_prop', pos: [0, 63, 0], prop: 'is_ore' } }, { store: w.store })).toBe(false);
      expect(evalExpr({ query: { kind: 'block_prop', pos: [2, 64, 0], prop: 'is_ore' } }, { store: w.store })).toBeUndefined();
    } finally {
      w.bus.stop();
    }
  });

  it('releases BodyLease when a standalone StdlibActions L2 call aborts on caller signal', async () => {
    const w = kernelWorld();
    await w.store.bootstrap();
    w.bus.start();
    const body = new FakeBodyPort();
    body.holdOpen = true;
    const runtime = new KernelRuntime({ store: w.store, body, selfName: 'Bot' });
    await runtime.start();

    const stdlib = new StdlibActions(runtime.l1, w.store, runtime.lease, 'Bot', runtime.l1.defaults);
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 20);

    try {
      const result = await stdlib.invoke('act.nav.goto', { target: { kind: 'cell', pos: [4, 64, 0] } }, { signal: ac.signal });
      expect(result.controlStatus).toBe('cancelled');
      expect(runtime.lease.busy).toBe(false);
    } finally {
      await runtime.stop();
      w.bus.stop();
    }
  });

  it('runs STAIRCASE_DOWN through unexposed stone and stops cleanly when exposed ore is encountered', async () => {
    const blocks = new Map<string, BlockSpec>();
    for (let x = -2; x <= 6; x += 1) {
      for (let y = 58; y <= 67; y += 1) {
        for (let z = -2; z <= 2; z += 1) {
          blocks.set(exposedKey([x, y, z]), { id: 'minecraft:stone' });
        }
      }
    }
    // Stand in a 3-high room at [0, 64, 0].
    blocks.set(exposedKey([0, 64, 0]), { id: 'minecraft:air' });
    blocks.set(exposedKey([0, 65, 0]), { id: 'minecraft:air' });
    blocks.set(exposedKey([0, 66, 0]), { id: 'minecraft:air' });
    // Put coal_ore on the wall of step 2 ([2, 63, 1]) so it becomes exposed once step 2 digs [2, 62..64, 0].
    blocks.set(exposedKey([2, 63, 1]), { id: 'minecraft:coal_ore' });

    const w = await buildUndergroundWorld(blocks, [0, 64, 0]);
    try {
      const mined: Vec3[] = [];
      const walked: Vec3[] = [];
      const invoker: FlowActionInvoker = {
        names: [...L2_ACTIONS, 'body.motion.walk'],
        has: () => true,
        invoke: async (name, args) => {
          if (name === 'act.block.mine') {
            const target = args.target as { pos: Vec3 };
            mined.push(target.pos);
            await w.mineCell(target.pos);
            return { tool: name, effectStatus: 'pass', controlStatus: 'completed', data: { resolvedPos: target.pos }, evidence: stateChanged, hud };
          }
          if (name === 'body.motion.walk') {
            const target = args.target as { pos: Vec3 };
            walked.push(target.pos);
            await w.setFeet(target.pos);
            return { tool: name, effectStatus: 'pass', controlStatus: 'completed', data: { pos: target.pos }, evidence: stateChanged, hud };
          }
          return { tool: name, effectStatus: 'no_op', controlStatus: 'completed', data: {}, hud };
        },
      };

      const validator = new StaticValidator(new Set([...L2_ACTIONS, 'body.motion.walk']));
      expect(() => validator.validate(STAIRCASE_DOWN)).not.toThrow();

      const evaluator = new FlowEvaluator({ store: w.store, actions: invoker, hud });
      const res = await evaluator.run(STAIRCASE_DOWN, { facing: 'east', targetY: 59, maxSteps: 10 });
      expect(res.effectStatus).toBe('pass');
      expect(res.controlStatus).toBe('completed');
      // Stopped right at step 2 ([2, 62, 0]) when [2, 63, 1] coal_ore became exposed, instead of tunneling to y=59.
      expect(walked).toEqual([[1, 63, 0], [2, 62, 0]]);
      expect(mined).toHaveLength(6);
    } finally {
      w.bus.stop();
    }
  });

  it('MINE_CLUSTER continues past one failed cell and chases newly exposed ore vein blocks', async () => {
    const blocks = new Map<string, BlockSpec>([
      ['0,64,0', { id: 'minecraft:air' }],
      ['0,65,0', { id: 'minecraft:air' }],
      ['1,64,0', { id: 'minecraft:iron_ore' }],
      ['1,65,0', { id: 'minecraft:iron_ore' }],
      ['2,64,0', { id: 'minecraft:iron_ore' }], // unexposed until [1,64,0] is mined
      ['2,65,0', { id: 'minecraft:iron_ore' }], // unexposed until [1,65,0] / [2,64,0] is mined
      ['0,63,0', { id: 'minecraft:stone' }],
    ]);
    const w = await buildUndergroundWorld(blocks, [0, 64, 0]);
    try {
      const oreObj = projectObjects(
        w.store.activeShell!.all(),
        w.store.self!.value,
        [],
        w.store.hazards,
        () => false,
        'mining',
        undefined,
        undefined,
        undefined,
        w.store.tags?.value,
      ).find((o) => o.kind === 'ore');
      expect(oreObj).toBeDefined();
      expect(w.store.objectCells(oreObj!.handle)).toHaveLength(2);

      const mined: string[] = [];
      const invoker: FlowActionInvoker = {
        names: [...L2_ACTIONS, 'body.motion.walk'],
        has: () => true,
        invoke: async (name, args) => {
          if (name === 'act.block.mine') {
            const pos = (args.target as { pos: Vec3 }).pos;
            mined.push(exposedKey(pos));
            await w.mineCell(pos);
            return { tool: name, effectStatus: 'pass', controlStatus: 'completed', data: { resolvedPos: pos }, evidence: stateChanged, hud };
          }
          return { tool: name, effectStatus: 'no_op', controlStatus: 'completed', data: {}, hud };
        },
      };

      const validator = new StaticValidator(new Set([...L2_ACTIONS, 'body.motion.walk']));
      expect(() => validator.validate(MINE_CLUSTER)).not.toThrow();

      const evaluator = new FlowEvaluator({ store: w.store, actions: invoker, hud });
      const res = await evaluator.run(MINE_CLUSTER, { handle: oreObj!.handle });
      expect(res.effectStatus).toBe('pass');
      expect(res.controlStatus).toBe('completed');
      expect(mined.sort()).toEqual(['1,64,0', '1,65,0', '2,64,0', '2,65,0'].sort());
    } finally {
      w.bus.stop();
    }
  });

  it('STAIRCASE_DOWN skips unemitted open-sky air (dy=2,1) on surface and digs step 0 ground', async () => {
    const blocks = new Map<string, BlockSpec>();
    // Flat surface at y=63 (exposed grass_block under y=64 air); y=65 is unemitted open sky (absent from blocks/shell!).
    // Bot stands in pink_petals so no_lava_near returns unknown without falsely tripping the guard.
    for (let x = -1; x <= 4; x += 1) {
      for (let z = -1; z <= 1; z += 1) {
        blocks.set(exposedKey([x, 62, z]), { id: 'minecraft:stone' });
        blocks.set(exposedKey([x, 63, z]), { id: 'minecraft:grass_block' });
        blocks.set(exposedKey([x, 64, z]), { id: 'minecraft:air' });
      }
    }
    blocks.set(exposedKey([0, 64, 0]), { id: 'minecraft:pink_petals' });
    const w = await buildUndergroundWorld(blocks, [0, 64, 0]);
    try {
      const { GuardEngine } = await import('@mc-agent/kernel');
      const guards = new GuardEngine(w.store);
      const mined: Vec3[] = [];
      const walked: Vec3[] = [];
      const invoker: FlowActionInvoker = {
        names: [...L2_ACTIONS, 'body.motion.walk'],
        has: () => true,
        invoke: async (name, args) => {
          if (name === 'act.block.mine') {
            const pos = (args.target as { pos: Vec3 }).pos;
            mined.push(pos);
            await w.mineCell(pos);
            return { tool: name, effectStatus: 'pass', controlStatus: 'completed', data: { resolvedPos: pos }, evidence: stateChanged, hud };
          }
          if (name === 'body.motion.walk') {
            const pos = (args.target as { pos: Vec3 }).pos;
            walked.push(pos);
            await w.setFeet(pos);
            return { tool: name, effectStatus: 'pass', controlStatus: 'completed', data: { pos }, evidence: stateChanged, hud };
          }
          return { tool: name, effectStatus: 'no_op', controlStatus: 'completed', data: {}, hud };
        },
      };
      const evaluator = new FlowEvaluator({ store: w.store, actions: invoker, guards, hud });
      const res = await evaluator.run(STAIRCASE_DOWN, { facing: 'east', targetY: 63, maxSteps: 4 });
      expect(res.effectStatus).toBe('pass');
      expect(res.controlStatus).toBe('completed');
      expect(mined).toEqual([[1, 63, 0]]);
      expect(walked).toEqual([[1, 63, 0]]);
    } finally {
      w.bus.stop();
    }
  });

  it('toolCapability retries transient pickup inventory races during tool_eval and still fails closed if churn persists', async () => {
    const blocks = new Map<string, BlockSpec>([
      ['0,64,0', { id: 'minecraft:air' }],
      ['0,65,0', { id: 'minecraft:air' }],
      ['1,64,0', { id: 'minecraft:stone' }],
      ['1,65,0', { id: 'minecraft:stone' }],
    ]);
    const w = await buildUndergroundWorld(blocks, [0, 64, 0]);
    try {
      let invCount = 16;
      let calls = 0;
      let forceChurn = false;
      w.port.toolEvalHandler = async (req) => {
        calls += 1;
        const t = req.targets[0]!;
        if (calls === 1 || forceChurn) {
          invCount += 1;
          w.port.frames.push({
            kind: 'inventory_changed',
            seq: 2 + calls,
            tick: 200 + calls,
            inventory: [
              { invSlot: 0, item: 'minecraft:iron_pickaxe', count: 1 },
              { invSlot: 1, item: 'minecraft:cobblestone', count: invCount },
            ],
          });
          await new Promise((r) => setTimeout(r, 15));
        }
        return {
          value: {
            cursor: { epoch: 1, seq: w.store.eventSeq },
            dimension: 'minecraft:overworld',
            serverTick: w.store.serverTick,
            inventory: (calls === 1 || forceChurn)
              ? [
                  { invSlot: 0, item: 'minecraft:iron_pickaxe', count: 1 },
                  { invSlot: 1, item: 'minecraft:cobblestone', count: invCount },
                ]
              : [...(w.store.inventory?.value ?? [])],
            targets: [{
              pos: t.pos,
              spec: { id: 'minecraft:stone' },
              requiresCorrectToolForDrops: true,
              tools: [{ invSlot: 0, item: 'minecraft:iron_pickaxe', correctForDrops: true, baseDestroySpeed: 6 }],
            }],
            caveat: 'base_destroy_speed_only' as const,
          },
          source: 'authoritative' as const,
          observedTick: w.store.serverTick,
          coverage: { loaded: true, truncated: false },
        };
      };

      const recovered = await w.store.toolCapability([[1, 64, 0]]);
      expect('reason' in recovered).toBe(false);
      expect(calls).toBe(2);

      forceChurn = true;
      const persistent = await w.store.toolCapability([[1, 65, 0]]);
      expect('reason' in persistent && persistent.reason).toBe('inventory changed during tool_eval');
    } finally {
      w.bus.stop();
    }
  });

  it('placeCapability retries transient position drift during place_eval and fails closed if drift persists', async () => {
    const blocks = new Map<string, BlockSpec>([
      ['0,63,0', { id: 'minecraft:stone' }],
      ['0,64,0', { id: 'minecraft:air' }],
      ['0,65,0', { id: 'minecraft:air' }],
      ['1,64,0', { id: 'minecraft:air' }],
    ]);
    const w = await buildUndergroundWorld(blocks, [0, 64, 0]);
    try {
      let calls = 0;
      let forceDrift = false;
      let x = 0.5;
      w.port.placeEvalHandler = async (req) => {
        calls += 1;
        if (calls === 1 || forceDrift) {
          x += 0.25;
          w.port.frames.push({
            kind: 'self_tick',
            seq: 100 + calls,
            tick: 200 + calls,
            dimension: 'minecraft:overworld',
            self: selfState({ pos: [x, 64, 0.5], feetCell: [0, 64, 0], onGround: true }),
          });
          await new Promise((r) => setTimeout(r, 15));
        }
        return fact({
          dimension: req.dimension,
          item: 'minecraft:cobblestone',
          plans: [{ refPos: [0, 63, 0], face: 'up', hitUv: [0.5, 0.5], sneak: true, lookDir: 'east' }],
        });
      };

      const recovered = await w.store.placeCapability({
        pos: [1, 64, 0],
        expected: { id: 'minecraft:cobblestone' },
        clearTarget: false,
        allowMove: false,
        sneak: true,
      });
      expect('reason' in recovered).toBe(false);
      expect(calls).toBe(2);

      forceDrift = true;
      const persistent = await w.store.placeCapability({
        pos: [1, 64, 0],
        expected: { id: 'minecraft:cobblestone' },
        clearTarget: false,
        allowMove: false,
        sneak: true,
      });
      expect('reason' in persistent && persistent.reason).toBe('placement observation changed during place_eval');
    } finally {
      w.bus.stop();
    }
  });
});
