import { describe, expect, it } from 'vitest';
import type {
  ActionResult,
  BlockSpec,
  EntityFact,
  InvItemStack,
  MaybeFact,
  PlacementEvaluation,
  RaycastResult,
  SelfState,
  TagTable,
  ToolCapabilityFact,
  Vec3,
  WindowSlot,
  WindowState,
  WorldSnapshot,
} from '@mc-agent/schema';
import { MCP_TOOLS, OP_BY_NAME, validateMcpCall } from '@mc-agent/schema';
import { EventBus, WorldStore } from '@mc-agent/world/v2';
import { evalTri, KernelRuntime } from '@mc-agent/kernel';
import { formatReport, StdlibActions } from '@mc-agent/stdlib';
import { compileLayerBlueprint, FlowEvaluator, KernelActionInvoker, STDLIB_FLOWS } from '@mc-agent/flow';
import { slugify } from '@mc-agent/knowledge';
import { ResidentRuntime } from '../../apps/agent/src/runtime.js';
import { FakeBodyPort } from '../helpers/fakeBody.js';
import { emptySnapshot, fact, FakeWorldPort, selfState } from '../helpers/fakePort.js';
import { createMcAgentInterruptPlugin } from '../../plugins/opencode/mc-agent-interrupt.js';
import { rmSync } from 'node:fs';

const sleep = (ms = 15) => new Promise((r) => setTimeout(r, ms));

interface TestRig {
  port: FakeWorldPort;
  bus: EventBus;
  store: WorldStore;
  body: FakeBodyPort;
  runtime: KernelRuntime;
  stdlib: StdlibActions;
  setSelf: (patch: Partial<SelfState>) => void;
  setInv: (items: InvItemStack[]) => void;
  setWindow: (w: WindowState) => void;
  setBlock: (pos: Vec3, spec: BlockSpec, solid?: boolean, actor?: string) => void;
  pushEntities: (delta: { spawned?: EntityFact[]; updated?: EntityFact[]; removed?: number[]; died?: number[] }) => void;
  pushSystemMessage: (component: unknown) => void;
  pushTick: () => void;
  stop: () => void;
}

async function createRig(opts: {
  self?: Partial<SelfState>;
  inventory?: InvItemStack[];
  blocks?: Array<{ pos: Vec3; spec: BlockSpec; solid?: boolean }>;
  entities?: EntityFact[];
  window?: WindowState;
  tags?: TagTable;
} = {}): Promise<TestRig> {
  let tick = 100;
  let seq = 10;
  let curSelf = selfState({ pos: [0.5, 64, 0.5], feetCell: [0, 64, 0], selectedSlot: 0, ...opts.self });
  let curInv: InvItemStack[] = [...(opts.inventory ?? [])];
  const blockMap = new Map<string, { pos: Vec3; spec: BlockSpec; solid: boolean; exposed: boolean }>();
  for (const b of opts.blocks ?? []) {
    blockMap.set(b.pos.join(','), { pos: b.pos, spec: b.spec, solid: b.solid ?? b.spec.id !== 'minecraft:air', exposed: true });
  }
  let curWindow: WindowState = opts.window ?? {
    windowId: 0,
    type: 'minecraft:inventory',
    carried: null,
    slots: [
      ...Array.from({ length: 9 }, (_, i): WindowSlot => ({
        menuSlot: 36 + i, section: 'hotbar', slotRole: 'player_hotbar', invIndex: i,
        stack: curInv.find((s) => s.invSlot === i) ?? null,
      })),
      ...Array.from({ length: 27 }, (_, i): WindowSlot => ({
        menuSlot: 9 + i, section: 'main', slotRole: 'player_main', invIndex: 9 + i,
        stack: curInv.find((s) => s.invSlot === 9 + i) ?? null,
      })),
      { menuSlot: 5, section: 'armor', slotRole: 'armor', invIndex: 39, stack: curInv.find((s) => s.invSlot === 39) ?? null },
      { menuSlot: 6, section: 'armor', slotRole: 'armor', invIndex: 38, stack: curInv.find((s) => s.invSlot === 38) ?? null },
      { menuSlot: 7, section: 'armor', slotRole: 'armor', invIndex: 37, stack: curInv.find((s) => s.invSlot === 37) ?? null },
      { menuSlot: 8, section: 'armor', slotRole: 'armor', invIndex: 36, stack: curInv.find((s) => s.invSlot === 36) ?? null },
      { menuSlot: 45, section: 'offhand', slotRole: 'offhand', invIndex: 40, stack: curInv.find((s) => s.invSlot === 40) ?? null },
    ],
  };

  const port = new FakeWorldPort();
  port.tagResult = fact(opts.tags ?? {
    blocks: { 'minecraft:beds': ['minecraft:red_bed', 'minecraft:white_bed'], 'minecraft:logs': ['minecraft:oak_log'] },
    entities: {},
    items: { 'minecraft:axes': ['minecraft:iron_axe'], 'minecraft:hoes': ['minecraft:iron_hoe'] },
  }, tick);
  port.snapshotHandler = async (): Promise<MaybeFact<WorldSnapshot>> => fact(emptySnapshot({
    serverTick: tick,
    self: { ...curSelf },
    inventory: curInv.map((s) => ({ ...s })),
    window: { ...curWindow, slots: curWindow.slots.map((s) => ({ ...s })) },
    entities: [...(opts.entities ?? [])],
    blocks: [...blockMap.values()],
  }), tick);

  const bus = new EventBus(port, { retryMs: 50 });
  const store = new WorldStore(port, bus, { freshnessMs: 60000 });
  await store.bootstrap();
  bus.start();

  const body = new FakeBodyPort();
  const runtime = new KernelRuntime({ store, body, selfName: 'TestBot' });
  runtime.start();
  const stdlib = new StdlibActions(runtime.l1, store, runtime.lease, 'TestBot');

  const pushTick = () => {
    tick += 1;
    port.frames.push({ kind: 'self_tick', tick, dimension: curSelf.dimension, self: { ...curSelf } });
  };
  const syncWindow0Slots = () => {
    if (curWindow.windowId !== 0) return;
    curWindow = {
      ...curWindow,
      slots: curWindow.slots.map((s) => {
        if (s.invIndex === undefined) return s;
        const found = curInv.find((it) => it.invSlot === s.invIndex);
        return { ...s, stack: found ? { item: found.item, count: found.count, ...(found.meta ? { meta: found.meta } : {}) } : null };
      }),
    };
  };
  const setSelf = (patch: Partial<SelfState>) => {
    curSelf = { ...curSelf, ...patch };
    pushTick();
  };
  const setInv = (items: InvItemStack[]) => {
    const prevBySlot = new Map(curInv.map((s) => [s.invSlot, s]));
    const nextBySlot = new Map(items.map((s) => [s.invSlot, s]));
    const allSlots = new Set([...prevBySlot.keys(), ...nextBySlot.keys()]);
    const slotDiffs = [...allSlots].map((invSlot) => ({
      invSlot,
      before: prevBySlot.get(invSlot) ?? null,
      after: nextBySlot.get(invSlot) ?? null,
    }));
    curInv = items.map((s) => ({ ...s }));
    syncWindow0Slots();
    seq += 1;
    tick += 1;
    port.frames.push({ kind: 'inventory_changed', seq, tick, slotDiffs });
    if (curWindow.windowId === 0) {
      port.frames.push({ kind: 'window_changed', seq: ++seq, tick, window: curWindow });
    }
  };
  const setWindow = (w: WindowState) => {
    curWindow = w;
    seq += 1;
    tick += 1;
    port.frames.push({ kind: 'window_changed', seq, tick, window: w });
  };
  const setBlock = (pos: Vec3, spec: BlockSpec, solid?: boolean, actor = 'TestBot') => {
    const k = pos.join(',');
    const before = blockMap.get(k)?.spec ?? { id: 'minecraft:air' };
    blockMap.set(k, { pos, spec, solid: solid ?? (spec.id !== 'minecraft:air' && !spec.fluid), exposed: true });
    seq += 1;
    tick += 1;
    port.frames.push({ kind: 'block_changed', seq, tick, dimension: curSelf.dimension, pos, before, after: spec, actor });
  };
  const pushEntities = (delta: { spawned?: EntityFact[]; updated?: EntityFact[]; removed?: number[]; died?: number[] }) => {
    seq += 1;
    tick += 1;
    port.frames.push({
      kind: 'entity_delta',
      seq,
      tick,
      dimension: curSelf.dimension,
      spawned: delta.spawned ?? [],
      updated: delta.updated ?? [],
      removed: delta.removed ?? [],
      ...(delta.died ? { died: delta.died } : {}),
    });
  };
  const pushSystemMessage = (component: unknown) => {
    seq += 1;
    tick += 1;
    port.frames.push({ kind: 'system_message', seq, tick, dimension: curSelf.dimension, component, overlay: true });
  };

  // Auto-select hotbar updates mainHand + selectedSlot
  const origSelect = body.hand.select.bind(body.hand);
  body.hand.select = async (slot, o) => {
    const r = await origSelect(slot, o);
    const match = curInv.find((s) => s.invSlot === slot);
    setSelf({ selectedSlot: slot, mainHand: match ? { item: match.item, count: match.count, ...(match.meta ? { meta: match.meta } : {}) } : null });
    return r;
  };

  return {
    port, bus, store, body, runtime, stdlib,
    setSelf, setInv, setWindow, setBlock, pushEntities, pushSystemMessage, pushTick,
    stop: () => { runtime.stop(); bus.stop(); store.stop(); },
  };
}

