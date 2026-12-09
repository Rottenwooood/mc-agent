import net from 'node:net';
import { rmSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type {
  BlockSpec,
  InvItemStack,
  RecipesResponse,
  ToolCapabilityFact,
  Vec3,
} from '@mc-agent/schema';
import {
  DEFAULT_WALK_PROFILE,
  OP_BY_NAME,
  resolveActionBudget,
  resolveWalkProfile,
  resolveWalkSearch,
  isUnknown,
} from '@mc-agent/schema';
import {
  EventBus,
  HazardRegistry,
  ObservationProjector,
  StateDiffEngine,
  WorldStore,
  planRecipe,
} from '@mc-agent/world/v2';
import { blockSpec as convertBlockSpec } from '@mc-agent/adapters-observer';
import { ClientModBodyAdapter } from '@mc-agent/adapters-client-mod';
import { KernelRuntime } from '@mc-agent/kernel';
import { FlowEvaluator, KernelActionInvoker } from '@mc-agent/flow';
import { StdlibActions } from '@mc-agent/stdlib';
import { ResidentRuntime } from '../../apps/agent/src/runtime.js';
import { FakeBodyPort } from '../helpers/fakeBody.js';
import { FakeWorldPort, emptySnapshot, fact, selfState } from '../helpers/fakePort.js';

const sleep = (ms = 20) => new Promise((r) => setTimeout(r, ms));

async function makeLiveStore(inv: InvItemStack[] = [], blocks: Array<{ pos: Vec3; spec: BlockSpec; solid?: boolean }> = []) {
  const port = new FakeWorldPort();
  port.tagResult = fact({
    blocks: { 'minecraft:fire': ['minecraft:fire'] },
    entities: {},
    items: {
      'minecraft:hoes': ['minecraft:wooden_hoe', 'minecraft:iron_hoe'],
      'minecraft:axes': ['minecraft:iron_axe'],
    },
  });
  port.snapshotHandler = (req) => {
    if (req.want.includes('blocks')) {
      return fact(emptySnapshot({
        serverTick: store.serverTick || 100,
        blocks: [...blockState.values()].map((b) => ({
          pos: b.pos,
          spec: b.spec,
          exposed: true,
          ...(b.solid !== undefined ? { solid: b.solid } : { solid: b.spec.id !== 'minecraft:air' && !b.spec.fluid }),
        })),
      }));
    }
    return fact(emptySnapshot({
      serverTick: 100,
      self: selfState({ pos: [0.5, 64, 0.5], feetCell: [0, 64, 0], gameMode: 'survival' }),
      inventory: inv,
      window: { windowId: 0, type: 'minecraft:inventory', carried: null, slots: [] },
    }));
  };
  const blockState = new Map(blocks.map((b) => [b.pos.join(','), b]));
  const bus = new EventBus(port, { retryMs: 5 });
  const store = new WorldStore(port, bus, { freshnessMs: 5000 });
  await store.bootstrap();
  bus.start();
  return { port, bus, store, blockState };
}

describe('Phase 4B authoritative capabilities, budgets, and actions', () => {
  it('routes HazardRegistry.isLava/isWater via fluid.kind instead of string guessing', () => {
    const wireConverted = convertBlockSpec({
      id: 'mod:lava_lamp',
      fluid: { kind: 'water', amount: 8, falling: false, source: true },
    });
    expect(wireConverted.fluid?.kind).toBe('water');
    const hazards = new HazardRegistry();
    expect(hazards.isWater(wireConverted)).toBe(true);
    expect(hazards.isLava(wireConverted)).toBe(false);
    expect(hazards.isHazard(wireConverted)).toBe(false);

    const customLava: BlockSpec = {
      id: 'mod:plasma',
      fluid: { kind: 'lava', amount: 8, falling: false, source: true },
    };
    expect(hazards.isLava(customLava)).toBe(true);
    expect(hazards.isHazard(customLava)).toBe(true);
    expect(hazards.isWater(customLava)).toBe(false);
  });

  it('caches /tool_eval by epoch/spec/inventory, invalidates cleanly, and keeps Unknown on mismatch (scenarios 7, 13)', async () => {
    const inv: InvItemStack[] = [
      { invSlot: 0, item: 'minecraft:wooden_pickaxe', count: 1 },
      { invSlot: 1, item: 'minecraft:iron_pickaxe', count: 1 },
      { invSlot: 2, item: 'minecraft:bread', count: 4 },
    ];
    const { port, bus, store } = await makeLiveStore(inv, [
      { pos: [1, 64, 0], spec: { id: 'minecraft:diamond_ore' }, solid: true },
      { pos: [2, 64, 0], spec: { id: 'minecraft:dirt' }, solid: true },
    ]);
    try {
      port.toolEvalHandler = (req) => fact<ToolCapabilityFact>({
        cursor: { epoch: 1, seq: store.eventSeq },
        dimension: req.dimension,
        serverTick: store.serverTick,
        inventory: [...(store.inventory?.value ?? [])],
        targets: req.targets.map((t) => ({
          pos: t.pos,
          spec: t.expected,
          requiresCorrectToolForDrops: t.expected.id === 'minecraft:diamond_ore',
          tools: [
            { invSlot: 0, correctForDrops: t.expected.id !== 'minecraft:diamond_ore', baseDestroySpeed: 2 },
            { invSlot: 1, correctForDrops: true, baseDestroySpeed: 6 },
            { invSlot: 2, correctForDrops: t.expected.id !== 'minecraft:diamond_ore', baseDestroySpeed: 1 },
            { invSlot: null, correctForDrops: t.expected.id !== 'minecraft:diamond_ore', baseDestroySpeed: 1 },
          ],
        })),
        caveat: 'base_destroy_speed_only',
      });

      const projector = new ObservationProjector(store);
      const beforeLook = await projector.projectLook({ detail: 'standard' });
      expect(port.toolEvalRequests).toHaveLength(0);
      if (!isUnknown(beforeLook)) expect(beforeLook.value.text).toContain('tool=unknown');

      const cap1 = await store.toolCapability([[1, 64, 0], [2, 64, 0]]);
      expect(isUnknown(cap1)).toBe(false);
      expect(port.toolEvalRequests).toHaveLength(1);

      // Re-reading same targets/inventory uses cache with zero extra HTTP calls.
      const cap2 = await store.toolCapability([[1, 64, 0]]);
      expect(isUnknown(cap2)).toBe(false);
      expect(port.toolEvalRequests).toHaveLength(1);

      // Projection reads warmed cache synchronously with zero HTTP.
      const afterLook = await projector.projectLook({ detail: 'standard' });
      expect(port.toolEvalRequests).toHaveLength(1);
      if (!isUnknown(afterLook)) expect(afterLook.value.text).toContain('tool=required(have)');

      // Block change invalidates cached target position.
      port.frames.push({
        kind: 'block_changed',
        seq: 1,
        tick: 101,
        dimension: 'minecraft:overworld',
        pos: [1, 64, 0],
        before: { id: 'minecraft:diamond_ore' },
        after: { id: 'minecraft:stone' },
        actor: 'Agent',
      });
      await sleep(30);
      expect(store.peekToolCapability([1, 64, 0])).toBeUndefined();
      expect(store.peekToolCapability([2, 64, 0])).toBeDefined();

      // Inventory change invalidates all cached capabilities.
      await store.toolCapability([[1, 64, 0]]);
      expect(port.toolEvalRequests).toHaveLength(2);
      port.frames.push({
        kind: 'inventory_changed',
        seq: 2,
        tick: 102,
        slotDiffs: [{ invSlot: 1, before: { item: 'minecraft:iron_pickaxe', count: 1 }, after: null }],
      });
      await sleep(30);
      expect(store.peekToolCapability([2, 64, 0])).toBeUndefined();

      // Mid-flight inventory mismatch from server fails closed with Unknown.
      port.toolEvalHandler = (req) => fact<ToolCapabilityFact>({
        cursor: { epoch: 1, seq: 99 },
        dimension: req.dimension,
        serverTick: 103,
        inventory: [{ invSlot: 9, item: 'minecraft:stone', count: 1 }],
        targets: req.targets.map((t) => ({ pos: t.pos, spec: t.expected, requiresCorrectToolForDrops: false, tools: [] })),
        caveat: 'base_destroy_speed_only',
      });
      const mismatched = await store.toolCapability([[1, 64, 0]]);
      expect(isUnknown(mismatched)).toBe(true);
    } finally {
      bus.stop();
      store.stop();
    }
  });

  it('keeps food equip free of /tool_eval and blocks mining cleanly on Unknown capability (scenarios 7, 13)', async () => {
    const inv: InvItemStack[] = [
      { invSlot: 0, item: 'minecraft:iron_pickaxe', count: 1 },
      { invSlot: 1, item: 'minecraft:bread', count: 3 },
      { invSlot: 2, item: 'minecraft:iron_pickaxe', count: 1, meta: { damage: 10, maxDamage: 250 } },
    ];
    const { port, bus, store } = await makeLiveStore(inv, [
      { pos: [1, 64, 0], spec: { id: 'minecraft:stone' }, solid: true },
    ]);
    const body = new FakeBodyPort();
    let selectedSlot = -1;
    body.hand.select = async (slot) => {
      selectedSlot = slot;
      const st = inv.find((s) => s.invSlot === slot);
      port.frames.push({
        kind: 'self_tick',
        tick: store.serverTick + 1,
        dimension: 'minecraft:overworld',
        self: selfState({ mainHand: st ? { item: st.item, count: st.count, ...(st.meta ? { meta: st.meta } : {}) } : null }),
      });
      return { accepted: true, code: 'ok' };
    };
    const runtime = new KernelRuntime({ store, body, selfName: 'Agent' });
    const stdlib = new StdlibActions(runtime.l1, store, runtime.lease, 'Agent', runtime.l1.defaults);
    await runtime.start();
    try {
      // Ordinary food equip skips /tool_eval.
      const food = await stdlib.invoke('act.inv.equip', { item: 'minecraft:bread' });
      expect(food.effectStatus).toBe('pass');
      expect(port.toolEvalRequests).toHaveLength(0);

      // Mining when /tool_eval returns Unknown must fail insufficient_evidence without selecting any tool.
      selectedSlot = -1;
      port.toolEvalHandler = () => ({ unknown: true, reason: 'target state mismatch' });
      const mineFail = await stdlib.invoke('act.block.mine', { target: { kind: 'cell', pos: [1, 64, 0] } });
      expect(mineFail.reason).toBe('insufficient_evidence');
      expect(selectedSlot).toBe(-1);

      // Explicit invSlot selects that exact slot without swapping to slot 0.
      const explicitEquip = await stdlib.invoke('act.inv.equip', { item: 'minecraft:iron_pickaxe', invSlot: 2 });
      expect(explicitEquip.effectStatus).toBe('pass');
      expect(selectedSlot).toBe(2);
    } finally {
      await runtime.stop();
      port.frames.end();
      bus.stop();
      store.stop();
    }
  });

  it('preserves full recipeIndex and honors preferIngredients without over-committing inventory (scenario 13)', () => {
    const response: RecipesResponse = {
      fuelTicks: {},
      recipes: [
        {
          id: 'minecraft:iron_ingot_from_smelting',
          kind: 'smelting',
          result: { item: 'minecraft:oak_planks', count: 1 },
          requiresTable: false,
          ingredients: [{ items: ['minecraft:raw_iron'], count: 1 }],
          cookingTicks: 200,
        },
        {
          id: 'minecraft:stick',
          kind: 'crafting_shaped',
          result: { item: 'minecraft:stick', count: 4 },
          requiresTable: false,
          width: 1,
          height: 2,
          ingredients: [
            { slot: 0, items: ['minecraft:oak_planks', 'minecraft:birch_planks'], count: 1 },
            { slot: 1, items: ['minecraft:oak_planks', 'minecraft:birch_planks'], count: 1 },
          ],
        },
      ],
    };
    // Index 1 in full recipes array must remain 1 even though index 0 is non-crafting.
    const plan = planRecipe(
      response,
      new Map([['minecraft:birch_planks', 1], ['minecraft:oak_planks', 2]]),
      'minecraft:stick',
      4,
      { recipeIndex: 1, preferIngredients: ['minecraft:birch_planks', 'minecraft:oak_planks'] },
    );
    expect(plan).not.toBeNull();
    expect(plan!.recipeIndex).toBe(1);
    expect(plan!.recipeId).toBe('minecraft:stick');
    expect(plan!.missing).toEqual([]);
    // Only 1 birch_planks available -> first slot picks birch, second falls back to oak (shared inventory respected).
    expect(plan!.ingredients.map((i) => i.item)).toEqual(['minecraft:birch_planks', 'minecraft:oak_planks']);

    // Out-of-range or mismatched index rejects without silent fallback.
    expect(planRecipe(response, new Map([['minecraft:oak_planks', 4]]), 'minecraft:stick', 4, { recipeIndex: 0 })).toBeNull();
    expect(planRecipe(response, new Map([['minecraft:oak_planks', 4]]), 'minecraft:stick', 4, { recipeIndex: 99 })).toBeNull();
  });

  it('enforces plant face/expectBlock, rejects foreign change + consumption, and honors SelfState.gameMode (scenarios 8, 15)', async () => {
    const inv: InvItemStack[] = [{ invSlot: 0, item: 'minecraft:wheat_seeds', count: 4 }];
    const { port, bus, store } = await makeLiveStore(inv, [
      { pos: [1, 64, 0], spec: { id: 'minecraft:farmland' }, solid: true },
      { pos: [1, 65, 0], spec: { id: 'minecraft:air' }, solid: false },
      { pos: [1, 64, -1], spec: { id: 'minecraft:air' }, solid: false },
    ]);
    const body = new FakeBodyPort();
    body.hand.select = async () => {
      port.frames.push({
        kind: 'self_tick',
        tick: store.serverTick + 1,
        dimension: 'minecraft:overworld',
        self: selfState({ mainHand: { item: 'minecraft:wheat_seeds', count: 4 }, gameMode: 'survival' }),
      });
      return { accepted: true, code: 'ok' };
    };
    let seq = 10;
    let plantMode: 'foreign_consumed' | 'wrong_crop' | 'creative_ok' = 'foreign_consumed';
    let currentGameMode: 'survival' | 'creative' | 'adventure' = 'survival';
    body.hand.useBlock = async () => {
      if (plantMode === 'foreign_consumed') {
        port.frames.push({
          kind: 'block_changed',
          seq: ++seq,
          tick: store.serverTick + 1,
          dimension: 'minecraft:overworld',
          pos: [1, 65, 0],
          before: { id: 'minecraft:air' },
          after: { id: 'minecraft:wheat', props: { age: '0' } },
          actor: 'Intruder',
        });
        port.frames.push({
          kind: 'inventory_changed',
          seq: ++seq,
          tick: store.serverTick + 1,
          slotDiffs: [{ invSlot: 0, before: { item: 'minecraft:wheat_seeds', count: 4 }, after: { item: 'minecraft:wheat_seeds', count: 3 } }],
        });
      } else if (plantMode === 'wrong_crop') {
        port.frames.push({
          kind: 'block_changed',
          seq: ++seq,
          tick: store.serverTick + 1,
          dimension: 'minecraft:overworld',
          pos: [1, 64, -1],
          before: { id: 'minecraft:air' },
          after: { id: 'minecraft:carrots', props: { age: '0' } },
          actor: 'Agent',
        });
        port.frames.push({
          kind: 'inventory_changed',
          seq: ++seq,
          tick: store.serverTick + 1,
          slotDiffs: [{ invSlot: 0, before: { item: 'minecraft:wheat_seeds', count: 3 }, after: { item: 'minecraft:wheat_seeds', count: 2 } }],
        });
      } else {
        port.frames.push({
          kind: 'block_changed',
          seq: ++seq,
          tick: store.serverTick + 1,
          dimension: 'minecraft:overworld',
          pos: [1, 65, 0],
          before: { id: 'minecraft:air' },
          after: { id: 'minecraft:wheat', props: { age: '0' } },
          actor: 'Agent',
        });
      }
      return { accepted: true, code: 'ok' };
    };
    const runtime = new KernelRuntime({ store, body, selfName: 'Agent' });
    const stdlib = new StdlibActions(runtime.l1, store, runtime.lease, 'Agent', runtime.l1.defaults);
    await runtime.start();
    try {
      // Scenario 8: foreign actor change + seed decrease must NOT pass.
      const foreign = await stdlib.invoke('act.farm.plant', {
        target: { kind: 'cell', pos: [1, 64, 0] },
        seed: 'minecraft:wheat_seeds',
      });
      expect(foreign.effectStatus).toBe('ambiguous');
      expect(foreign.reason).toBe('attribution_uncertain');

      // Scenario 15: face + expectBlock mismatch fails cleanly.
      plantMode = 'wrong_crop';
      const mismatch = await stdlib.invoke('act.farm.plant', {
        target: { kind: 'cell', pos: [1, 64, 0] },
        face: 'north',
        seed: 'minecraft:wheat_seeds',
        expectBlock: { id: 'minecraft:wheat' },
      });
      expect(mismatch.effectStatus).toBe('fail');
      expect(mismatch.reason).toBe('effect_not_observed');

      // Clear [1, 65, 0] back to air & test creative mode passes without consumption.
      port.frames.push({
        kind: 'block_changed',
        seq: ++seq,
        tick: store.serverTick + 2,
        dimension: 'minecraft:overworld',
        pos: [1, 65, 0],
        before: { id: 'minecraft:wheat', props: { age: '0' } },
        after: { id: 'minecraft:air' },
        actor: 'Agent',
      });
      currentGameMode = 'creative';
      port.frames.push({
        kind: 'self_tick',
        tick: store.serverTick + 3,
        dimension: 'minecraft:overworld',
        self: selfState({ mainHand: { item: 'minecraft:wheat_seeds', count: 2 }, gameMode: currentGameMode }),
      });
      await sleep(30);
      plantMode = 'creative_ok';
      const creative = await stdlib.invoke('act.farm.plant', {
        target: { kind: 'cell', pos: [1, 64, 0] },
        seed: 'minecraft:wheat_seeds',
        expectBlock: { id: 'minecraft:wheat', props: { age: '0' } },
      });
      expect(creative.effectStatus).toBe('pass');

      // Adventure mode fails pre-check with insufficient_evidence.
      port.frames.push({
        kind: 'block_changed',
        seq: ++seq,
        tick: store.serverTick + 4,
        dimension: 'minecraft:overworld',
        pos: [1, 65, 0],
        before: { id: 'minecraft:wheat', props: { age: '0' } },
        after: { id: 'minecraft:air' },
        actor: 'Agent',
      });
      port.frames.push({
        kind: 'self_tick',
        tick: store.serverTick + 4,
        dimension: 'minecraft:overworld',
        self: selfState({ gameMode: 'adventure' }),
      });
      await sleep(30);
      const adv = await stdlib.invoke('act.farm.plant', {
        target: { kind: 'cell', pos: [1, 64, 0] },
        seed: 'minecraft:wheat_seeds',
      });
      expect(adv.reason).toBe('insufficient_evidence');
    } finally {
      await runtime.stop();
      port.frames.end();
      bus.stop();
      store.stop();
    }
  });

  it('defaults act.block.place sneak=true without container name checks and respects selfOverlap=abort (scenario 15)', async () => {
    const inv: InvItemStack[] = [{ invSlot: 0, item: 'minecraft:stone', count: 8 }];
    const { port, bus, store } = await makeLiveStore(inv, [
      { pos: [1, 63, 0], spec: { id: 'minecraft:stone' }, solid: true },
      { pos: [1, 64, 0], spec: { id: 'minecraft:air' }, solid: false },
      { pos: [0, 64, 0], spec: { id: 'minecraft:air' }, solid: false },
    ]);
    const body = new FakeBodyPort();
    const useSneaks: Array<boolean | undefined> = [];
    let walkCalls = 0;
    body.motion.walk = async () => {
      walkCalls += 1;
      return { accepted: true, code: 'ok' };
    };
    body.hand.useBlock = async (_pos, _face, opts) => {
      useSneaks.push(opts?.sneak);
      port.frames.push({
        kind: 'block_changed',
        seq: 5,
        tick: 101,
        dimension: 'minecraft:overworld',
        pos: [1, 64, 0],
        before: { id: 'minecraft:air' },
        after: { id: 'minecraft:stone' },
        actor: 'Agent',
      });
      return { accepted: true, code: 'ok' };
    };
    const runtime = new KernelRuntime({ store, body, selfName: 'Agent' });
    const stdlib = new StdlibActions(runtime.l1, store, runtime.lease, 'Agent', runtime.l1.defaults);
    await runtime.start();
    try {
      // Standing at [0,64,0] with selfOverlap='abort' refuses immediately without walking.
      const overlap = await stdlib.invoke('act.block.place', {
        target: { kind: 'cell', pos: [0, 64, 0] },
        block: { id: 'minecraft:stone' },
        autoApproach: false,
        selfOverlap: 'abort',
      });
      expect(overlap.reason).toBe('precondition_failed');
      expect(walkCalls).toBe(0);

      // Reference block is minecraft:stone (NOT a container), sneak still defaults to true.
      const placed = await stdlib.invoke('act.block.place', {
        target: { kind: 'cell', pos: [1, 64, 0] },
        block: { id: 'minecraft:stone' },
      });
      expect(placed.effectStatus).toBe('pass');
      expect(useSneaks).toEqual([true]);
    } finally {
      await runtime.stop();
      port.frames.end();
      bus.stop();
      store.stop();
    }
  });

  it('rejects non-positive/non-finite WalkProfile & ActionBudget, clamps over-limit without premature failure, and propagates ClientMod/ResidentConfig defaults (scenario 9)', async () => {
    expect(() => resolveActionBudget({ maxTicks: 0 })).toThrow();
    expect(() => resolveActionBudget({ stallTicks: -5 })).toThrow();
    expect(() => resolveActionBudget({ maxTicks: Number.POSITIVE_INFINITY })).toThrow();
    expect(() => resolveWalkProfile({ maxDrop: -1 })).toThrow();
    expect(() => resolveWalkSearch({ maxNodes: 0 })).toThrow();

    expect(resolveWalkProfile(undefined)).toEqual(DEFAULT_WALK_PROFILE);
    expect(resolveWalkProfile({ maxDrop: 99, allowWater: true })).toEqual({ allowSprint: true, maxDrop: 4, allowWater: true, allowSwim: false });
    expect(resolveWalkProfile({ allowWater: true, allowSwim: true })).toEqual({ allowSprint: true, maxDrop: 3, allowWater: true, allowSwim: true });
    expect(resolveActionBudget({ maxTicks: 999999 })).toEqual({ stallTicks: 60, maxTicks: 6000 });

    // ResidentConfig wires smeltWatch:false, walk, bridgeBlocks, and actionBudget into runtime.
    const port = new FakeWorldPort();
    port.tagResult = fact({ blocks: {}, entities: {}, items: {} });
    port.snapshotHandler = () => fact(emptySnapshot({
      serverTick: 100,
      self: selfState(),
      inventory: [{ invSlot: 0, item: 'minecraft:netherrack', count: 8 }],
      window: { windowId: 0, type: 'minecraft:inventory', carried: null, slots: [] },
      blocks: [
        { pos: [0, 63, 0], spec: { id: 'minecraft:stone' }, exposed: true, solid: true },
        { pos: [0, 64, 0], spec: { id: 'minecraft:air' }, exposed: true, solid: false },
        { pos: [1, 63, 0], spec: { id: 'minecraft:water', fluid: { kind: 'water', amount: 8, falling: false, source: true } }, exposed: true, solid: false },
        { pos: [1, 64, 0], spec: { id: 'minecraft:air' }, exposed: true, solid: false },
      ],
    }));
    const body = new FakeBodyPort();
    let seenWalkOpts: unknown;
    body.motion.walk = async (_pos, opts) => {
      seenWalkOpts = opts;
      return { accepted: true, code: 'ok' };
    };
    const runtime = new ResidentRuntime(port, body, {
      username: 'Agent',
      actionsPath: '/tmp/mcagent-test-actions-' + Date.now(),
      skillsPath: '/tmp/mcagent-test-skills-' + Date.now(),
      autoJoin: false,
      walk: { allowSprint: false, maxDrop: 2, allowWater: true },
      actionBudget: { maxTicks: 400, stallTicks: 30 },
      bridgeBlocks: { kind: 'block', id: 'minecraft:netherrack' },
      smeltWatch: false,
    });
    await runtime.start();
    try {
      const r = await runtime.invoker.invoke('act.nav.goto', { target: { kind: 'cell', pos: [1, 64, 0] } });
      expect(r.effectStatus).toBe('no_op');
      expect((seenWalkOpts as { profile?: unknown }).profile).toEqual({ allowSprint: false, maxDrop: 2, allowWater: true, allowSwim: false });

      // Invalid explicit ActionBudget returns precondition_failed cleanly without calling driver.
      seenWalkOpts = undefined;
      const badBudget = await runtime.invoker.invoke('act.nav.goto', {
        target: { kind: 'cell', pos: [1, 64, 0] },
        budget: { maxTicks: 0 },
      });
      expect(badBudget.reason).toBe('precondition_failed');
      expect(seenWalkOpts).toBeUndefined();
    } finally {
      port.frames.end();
      await runtime.stop();
      rmSync(runtime.config.actionsPath, { recursive: true, force: true });
      rmSync(runtime.config.skillsPath, { recursive: true, force: true });
    }

    // ClientModBodyAdapter sends resolved WalkProfile over TCP JSON-Lines.
    const receivedFrames: Array<{ op: string; args: Record<string, unknown> }> = [];
    const server = net.createServer((socket) => {
      let buf = '';
      socket.on('data', (chunk) => {
        buf += chunk.toString('utf8');
        let idx: number;
        while ((idx = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, idx).trim();
          buf = buf.slice(idx + 1);
          if (!line) continue;
          const req = JSON.parse(line) as { id: number; op: string; args: Record<string, unknown> };
          receivedFrames.push({ op: req.op, args: req.args });
          socket.write(JSON.stringify({ id: req.id, receipt: { accepted: true, code: 'ok' } }) + '\n');
        }
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const portNum = (server.address() as net.AddressInfo).port;
    const cm = new ClientModBodyAdapter({ host: '127.0.0.1', port: portNum });
    try {
      const receipt = await cm.motion.walk([5, 64, 0], {
        range: 1,
        maxNodes: 999999,
        thinkTimeoutMs: 10000,
        profile: { allowSprint: false, maxDrop: 9, allowWater: true, allowSwim: true },
      });
      expect(receipt.accepted).toBe(true);
      expect(receivedFrames[0]?.args).toEqual({
        pos: [5, 64, 0],
        range: 1,
        maxNodes: 60000,
        thinkTimeoutMs: 5000,
        profile: { allowSprint: false, maxDrop: 4, allowWater: true, allowSwim: true },
      });
    } finally {
      await cm.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('handles smelt_load watch:false, missing cookingTicks, and farm.till minecraft:hoes tag', async () => {
    const inv: InvItemStack[] = [
      { invSlot: 0, item: 'minecraft:raw_iron', count: 2 },
      { invSlot: 1, item: 'minecraft:coal', count: 1 },
      { invSlot: 2, item: 'minecraft:wooden_hoe', count: 1 },
    ];
    const { port, bus, store, blockState } = await makeLiveStore(inv, [
      { pos: [1, 64, 0], spec: { id: 'minecraft:smoker', props: { lit: 'false' } }, solid: true },
      { pos: [2, 64, 0], spec: { id: 'minecraft:dirt' }, solid: true },
    ]);
    const body = new FakeBodyPort();
    let seq = 10;
    body.hand.select = async (slot) => {
      const st = inv.find((s) => s.invSlot === slot);
      port.frames.push({
        kind: 'self_tick',
        tick: 102,
        dimension: 'minecraft:overworld',
        self: selfState({ mainHand: st ? { item: st.item, count: st.count } : null }),
      });
      return { accepted: true, code: 'ok' };
    };
    body.hand.useBlock = async (pos) => {
      if (pos[0] === 1) {
        port.frames.push({
          kind: 'window_changed',
          seq: ++seq,
          tick: 101,
          window: {
            windowId: 7,
            type: 'minecraft:smoker',
            carried: null,
            slots: [
              { menuSlot: 0, section: 'input', stack: null },
              { menuSlot: 1, section: 'fuel', stack: null },
              { menuSlot: 2, section: 'output', stack: null },
              { menuSlot: 3, section: 'hotbar', invIndex: 0, stack: { item: 'minecraft:raw_iron', count: 2 } },
              { menuSlot: 4, section: 'hotbar', invIndex: 1, stack: { item: 'minecraft:coal', count: 1 } },
            ],
          },
        });
      } else {
        blockState.set(pos.join(','), { pos, spec: { id: 'minecraft:farmland' }, solid: true });
        port.frames.push({
          kind: 'block_changed',
          seq: ++seq,
          tick: 104,
          dimension: 'minecraft:overworld',
          pos,
          before: { id: 'minecraft:dirt' },
          after: { id: 'minecraft:farmland' },
          actor: 'Agent',
        });
      }
      return { accepted: true, code: 'ok' };
    };
    body.window.click = async (menuSlot, mode) => {
      const w = store.window?.value;
      if (!w) return { accepted: false, code: 'invalid_window' };
      const slots = w.slots.map((s) => ({ ...s }));
      let carried = w.carried;
      const slot = slots.find((s) => s.menuSlot === menuSlot);
      if (mode === 'left' && slot) {
        if (!carried && slot.stack) {
          carried = { ...slot.stack };
          slot.stack = null;
        } else if (carried) {
          slot.stack = slot.stack ? { ...slot.stack, count: slot.stack.count + carried.count } : { ...carried };
          carried = null;
        }
      } else if (mode === 'right' && slot && carried) {
        slot.stack = slot.stack ? { ...slot.stack, count: slot.stack.count + 1 } : { item: carried.item, count: 1 };
        carried = carried.count > 1 ? { ...carried, count: carried.count - 1 } : null;
      }
      port.frames.push({
        kind: 'window_changed',
        seq: ++seq,
        tick: 102,
        window: { ...w, carried, slots },
      });
      return { accepted: true, code: 'ok' };
    };
    body.window.close = async () => {
      port.frames.push({
        kind: 'window_changed',
        seq: ++seq,
        tick: 103,
        window: { windowId: 0, type: 'minecraft:inventory', carried: null, slots: [] },
      });
      return { accepted: true, code: 'ok' };
    };

    const runtime = new KernelRuntime({ store, body, selfName: 'Agent' });
    const stdlib = new StdlibActions(runtime.l1, store, runtime.lease, 'Agent', runtime.l1.defaults);
    await runtime.start();
    try {
      // Missing cookingTicks -> watch not registered, load result preserved, NO hardcoded 100/200 ticks.
      port.recipesResult = fact({ recipes: [], fuelTicks: {} });
      const noTicks = await stdlib.invoke('act.work.smelt_load', {
        target: { kind: 'cell', pos: [1, 64, 0] },
        input: { item: 'minecraft:raw_iron', count: 2 },
      });
      expect(noTicks.effectStatus).toBe('ambiguous');
      expect(noTicks.reason).toBe('insufficient_evidence');
      expect(noTicks.data).toMatchObject({ furnace: 'minecraft:smoker', watchRegistered: false, loadedInput: 2 });
      expect((noTicks.data as Record<string, unknown>).watchId).toBeUndefined();

      // Re-open with watch: false -> passes cleanly with zero watches registered.
      const noWatch = await stdlib.invoke('act.work.smelt_load', {
        target: { kind: 'cell', pos: [1, 64, 0] },
        input: { item: 'minecraft:raw_iron', count: 2 },
        watch: false,
      });
      expect(noWatch.effectStatus).toBe('pass');
      expect(noWatch.data).toMatchObject({ watchRegistered: false });
      expect(runtime.watchers.list()).toHaveLength(0);

      // farm.till uses server minecraft:hoes tag.
      const tilled = await stdlib.invoke('act.farm.till', { target: { kind: 'cell', pos: [2, 64, 0] } });
      expect(tilled.effectStatus).toBe('pass');
    } finally {
      await runtime.stop();
      port.frames.end();
      bus.stop();
      store.stop();
    }
  });

  it('enforces TerrainPlanner allowWater/bridgeBlocks and hits budget_exceeded when server ticks pass maxTicks (scenario 9)', async () => {
    const inv: InvItemStack[] = [{ invSlot: 0, item: 'minecraft:oak_planks', count: 4 }];
    const blocks: Array<{ pos: Vec3; spec: BlockSpec; solid: boolean }> = [
      { pos: [0, 63, 0], spec: { id: 'minecraft:stone' }, solid: true },
      { pos: [0, 64, 0], spec: { id: 'minecraft:air' }, solid: false },
      { pos: [1, 63, 0], spec: { id: 'minecraft:stone' }, solid: true },
      { pos: [1, 64, 0], spec: { id: 'minecraft:water', fluid: { kind: 'water', amount: 8, falling: false, source: true } }, solid: false },
      { pos: [1, 65, 0], spec: { id: 'minecraft:air' }, solid: false },
      { pos: [2, 63, 0], spec: { id: 'minecraft:stone' }, solid: true },
      { pos: [2, 64, 0], spec: { id: 'minecraft:air' }, solid: false },
    ];
    const { port, bus, store } = await makeLiveStore(inv, blocks);
    const body = new FakeBodyPort();
    body.motion.walk = async (_pos, opts) => {
      if (opts.signal) {
        return await new Promise((resolve) => {
          opts.signal!.addEventListener('abort', () => resolve({ accepted: false, code: 'cancelled', detail: 'aborted' }), { once: true });
        });
      }
      return { accepted: false, code: 'no_path' };
    };
    const runtime = new KernelRuntime({ store, body, selfName: 'Agent' });
    const stdlib = new StdlibActions(runtime.l1, store, runtime.lease, 'Agent', runtime.l1.defaults);
    await runtime.start();
    try {
      // Trigger budget_exceeded when serverTick advances past effective maxTicks.
      const pending = stdlib.invoke('act.nav.goto', {
        target: { kind: 'cell', pos: [2, 64, 0] },
        profile: { allowWater: true },
        budget: { maxTicks: 3, stallTicks: 10 },
      });
      await sleep(25);
      for (let t = 101; t <= 105; t += 1) {
        port.frames.push({
          kind: 'self_tick',
          tick: t,
          dimension: 'minecraft:overworld',
          self: selfState({ pos: [0.5, 64, 0.5], feetCell: [0, 64, 0] }),
        });
      }
      const res = await pending;
      expect(res.controlStatus).toBe('interrupted');
      expect(res.reason).toBe('budget_exceeded');
    } finally {
      await runtime.stop();
      port.frames.end();
      bus.stop();
      store.stop();
    }
  });

  it('supports offhand/bestFor-only equip, mineBlock offhand swap without swap_hotbar crash, and excludes armor slots', async () => {
    const inv: InvItemStack[] = [
      { invSlot: 0, item: 'minecraft:cobblestone', count: 16 },
      { invSlot: 38, item: 'minecraft:iron_chestplate', count: 1 },
      { invSlot: 40, item: 'minecraft:diamond_pickaxe', count: 1 },
    ];
    const { port, bus, store, blockState } = await makeLiveStore(inv, [
      { pos: [1, 64, 0], spec: { id: 'minecraft:obsidian' }, solid: true },
    ]);
    let seq = 1;
    const playerSlots = [
      { menuSlot: 9, section: 'main' as const, invIndex: 9, stack: null },
      { menuSlot: 36, section: 'hotbar' as const, invIndex: 0, stack: { item: 'minecraft:cobblestone', count: 16 } },
      { menuSlot: 37, section: 'hotbar' as const, invIndex: 1, stack: null },
      { menuSlot: 45, section: 'offhand' as const, invIndex: 40, stack: { item: 'minecraft:diamond_pickaxe', count: 1 } },
    ];
    port.frames.push({
      kind: 'window_changed',
      seq: ++seq,
      tick: 100,
      window: { windowId: 0, type: 'minecraft:inventory', carried: null, slots: playerSlots.map((s) => ({ ...s })) },
    });
    port.toolEvalHandler = (req) => fact<ToolCapabilityFact>({
      cursor: { epoch: 1, seq },
      dimension: req.dimension,
      serverTick: store.serverTick || 100,
      inventory: [...(store.inventory?.value ?? [])],
      targets: req.targets.map((t) => ({
        pos: t.pos,
        spec: t.expected,
        requiresCorrectToolForDrops: true,
        tools: [
          { invSlot: 38, item: 'minecraft:iron_chestplate', baseDestroySpeed: 99, correctForDrops: true },
          { invSlot: 40, item: 'minecraft:diamond_pickaxe', baseDestroySpeed: 8, correctForDrops: true },
        ],
      })),
      caveat: 'base_destroy_speed_only',
    });
    const body = new FakeBodyPort();
    const clickModes: Array<{ menuSlot: number; mode: string }> = [];
    let selectedSlot = -1;
    body.window.click = async (menuSlot, mode) => {
      clickModes.push({ menuSlot, mode });
      const win = store.window!.value!;
      if (mode !== 'left') throw new Error(`unexpected mode ${mode} on menuSlot ${menuSlot}`);
      const slotMap = new Map<number, number>([[36, 0], [37, 1], [45, 40], [9, 9]]);
      const invSlot = slotMap.get(menuSlot);
      if (invSlot === undefined) return { accepted: false, code: 'invalid_window' };
      const nextInv = [...(store.inventory?.value ?? [])];
      const existingIdx = nextInv.findIndex((s) => s.invSlot === invSlot);
      const existing = existingIdx >= 0 ? nextInv[existingIdx]! : null;
      let nextCarried = win.carried;
      if (!nextCarried && existing) {
        nextCarried = { item: existing.item, count: existing.count };
        nextInv.splice(existingIdx, 1);
      } else if (nextCarried) {
        if (existingIdx >= 0) nextInv.splice(existingIdx, 1);
        nextInv.push({ invSlot, item: nextCarried.item, count: nextCarried.count });
        nextCarried = existing ? { item: existing.item, count: existing.count } : null;
      }
      port.frames.push({
        kind: 'inventory_changed',
        seq: ++seq,
        tick: store.serverTick + 1,
        slotDiffs: [{
          invSlot,
          before: existing ? { item: existing.item, count: existing.count } : null,
          after: win.carried ? { item: win.carried.item, count: win.carried.count } : null,
        }],
      });
      const nextSlots = (win.slots ?? []).map((s) => {
        if (s.invIndex === undefined) return { ...s };
        const st = nextInv.find((x) => x.invSlot === s.invIndex);
        return { ...s, stack: st ? { item: st.item, count: st.count } : null };
      });
      port.frames.push({ kind: 'window_changed', seq: ++seq, tick: store.serverTick + 1, window: { ...win, carried: nextCarried, slots: nextSlots } });
      return { accepted: true, code: 'ok' };
    };
    await sleep(20);
    body.hand.select = async (slot) => {
      selectedSlot = slot;
      const st = (store.inventory?.value ?? []).find((s) => s.invSlot === slot);
      port.frames.push({
        kind: 'self_tick',
        tick: store.serverTick + 1,
        dimension: 'minecraft:overworld',
        self: selfState({ mainHand: st ? { item: st.item, count: st.count } : null }),
      });
      return { accepted: true, code: 'ok' };
    };
    body.hand.mine = async (pos) => {
      blockState.set(pos.join(','), { pos, spec: { id: 'minecraft:air' }, solid: false });
      port.frames.push({
        kind: 'block_changed',
        seq: ++seq,
        tick: store.serverTick + 2,
        dimension: 'minecraft:overworld',
        pos,
        before: { id: 'minecraft:obsidian' },
        after: { id: 'minecraft:air' },
        actor: 'Agent',
      });
      return { accepted: true, code: 'ok' };
    };

    const runtime = new KernelRuntime({ store, body, selfName: 'Agent' });
    const stdlib = new StdlibActions(runtime.l1, store, runtime.lease, 'Agent', runtime.l1.defaults);
    await runtime.start();
    try {
      // Equip bestFor without specifying `item`; ignores armor slot 38, swaps offhand 40 via left clicks (never swap_hotbar).
      const eq = await stdlib.invoke('act.inv.equip', { bestFor: { kind: 'cell', pos: [1, 64, 0] } });
      expect(eq.effectStatus, `${eq.reason}: ${eq.reasonDetail}`).toBe('pass');
      expect(selectedSlot).toBe(0);
      expect(clickModes.some((c) => c.mode === 'swap_hotbar')).toBe(false);
      expect(clickModes[0]).toEqual({ menuSlot: 45, mode: 'left' });

      // Reset pickaxe back to offhand 40 and verify act.block.mine equips 40 safely without swap_hotbar.
      port.raycastResult = fact({
        block: { pos: [1, 64, 0], face: 'west', spec: { id: 'minecraft:obsidian' } },
        clearToTarget: true,
      });
      port.frames.push({
        kind: 'inventory_changed',
        seq: ++seq,
        tick: 110,
        slotDiffs: [
          { invSlot: 0, before: { item: 'minecraft:diamond_pickaxe', count: 1 }, after: { item: 'minecraft:cobblestone', count: 16 } },
          { invSlot: 1, before: { item: 'minecraft:cobblestone', count: 16 }, after: null },
          { invSlot: 40, before: null, after: { item: 'minecraft:diamond_pickaxe', count: 1 } },
        ],
      });
      port.frames.push({
        kind: 'window_changed',
        seq: ++seq,
        tick: 110,
        window: { windowId: 0, type: 'minecraft:inventory', carried: null, slots: playerSlots.map((s) => ({ ...s })) },
      });
      port.frames.push({ kind: 'self_tick', tick: 110, dimension: 'minecraft:overworld', self: selfState({ mainHand: { item: 'minecraft:cobblestone', count: 16 } }) });
      await sleep(25);
      clickModes.length = 0;
      const mined = await stdlib.invoke('act.block.mine', { target: { kind: 'cell', pos: [1, 64, 0] } });
      expect(mined.effectStatus, JSON.stringify({ reason: mined.reason, detail: mined.reasonDetail, failedPhase: mined.failedPhase, trace: mined.trace, blockAt: store.blockAt([1, 64, 0]), inv: store.inventory?.value })).toBe('pass');
      expect(clickModes.some((c) => c.mode === 'swap_hotbar')).toBe(false);
    } finally {
      await runtime.stop();
      port.frames.end();
      bus.stop();
      store.stop();
    }
  });

  it('keeps Flow maxTicks above 6000 without truncating L1 session defaults, and exposes ActionBudget schema on L1/L2 MCP tools', async () => {
    const { port, bus, store } = await makeLiveStore([], [
      { pos: [2, 64, 0], spec: { id: 'minecraft:stone' }, solid: true },
    ]);
    const body = new FakeBodyPort();
    let markWalkEntered!: () => void;
    const walkEntered = new Promise<void>((resolve) => { markWalkEntered = resolve; });
    body.motion.walk = async (_pos, opts) => {
      markWalkEntered();
      if (opts.signal) {
        return await new Promise((resolve) => {
          opts.signal!.addEventListener('abort', () => resolve({ accepted: false, code: 'cancelled', detail: 'aborted' }), { once: true });
        });
      }
      return { accepted: true, code: 'ok' };
    };
    const runtime = new KernelRuntime({ store, body, selfName: 'Agent', l1: { actionBudget: { stallTicks: 20, maxTicks: 150 } } });
    const invoker = new KernelActionInvoker(runtime.l1, store);
    const flow = new FlowEvaluator({ store, actions: invoker, lease: runtime.lease, hud: runtime.l1.hud(), budget: { maxTicks: 12000 } });
    await runtime.start();
    try {
      // Unbudgeted L1 walk inside a 12000-tick Flow must keep session default maxTicks (150), NOT expand to 12000 or fail Flow validation at 6000.
      const run = flow.run({
        name: 'lib.agent.long_flow',
        budget: { maxSteps: 100, maxTicks: 12000, maxWallMs: 300000 },
        steps: [
          {
            op: 'call',
            action: 'body.motion.walk',
            args: { target: { object: { kind: 'cell', pos: { array: [2, 64, 0] } } } },
            onFail: 'abort',
          },
        ],
      });
      await walkEntered;
      for (let t = 101; t <= 260; t += 1) {
        port.frames.push({
          kind: 'self_tick',
          tick: t,
          dimension: 'minecraft:overworld',
          self: selfState({ pos: [0.5 + (t - 100) * 0.5, 64, 0.5], feetCell: [0, 64, 0] }),
        });
      }
      const res = await run;
      expect(res.controlStatus).toBe('interrupted');
      expect(res.reason).toBe('budget_exceeded');

      // Runtime 15-tool MCP surface + single-source OP_CATALOG contracts.
      const rt = new ResidentRuntime(port, body, {
        username: 'Agent', autoJoin: false,
        actionsPath: '.mc-agent/phase4b-test/actions.json', skillsPath: '.mc-agent/phase4b-test/skills.json',
      });
      try {
        const tools = new Map(rt.registry.list().map((t) => [t.name, t]));
        expect(tools.size).toBe(15);
        expect((tools.get('flow__run')!.inputSchema as any).properties.budget).toBeDefined();
        const flowRunProps = OP_BY_NAME.get('flow.run')!.schema.properties.budget!.schema;
        expect(flowRunProps.kind).toBe('object');
        if (flowRunProps.kind === 'object') {
          expect(Object.keys(flowRunProps.properties).sort()).toEqual(['maxSteps', 'maxTicks', 'maxWallMs']);
        }

        for (const name of ['body.motion.walk', 'body.hand.mine', 'body.hand.hold', 'act.block.mine', 'act.inv.collect', 'act.inv.distribute']) {
          const op = OP_BY_NAME.get(name)!;
          expect(Object.keys(op.schema.properties.budget!.schema.properties!).sort()).toEqual(['maxTicks', 'stallTicks']);
        }
        const equipOp = OP_BY_NAME.get('act.inv.equip')!;
        expect(Object.values(equipOp.schema.properties).some((f) => f.required)).toBe(false);
        expect(OP_BY_NAME.get('act.block.mine')!.summary).not.toContain('collect its drop');
      } finally {
        await rt.stop();
      }
    } finally {
      await runtime.stop();
      port.frames.end();
      bus.stop();
      store.stop();
    }
  });

  it('fixes toolCapability multi-batch inventory guard, cross-recipe preferIngredients, TerrainPlanner clearance, farm pickup race, and fuel-only smelt_load', async () => {
    // 1. toolCapability aborts with Unknown if inventory mutates mid-batch before later batch commits.
    const inv: InvItemStack[] = [{ invSlot: 0, item: 'minecraft:iron_pickaxe', count: 1 }];
    const { port, bus, store } = await makeLiveStore(inv, [
      { pos: [1, 64, 0], spec: { id: 'minecraft:stone' }, solid: true },
      ...Array.from({ length: 65 }, (_, i) => ({ pos: [10 + i, 64, 0] as Vec3, spec: { id: 'minecraft:stone' }, solid: true })),
    ]);
    let batch = 0;
    port.toolEvalHandler = (req) => {
      batch += 1;
      if (batch === 1) {
        return fact<ToolCapabilityFact>({
          cursor: { epoch: 1, seq: 1 },
          dimension: req.dimension,
          serverTick: 100,
          inventory: [...inv],
          targets: req.targets.map((t) => ({ pos: t.pos, spec: t.expected, requiresCorrectToolForDrops: false, tools: [] })),
          caveat: 'base_destroy_speed_only',
        });
      }
      const nextInv = [{ invSlot: 0, item: 'minecraft:diamond_pickaxe', count: 1 }];
      port.frames.push({
        kind: 'inventory_changed',
        seq: 2,
        tick: 101,
        slotDiffs: [{ invSlot: 0, before: { item: 'minecraft:iron_pickaxe', count: 1 }, after: { item: 'minecraft:diamond_pickaxe', count: 1 } }],
      });
      return fact<ToolCapabilityFact>({
        cursor: { epoch: 1, seq: 2 },
        dimension: req.dimension,
        serverTick: 101,
        inventory: nextInv,
        targets: req.targets.map((t) => ({ pos: t.pos, spec: t.expected, requiresCorrectToolForDrops: false, tools: [] })),
        caveat: 'base_destroy_speed_only',
      });
    };
    const multiTargets: Vec3[] = Array.from({ length: 65 }, (_, i) => [10 + i, 64, 0]);
    const capMulti = await store.toolCapability(multiTargets);
    expect(isUnknown(capMulti)).toBe(true);

    // 2. planRecipe breaks equal-cost ties across distinct recipes using preferIngredients.
    const stickPlans: RecipesResponse = {
      fuelTicks: {},
      recipes: [
        {
          id: 'oak_sticks',
          kind: 'crafting_shaped',
          requiresTable: false,
          ingredients: [{ items: ['minecraft:oak_planks'], count: 2 }],
          result: { item: 'minecraft:stick', count: 4 },
        },
        {
          id: 'birch_sticks',
          kind: 'crafting_shaped',
          requiresTable: false,
          ingredients: [{ items: ['minecraft:birch_planks'], count: 2 }],
          result: { item: 'minecraft:stick', count: 4 },
        },
      ],
    };
    const preferredRecipe = planRecipe(
      stickPlans,
      [{ item: 'minecraft:oak_planks', count: 4 }, { item: 'minecraft:birch_planks', count: 4 }],
      'minecraft:stick',
      4,
      { preferIngredients: ['minecraft:birch_planks'] },
    );
    expect(preferredRecipe?.recipeId).toBe('birch_sticks');

    // 3. TerrainPlanner blocks dy=+1 when from.y+2 is solid and dy=-1 when to.y+2 is solid.
    const walkedTo: Vec3[] = [];
    const body = new FakeBodyPort();
    body.motion.walk = async (pos) => {
      walkedTo.push(pos);
      return { accepted: false, code: 'no_path', detail: 'no_path' };
    };
    const clearSetup = async () => {
      port.frames.push({
        kind: 'inventory_changed',
        seq: 3,
        tick: 102,
        slotDiffs: [
          { invSlot: 0, before: { item: 'minecraft:iron_pickaxe', count: 1 }, after: { item: 'minecraft:wheat_seeds', count: 4 } },
          { invSlot: 1, before: null, after: { item: 'minecraft:coal', count: 2 } },
        ],
      });
      await sleep(20);
    };
    await clearSetup();
    const { port: p2, bus: b2, store: s2, blockState: bs2 } = await makeLiveStore(
      [{ invSlot: 0, item: 'minecraft:cobblestone', count: 4 }],
      [
        { pos: [0, 63, 0], spec: { id: 'minecraft:stone' }, solid: true },
        { pos: [0, 64, 0], spec: { id: 'minecraft:air' }, solid: false },
        { pos: [0, 65, 0], spec: { id: 'minecraft:air' }, solid: false },
        { pos: [0, 66, 0], spec: { id: 'minecraft:stone' }, solid: true }, // blocks dy=+1 headroom!
        { pos: [1, 64, 0], spec: { id: 'minecraft:stone' }, solid: true },
        { pos: [1, 65, 0], spec: { id: 'minecraft:air' }, solid: false },
        { pos: [1, 66, 0], spec: { id: 'minecraft:air' }, solid: false },
        { pos: [0, 63, 1], spec: { id: 'minecraft:air' }, solid: false }, // dy=-1 landing cell is open air!
        { pos: [0, 64, 1], spec: { id: 'minecraft:air' }, solid: false },
        { pos: [0, 65, 1], spec: { id: 'minecraft:stone' }, solid: true }, // blocks dy=-1 head clearance (dropY = from.y + 1)!
        { pos: [0, 62, 1], spec: { id: 'minecraft:stone' }, solid: true },
      ],
    );
    const rt2 = new KernelRuntime({ store: s2, body, selfName: 'Agent' });
    const std2 = new StdlibActions(rt2.l1, s2, rt2.lease, 'Agent', rt2.l1.defaults);
    await rt2.start();
    try {
      const blockedStepUp = await std2.invoke('act.nav.goto', {
        target: { kind: 'cell', pos: [1, 65, 0] },
        range: 0,
        allowMine: true,
        allowBridge: false,
      });
      expect(blockedStepUp.reason).toBe('no_path');
      expect((blockedStepUp.evidence?.find((e) => e.claim === 'terrain_blocker')?.value as { pos?: Vec3 })?.pos).toEqual([0, 66, 0]);

      // Enclose N/E/W so TerrainPlanner cannot bridge around [0, 65, 1], then run blockedDrop with allowBridge: true.
      let blockSeq = 4;
      for (const wp of [[-1, 64, 0], [-1, 65, 0], [0, 64, -1], [0, 65, -1], [1, 65, 0]] as Vec3[]) {
        bs2.set(wp.join(','), { pos: wp, spec: { id: 'minecraft:stone' }, solid: true });
        p2.frames.push({
          kind: 'block_changed',
          seq: ++blockSeq,
          tick: 103,
          dimension: 'minecraft:overworld',
          pos: wp,
          before: { id: 'minecraft:air' },
          after: { id: 'minecraft:stone' },
          actor: 'Agent',
        });
      }
      await sleep(25);
      const blockedDrop = await std2.invoke('act.nav.goto', {
        target: { kind: 'cell', pos: [0, 63, 1] },
        range: 0,
        allowMine: false,
        allowBridge: true,
      });
      expect(blockedDrop.reason).toBe('no_path');

      // Flipping only [0, 65, 1] from stone -> air unblocks the dy=-1 drop to [0, 63, 1].
      walkedTo.length = 0;
      // First walk call in act.nav.goto is pure_walk; fail it so TerrainPlanner plans the dy=-1 step to [0,63,1].
      let walkCount = 0;
      body.motion.walk = async (pos) => {
        walkCount += 1;
        if (walkCount === 1) return { accepted: false, code: 'no_path', detail: 'pure walk blocked' };
        walkedTo.push(pos);
        return { accepted: true, code: 'ok' };
      };
      bs2.set('0,65,1', { pos: [0, 65, 1], spec: { id: 'minecraft:air' }, solid: false });
      p2.frames.push({
        kind: 'block_changed',
        seq: ++blockSeq,
        tick: 105,
        dimension: 'minecraft:overworld',
        pos: [0, 65, 1],
        before: { id: 'minecraft:stone' },
        after: { id: 'minecraft:air' },
        actor: 'Agent',
      });
      await sleep(25);
      const unblockedDrop = await std2.invoke('act.nav.goto', {
        target: { kind: 'cell', pos: [0, 63, 1] },
        range: 0,
        allowMine: false,
        allowBridge: true,
      });
      expect(unblockedDrop.effectStatus).toBe('pass');
      expect(walkedTo).toContainEqual([0, 63, 1]);
    } finally {
      await rt2.stop();
      p2.frames.end();
      b2.stop();
      s2.stop();
    }

    // 4. act.farm.plant survival passes when simultaneous ground seed pickup offsets -1 delta.
    // 5. act.work.smelt_load fuel-only on empty furnace passes cleanly with watchRegistered: false.
    const { port: p3, bus: b3, store: s3 } = await makeLiveStore(
      [{ invSlot: 0, item: 'minecraft:wheat_seeds', count: 5 }, { invSlot: 1, item: 'minecraft:coal', count: 4 }],
      [
        { pos: [1, 64, 0], spec: { id: 'minecraft:farmland' }, solid: true },
        { pos: [1, 65, 0], spec: { id: 'minecraft:air' }, solid: false },
        { pos: [2, 64, 0], spec: { id: 'minecraft:furnace' }, solid: true },
      ],
    );
    let seq3 = 1;
    p3.frames.push({
      kind: 'entity_delta',
      seq: ++seq3,
      tick: 100,
      dimension: 'minecraft:overworld',
      spawned: [{ id: 99, type: 'minecraft:item', pos: [0.5, 64, 0.5], itemDrop: { item: 'minecraft:wheat_seeds', count: 1 } }],
      updated: [],
      removed: [],
    });
    await sleep(20);
    const body3 = new FakeBodyPort();
    body3.hand.select = async (slot) => {
      const st = (s3.inventory?.value ?? []).find((s) => s.invSlot === slot);
      p3.frames.push({
        kind: 'self_tick',
        tick: s3.serverTick + 1,
        dimension: 'minecraft:overworld',
        self: selfState({ mainHand: st ? { item: st.item, count: st.count } : null }),
      });
      return { accepted: true, code: 'ok' };
    };
    body3.hand.useBlock = async (pos) => {
      if (pos[0] === 1) {
        p3.frames.push({
          kind: 'block_changed',
          seq: ++seq3,
          tick: 101,
          dimension: 'minecraft:overworld',
          pos: [1, 65, 0],
          before: { id: 'minecraft:air' },
          after: { id: 'minecraft:wheat' },
          actor: 'Agent',
        });
        // Seed drop vanishes simultaneously -> net count remains 5 while entity 99 disappears.
        p3.frames.push({
          kind: 'entity_delta',
          seq: ++seq3,
          tick: 101,
          dimension: 'minecraft:overworld',
          spawned: [],
          updated: [],
          removed: [99],
        });
      } else {
        p3.frames.push({
          kind: 'window_changed',
          seq: ++seq3,
          tick: 102,
          window: {
            windowId: 8,
            type: 'minecraft:furnace',
            carried: null,
            slots: [
              { menuSlot: 0, section: 'input', stack: null },
              { menuSlot: 1, section: 'fuel', stack: null },
              { menuSlot: 2, section: 'output', stack: null },
              { menuSlot: 3, section: 'hotbar', invIndex: 1, stack: { item: 'minecraft:coal', count: 4 } },
            ],
          },
        });
      }
      return { accepted: true, code: 'ok' };
    };
    body3.window.click = async (menuSlot, mode) => {
      const w = s3.window!.value!;
      const slots = w.slots.map((s) => ({ ...s }));
      let carried = w.carried;
      const slot = slots.find((s) => s.menuSlot === menuSlot);
      if (mode === 'left' && slot) {
        if (!carried && slot.stack) { carried = { ...slot.stack }; slot.stack = null; }
        else if (carried) { slot.stack = { ...carried }; carried = null; }
      } else if (mode === 'right' && slot && carried) {
        slot.stack = slot.stack ? { ...slot.stack, count: slot.stack.count + 1 } : { item: carried.item, count: 1 };
        carried = carried.count > 1 ? { ...carried, count: carried.count - 1 } : null;
      }
      p3.frames.push({ kind: 'window_changed', seq: ++seq3, tick: 103, window: { ...w, carried, slots } });
      return { accepted: true, code: 'ok' };
    };
    body3.window.close = async () => {
      p3.frames.push({ kind: 'window_changed', seq: ++seq3, tick: 104, window: { windowId: 0, type: 'minecraft:inventory', carried: null, slots: [] } });
      return { accepted: true, code: 'ok' };
    };
    const rt3 = new KernelRuntime({ store: s3, body: body3, selfName: 'Agent' });
    const std3 = new StdlibActions(rt3.l1, s3, rt3.lease, 'Agent', rt3.l1.defaults);
    await rt3.start();
    try {
      const planted = await std3.invoke('act.farm.plant', {
        target: { kind: 'cell', pos: [1, 64, 0] },
        seed: 'minecraft:wheat_seeds',
      });
      expect(planted.effectStatus, `${planted.reason}: ${planted.reasonDetail}`).toBe('pass');

      const fuelOnly = await std3.invoke('act.work.smelt_load', {
        target: { kind: 'cell', pos: [2, 64, 0] },
        fuel: { item: 'minecraft:coal', count: 1 },
      });
      expect(fuelOnly.effectStatus).toBe('pass');
      expect(fuelOnly.data).toMatchObject({ watchRegistered: false, loadedInput: 0 });
    } finally {
      await rt3.stop();
      p3.frames.end();
      b3.stop();
      s3.stop();
      port.frames.end();
      bus.stop();
      store.stop();
    }
  });

  it('guards cursor rollback on full-inv armor equip, accepts invSlot-only equip, propagates explicit L2 maxTicks, and catches exhausted nested Flow budget', async () => {
    const fullInv: InvItemStack[] = Array.from({ length: 36 }, (_, i) => ({
      invSlot: i,
      item: i === 2 ? 'minecraft:iron_pickaxe' : 'minecraft:stone',
      count: 1,
    }));
    fullInv.push({ invSlot: 38, item: 'minecraft:iron_chestplate', count: 1 });
    fullInv.push({ invSlot: 40, item: 'minecraft:shield', count: 1 });

    const { port, bus, store } = await makeLiveStore(fullInv, [{ pos: [2, 64, 0], spec: { id: 'minecraft:stone' }, solid: true }]);
    let seq = 1;
    const armorSlots = new Set([5, 6, 7, 8]);
    const invSlotToMenu = new Map<number, number>([[38, 6], [40, 45]]);
    for (let i = 0; i < 9; i += 1) invSlotToMenu.set(i, 36 + i);
    for (let i = 9; i < 36; i += 1) invSlotToMenu.set(i, i);
    const menuToInv = new Map<number, number>([...invSlotToMenu.entries()].map(([k, v]) => [v, k]));

    const makeWindowSlots = () => [...invSlotToMenu.entries()].map(([invIndex, menuSlot]) => {
      const st = (store.inventory?.value ?? []).find((x) => x.invSlot === invIndex);
      return {
        menuSlot,
        section: invIndex === 40 ? 'offhand' as const : invIndex >= 36 ? 'armor' as const : invIndex < 9 ? 'hotbar' as const : 'main' as const,
        invIndex,
        stack: st ? { item: st.item, count: st.count } : null,
      };
    });
    port.frames.push({
      kind: 'window_changed',
      seq: ++seq,
      tick: 100,
      window: { windowId: 0, type: 'minecraft:inventory', carried: null, slots: makeWindowSlots() },
    });
    const body = new FakeBodyPort();
    body.window.click = async (menuSlot, mode) => {
      if (mode !== 'left') return { accepted: false, code: 'rejected' };
      const invSlot = menuToInv.get(menuSlot);
      const win = store.window!.value!;
      if (invSlot === undefined) return { accepted: false, code: 'invalid_window' };
      const existing = (store.inventory?.value ?? []).find((s) => s.invSlot === invSlot) ?? null;
      // Non-armor item cannot be placed back into armor slot (36..39).
      if (armorSlots.has(menuSlot) && win.carried && !win.carried.item.includes('chestplate')) {
        return { accepted: false, code: 'rejected', detail: 'non-armor cannot go into armor slot' };
      }
      const nextCarried = existing ? { item: existing.item, count: existing.count } : null;
      const afterStack = win.carried ? { item: win.carried.item, count: win.carried.count } : null;
      port.frames.push({
        kind: 'inventory_changed',
        seq: ++seq,
        tick: store.serverTick + 1,
        slotDiffs: [{ invSlot, before: existing ? { item: existing.item, count: existing.count } : null, after: afterStack }],
      });
      await sleep(10);
      port.frames.push({
        kind: 'window_changed',
        seq: ++seq,
        tick: store.serverTick + 1,
        window: { ...win, carried: nextCarried, slots: makeWindowSlots() },
      });
      return { accepted: true, code: 'ok' };
    };
    body.hand.select = async (slot) => {
      const st = (store.inventory?.value ?? []).find((s) => s.invSlot === slot);
      port.frames.push({
        kind: 'self_tick',
        tick: store.serverTick + 1,
        dimension: 'minecraft:overworld',
        self: selfState({
          mainHand: st ? { item: st.item, count: st.count } : null,
          offHand: (store.inventory?.value ?? []).find((s) => s.invSlot === 40) ?? null,
        }),
      });
      return { accepted: true, code: 'ok' };
    };
    let walkTicksDone = false;
    body.motion.walk = async (_pos, opts) => {
      if (walkTicksDone) return { accepted: true, code: 'ok' };
      return await new Promise((resolve) => {
        opts.signal?.addEventListener('abort', () => resolve({ accepted: false, code: 'cancelled' }), { once: true });
        setTimeout(() => resolve({ accepted: true, code: 'ok' }), 120);
      });
    };

    await sleep(25);
    const runtime = new KernelRuntime({ store, body, selfName: 'Agent', l1: { actionBudget: { stallTicks: 50, maxTicks: 100 } } });
    const stdlib = new StdlibActions(runtime.l1, store, runtime.lease, 'Agent', runtime.l1.defaults);
    const invoker = new KernelActionInvoker(runtime.l1, store);
    const flow = new FlowEvaluator({ store, actions: invoker, lease: runtime.lease, hud: runtime.l1.hud() });
    await runtime.start();
    try {
      // 1. invSlot-only equip without `item` or `bestFor`.
      const bySlot = await stdlib.invoke('act.inv.equip', { invSlot: 2 });
      expect(bySlot.effectStatus).toBe('pass');

      // 2. Full inventory (0..35 all full): armor 38 -> hand rolls back cleanly with empty cursor.
      const fullFail = await stdlib.invoke('act.inv.equip', { invSlot: 38, dest: 'hand' });
      expect(fullFail.reason).toBe('precondition_failed');
      expect(store.window?.value?.carried).toBeNull();

      // 3. Open slot 9 in 0..35, equip chestplate 38 -> offhand while offhand holds shield: shield parks cleanly in 9.
      port.frames.push({
        kind: 'inventory_changed',
        seq: ++seq,
        tick: store.serverTick + 1,
        slotDiffs: [{ invSlot: 9, before: { item: 'minecraft:stone', count: 1 }, after: null }],
      });
      await sleep(25);
      port.frames.push({
        kind: 'window_changed',
        seq: ++seq,
        tick: store.serverTick + 1,
        window: { windowId: 0, type: 'minecraft:inventory', carried: null, slots: makeWindowSlots() },
      });
      await sleep(25);
      const originalClick = body.window.click;
      body.window.click = async (menuSlot, mode, hotbar) => {
        const res = await originalClick(menuSlot, mode, hotbar);
        const off = (store.inventory?.value ?? []).find((s) => s.invSlot === 40);
        port.frames.push({
          kind: 'self_tick',
          tick: store.serverTick + 1,
          dimension: 'minecraft:overworld',
          self: selfState({
            mainHand: { item: 'minecraft:iron_pickaxe', count: 1 },
            offHand: off ? { item: off.item, count: off.count } : null,
          }),
        });
        return res;
      };
      const armorOffhand = await stdlib.invoke('act.inv.equip', { invSlot: 38, dest: 'offhand' });
      expect(armorOffhand.effectStatus).toBe('pass');
      expect(store.window?.value?.carried).toBeNull();
      expect(store.inventory?.value?.some((s) => s.item === 'minecraft:shield' && s.invSlot < 36)).toBe(true);

      // 4. Explicit L2 maxTicks (300) larger than session default (100) applies to unbudgeted inner walk.
      let enteredWalk!: () => void;
      const walkEntered = new Promise<void>((r) => { enteredWalk = r; });
      body.motion.walk = async (_pos, opts) => {
        enteredWalk();
        return await new Promise((resolve) => {
          opts.signal?.addEventListener('abort', () => resolve({ accepted: false, code: 'cancelled' }), { once: true });
        });
      };
      const baseTick = store.serverTick;
      const longL2 = stdlib.invoke('act.nav.goto', {
        target: { kind: 'cell', pos: [2, 64, 0] },
        budget: { maxTicks: 300, stallTicks: 250 },
      });
      await walkEntered;
      for (let t = 1; t <= 160; t += 1) {
        port.frames.push({
          kind: 'self_tick',
          tick: baseTick + t,
          dimension: 'minecraft:overworld',
          self: selfState({ pos: [0.5 + t * 0.5, 64, 0.5], feetCell: [0, 64, 0] }),
        });
      }
      // After 160 ticks (> session default 100, < explicit 300), walk is still alive; only after >300 does it stop.
      const stateAt160 = await Promise.race([
        longL2.then(() => 'done'),
        sleep(30).then(() => 'pending'),
      ]);
      expect(stateAt160).toBe('pending');
      for (let t = 161; t <= 310; t += 1) {
        port.frames.push({
          kind: 'self_tick',
          tick: baseTick + t,
          dimension: 'minecraft:overworld',
          self: selfState({ pos: [0.5 + t * 0.5, 64, 0.5], feetCell: [0, 64, 0] }),
        });
      }
      const l2Res = await longL2;
      expect(l2Res.controlStatus).toBe('interrupted');
      expect(l2Res.reason).toBe('budget_exceeded');
      expect(l2Res.reasonDetail).toContain('> 300');
      expect(store.serverTick - baseTick).toBeGreaterThan(250);

      // 5. Exhausted withParentBudget inside nested FlowEvaluator.run wraps ActionBudgetExceededError cleanly and clears stale trace.
      const priorOk = await flow.run({
        name: 'lib.agent.prior_ok',
        steps: [{ op: 'call', action: 'obs.look', args: {} }],
      });
      expect(priorOk.trace?.length).toBe(1);
      const exhausted = await runtime.l1.withParentBudget({ maxTicks: 5 }, async () => {
        port.frames.push({
          kind: 'self_tick',
          tick: store.serverTick + 10,
          dimension: 'minecraft:overworld',
          self: selfState({ pos: [0.5, 64, 0.5], feetCell: [0, 64, 0] }),
        });
        await sleep(25);
        return flow.run({
          name: 'lib.agent.nested_exhausted',
          budget: { maxTicks: 50 },
          steps: [{ op: 'call', action: 'obs.look', args: {} }],
        });
      });
      expect(exhausted.controlStatus).toBe('interrupted');
      expect(exhausted.reason).toBe('budget_exceeded');
      expect(exhausted.trace).toEqual([]);
      expect(exhausted.failedPhase).toBeUndefined();
    } finally {
      await runtime.stop();
      port.frames.end();
      bus.stop();
      store.stop();
    }
  });
});
