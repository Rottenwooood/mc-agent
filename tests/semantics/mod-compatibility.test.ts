import { describe, expect, it } from 'vitest';
import * as convert from '../../packages/adapters/observer/src/convert.js';
import { classifyBlock, EventBus, ObservationProjector, WorldStore } from '@mc-agent/world/v2';
import { evalExpr } from '@mc-agent/kernel';
import { BLUEPRINT3D, FlowEvaluator, PARKOUR_JUMP, REFLEX_SURVIVAL, type FlowActionInvoker } from '@mc-agent/flow';
import type { AmbientHud, BlockSpec, Vec3 } from '@mc-agent/schema';
import { FakeWorldPort, emptySnapshot, fact, selfState } from '../helpers/fakePort.js';

describe('Universal Mod Compatibility (Zero Hardcoding)', () => {
  it('wire->model conversion preserves modded block/window/recipe metadata', () => {
    const block = convert.blockSpec({
      id: 'farmersdelight:tomatoes',
      props: { age: '3' },
      has_block_entity: true,
      is_mature: true,
      max_age: 3,
    });
    expect(block).toEqual({
      id: 'farmersdelight:tomatoes',
      props: { age: '3' },
      hasBlockEntity: true,
      isMature: true,
      maxAge: 3,
    });

    const win = convert.windowState({
      window_id: 9,
      type: 'mekanism:enrichment_chamber',
      carried: null,
      data_slots: [42, 200, 12000],
      slots: [{
        menu_slot: 0,
        section: 'container',
        x: 56,
        y: 17,
        may_pickup: true,
        max_stack_size: 64,
        may_place_carried: true,
        stack: { item: 'create:crushed_raw_zinc', count: 4 },
      }],
    });
    expect(win.dataSlots).toEqual([42, 200, 12000]);
    expect(win.slots[0]).toMatchObject({ x: 56, y: 17, mayPickup: true, maxStackSize: 64, mayPlaceCarried: true });

    const rec = convert.recipes({
      recipes: [{
        id: 'create:milling/wheat',
        kind: 'create:milling',
        recipe_type: 'create:milling',
        result: { item: 'create:wheat_flour', count: 1 },
        requires_table: false,
        ingredients: [{ items: ['minecraft:wheat'], count: 1 }],
      }],
      fuel_ticks: {},
    });
    expect(rec.recipes[0]).toMatchObject({ kind: 'create:milling', recipeType: 'create:milling' });
  });

  it('classifies modded blocks by authoritative tags & properties and folds unknown dimension terrain by frequency', async () => {
    const tags = {
      blocks: {
        'c:ores': ['create:zinc_ore', 'ae2:certus_quartz_ore'],
        'c:logs': ['biomesoplenty:fir_log'],
        'c:leaves': ['biomesoplenty:fir_leaves'],
      },
      entities: {},
      items: {},
    };
    expect(classifyBlock('create:zinc_ore', { id: 'create:zinc_ore' }, tags)).toBe('ore');
    expect(classifyBlock('biomesoplenty:fir_log', { id: 'biomesoplenty:fir_log' }, tags)).toBe('log');
    expect(classifyBlock('mekanism:enrichment_chamber', { id: 'mekanism:enrichment_chamber', hasBlockEntity: true }, tags)).toBe('functional');
    expect(classifyBlock('mod:custom_bench', { id: 'mod:custom_bench', hasMenu: true }, tags)).toBe('functional');
    expect(classifyBlock('farmersdelight:tomatoes', { id: 'farmersdelight:tomatoes', isMature: true, maxAge: 3 }, tags)).toBe('crop');

    const port = new FakeWorldPort();
    port.tagResult = fact(tags, 0);
    const cells: Array<{ pos: [number, number, number]; spec: { id: string; hasBlockEntity?: boolean; isMature?: boolean }; exposed: true }> = [];
    for (let x = -5; x <= 5; x += 1) {
      for (let z = -5; z <= 5; z += 1) {
        cells.push({ pos: [x, 64, z], spec: { id: 'aether:holystone' }, exposed: true });
      }
    }
    cells.push({ pos: [2, 65, 0], spec: { id: 'create:zinc_ore' }, exposed: true });
    cells.push({ pos: [3, 65, 0], spec: { id: 'mekanism:enrichment_chamber', hasBlockEntity: true }, exposed: true });
    cells.push({ pos: [4, 65, 0], spec: { id: 'farmersdelight:tomatoes', isMature: true }, exposed: true });

    port.snapshotHandler = (req) => {
      if (req.want.includes('blocks')) return fact(emptySnapshot({ serverTick: 100, blocks: cells }));
      return fact(emptySnapshot({
        serverTick: 100,
        self: selfState({ dimension: 'aether:the_aether' }),
        inventory: [
          { invSlot: 0, item: 'create:wrench', count: 1, meta: { damage: 5, maxDamage: 500 } },
        ],
        window: {
          windowId: 7,
          type: 'mekanism:enrichment_chamber',
          carried: null,
          slots: [],
          dataSlots: [88, 200],
        },
      }));
    };

    const bus = new EventBus(port, { retryMs: 5 });
    const store = new WorldStore(port, bus, { freshnessMs: 999_999 });
    await store.bootstrap();
    try {
      const projector = new ObservationProjector(store);
      const look = await projector.projectLook({ detail: 'standard' });
      expect('unknown' in look).toBe(false);
      if (!('unknown' in look)) {
        // Frequency folding automatically folds aether:holystone without any hardcoded terrain list.
        expect(look.value.text).toContain('background: aether:holystone');
        expect(look.value.text).toContain('obj:ore:');
        expect(look.value.text).toContain('obj:functional:');
        expect(look.value.text).toContain('obj:crop:');
      }

      // Modded tool detected purely by maxDamage > 0, zero regex.
      const inv = projector.projectInventory('summary');
      expect('unknown' in inv).toBe(false);
      if (!('unknown' in inv) && 'tools' in inv.value) {
        expect(inv.value.tools.map((t) => t.item)).toEqual(['create:wrench']);
      }

      // Universal Flow queries for modded machines & crops.
      expect(evalExpr({ query: { kind: 'window_data', index: 0 } }, { store })).toBe(88);
      expect(evalExpr({ query: { kind: 'window_data', index: 1 } }, { store })).toBe(200);
      expect(evalExpr({ query: { kind: 'block_prop', pos: [4, 65, 0], prop: 'is_mature' } }, { store })).toBe(true);
      expect(evalExpr({ query: { kind: 'block_prop', pos: [3, 65, 0], prop: 'has_block_entity' } }, { store })).toBe(true);
      expect(evalExpr({ query: { kind: 'block_prop', pos: [2, 65, 0], prop: 'is_ore' } }, { store })).toBe(true);
      expect(evalExpr({ query: { kind: 'block_prop', pos: [2, 65, 0], prop: 'is_log' } }, { store })).toBe(false);
    } finally {
      bus.stop();
      store.stop();
    }
  });

  it('BLUEPRINT3D pathfinds onto freshly placed lower blocks as scaffolding when building upward', async () => {
    const blocks = new Map<string, BlockSpec>();
    for (let x = 0; x <= 4; x += 1) {
      for (let y = 64; y <= 70; y += 1) {
        blocks.set(`${x},${y},0`, { id: 'minecraft:air' });
      }
    }
    let feet: Vec3 = [0, 64, 0];
    const port = new FakeWorldPort();
    port.tagResult = fact({ blocks: { 'c:logs': ['biomesoplenty:fir_bark'] }, entities: {}, items: {} }, 0);
    port.snapshotHandler = (req) => {
      if (req.want.includes('blocks')) {
        const list = [...blocks.entries()].map(([k, spec]) => {
          const [x, y, z] = k.split(',').map(Number) as [number, number, number];
          return { pos: [x, y, z] as Vec3, spec, exposed: true, solid: spec.id !== 'minecraft:air' };
        });
        return fact(emptySnapshot({ serverTick: 100, blocks: list }));
      }
      return fact(emptySnapshot({
        serverTick: 100,
        self: selfState({ pos: [feet[0] + 0.5, feet[1], feet[2] + 0.5], feetCell: feet }),
      }));
    };
    const bus = new EventBus(port, { retryMs: 5 });
    const store = new WorldStore(port, bus, { freshnessMs: 999_999 });
    await store.bootstrap();
    const hud: AmbientHud = {
      tick: 100, observationVersion: 1, timeOfDay: 'day', weather: 'clear',
      self: { pos: [0.5, 64, 0.5], biome: 'plains', hp: 20, maxHp: 20, food: 20, airPct: 100, light: 15, onGround: true, held: null, windowOpen: null },
      threats: [], dropsNear: [], alerts: [],
    };
    const navTargets: Vec3[] = [];
    const placed: string[] = [];
    const invoker: FlowActionInvoker = {
      names: ['act.block.place', 'act.nav.goto'],
      has: (n) => n === 'act.block.place' || n === 'act.nav.goto',
      invoke: async (name, args) => {
        if (name === 'act.nav.goto') {
          const target = (args.target as { pos: Vec3 }).pos;
          navTargets.push(target);
          feet = target;
          port.frames.push({
            kind: 'self_tick', tick: 101, dimension: 'minecraft:overworld',
            self: selfState({ pos: [feet[0] + 0.5, feet[1], feet[2] + 0.5], feetCell: feet }),
          });
          await new Promise((r) => setTimeout(r, 5));
          return { tool: name, effectStatus: 'pass', controlStatus: 'completed', evidence: [{ claim: 'state_changed', source: 'authoritative', value: true }], hud };
        }
        const pos = (args.target as { pos: Vec3 }).pos;
        const spec = args.block as BlockSpec;
        // Simulate reach limit: placing at y >= 67 requires having climbed onto scaffold (feet[1] >= 65).
        if (pos[1] >= 67 && feet[1] < 65) {
          return { tool: name, effectStatus: 'fail', controlStatus: 'completed', reason: 'out_of_reach', hud };
        }
        placed.push(pos.join(','));
        blocks.set(pos.join(','), spec);
        await store.activeShell?.refresh(feet);
        return {
          tool: name,
          effectStatus: 'pass',
          controlStatus: 'completed',
          hud,
          delta: {
            span: { fromTick: 100, toTick: 101, elapsedMs: 50 },
            blocks: { changes: [{ pos, before: { id: 'minecraft:air' }, after: spec }] },
            inventory: { slotDiffs: [], netCounts: {} },
            drops: { spawned: [], remainingNearby: [] },
            entities: { damaged: [], killed: [] },
            self: { hpDelta: 0, foodDelta: 0, airTicksDelta: 0 },
          },
        };
      },
    };
    bus.start();
    try {
      const flow = new FlowEvaluator({ store, actions: invoker, hud });
      flow.define(BLUEPRINT3D);
      const stone = { id: 'minecraft:stone' };
      // Layer 0: [1,64,0], Layer 1: [2,65,0] (head-level relative to initial feet y=64 -> must climb onto [1,64,0] first!)
      const res = await flow.run('lib.std.blueprint3d', {
        origin: [1, 64, 0],
        grid: [
          [[stone, null]],
          [[null, stone]],
        ],
      });
      expect(res.effectStatus).toBe('pass');
      expect(placed).toEqual(['1,64,0', '2,65,0']);
      expect(navTargets).toContainEqual([1, 65, 0]);
    } finally {
      port.frames.end();
      bus.stop();
      store.stop();
    }
  });

  it('REFLEX_SURVIVAL equips shield to offhand when only in main inventory, and holds directly when already in offhand', async () => {
    const hud: AmbientHud = {
      tick: 100, observationVersion: 1, timeOfDay: 'day', weather: 'clear',
      self: { pos: [0.5, 64, 0.5], biome: 'plains', hp: 20, maxHp: 20, food: 20, airPct: 100, light: 15, onGround: true, held: null, windowOpen: null },
      threats: [], dropsNear: [], alerts: [],
    };
    const makeEnv = async (inv: Array<{ invSlot: number; item: string; count: number }>) => {
      const port = new FakeWorldPort();
      port.tagResult = fact({ blocks: {}, entities: {}, items: {} }, 0);
      port.snapshotHandler = () => fact(emptySnapshot({ serverTick: 100, self: selfState(), inventory: inv }));
      const bus = new EventBus(port, { retryMs: 5 });
      const store = new WorldStore(port, bus, { freshnessMs: 999_999 });
      await store.bootstrap();
      const calls: string[] = [];
      const invoker: FlowActionInvoker = {
        names: ['act.inv.equip', 'body.hand.hold'],
        has: (n) => n === 'act.inv.equip' || n === 'body.hand.hold',
        invoke: async (name) => {
          calls.push(name);
          return { tool: name, effectStatus: 'pass', controlStatus: 'completed', evidence: [{ claim: 'state_changed', source: 'authoritative', value: true }], hud };
        },
      };
      const flow = new FlowEvaluator({ store, actions: invoker, hud });
      flow.define(REFLEX_SURVIVAL);
      return { bus, store, flow, calls };
    };

    const mainInv = await makeEnv([{ invSlot: 9, item: 'minecraft:shield', count: 1 }]);
    try {
      const r1 = await mainInv.flow.run('lib.std.reflex_survival', {});
      expect(r1.effectStatus).toBe('pass');
      expect(mainInv.calls).toEqual(['act.inv.equip', 'body.hand.hold']);
    } finally {
      mainInv.bus.stop();
      mainInv.store.stop();
    }

    const offInv = await makeEnv([{ invSlot: 40, item: 'minecraft:shield', count: 1 }]);
    try {
      const r2 = await offInv.flow.run('lib.std.reflex_survival', {});
      expect(r2.effectStatus).toBe('pass');
      expect(offInv.calls).toEqual(['body.hand.hold']);
    } finally {
      offInv.bus.stop();
      offInv.store.stop();
    }
  });

  it('PARKOUR_JUMP validates solid landing + range and runs closed-loop edge-triggered sprint-jump', async () => {
    const blocks = new Map<string, BlockSpec>([
      ['0,63,0', { id: 'minecraft:stone' }],
      ['3,63,0', { id: 'minecraft:stone' }],
      ['3,64,0', { id: 'minecraft:air' }],
      ['3,65,0', { id: 'minecraft:air' }],
      ['8,63,0', { id: 'minecraft:stone' }],
      ['8,64,0', { id: 'minecraft:air' }],
      ['8,65,0', { id: 'minecraft:air' }],
    ]);
    let feet: Vec3 = [0, 64, 0];
    const port = new FakeWorldPort();
    port.tagResult = fact({ blocks: {}, entities: {}, items: {} }, 0);
    port.snapshotHandler = (req) => {
      if (req.want.includes('blocks')) {
        const list = [...blocks.entries()].map(([k, spec]) => {
          const [x, y, z] = k.split(',').map(Number) as [number, number, number];
          return { pos: [x, y, z] as Vec3, spec, exposed: true, solid: spec.id !== 'minecraft:air' };
        });
        return fact(emptySnapshot({ serverTick: 100, blocks: list }));
      }
      return fact(emptySnapshot({ serverTick: 100, self: selfState({ pos: [feet[0] + 0.5, feet[1], feet[2] + 0.5], feetCell: feet, onGround: true }) }));
    };
    const bus = new EventBus(port, { retryMs: 5 });
    const store = new WorldStore(port, bus, { freshnessMs: 999_999 });
    await store.bootstrap();
    bus.start();
    const hud: AmbientHud = {
      tick: 100, observationVersion: 1, timeOfDay: 'day', weather: 'clear',
      self: { pos: [0.5, 64, 0.5], biome: 'plains', hp: 20, maxHp: 20, food: 20, airPct: 100, light: 15, onGround: true, held: null, windowOpen: null },
      threats: [], dropsNear: [], alerts: [],
    };
    const streamCalls: Array<{ streamId: string; chunks: Array<{ ticks: number; keys: Record<string, boolean> }> }> = [];
    const invoker: FlowActionInvoker = {
      names: ['act.nav.goto', 'body.motion.aim', 'body.motion.stream'],
      has: (n) => ['act.nav.goto', 'body.motion.aim', 'body.motion.stream'].includes(n),
      invoke: async (name, args) => {
        if (name === 'body.motion.stream') {
          const chunks = args.chunks as Array<{ ticks: number; keys: Record<string, boolean> }>;
          streamCalls.push({ streamId: String(args.streamId), chunks });
          feet = [3, 64, 0];
          port.frames.push({
            kind: 'self_tick', tick: 102, dimension: 'minecraft:overworld',
            self: selfState({ pos: [3.5, 64, 0.5], feetCell: [3, 64, 0], onGround: true }),
          });
          await new Promise((r) => setTimeout(r, 10));
        }
        return { tool: name, effectStatus: 'pass', controlStatus: 'completed', evidence: [{ claim: 'state_changed', source: 'authoritative', value: true }], hud };
      },
    };
    try {
      const flow = new FlowEvaluator({ store, actions: invoker, hud });
      flow.define(PARKOUR_JUMP);
      // Impossible 8-block gap fails pre-flight check before any body motion
      const tooFar = await flow.run('lib.std.parkour_jump', { target: [8, 64, 0] });
      expect(tooFar.effectStatus).toBe('fail');
      expect(streamCalls).toHaveLength(0);

      // Valid 3-block gap runs unbroken tick-aligned sprint run-up -> 2-tick jump -> air carry -> sneak brake
      const okJump = await flow.run('lib.std.parkour_jump', { target: [3, 64, 0] });
      expect(okJump.effectStatus).toBe('pass');
      expect(streamCalls).toHaveLength(1);
      expect(streamCalls[0]?.chunks).toEqual([
        { ticks: 3, keys: { forward: true, sprint: true } },
        { ticks: 2, keys: { forward: true, sprint: true, jump: true } },
        { ticks: 1, keys: { forward: true, sprint: true } },
        { ticks: 10, keys: { sneak: true } },
      ]);
    } finally {
      port.frames.end();
      bus.stop();
      store.stop();
    }
  });
});