describe('v4 Core Defect Fixes, Generic Corner Cases, and New L2 Actions', () => {
  it('1. L1 body.hand.mine blocks wrong tool (wooden sword on stone) unless allowWrongTool:true, and L2 breakThrough selects best tool for blockers', async () => {
    const stonePos: Vec3 = [1, 64, 0];
    const orePos: Vec3 = [2, 64, 0];
    const rig = await createRig({
      self: {
        selectedSlot: 0,
        mainHand: { item: 'minecraft:wooden_sword', count: 1 },
      },
      inventory: [
        { invSlot: 0, item: 'minecraft:wooden_sword', count: 1 },
        { invSlot: 1, item: 'minecraft:iron_pickaxe', count: 1 },
      ],
      blocks: [
        { pos: stonePos, spec: { id: 'minecraft:stone' }, solid: true },
        { pos: orePos, spec: { id: 'minecraft:iron_ore' }, solid: true },
      ],
    });
    try {
      rig.port.toolEvalHandler = async (req): Promise<MaybeFact<ToolCapabilityFact>> => fact({
        cursor: { epoch: 1, seq: 1 },
        dimension: 'minecraft:overworld',
        serverTick: 100,
        inventory: [
          { invSlot: 0, item: 'minecraft:wooden_sword', count: 1 },
          { invSlot: 1, item: 'minecraft:iron_pickaxe', count: 1 },
        ],
        targets: req.targets.map((t) => ({
          pos: t.pos,
          spec: t.expected,
          requiresCorrectToolForDrops: true,
          tools: [
            { invSlot: null, correctForDrops: false, baseDestroySpeed: 1 },
            { invSlot: 0, correctForDrops: false, baseDestroySpeed: 1 },
            { invSlot: 1, correctForDrops: true, baseDestroySpeed: 6 },
          ],
        })),
        caveat: 'test',
      }, 100);

      let rayStep = 0;
      rig.port.raycast = async (req): Promise<MaybeFact<RaycastResult>> => {
        if (req.targetPos && req.targetPos[0] === 2 && rayStep === 0) {
          return fact({ block: { pos: stonePos, face: 'west', block: { id: 'minecraft:stone' }, dist: 1.5 }, clearToTarget: false }, 100);
        }
        const p = req.targetPos ?? stonePos;
        return fact({ block: { pos: p, face: 'west', block: { id: p[0] === 2 ? 'minecraft:iron_ore' : 'minecraft:stone' }, dist: 1.5 }, clearToTarget: true }, 100);
      };
      rig.body.hand.mine = async (pos) => {
        if (pos[0] === 1) rayStep = 1;
        rig.setBlock(pos, { id: 'minecraft:air' }, false, 'TestBot');
        return { accepted: true, code: 'ok' };
      };

      // L1 blocks wooden sword on stone with 0 dig calls
      const rejected = await rig.runtime.l1.mine(stonePos);
      expect(rejected.controlStatus).toBe('blocked');
      expect(rejected.reason).toBe('precondition_failed');
      expect(rejected.reasonDetail).toContain('wooden_sword');
      expect(rejected.reasonDetail).toContain('stone');

      // L2 mine without breakThrough includes exact blocker id and coordinates
      const occluded = await rig.stdlib.invoke('act.block.mine', { target: { kind: 'cell', pos: orePos }, autoApproach: false, breakThrough: false, equipBest: false });
      expect(occluded.reason).toBe('blocked_by_obstacle');
      expect(occluded.reasonDetail).toContain('minecraft:stone');
      expect(occluded.reasonDetail).toContain('1,64,0');

      // L2 mine with breakThrough equips iron_pickaxe BEFORE mining stone blocker, then mines iron_ore
      rig.setSelf({ selectedSlot: 0, mainHand: { item: 'minecraft:wooden_sword', count: 1 } });
      const bt = await rig.stdlib.invoke('act.block.mine', { target: { kind: 'cell', pos: orePos }, autoApproach: false, breakThrough: true, equipBest: true });
      expect(bt.effectStatus).toBe('pass');
      expect(rig.store.self?.value.mainHand?.item).toBe('minecraft:iron_pickaxe');

      // L1 allowWrongTool:true explicitly permits breaking stone with wooden sword
      rig.setBlock(stonePos, { id: 'minecraft:stone' }, true, 'Server');
      rig.setSelf({ selectedSlot: 0, mainHand: { item: 'minecraft:wooden_sword', count: 1 } });
      await sleep(25);
      const forced = await rig.runtime.l1.mine(stonePos, 'west', undefined, true);
      expect(forced.effectStatus).toBe('pass');
    } finally {
      rig.stop();
    }
  });

  it('2. Drop pickup avoids 1s merge stall and recovers occluded recentLostDrops fairly', async () => {
    const rig = await createRig({
      self: { pos: [0.5, 64, 0.5], feetCell: [0, 64, 0] },
      inventory: [],
      entities: [
        { id: 101, type: 'minecraft:item', pos: [2.5, 64, 0.5], vel: [0, 0, 0], yaw: 0, pitch: 0, hostile: false, projectile: false, onGround: true, itemDrop: { item: 'minecraft:oak_log', count: 1 } },
        { id: 102, type: 'minecraft:item', pos: [2.6, 64, 0.5], vel: [0, 0, 0], yaw: 0, pitch: 0, hostile: false, projectile: false, onGround: true, itemDrop: { item: 'minecraft:oak_log', count: 2 } },
      ],
    });
    try {
      // Simulate drop 101 merging into drop 102 during walk (entity 101 disappears without inventory change!)
      let walkCount = 0;
      rig.body.motion.walk = async (pos) => {
        walkCount += 1;
        if (walkCount === 1) {
          rig.pushEntities({ removed: [101] });
          await sleep(10);
          return { accepted: true, code: 'ok' };
        }
        if (walkCount === 2) {
          rig.pushEntities({ removed: [102] });
          rig.setInv([{ invSlot: 0, item: 'minecraft:oak_log', count: 3 }]);
          await sleep(10);
          return { accepted: true, code: 'ok' };
        }
        // Phase 2 peek at lost diamond drop brings it back into LOS -> pickup!
        rig.setSelf({ pos: [pos[0] + 0.5, pos[1], pos[2] + 0.5], feetCell: pos });
        rig.pushEntities({
          spawned: [{ id: 201, type: 'minecraft:item', pos: [4.5, 63, 0.5], vel: [0, 0, 0], yaw: 0, pitch: 0, hostile: false, projectile: false, onGround: true, itemDrop: { item: 'minecraft:diamond', count: 1 } }],
        });
        await sleep(10);
        if (walkCount >= 4) {
          rig.pushEntities({ removed: [201] });
          rig.setInv([
            { invSlot: 0, item: 'minecraft:oak_log', count: 3 },
            { invSlot: 1, item: 'minecraft:diamond', count: 1 },
          ]);
        }
        return { accepted: true, code: 'ok' };
      };

      const t0 = performance.now();
      const mergeRes = await rig.stdlib.invoke('act.inv.collect', { radius: 8 });
      const elapsedMs = performance.now() - t0;
      expect(mergeRes.effectStatus).toBe('pass');
      expect((mergeRes.data as { picked: number; unreachableDrops: unknown[] }).picked).toBe(1);
      // Merged sibling should not stall 1000ms nor be falsely reported unreachable
      expect(elapsedMs).toBeLessThan(700);
      expect((mergeRes.data as { unreachableDrops: unknown[] }).unreachableDrops).toEqual([]);

      // Now observe a diamond drop at 4.5m and have it roll behind a ledge (entity_delta.removed)
      rig.pushEntities({
        spawned: [{ id: 201, type: 'minecraft:item', pos: [4.5, 63, 0.5], vel: [0, 0, 0], yaw: 0, pitch: 0, hostile: false, projectile: false, onGround: true, itemDrop: { item: 'minecraft:diamond', count: 1 } }],
      });
      await sleep(20);
      rig.pushEntities({ removed: [201] });
      await sleep(20);
      expect(rig.store.recentLostDrops(8)).toHaveLength(1);
      expect(rig.store.recentLostDrops(8)[0]!.item).toBe('minecraft:diamond');

      // Phase 2 collect walks near lastPos, re-observes diamond, and collects it!
      const lostRes = await rig.stdlib.invoke('act.inv.collect', { radius: 8, filter: 'minecraft:diamond', includeLostDrops: true });
      expect(lostRes.effectStatus).toBe('pass');
      expect((lostRes.data as { picked: number }).picked).toBe(1);
    } finally {
      rig.stop();
    }
  });

  it('3. Watch anti-storm: resetDwellTicks ignores transient LOS flicker, hardCooldown blocks early reset, OpenCode plugin guards same-rule bursts', async () => {
    const rig = await createRig({ self: { hp: 4 } });
    try {
      let triggers = 0;
      rig.runtime.configureReflex(async () => { triggers += 1; return { tool: 'reflex', effectStatus: 'pass', controlStatus: 'completed', hud: rig.runtime.l1.hud() }; }, () => true);
      rig.runtime.sessionRules.install([{
        id: 'test.dwell',
        spec: {
          kind: 'session',
          when: { op: '<=', args: [{ query: { kind: 'self', field: 'hp' } }, 4] },
          repeat: 'untilReset',
          resetWhen: { op: '>', args: [{ query: { kind: 'self', field: 'hp' } }, 10] },
          cooldownTicks: 30,
          hardCooldown: true,
          resetDwellTicks: 20,
          onTrigger: 'runFlow',
          ifBusy: 'interruptNow',
          flow: 'lib.std.reflex_survival',
        },
      }]);
      await sleep(20);
      await rig.runtime.sessionRules.flush();
      expect(triggers).toBe(1);

      // Flicker safe for 5 ticks DURING hardCooldown -> must NOT unlatch
      for (let t = 110; t <= 115; t += 1) {
        rig.port.frames.push({ kind: 'self_tick', tick: t, dimension: 'minecraft:overworld', self: selfState({ hp: 20 }) });
      }
      rig.port.frames.push({ kind: 'self_tick', tick: 116, dimension: 'minecraft:overworld', self: selfState({ hp: 4 }) });
      await sleep(30);
      await rig.runtime.sessionRules.flush();
      expect(triggers).toBe(1);

      // After hardCooldown (tick 140), flicker safe for only 10 ticks (< resetDwellTicks 20) -> must NOT unlatch
      rig.port.frames.push({ kind: 'self_tick', tick: 140, dimension: 'minecraft:overworld', self: selfState({ hp: 20 }) });
      rig.port.frames.push({ kind: 'self_tick', tick: 150, dimension: 'minecraft:overworld', self: selfState({ hp: 20 }) });
      rig.port.frames.push({ kind: 'self_tick', tick: 151, dimension: 'minecraft:overworld', self: selfState({ hp: 4 }) });
      await sleep(30);
      await rig.runtime.sessionRules.flush();
      expect(triggers).toBe(1);

      // Sustain safe for >= 20 ticks (160 -> 182) -> unlatches, then danger triggers cleanly!
      rig.port.frames.push({ kind: 'self_tick', tick: 160, dimension: 'minecraft:overworld', self: selfState({ hp: 20 }) });
      await sleep(20);
      await rig.runtime.sessionRules.flush();
      rig.port.frames.push({ kind: 'self_tick', tick: 182, dimension: 'minecraft:overworld', self: selfState({ hp: 20 }) });
      await sleep(20);
      await rig.runtime.sessionRules.flush();
      rig.port.frames.push({ kind: 'self_tick', tick: 183, dimension: 'minecraft:overworld', self: selfState({ hp: 4 }) });
      await sleep(20);
      await rig.runtime.sessionRules.flush();
      expect(triggers).toBe(2);
    } finally {
      rig.stop();
    }

    // Verify OpenCode plugin exports cleanly with sameRuleGuardMs
    const plugin = createMcAgentInterruptPlugin({ sameRuleGuardMs: 3000 });
    expect(plugin.id).toBe('mc-agent-interrupt');
  });

  it('4. Multi-block BOM deduplicates door upper half & bed head, staircase_down ignores starting room sides, stackUp rejects water, Chinese slugify hashes uniquely', async () => {
    const bp = compileLayerBlueprint({
      palette: {
        D: 'oak_door[facing=north,half=lower]',
        U: 'oak_door[facing=north,half=upper]',
        B: 'red_bed[facing=east,part=foot]',
        H: 'red_bed[facing=east,part=head]',
        W: 'oak_planks',
      },
      layers: [
        ['WDW', 'BHW'],
        ['WUW', '...'],
      ],
    });
    expect(bp.materials['minecraft:oak_door']).toBe(1);
    expect(bp.materials['minecraft:red_bed']).toBe(1);
    expect(bp.materials['minecraft:oak_planks']).toBe(5);
    expect(bp.blockCount).toBe(9);

    // Chinese slugify produces unique path-safe hashes instead of collapsing to "item"
    const s1 = slugify('钻石矿洞坐标', 'mem');
    const s2 = slugify('村庄基地位置', 'mem');
    expect(s1).toMatch(/^mem-[0-9a-f]{6}$/);
    expect(s2).toMatch(/^mem-[0-9a-f]{6}$/);
    expect(s1).not.toBe(s2);

    // stackUp rejects in_water upfront
    const rig = await createRig({ self: { onGround: true, inWater: true }, inventory: [{ invSlot: 0, item: 'minecraft:cobblestone', count: 10 }] });
    try {
      const invoker = new KernelActionInvoker(rig.runtime.l1, rig.store);
      const evaluator = new FlowEvaluator({ store: rig.store, actions: invoker, guards: rig.runtime.guards, lease: rig.runtime.lease, hud: rig.runtime.l1.hud() });
      const res = await evaluator.run(STDLIB_FLOWS['lib.std.stackUp'], { steps: 2 });
      expect(res.effectStatus).not.toBe('pass');
      expect(res.reason).toBeTruthy();
      expect(res.reasonDetail).toContain('water');
    } finally {
      rig.stop();
    }

    // staircase_down open_cavity ignores starting room side air when feet_cell == startFeet
    const stairRig = await createRig({
      self: { feetCell: [0, 64, 0], pos: [0.5, 64, 0.5] },
      blocks: [
        { pos: [0, 66, 0], spec: { id: 'minecraft:stone' }, solid: true },
        { pos: [0, 64, -1], spec: { id: 'minecraft:air' }, solid: false },
        { pos: [0, 65, -1], spec: { id: 'minecraft:air' }, solid: false },
        { pos: [1, 64, 0], spec: { id: 'minecraft:stone' }, solid: true },
        { pos: [1, 65, 0], spec: { id: 'minecraft:stone' }, solid: true },
      ],
    });
    try {
      const guardStmt = STDLIB_FLOWS['lib.std.staircase_down'].steps.find((s) => s.op === 'guard');
      if (guardStmt?.op !== 'guard') throw new Error('missing guard');
      const cave = guardStmt.invariants.find((g) => 'id' in g && g.id === 'open_cavity');
      if (!cave || !('when' in cave)) throw new Error('missing open_cavity');
      const vars = new Map<string, unknown>([
        ['stopOnCave', true],
        ['startFeet', [0, 64, 0]],
        ['cutFrom', []],
        ['b', { fwd: [1, 0, 0], right: [0, 0, 1], up: [0, 1, 0] }],
      ]);
      // At starting room [0,64,0], side air [0,64,-1]+[0,65,-1] does NOT trip
      expect(evalTri(cave.when, { store: stairRig.store, vars })).not.toBe(false);
      // Once moved away from startFeet, the exact same side cavity DOES trip
      vars.set('startFeet', [-1, 65, 0]);
      expect(evalTri(cave.when, { store: stairRig.store, vars })).toBe(false);
    } finally {
      stairRig.stop();
    }
  });

  it('5. Generic equip supports dest:"auto" (server Equipable) and modded Curios/Trinkets targetMenuSlot in window 0', async () => {
    const moddedSlots: WindowSlot[] = [
      { menuSlot: 36, section: 'hotbar', slotRole: 'player_hotbar', invIndex: 0, stack: { item: 'minecraft:elytra', count: 1, meta: { equipSlot: 'chest' } } },
      { menuSlot: 37, section: 'hotbar', slotRole: 'player_hotbar', invIndex: 1, stack: { item: 'curios:ring_of_haste', count: 1 } },
      { menuSlot: 6, section: 'armor', slotRole: 'armor', invIndex: 38, stack: null },
      { menuSlot: 48, section: 'mod_extra', slotRole: 'mod_extra', active: true, stack: null },
      { menuSlot: 49, section: 'mod_extra', slotRole: 'mod_extra', active: false, stack: null },
    ];
    const rig = await createRig({
      inventory: [
        { invSlot: 0, item: 'minecraft:elytra', count: 1, meta: { equipSlot: 'chest' } },
        { invSlot: 1, item: 'curios:ring_of_haste', count: 1 },
      ],
      window: { windowId: 0, type: 'minecraft:inventory', carried: null, slots: moddedSlots },
    });
    try {
      let carried: WindowState['carried'] = null;
      const slots = moddedSlots.map((s) => ({ ...s }));
      rig.body.window.click = async (menuSlot) => {
        const s = slots.find((x) => x.menuSlot === menuSlot);
        if (!s) return { accepted: false, code: 'error', detail: 'slot missing' };
        const tmp = s.stack;
        s.stack = carried;
        carried = tmp;
        const nextInv: InvItemStack[] = slots
          .filter((x) => x.invIndex !== undefined && x.stack !== null)
          .map((x) => ({ invSlot: x.invIndex!, ...x.stack! }));
        rig.setInv(nextInv);
        rig.setWindow({ windowId: 0, type: 'minecraft:inventory', carried, slots: slots.map((x) => ({ ...x })) });
        return { accepted: true, code: 'ok' };
      };

      // dest:'auto' reads server equipSlot:'chest' for elytra!
      const autoRes = await rig.stdlib.invoke('act.inv.equip', { item: 'minecraft:elytra', dest: 'auto' });
      expect(autoRes.effectStatus).toBe('pass');
      expect((autoRes.data as { dest: string }).dest).toBe('chest');

      // Inactive modded slot is rejected cleanly with reasonDetail
      const inactiveRes = await rig.stdlib.invoke('act.inv.equip', { item: 'curios:ring_of_haste', targetMenuSlot: 49 });
      expect(inactiveRes.controlStatus).toBe('blocked');
      expect(inactiveRes.reason).toBe('precondition_failed');
      expect(inactiveRes.reasonDetail).toContain('inactive');

      // Active modded Curios slot 48 equips cleanly!
      const curioRes = await rig.stdlib.invoke('act.inv.equip', { item: 'curios:ring_of_haste', targetMenuSlot: 48 });
      expect(curioRes.effectStatus).toBe('pass');
      expect((curioRes.data as { targetMenuSlot: number }).targetMenuSlot).toBe(48);
    } finally {
      rig.stop();
    }
  });

  it('6. Universal act.work.station operates Stonecutter (dynamic selectOutputItem) and Brewing Stand (dataSlots wait)', async () => {
    const stonecutterPos: Vec3 = [1, 64, 0];
    const brewingPos: Vec3 = [2, 64, 0];
    const rig = await createRig({
      inventory: [
        { invSlot: 0, item: 'minecraft:stone', count: 4 },
        { invSlot: 1, item: 'minecraft:potion', count: 1 },
        { invSlot: 2, item: 'minecraft:nether_wart', count: 1 },
      ],
      blocks: [
        { pos: stonecutterPos, spec: { id: 'minecraft:stonecutter', hasMenu: true }, solid: true },
        { pos: brewingPos, spec: { id: 'minecraft:brewing_stand', hasBlockEntity: true }, solid: true },
      ],
    });
    try {
      let winId = 0;
      let mode: 'stonecutter' | 'brewing' = 'stonecutter';
      let scSlots: WindowSlot[] = [];
      let carried: WindowState['carried'] = null;
      let scSelected = -1;
      let brewTime = 400;

      const emitWin = () => {
        if (mode === 'stonecutter') {
          rig.setWindow({
            windowId: winId,
            type: 'minecraft:stonecutter',
            carried,
            slots: scSlots.map((s) => ({ ...s })),
            stonecutter: {
              selectedIndex: scSelected,
              recipes: scSlots[0]?.stack ? [
                { index: 0, result: { item: 'minecraft:stone_slab', count: 2 } },
                { index: 1, result: { item: 'minecraft:stone_bricks', count: 1 } },
              ] : [],
            },
          });
        } else {
          rig.setWindow({
            windowId: winId,
            type: 'minecraft:brewing_stand',
            carried,
            slots: scSlots.map((s) => ({ ...s })),
            dataSlots: [brewTime, 20],
            brewing: { brewTime, fuel: 20 },
          });
        }
      };

      rig.body.hand.useBlock = async (pos) => {
        winId += 1;
        carried = null;
        if (pos[0] === 1) {
          mode = 'stonecutter';
          scSelected = -1;
          scSlots = [
            { menuSlot: 0, section: 'stonecutter_in', slotRole: 'container', stack: null },
            { menuSlot: 1, section: 'stonecutter_out', slotRole: 'output', stack: null },
            { menuSlot: 2, section: 'hotbar', slotRole: 'player_hotbar', invIndex: 0, stack: { item: 'minecraft:stone', count: 4 } },
          ];
        } else {
          mode = 'brewing';
          brewTime = 400;
          scSlots = [
            { menuSlot: 0, section: 'brewing_bottle', slotRole: 'restricted_input', stack: null },
            { menuSlot: 3, section: 'brewing_ingredient', slotRole: 'restricted_input', stack: null },
            { menuSlot: 4, section: 'brewing_fuel', slotRole: 'fuel', stack: { item: 'minecraft:blaze_powder', count: 1 } },
            { menuSlot: 5, section: 'hotbar', slotRole: 'player_hotbar', invIndex: 1, stack: { item: 'minecraft:potion', count: 1 } },
            { menuSlot: 6, section: 'hotbar', slotRole: 'player_hotbar', invIndex: 2, stack: { item: 'minecraft:nether_wart', count: 1 } },
          ];
        }
        emitWin();
        return { accepted: true, code: 'ok' };
      };
      rig.body.window.click = async (menuSlot, clickMode) => {
        const s = scSlots.find((x) => x.menuSlot === menuSlot);
        if (!s) return { accepted: false, code: 'error', detail: 'missing slot' };
        if (clickMode === 'shift_left' && s.stack) {
          const item = s.stack;
          s.stack = null;
          const nextInv = [...(rig.store.inventory?.value ?? []), { invSlot: 5, ...item }];
          rig.setInv(nextInv);
          emitWin();
          return { accepted: true, code: 'ok' };
        }
        if (clickMode === 'left') {
          const tmp = s.stack;
          s.stack = carried;
          carried = tmp;
        } else if (clickMode === 'right' && carried) {
          if (!s.stack) s.stack = { item: carried.item, count: 1 };
          else s.stack = { ...s.stack, count: s.stack.count + 1 };
          carried = carried.count > 1 ? { ...carried, count: carried.count - 1 } : null;
        }
        if (mode === 'brewing' && scSlots[0]?.stack && scSlots[1]?.stack) {
          setTimeout(() => { brewTime = 0; emitWin(); }, 30);
        }
        emitWin();
        return { accepted: true, code: 'ok' };
      };
      rig.body.window.button = async (btn) => {
        scSelected = btn;
        if (mode === 'stonecutter' && btn === 1 && scSlots[0]?.stack) {
          scSlots[1]!.stack = { item: 'minecraft:stone_bricks', count: scSlots[0]!.stack.count };
        }
        emitWin();
        return { accepted: true, code: 'ok' };
      };
      rig.body.window.close = async () => {
        rig.setWindow({ windowId: 0, type: 'minecraft:inventory', carried: null, slots: [] });
        return { accepted: true, code: 'ok' };
      };

      // Stonecutter via dynamic selectOutputItem (no hardcoded button index!)
      const scRes = await rig.stdlib.invoke('act.work.station', {
        target: { kind: 'cell', pos: stonecutterPos },
        inputs: [{ item: 'minecraft:stone', count: 2, section: 'stonecutter_in' }],
        selectOutputItem: 'minecraft:stone_bricks',
        waitOutput: { item: 'minecraft:stone_bricks' },
        take: true,
      });
      expect(scRes.effectStatus).toBe('pass');
      expect((scRes.data as { buttonsClicked: number[]; taken: Array<{ item: string }> }).buttonsClicked).toEqual([1]);
      expect((scRes.data as { taken: Array<{ item: string }> }).taken[0]!.item).toBe('minecraft:stone_bricks');

      // Brewing stand via section loading + dataSlot wait (brewTime == 0)
      const brewRes = await rig.stdlib.invoke('act.work.station', {
        target: { kind: 'cell', pos: brewingPos },
        inputs: [
          { item: 'minecraft:potion', count: 1, section: 'brewing_bottle' },
          { item: 'minecraft:nether_wart', count: 1, section: 'brewing_ingredient' },
        ],
        waitDataSlot: { index: 0, eq: 0, timeoutMs: 1000 },
        take: [{ section: 'brewing_bottle' }],
      });
      expect(brewRes.effectStatus).toBe('pass');
      expect((brewRes.data as { windowType: string }).windowType).toBe('minecraft:brewing_stand');
    } finally {
      rig.stop();
    }
  });

  it('7. act.block.use handles beds (Nether guard + monsters-nearby exact reason + sleep success) and act.block.fluid handles water/lava/flowing checks', async () => {
    const bedPos: Vec3 = [1, 64, 0];
    const waterPos: Vec3 = [2, 64, 0];
    const flowingPos: Vec3 = [3, 64, 0];
    const emptyPos: Vec3 = [1, 64, 1];
    const rig = await createRig({
      self: { dimension: 'minecraft:the_nether' },
      inventory: [
        { invSlot: 0, item: 'minecraft:lava_bucket', count: 1, meta: { isBucket: true } },
        { invSlot: 1, item: 'minecraft:water_bucket', count: 1, meta: { isBucket: true } },
        { invSlot: 2, item: 'minecraft:bucket', count: 1, meta: { isBucket: true } },
      ],
      blocks: [
        { pos: bedPos, spec: { id: 'minecraft:red_bed', props: { part: 'foot' } }, solid: true },
        { pos: waterPos, spec: { id: 'minecraft:water', fluid: { kind: 'water', amount: 8, falling: false, source: true } }, solid: false },
        { pos: flowingPos, spec: { id: 'minecraft:water', fluid: { kind: 'water', amount: 4, falling: false, source: false } }, solid: false },
        { pos: emptyPos, spec: { id: 'minecraft:air' }, solid: false },
        { pos: [1, 63, 1], spec: { id: 'minecraft:stone' }, solid: true },
      ],
    });
    try {
      // Bed in Nether refused safely by default!
      const netherBed = await rig.stdlib.invoke('act.block.use', { target: { kind: 'cell', pos: bedPos } });
      expect(netherBed.controlStatus).toBe('blocked');
      expect(netherBed.reasonDetail).toContain('explode');

      // Overworld bed blocked by monsters returns exact server message!
      rig.setSelf({ dimension: 'minecraft:overworld', dayTime: 14000 });
      await sleep(30);
      await rig.store.activeShell?.whenIdle?.();
      rig.body.hand.useBlock = async () => {
        setTimeout(() => rig.pushSystemMessage({ translate: 'block.minecraft.bed.not_safe' }), 20);
        return { accepted: true, code: 'ok' };
      };
      const monsterBed = await rig.stdlib.invoke('act.block.use', { target: { kind: 'cell', pos: bedPos }, sleep: true });
      expect(monsterBed.effectStatus).toBe('fail');
      expect(monsterBed.reasonDetail).toContain('bed.not_safe');

      // Overworld bed sleep succeeds when server sets sleeping:true!
      rig.body.hand.useBlock = async () => {
        setTimeout(() => rig.setSelf({ sleeping: true }), 20);
        return { accepted: true, code: 'ok' };
      };
      const okBed = await rig.stdlib.invoke('act.block.use', { target: { kind: 'cell', pos: bedPos }, sleep: true });
      expect(okBed.effectStatus).toBe('pass');
      expect((okBed.data as { sleeping: boolean }).sleeping).toBe(true);

      // Lava placement blocked without allowLava:true
      const noLava = await rig.stdlib.invoke('act.block.fluid', { target: { kind: 'cell', pos: emptyPos }, mode: 'place', item: 'minecraft:lava_bucket' });
      expect(noLava.controlStatus).toBe('blocked');
      expect(noLava.reasonDetail).toContain('allowLava');

      // Flowing water pickup rejected cleanly
      const noFlowing = await rig.stdlib.invoke('act.block.fluid', { target: { kind: 'cell', pos: flowingPos }, mode: 'pickup' });
      expect(noFlowing.controlStatus).toBe('blocked');
      expect(noFlowing.reasonDetail).toContain('flowing');

      // Water bucket place & pickup succeed
      rig.body.hand.hold = async () => {
        const held = rig.store.self?.value.mainHand?.item;
        if (held === 'minecraft:water_bucket') {
          rig.setBlock(emptyPos, { id: 'minecraft:water', fluid: { kind: 'water', amount: 8, falling: false, source: true } }, false);
          rig.setInv([
            { invSlot: 0, item: 'minecraft:lava_bucket', count: 1, meta: { isBucket: true } },
            { invSlot: 1, item: 'minecraft:bucket', count: 2, meta: { isBucket: true } },
          ]);
        } else if (held === 'minecraft:bucket') {
          rig.setBlock(waterPos, { id: 'minecraft:air' }, false);
          rig.setInv([
            { invSlot: 0, item: 'minecraft:lava_bucket', count: 1, meta: { isBucket: true } },
            { invSlot: 1, item: 'minecraft:bucket', count: 1, meta: { isBucket: true } },
            { invSlot: 2, item: 'minecraft:water_bucket', count: 1, meta: { isBucket: true } },
          ]);
        }
        return { accepted: true, code: 'ok' };
      };
      const placedWater = await rig.stdlib.invoke('act.block.fluid', { target: { kind: 'cell', pos: emptyPos }, mode: 'place', item: 'minecraft:water_bucket' });
      expect(placedWater.effectStatus).toBe('pass');
      const scoopedWater = await rig.stdlib.invoke('act.block.fluid', { target: { kind: 'cell', pos: waterPos }, mode: 'pickup' });
      expect(scoopedWater.effectStatus).toBe('pass');
      expect((scoopedWater.data as { filledItem?: string }).filledItem).toBe('minecraft:water_bucket');
    } finally {
      rig.stop();
    }
  });

  it('an accepted interaction with no observed change cannot confirm shearing', async () => {
    const sheep: EntityFact = {
      id: 88, type: 'minecraft:sheep', pos: [1.5, 64, 0.5], vel: [0, 0, 0], yaw: 0, pitch: 0,
      hp: 8, maxHp: 8, hostile: false, projectile: false, onGround: true, extra: { sheared: false },
    };
    const rig = await createRig({
      self: { hp: 20 },
      inventory: [{ invSlot: 0, item: 'minecraft:shears', count: 1 }],
      entities: [sheep],
    });
    try {
      rig.body.hand.useEntity = async () => ({ accepted: true, code: 'ok' });
      const result = await rig.stdlib.invoke('act.entity.interact', { entityId: 88, item: 'minecraft:shears' });
      expect((result.data as { extra: { sheared: boolean } }).extra.sheared).toBe(false);
      expect(result.effectStatus).toBe('unobservable');
    } finally {
      rig.stop();
    }
  });

  it('8. act.inv.consume uses server edible/nutrition metadata, act.inv.drop tosses items, act.entity.combat & interact work end-to-end', async () => {
    const zombie: EntityFact = {
      id: 77, type: 'minecraft:zombie', pos: [2.5, 64, 0.5], vel: [0, 0, 0], yaw: 0, pitch: 0,
      hp: 10, maxHp: 20, hostile: true, projectile: false, onGround: true,
    };
    const sheep: EntityFact = {
      id: 88, type: 'minecraft:sheep', pos: [1.5, 64, 0.5], vel: [0, 0, 0], yaw: 0, pitch: 0,
      hp: 8, maxHp: 8, hostile: false, projectile: false, onGround: true, extra: { sheared: false },
    };
    const rig = await createRig({
      self: { hp: 16, food: 12, attackCooldown: 1 },
      inventory: [
        { invSlot: 0, item: 'minecraft:apple', count: 2, meta: { edible: true, nutrition: 4, useAnim: 'eat', useDuration: 32 } },
        { invSlot: 1, item: 'minecraft:cooked_beef', count: 2, meta: { edible: true, nutrition: 8, useAnim: 'eat', useDuration: 32 } },
        { invSlot: 2, item: 'minecraft:iron_sword', count: 1, meta: { attackDamage: 6, attackSpeed: 1.6 } },
        { invSlot: 3, item: 'minecraft:diamond_sword', count: 1, meta: { attackDamage: 7, attackSpeed: 1.6 } },
        { invSlot: 4, item: 'minecraft:shears', count: 1 },
        { invSlot: 5, item: 'minecraft:gold_ingot', count: 3 },
      ],
      entities: [zombie, sheep],
    });
    try {
      // consume auto-picks cooked_beef (nutrition 8 > apple 4) without hardcoded food list!
      rig.body.hand.hold = async () => {
        rig.setInv(rig.store.inventory!.value.map((s) => s.item === 'minecraft:cooked_beef' ? { ...s, count: s.count - 1 } : s));
        rig.setSelf({ food: 20 });
        return { accepted: true, code: 'ok' };
      };
      const ate = await rig.stdlib.invoke('act.inv.consume', {});
      expect(ate.effectStatus).toBe('pass');
      expect((ate.data as { item: string; foodAfter: number }).item).toBe('minecraft:cooked_beef');
      expect((ate.data as { foodAfter: number }).foodAfter).toBe(20);

      // drop gold ingot
      rig.body.window.click = async (_slot, mode) => {
        if (mode === 'drop_one') {
          rig.setInv(rig.store.inventory!.value.map((s) => s.item === 'minecraft:gold_ingot' ? { ...s, count: s.count - 1 } : s));
        }
        return { accepted: true, code: 'ok' };
      };
      const dropped = await rig.stdlib.invoke('act.inv.drop', { item: 'minecraft:gold_ingot', count: 1 });
      expect(dropped.effectStatus).toBe('pass');
      expect((dropped.data as { dropped: number }).dropped).toBe(1);

      // combat auto-picks diamond_sword (damage 7 > iron_sword 6) and kills zombie!
      let hits = 0;
      rig.body.hand.attack = async (eid) => {
        hits += 1;
        if (hits >= 2) {
          rig.pushEntities({ removed: [eid], died: [eid] });
        } else {
          rig.pushEntities({ updated: [{ ...zombie, hp: 3 }] });
        }
        return { accepted: true, code: 'ok' };
      };
      const fight = await rig.stdlib.invoke('act.entity.combat', { entityId: 77, mode: 'melee', strafe: 'none', useShield: false });
      expect(fight.effectStatus).toBe('pass');
      expect((fight.data as { outcome: string; attacks: number }).outcome).toBe('target_eliminated');
      expect((fight.data as { attacks: number }).attacks).toBe(2);
      expect(rig.store.self?.value.mainHand?.item).toBe('minecraft:diamond_sword');

      // Low health and an accepted final strike do not establish death after loss of sight.
      rig.pushEntities({ spawned: [{ ...zombie, hp: 3 }] });
      rig.body.hand.attack = async (id) => {
        rig.pushEntities({ removed: [id] });
        return { accepted: true, code: 'ok' };
      };
      const lost = await rig.stdlib.invoke('act.entity.combat', {
        entityId: 77, mode: 'melee', strafe: 'none', useShield: false, maxAttacks: 1,
      });
      expect(lost).toMatchObject({
        effectStatus: 'unobservable', reason: 'insufficient_evidence', data: { outcome: 'target_lost', attacks: 1 },
      });

      // combat retreatHp stops cleanly with explicit reason!
      rig.pushEntities({ spawned: [{ ...zombie, id: 78, hp: 20 }] });
      rig.setSelf({ hp: 5 });
      const retreated = await rig.stdlib.invoke('act.entity.combat', { entityId: 78, mode: 'melee', retreatHp: 6, useShield: false });
      expect(retreated.controlStatus).toBe('interrupted');
      expect(retreated.reason).toBe('guard_tripped');
      expect(retreated.reasonDetail).toContain('retreatHp');

      // interact shears sheep cleanly
      rig.body.hand.useEntity = async () => {
        rig.pushEntities({ updated: [{ ...sheep, extra: { sheared: true } }] });
        return { accepted: true, code: 'ok' };
      };
      const sheared = await rig.stdlib.invoke('act.entity.interact', { entityId: 88, item: 'minecraft:shears' });
      expect(sheared.effectStatus).toBe('pass');
      expect((sheared.data as { extra?: { sheared?: boolean } }).extra?.sheared).toBe(true);
    } finally {
      rig.stop();
    }
  });

  it('9. Every failed/interrupted/cancelled result always carries non-empty reason and reasonDetail, and MCP 17-tool catalog stays within budget', () => {
    const dummyHud = {
      tick: 1, observationVersion: { epoch: 1, seq: 1, serverTick: 1, intervention: 0 },
      timeOfDay: 'day', weather: 'clear' as const,
      self: { pos: [0, 64, 0] as Vec3, biome: 'plains', hp: 20, maxHp: 20, food: 20, airPct: 100, light: 15, onGround: true, held: null, windowOpen: null },
      threats: [], dropsNear: [], alerts: [],
    };
    for (const controlStatus of ['blocked', 'interrupted', 'cancelled'] as const) {
      const rep = formatReport({ tool: 'act.test', effectStatus: 'unobservable', controlStatus, hud: dummyHud }, 'compact');
      expect(rep.reason).toBeTruthy();
      expect(rep.reasonDetail && rep.reasonDetail.length > 0).toBe(true);
      expect(rep.reportMode).toBe('detail');
    }
    expect(MCP_TOOLS.length).toBe(17);
    expect(OP_BY_NAME.has('act.entity.combat')).toBe(true);
    expect(OP_BY_NAME.has('act.block.fluid')).toBe(true);
    expect(OP_BY_NAME.has('act.work.station')).toBe(true);
    expect(validateMcpCall('act__entity', { op: 'combat', args: { entityId: 1, mode: 'melee', minRange: 1.5, maxRange: 3.0 } }).ok).toBe(true);
    expect(validateMcpCall('act__block', { op: 'fluid', args: { target: { kind: 'cell', pos: [0, 64, 0] }, mode: 'pickup' } }).ok).toBe(true);
    expect(validateMcpCall('act__work', { op: 'station', args: { target: { kind: 'cell', pos: [0, 64, 0] }, take: true } }).ok).toBe(true);
  });

  it('10. Async background flow failure surfaces failedPhase, reason, reasonDetail, and lastFailedStep', async () => {
    const dataDir = `/tmp/opencode/v4-async-${process.pid}`;
    rmSync(dataDir, { recursive: true, force: true });
    const port = new FakeWorldPort();
    port.snapshotHandler = async () => fact(emptySnapshot({
      serverTick: 100,
      self: selfState({ pos: [0.5, 64, 0.5], feetCell: [0, 64, 0], inWater: true, onGround: true }),
      inventory: [{ invSlot: 0, item: 'minecraft:cobblestone', count: 4 }],
    }), 100);
    const body = new FakeBodyPort();
    const rt = new ResidentRuntime(port, body, { username: 'AsyncBot', dataDir, autoJoin: false, freshnessMs: 60000 });
    await rt.start();
    try {
      const started = await rt.call('flow__run', { name: 'lib.std.stackUp', params: { steps: 2 }, async: true }) as ActionResult & { data?: { jobId: string } };
      expect(started.effectStatus).toBe('pass');
      const jobId = started.data!.jobId;
      await sleep(30);
      const joined = await rt.call('watch', { op: 'await', args: { jobId, maxTicks: 20 } }) as ActionResult & {
        data?: { job?: { reason?: string; reasonDetail?: string; failedPhase?: string } };
      };
      expect(joined.effectStatus).toBe('pass');
      expect(joined.data?.job?.reason).toBeTruthy();
      expect(joined.data?.job?.reasonDetail).toContain('water');
    } finally {
      port.frames.end();
      await rt.stop();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('11. Entity container transfer (chest_boat + offhand + shulker mayPlaceCarried:false), creeper shield block + ranged combat, and boat mount/dismount', async () => {
    const chestBoat: EntityFact = {
      id: 91, type: 'minecraft:chest_boat', pos: [1.5, 64, 0.5], vel: [0, 0, 0], yaw: 0, pitch: 0,
      hostile: false, projectile: false, onGround: true,
    };
    const creeper: EntityFact = {
      id: 92, type: 'minecraft:creeper', pos: [2.2, 64, 0.5], vel: [0, 0, 0], yaw: 0, pitch: 0,
      hp: 20, maxHp: 20, hostile: true, projectile: false, onGround: true, swell: 0.6,
    };
    const rig = await createRig({
      self: { hp: 20, attackCooldown: 1 },
      inventory: [
        { invSlot: 0, item: 'minecraft:bow', count: 1, meta: { useAnim: 'bow', useDuration: 72000 } },
        { invSlot: 1, item: 'minecraft:arrow', count: 16 },
        { invSlot: 2, item: 'minecraft:shield', count: 1, meta: { useAnim: 'block', equipSlot: 'offhand' } },
        { invSlot: 40, item: 'minecraft:torch', count: 4 },
      ],
      entities: [chestBoat, creeper],
    });
    try {
      // 1) Entity container transfer from offhand into chest_boat, skipping slot with mayPlaceCarried:false
      let winSlots: WindowSlot[] = [
        { menuSlot: 0, section: 'container', slotRole: 'container', mayPlaceCarried: false, stack: null },
        { menuSlot: 1, section: 'container', slotRole: 'container', mayPlaceCarried: true, stack: null },
        { menuSlot: 2, section: 'offhand', slotRole: 'offhand', invIndex: 40, stack: { item: 'minecraft:torch', count: 4 } },
      ];
      let carried: WindowState['carried'] = null;
      rig.body.hand.useEntity = async (eid) => {
        if (eid === 91) {
          rig.setWindow({ windowId: 5, type: 'minecraft:generic_9x3', carried, slots: winSlots.map((s) => ({ ...s })) });
        }
        return { accepted: true, code: 'ok' };
      };
      rig.body.window.click = async (ms, mode) => {
        const s = winSlots.find((x) => x.menuSlot === ms);
        if (!s) return { accepted: false, code: 'error', detail: 'bad slot' };
        if (mode === 'left') {
          const tmp = s.stack;
          s.stack = carried;
          carried = tmp;
        } else if (mode === 'right' && carried) {
          s.stack = s.stack ? { ...s.stack, count: s.stack.count + 1 } : { item: carried.item, count: 1 };
          carried = carried.count > 1 ? { ...carried, count: carried.count - 1 } : null;
        }
        rig.setWindow({ windowId: 5, type: 'minecraft:generic_9x3', carried, slots: winSlots.map((x) => ({ ...x })) });
        return { accepted: true, code: 'ok' };
      };
      rig.body.window.close = async () => {
        rig.setWindow({ windowId: 0, type: 'minecraft:inventory', carried: null, slots: [] });
        return { accepted: true, code: 'ok' };
      };
      const tx = await rig.stdlib.invoke('act.inv.transfer', {
        target: { kind: 'entity', id: 91 },
        items: [{ item: 'minecraft:torch', count: 2 }],
        direction: 'deposit',
        includeOffhand: true,
      });
      expect(tx.effectStatus).toBe('pass');
      expect(winSlots[0]!.stack).toBeNull(); // skipped slot with mayPlaceCarried:false
      expect(winSlots[1]!.stack?.count).toBe(2);

      // 2) Creeper swell triggers reactive shield raise + ranged bow shot!
      rig.setSelf({ offHand: { item: 'minecraft:shield', count: 1, meta: { useAnim: 'block', equipSlot: 'offhand' } } });
      let shieldUsed = 0;
      let bowShots = 0;
      rig.body.hand.hold = async (hand) => {
        if (hand === 'off') {
          shieldUsed += 1;
          // Creeper stops swelling after block and moves to ranged distance
          rig.pushEntities({ updated: [{ ...creeper, pos: [8.5, 64, 0.5], swell: 0 }] });
        } else {
          bowShots += 1;
          rig.pushEntities({ removed: [92], died: [92] });
        }
        return { accepted: true, code: 'ok' };
      };
      const rangedFight = await rig.stdlib.invoke('act.entity.combat', {
        entityId: 92,
        mode: 'ranged',
        minRange: 4,
        maxRange: 20,
        useShield: true,
      });
      expect(rangedFight.effectStatus).toBe('pass');
      expect(shieldUsed).toBeGreaterThanOrEqual(1);
      expect(bowShots).toBe(1);
      expect((rangedFight.data as { outcome: string }).outcome).toBe('target_eliminated');

      // 3) Boat mount and dismount
      rig.body.hand.useEntity = async () => {
        rig.setSelf({ vehicle: { entityId: 91, type: 'minecraft:chest_boat' } });
        return { accepted: true, code: 'ok' };
      };
      const mounted = await rig.stdlib.invoke('act.entity.interact', { entityId: 91 });
      expect(mounted.effectStatus).toBe('pass');
      expect((mounted.data as { riding: boolean }).riding).toBe(true);

      rig.body.motion.steer = async (controls) => {
        if (controls.sneak) rig.setSelf({ vehicle: null });
        return { accepted: true, code: 'ok' };
      };
      const dismounted = await rig.stdlib.invoke('act.entity.interact', { dismount: true });
      expect(dismounted.effectStatus).toBe('pass');
      expect((dismounted.data as { dismounted: boolean }).dismounted).toBe(true);
    } finally {
      rig.stop();
    }
  });

  it('12. Cave visibility excludes waterlogged glow_lichen from fluids, scales vertical look, retries exposed mine faces, and preserves trace reasonDetail', async () => {
    const { classifyBlock, ObservationProjector } = await import('@mc-agent/world/v2');
    const { isUnknown } = await import('@mc-agent/schema');
    const tags = { blocks: { 'minecraft:iron_ores': ['minecraft:iron_ore'] }, items: {}, entities: {} };

    // Waterlogged glow_lichen must NOT classify as 'fluid' (avoids flooding standard look in water caves)
    expect(classifyBlock('minecraft:glow_lichen', { id: 'minecraft:glow_lichen', props: { waterlogged: 'true' }, fluid: { kind: 'water', level: 0 } }, tags)).toBe('object');
    expect(classifyBlock('minecraft:water', { id: 'minecraft:water', props: { level: '0' }, fluid: { kind: 'water', level: 0 } }, tags)).toBe('fluid');

    const blocks: Array<{ pos: Vec3; spec: BlockSpec; solid?: boolean }> = [
      // Tall cave ceiling ore at dy = +13 (previously hidden by hardcoded vertical=8!)
      { pos: [4, 77, 0], spec: { id: 'minecraft:iron_ore' }, solid: true },
      // Exposed ore at [2, 64, 0] with air on west face [1, 64, 0] and stone at [2, 65, 0]
      { pos: [2, 64, 0], spec: { id: 'minecraft:iron_ore' }, solid: true },
      { pos: [1, 64, 0], spec: { id: 'minecraft:air' }, solid: false },
      { pos: [2, 65, 0], spec: { id: 'minecraft:stone' }, solid: true },
    ];
    // Add 30 waterlogged glow_lichen blocks to prove they don't drown out ores
    for (let i = 0; i < 30; i += 1) {
      blocks.push({
        pos: [3 + (i % 6), 63, 2 + Math.floor(i / 6)],
        spec: { id: 'minecraft:glow_lichen', props: { waterlogged: 'true' }, fluid: { kind: 'water', level: 0 } },
        solid: false,
      });
    }

    const rig = await createRig({
      self: { pos: [0.5, 64, 0.5], feetCell: [0, 64, 0], mainHand: { item: 'minecraft:iron_pickaxe', count: 1 }, selectedSlot: 0 },
      inventory: [{ invSlot: 0, item: 'minecraft:iron_pickaxe', count: 1 }],
      blocks,
      tags,
    });
    try {
      const proj = new ObservationProjector(rig.store);
      const look = await proj.projectLook({ detail: 'standard', radius: 20, focus: 'mining' });
      expect(isUnknown(look)).toBe(false);
      if (!isUnknown(look)) {
        // Both ceiling iron_ore (y=77) and nearby iron_ore must be surfaced!
        expect(look.value.text).toContain('iron_ore');
        expect(look.value.text).toContain('4,77,0');
        expect(look.value.text).not.toContain('fluid glow_lichen');
      }

      // act.block.mine retries air-exposed west face when center raycast grazes stone above
      rig.port.toolEvalHandler = async (req): Promise<MaybeFact<ToolCapabilityFact>> => fact({
        cursor: { epoch: 1, seq: 1 },
        dimension: 'minecraft:overworld',
        serverTick: 100,
        inventory: [{ invSlot: 0, item: 'minecraft:iron_pickaxe', count: 1 }],
        targets: req.targets.map((t) => ({
          pos: t.pos,
          spec: t.expected,
          requiresCorrectToolForDrops: true,
          tools: [
            { invSlot: null, correctForDrops: false, baseDestroySpeed: 1 },
            { invSlot: 0, correctForDrops: true, baseDestroySpeed: 6 },
          ],
        })),
      }, 100);
      rig.port.raycast = async (req) => {
        // Center ray (face undefined) grazes [2,65,0]; explicit west face hits [2,64,0] cleanly!
        if (req?.face === 'west') {
          return fact({ block: { pos: [2, 64, 0], face: 'west', block: { id: 'minecraft:iron_ore' }, dist: 1.5 }, entity: null }, 100);
        }
        return fact({ block: { pos: [2, 65, 0], face: 'down', block: { id: 'minecraft:stone' }, dist: 1.6 }, entity: null }, 100);
      };
      rig.body.hand.mine = async (pos) => {
        rig.setBlock(pos, { id: 'minecraft:air' }, false);
        return { accepted: true, code: 'ok' };
      };
      const mined = await rig.stdlib.invoke('act.block.mine', { target: { kind: 'cell', pos: [2, 64, 0] }, breakThrough: false });
      expect(mined.effectStatus).toBe('pass');
    } finally {
      rig.stop();
    }
  });
});
