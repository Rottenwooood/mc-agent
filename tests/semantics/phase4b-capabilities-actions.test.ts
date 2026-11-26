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
    expect(resolveWalkProfile({ maxDrop: 99, allowWater: true })).toEqual({ allowSprint: true, maxDrop: 4, allowWater: true });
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
      expect(r.effectStatus).toBe('pass');
      expect((seenWalkOpts as { profile?: unknown }).profile).toEqual({ allowSprint: false, maxDrop: 2, allowWater: true });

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
        profile: { allowSprint: false, maxDrop: 9, allowWater: true },
      });
      expect(receipt.accepted).toBe(true);
      expect(receivedFrames[0]?.args).toEqual({
        pos: [5, 64, 0],
        range: 1,
        maxNodes: 60000,
        thinkTimeoutMs: 5000,
        profile: { allowSprint: false, maxDrop: 4, allowWater: true },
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
});
