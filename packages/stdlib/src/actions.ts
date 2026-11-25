import type {
  ActionResult,
  AmbientHud,
  BlockSpec,
  Face,
  Hand,
  InvItemStack,
  ItemStackData,
  TagSelector,
  Target,
  Vec3,
  WindowState,
} from '@mc-agent/schema';
import { isUnknown, matchBlockSpec, normalizeId } from '@mc-agent/schema';
import { planRecipe, type WorldStore } from '@mc-agent/world/v2';
import { resolveTarget } from '@mc-agent/kernel';
import type { L2Context, RawExecutionResult } from './types.js';

const ok = <T>(tool: string, hud: AmbientHud, data?: T, delta?: ActionResult['delta']): RawExecutionResult<T> => ({
  tool, effectStatus: 'pass', controlStatus: 'completed', hud, ...(data !== undefined ? { data } : {}), ...(delta ? { delta } : {}),
});
const noOp = <T>(tool: string, hud: AmbientHud, data?: T): RawExecutionResult<T> => ({
  tool, effectStatus: 'no_op', controlStatus: 'completed', hud, ...(data !== undefined ? { data } : {}),
});
const fail = (tool: string, hud: AmbientHud, reason: ActionResult['reason'] & string, detail: string): RawExecutionResult => ({
  tool, effectStatus: 'unobservable', controlStatus: 'blocked', reason, reasonDetail: detail, hud,
});

const MENU = (invSlot: number): number => (invSlot < 9 ? 36 + invSlot : invSlot);
const AIR = new Set(['minecraft:air', 'minecraft:cave_air', 'minecraft:void_air']);

function succeeded(r: ActionResult): boolean {
  return r.controlStatus === 'completed' && (r.effectStatus === 'pass' || r.effectStatus === 'no_op');
}

function inventory(ctx: L2Context): InvItemStack[] {
  return ctx.store.inventory?.value ?? [];
}

function windowState(ctx: L2Context): WindowState | undefined {
  return ctx.store.window?.value;
}

function itemCount(inv: InvItemStack[], item: string): number {
  return inv.filter((s) => normalizeId(s.item) === normalizeId(item)).reduce((n, s) => n + s.count, 0);
}

function sameItem(stack: { item: string } | null | undefined, item: string): boolean {
  return !!stack && normalizeId(stack.item) === normalizeId(item);
}

function matchItem(stack: ItemStackData, item: string | TagSelector, ctx: L2Context): boolean {
  if (typeof item === 'string') return normalizeId(stack.item) === normalizeId(item);
  if (item.kind === 'any_of') return item.ids.some((id) => normalizeId(id) === normalizeId(stack.item));
  if (item.kind === 'block') return normalizeId(item.id) === normalizeId(stack.item);
  const table = ctx.store.tags?.value.items ?? {};
  const tags = table[item.tag.replace(/^#/, '')] ?? [];
  return tags.some((id: string) => normalizeId(id) === normalizeId(stack.item));
}

async function click(ctx: L2Context, invSlot: number, mode: Parameters<L2Context['kernel']['click']>[1], hotbar?: number): Promise<void> {
  const r = await ctx.kernel.click(MENU(invSlot), mode, hotbar);
  if (!succeeded(r)) throw new Error(r.reasonDetail ?? r.reason ?? 'window click rejected');
}

function emptySlot(inv: InvItemStack[], exclude: Set<number>): number | undefined {
  for (let i = 0; i < 36; i += 1) {
    if (exclude.has(i)) continue;
    if (!inv.some((s) => s.invSlot === i)) return i;
  }
  return undefined;
}

export async function distribute(
  ctx: L2Context,
  args: { item: string; layout: Array<{ slot: number; count: number }>; clearOthers?: boolean },
): Promise<RawExecutionResult> {
  const tool = 'act.inv.distribute';
  const hud = ctx.hud();
  const inv = inventory(ctx);
  const item = normalizeId(args.item);
  if (args.layout.some((l) => !Number.isInteger(l.slot) || l.slot < 0 || l.slot > 35 || l.count < 0 || l.count > 64)) {
    return fail(tool, hud, 'precondition_failed', 'layout slot must be 0..35 and count 0..64');
  }
  const target = new Map<number, number>();
  for (const entry of args.layout) target.set(entry.slot, entry.count);
  const total = [...target.values()].reduce((a, b) => a + b, 0);
  if (itemCount(inv, item) < total) return fail(tool, hud, 'precondition_failed', `need ${total} ${item}`);

  if (windowState(ctx)?.windowId !== 0) {
    const closed = await ctx.kernel.close();
    if (!succeeded(closed)) return fail(tool, hud, 'precondition_failed', 'could not close open window');
  }

  const model = new Map<number, number>();
  for (const stack of inv) if (normalizeId(stack.item) === item) model.set(stack.invSlot, stack.count);
  const targetSlots = new Set(target.keys());

  // Move foreign items out of target slots first; a target slot must be empty or hold the item.
  for (const slot of target.keys()) {
    const stack = inv.find((s) => s.invSlot === slot);
    if (stack && !sameItem(stack, item)) {
      const park = emptySlot(inv, targetSlots);
      if (park === undefined) return fail(tool, hud, 'precondition_failed', `no empty slot to clear target ${slot}`);
      await click(ctx, slot, 'left');
      await click(ctx, park, 'left');
      inv.splice(inv.findIndex((s) => s.invSlot === slot), 1);
      inv.push({ ...stack, invSlot: park });
    }
  }

  const sources = [...model.keys()].sort((a, b) => a - b);
  for (const source of sources) {
    let cursor = model.get(source) ?? 0;
    if (cursor <= 0) continue;
    await click(ctx, source, 'left');
    model.set(source, 0);
    for (const [slot, desired] of target) {
      let current = model.get(slot) ?? 0;
      let need = desired - current;
      while (need > 0 && cursor > 0) {
        await click(ctx, slot, 'right');
        cursor -= 1;
        current += 1;
        need -= 1;
        model.set(slot, current);
      }
      if (cursor <= 0) break;
    }
    if (cursor > 0) {
      const park = emptySlot(inv, targetSlots);
      if (park === undefined) return fail(tool, hud, 'precondition_failed', 'leftover items have no safe parking slot');
      await click(ctx, park, 'left');
      model.set(park, (model.get(park) ?? 0) + cursor);
      inv.push({ invSlot: park, item, count: cursor });
    }
  }

  // The last click's authoritative window/inventory update may trail the receipt by a tick.
  const deadline = Date.now() + 1500;
  while (Date.now() < deadline) {
    const carried = windowState(ctx)?.carried ?? null;
    const inv2 = inventory(ctx);
    const ready = carried === null && args.layout.every((l) => (inv2.find((s) => s.invSlot === l.slot)?.count ?? 0) === l.count);
    if (ready) break;
    await new Promise((r) => setTimeout(r, 50));
  }
  const carried = windowState(ctx)?.carried ?? null;
  if (carried !== null) {
    return fail(tool, hud, 'effect_not_observed', 'cursor is not empty after distribute');
  }
  const after = inventory(ctx);
  const mismatch = args.layout.find((l) => (after.find((s) => s.invSlot === l.slot)?.count ?? 0) !== l.count);
  if (mismatch) {
    return {
      tool,
      effectStatus: 'fail',
      controlStatus: 'completed',
      reason: 'effect_not_observed',
      reasonDetail: `slot ${mismatch.slot} expected ${mismatch.count}`,
      hud,
      data: { inventory: after },
    };
  }
  return ok(tool, hud, { layout: args.layout, inventory: after });
}

export async function equip(
  ctx: L2Context,
  args: { item: string | TagSelector; dest?: 'hand' | 'offhand' | 'head' | 'chest' | 'legs' | 'feet'; bestForBlock?: string },
): Promise<RawExecutionResult> {
  const tool = 'act.inv.equip';
  const hud = ctx.hud();
  const inv = inventory(ctx);
  const dest = args.dest ?? 'hand';
  let candidates = inv.filter((s) => matchItem(s, args.item, ctx));
  if (args.bestForBlock) {
    // Prefer tools whose item name contains a conventional tool suffix; good enough for
    // the shared item model, and deterministic when several candidates remain.
    const block = normalizeId(args.bestForBlock);
    const hint = block.includes('log') || block.includes('wood') ? 'axe'
      : block.includes('stone') || block.includes('ore') ? 'pickaxe'
      : block.includes('dirt') || block.includes('sand') ? 'shovel' : 'sword';
    candidates = [...candidates].sort((a, b) => Number(normalizeId(b.item).includes(hint)) - Number(normalizeId(a.item).includes(hint)));
  }
  const stack = candidates.find((s) => s.count > 0);
  if (!stack) return fail(tool, hud, 'precondition_failed', `no ${String(args.item)} in inventory`);

  if (dest === 'hand') {
    if (stack.invSlot < 9) {
      const r = await ctx.kernel.select(stack.invSlot);
      if (!succeeded(r)) return fail(tool, hud, 'precondition_failed', r.reasonDetail ?? 'select failed');
    } else {
      await click(ctx, stack.invSlot, 'swap_hotbar', 0);
      const r = await ctx.kernel.select(0);
      if (!succeeded(r)) return fail(tool, hud, 'precondition_failed', r.reasonDetail ?? 'select failed');
    }
  } else if (dest === 'offhand') {
    await click(ctx, stack.invSlot, 'left');
    await ctx.kernel.click(45, 'left');
    // If an old offhand item remains on the cursor, put it back into the source slot.
    if (windowState(ctx)?.carried !== null) await click(ctx, stack.invSlot, 'left');
  } else {
    const armorSlot = dest === 'head' ? 5 : dest === 'chest' ? 6 : dest === 'legs' ? 7 : 8;
    await click(ctx, stack.invSlot, 'left');
    await ctx.kernel.click(armorSlot, 'left');
    if (windowState(ctx)?.carried !== null) await click(ctx, stack.invSlot, 'left');
  }

  const after = await waitInventory(ctx, (inv2) => {
    const self = ctx.store.self?.value;
    if (dest === 'hand') return !!self && sameItem(self.mainHand, stack.item);
    if (dest === 'offhand') return !!self && sameItem(self.offHand, stack.item);
    const invSlot = dest === 'head' ? 39 : dest === 'chest' ? 38 : dest === 'legs' ? 37 : 36;
    return inv2.some((s) => s.invSlot === invSlot && sameItem(s, stack.item));
  }, 1500);
  if (!after) return fail(tool, hud, 'effect_not_observed', `could not equip ${stack.item} to ${dest}`);
  return ok(tool, hud, { equipped: stack.item, dest });
}

export async function placeBlock(
  ctx: L2Context,
  args: { target: Target; block: BlockSpec; autoApproach?: boolean; replaceExisting?: boolean },
): Promise<RawExecutionResult> {
  const tool = 'act.block.place';
  const hud = ctx.hud();
  const pos = resolveTarget(ctx.store, args.target);
  if (!pos) return fail(tool, hud, 'precondition_failed', 'target did not resolve');
  const current = ctx.store.blockAt(pos);
  if (isUnknown(current)) return fail(tool, hud, 'insufficient_evidence', current.reason);
  if (matchBlockSpec(current.value, args.block)) return noOp(tool, hud, { resolvedPos: pos });
  if (!AIR.has(normalizeId(current.value.id)) && !args.replaceExisting) {
    return fail(tool, hud, 'precondition_failed', 'target is occupied');
  }
  if (args.replaceExisting && !AIR.has(normalizeId(current.value.id))) {
    const mined = await ctx.kernel.mine(pos);
    if (!succeeded(mined)) return fail(tool, mined.hud, mined.reason ?? 'effect_not_observed', mined.reasonDetail ?? 'could not clear target');
  }
  const self = ctx.store.self?.value;
  if (self && self.feetCell[0] === pos[0] && self.feetCell[1] === pos[1] && self.feetCell[2] === pos[2]) {
    return fail(tool, hud, 'precondition_failed', 'player occupies target cell');
  }

  const item = normalizeId(args.block.id);
  const inv = inventory(ctx);
  const stack = inv.find((s) => sameItem(s, item) && s.count > 0);
  if (!stack) return fail(tool, hud, 'precondition_failed', `no ${item} in inventory`);
  if (stack.invSlot >= 9) {
    await click(ctx, stack.invSlot, 'swap_hotbar', 0);
  }
  const selected = await ctx.kernel.select(stack.invSlot < 9 ? stack.invSlot : 0);
  if (!succeeded(selected)) return fail(tool, hud, 'precondition_failed', selected.reasonDetail ?? 'select block failed');

  const candidates: Array<[Vec3, Face]> = [
    [[0, -1, 0], 'up'], [[0, 1, 0], 'down'], [[0, 0, -1], 'south'],
    [[0, 0, 1], 'north'], [[-1, 0, 0], 'east'], [[1, 0, 0], 'west'],
  ];
  let ref: { pos: Vec3; face: Face; block: BlockSpec } | undefined;
  for (const [d, face] of candidates) {
    const p: Vec3 = [pos[0] + d[0], pos[1] + d[1], pos[2] + d[2]];
    const f = ctx.store.blockAt(p);
    if (isUnknown(f)) continue;
    if (AIR.has(normalizeId(f.value.id)) || ctx.store.hazards.isFluid(f.value)) continue;
    ref = { pos: p, face, block: f.value };
    break;
  }
  if (!ref) return fail(tool, hud, 'blocked_by_obstacle', 'no reference face');
  const uv: [number, number] = args.block.props?.type === 'top' ? [0.5, 0.8] : args.block.props?.type === 'bottom' ? [0.5, 0.2] : [0.5, 0.5];
  const placed = await ctx.kernel.useBlock(ref.pos, ref.face, {
    hitUv: uv,
    ...(ref.block.id.includes('chest') || ref.block.id.includes('furnace') || ref.block.id.includes('crafting_table') ? { sneak: true } : {}),
  });
  if (!succeeded(placed)) return fail(tool, placed.hud, placed.reason ?? 'effect_not_observed', placed.reasonDetail ?? 'place rejected');
  const after = await waitBlock(ctx, pos, (spec) => matchBlockSpec(spec, args.block), 1500);
  if (!after) {
    const now = ctx.store.blockAt(pos);
    if (isUnknown(now)) return fail(tool, hud, 'insufficient_evidence', now.reason);
    return { tool, effectStatus: 'fail', controlStatus: 'completed', reason: 'effect_not_observed', reasonDetail: 'block did not match', hud, data: { resolvedPos: pos, actual: now.value } };
  }
  return ok(tool, hud, { resolvedPos: pos }, placed.delta);
}

export async function mineBlock(
  ctx: L2Context,
  args: { target: Target; autoApproach?: boolean; allowModifyApproach?: boolean; breakThrough?: boolean; equipBest?: boolean },
): Promise<RawExecutionResult> {
  const tool = 'act.block.mine';
  const hud = ctx.hud();
  const pos = resolveTarget(ctx.store, args.target);
  if (!pos) return fail(tool, hud, 'precondition_failed', 'target did not resolve');
  const before = ctx.store.blockAt(pos);
  if (isUnknown(before)) return fail(tool, hud, 'insufficient_evidence', before.reason);
  if (AIR.has(normalizeId(before.value.id))) return noOp(tool, hud, { resolvedPos: pos });
  if (args.equipBest !== false) {
    const equipped = await equip(ctx, { item: { kind: 'any_of', ids: ['minecraft:iron_pickaxe', 'minecraft:diamond_pickaxe', 'minecraft:stone_pickaxe', 'minecraft:wooden_pickaxe'] }, dest: 'hand', bestForBlock: before.value.id });
    if (!succeeded(equipped) && args.equipBest) return equipped;
  }
  if (args.autoApproach !== false) {
    const self = ctx.store.self?.value;
    if (self && Math.hypot(self.pos[0] - pos[0], self.pos[1] - pos[1], self.pos[2] - pos[2]) > 4.5) {
      const nav = await ctx.kernel.walk({ kind: 'cell', pos }, 3.5);
      if (!succeeded(nav)) return fail(tool, hud, nav.reason ?? 'no_path', nav.reasonDetail ?? 'cannot approach');
    }
  }
  const ray = await ctx.store.raycast({ targetPos: pos, maxDistance: 4.5 });
  if (isUnknown(ray)) return fail(tool, hud, 'insufficient_evidence', ray.reason);
  if (ray.value.block && !samePos(ray.value.block.pos, pos) && args.breakThrough) {
    const blocker = ray.value.block;
    const cleared = await ctx.kernel.mine(blocker.pos);
    if (!succeeded(cleared)) return fail(tool, cleared.hud, cleared.reason ?? 'blocked_by_obstacle', cleared.reasonDetail ?? 'blocker not cleared');
  }
  const mined = await ctx.kernel.mine(pos, ray.value.block?.face);
  if (!succeeded(mined)) return fail(tool, mined.hud, mined.reason ?? 'effect_not_observed', mined.reasonDetail ?? 'mine rejected');
  const after = await waitBlock(ctx, pos, (spec) => AIR.has(normalizeId(spec.id)), 1500);
  if (!after) {
    const now = ctx.store.blockAt(pos);
    if (isUnknown(now)) return fail(tool, hud, 'insufficient_evidence', now.reason);
    return { tool, effectStatus: 'fail', controlStatus: 'completed', reason: 'effect_not_observed', reasonDetail: 'target still present', hud };
  }
  return ok(tool, hud, { resolvedPos: pos, drops: mined.delta?.drops.spawned ?? [] }, mined.delta);
}

export async function goto(
  ctx: L2Context,
  args: { target: Target; range?: number; allowMine?: boolean; allowBridge?: boolean; maxSteps?: number },
): Promise<RawExecutionResult> {
  const tool = 'act.nav.goto';
  const hud = ctx.hud();
  const pos = resolveTarget(ctx.store, args.target);
  if (!pos) return fail(tool, hud, 'precondition_failed', 'target did not resolve');
  const walked = await ctx.kernel.walk({ kind: 'cell', pos }, args.range ?? 1.5);
  if (succeeded(walked)) return ok(tool, walked.hud, { resolvedPos: pos, mode: 'pure_walk' }, walked.delta);
  if (!args.allowMine && !args.allowBridge) {
    return fail(tool, walked.hud, walked.reason ?? 'no_path', walked.reasonDetail ?? 'pure walk has no path');
  }
  // Terrain navigation is intentionally bounded and only runs after pure walking fails.
  const self = ctx.store.self?.value;
  if (!self) return fail(tool, hud, 'insufficient_evidence', 'self not observed');
  const direction: Vec3 = [Math.sign(pos[0] - self.feetCell[0]), 0, Math.sign(pos[2] - self.feetCell[2])];
  if (direction[0] === 0 && direction[2] === 0) return fail(tool, walked.hud, 'no_path', 'no horizontal path');
  let cur: Vec3 = [self.feetCell[0], self.feetCell[1], self.feetCell[2]];
  const maxSteps = Math.max(1, Math.min(4000, args.maxSteps ?? 64));
  for (let i = 0; i < maxSteps && (cur[0] !== pos[0] || cur[2] !== pos[2]); i += 1) {
    const next: Vec3 = [cur[0] + direction[0], cur[1], cur[2] + direction[2]];
    const feet = ctx.store.blockAt(next);
    const head = ctx.store.blockAt([next[0], next[1] + 1, next[2]]);
    if (isUnknown(feet) || isUnknown(head)) return fail(tool, hud, 'insufficient_evidence', 'terrain unknown');
    if (!AIR.has(normalizeId(feet.value.id))) {
      if (!args.allowMine) return fail(tool, hud, 'blocked_by_obstacle', 'blocked without allowMine');
      const mined = await mineBlock(ctx, { target: { kind: 'cell', pos: next }, autoApproach: false, breakThrough: false });
      if (!succeeded(mined)) return mined;
    }
    if (!AIR.has(normalizeId(head.value.id))) {
      if (!args.allowMine) return fail(tool, hud, 'blocked_by_obstacle', 'head blocked without allowMine');
      const mined = await mineBlock(ctx, { target: { kind: 'cell', pos: [next[0], next[1] + 1, next[2]] }, autoApproach: false, breakThrough: false });
      if (!succeeded(mined)) return mined;
    }
    const floor = ctx.store.blockAt([next[0], next[1] - 1, next[2]]);
    if (!isUnknown(floor) && AIR.has(normalizeId(floor.value.id))) {
      if (!args.allowBridge) return fail(tool, hud, 'blocked_by_obstacle', 'gap without allowBridge');
      const placed = await placeBlock(ctx, { target: { kind: 'cell', pos: [next[0], next[1] - 1, next[2]] }, block: { id: 'minecraft:cobblestone' } });
      if (!succeeded(placed)) return placed;
    }
    const step = await ctx.kernel.walk({ kind: 'cell', pos: next }, 0.45);
    if (!succeeded(step)) return fail(tool, step.hud, step.reason ?? 'no_path', step.reasonDetail ?? 'terrain step failed');
    cur = next;
  }
  if (cur[0] !== pos[0] || cur[2] !== pos[2]) return fail(tool, hud, 'no_path', 'terrain path budget exhausted');
  return ok(tool, hud, { resolvedPos: pos, mode: 'terrain_nav' });
}

export async function craft(
  ctx: L2Context,
  args: { item: string; count?: number; table?: Target; autoPlaceTable?: boolean },
): Promise<RawExecutionResult> {
  const tool = 'act.work.craft';
  const hud = ctx.hud();
  const count = Math.max(1, args.count ?? 1);
  const recipes = await ctx.store.recipes(args.item);
  if (isUnknown(recipes)) return fail(tool, hud, 'insufficient_evidence', recipes.reason);
  const plan = planRecipe(recipes.value, inventory(ctx), args.item, count);
  if (!plan) return { ...fail(tool, hud, 'precondition_failed', `no recipe for ${args.item}`), failedPhase: 'plan_recipe' };
  if (plan.missing.length > 0) return { ...fail(tool, hud, 'precondition_failed', `missing ${plan.missing.map((m) => `${m.need - m.have} ${m.item}`).join(', ')}`), failedPhase: 'plan_recipe' };

  let tablePos: Vec3 | undefined;
  if (plan.requiresTable) {
    if (args.table) tablePos = resolveTarget(ctx.store, args.table);
    else tablePos = findNearby(ctx.store, 'minecraft:crafting_table', 6);
    if (!tablePos) return { ...fail(tool, hud, 'precondition_failed', 'crafting table required'), failedPhase: 'acquire_table' };
    const opened = await ctx.kernel.useBlock(tablePos, 'up');
    if (!succeeded(opened)) return fail(tool, opened.hud, opened.reason ?? 'precondition_failed', opened.reasonDetail ?? 'could not open table');
    const ready = await waitWindow(ctx, (w) => w !== undefined && w.windowId > 0, 1500);
    if (!ready) return fail(tool, hud, 'insufficient_evidence', 'crafting window did not open');
  } else if (windowState(ctx)?.windowId !== 0) {
    const closed = await ctx.kernel.close();
    if (!succeeded(closed)) return fail(tool, hud, 'precondition_failed', 'could not close window');
  }

  const before = inventory(ctx);
  const beforeCount = itemCount(before, args.item);
  try {
    // Place the whole batch once; the result slot is then shift-clicked `times` times.
    for (const ing of plan.ingredients) {
      const stack = inventory(ctx).find((s) => sameItem(s, ing.item) && s.count >= ing.count);
      if (!stack) throw new Error(`missing ingredient ${ing.item}`);
      await click(ctx, stack.invSlot, 'left');
      for (let i = 0; i < ing.count; i += 1) await ctx.kernel.click(craftSlot(plan, ing.slot, i), 'right');
      await click(ctx, stack.invSlot, 'left');
    }
    for (let round = 0; round < plan.times; round += 1) {
      const out = await ctx.kernel.click(0, 'shift_left');
      if (!succeeded(out)) throw new Error(out.reasonDetail ?? 'craft output rejected');
    }
    await waitInventory(ctx, (inv) => itemCount(inv, args.item) >= beforeCount + count, 2000);
    const after = inventory(ctx);
    const gained = itemCount(after, args.item) - beforeCount;
    if (gained < count) {
      return { tool, effectStatus: 'ambiguous', controlStatus: 'completed', reason: 'effect_not_observed', reasonDetail: `gained ${gained}/${count}`, hud, data: { plan: plan.recipe, after } };
    }
    return ok(tool, hud, { item: args.item, gained, plan: plan.recipe });
  } catch (e) {
    return { ...fail(tool, hud, 'effect_not_observed', String((e as Error)?.message ?? e)), failedPhase: 'open_and_craft' };
  } finally {
    if (windowState(ctx)?.windowId !== 0) await ctx.kernel.close();
  }
}

function craftSlot(plan: { recipe: { width?: number }; ingredients: Array<{ slot?: number }> }, slot: number | undefined, fallback: number): number {
  if (slot !== undefined) return slot + 1;
  return fallback + 1;
}

export async function smeltLoad(
  ctx: L2Context,
  args: { target: Target; input?: { item: string; count?: number }; fuel?: { item: string; count?: number }; watchId?: string },
): Promise<RawExecutionResult> {
  const tool = 'act.work.smelt_load';
  const hud = ctx.hud();
  const pos = resolveTarget(ctx.store, args.target);
  if (!pos) return fail(tool, hud, 'precondition_failed', 'furnace target did not resolve');
  const opened = await ctx.kernel.useBlock(pos, 'up');
  if (!succeeded(opened)) return fail(tool, hud, opened.reason ?? 'precondition_failed', opened.reasonDetail ?? 'could not open furnace');
  const win = await waitWindow(ctx, (w) => w !== undefined && w.windowId > 0, 1500);
  if (!win) return fail(tool, hud, 'insufficient_evidence', 'furnace window did not open');
  try {
    const state = windowState(ctx)!;
    const inputSlot = state.slots.find((s) => s.section === 'input')?.menuSlot;
    const fuelSlot = state.slots.find((s) => s.section === 'fuel')?.menuSlot;
    if (inputSlot === undefined || fuelSlot === undefined) return fail(tool, hud, 'precondition_failed', 'furnace slots missing');
    if (args.input) await loadSlot(ctx, inputSlot, args.input.item, args.input.count ?? 1);
    if (args.fuel) await loadSlot(ctx, fuelSlot, args.fuel.item, args.fuel.count ?? 1);
  } finally {
    await ctx.kernel.close();
  }
  const watchId = args.watchId ?? `smelt:${pos.join(',')}`;
  const ticks = Math.max(1, (args.input?.count ?? 1) * 200);
  ctx.kernel.addWatch(watchId, {
    kind: 'any_of',
    branches: [
      { kind: 'timer', afterTicks: ticks },
      { kind: 'predicate', predicate: { query: { kind: 'match_block', pos: { array: [pos[0], pos[1], pos[2]] }, expect: { object: { id: 'minecraft:furnace', props: { object: { lit: 'false' } } } } } } },
    ],
  }, 'notify');
  return ok(tool, hud, { watchId, expectedTicks: ticks });
}

export async function smeltTake(
  ctx: L2Context,
  args: { target: Target; takeOutput?: boolean; takeInput?: boolean; takeFuel?: boolean },
): Promise<RawExecutionResult> {
  const tool = 'act.work.smelt_take';
  const hud = ctx.hud();
  const pos = resolveTarget(ctx.store, args.target);
  if (!pos) return fail(tool, hud, 'precondition_failed', 'furnace target did not resolve');
  const opened = await ctx.kernel.useBlock(pos, 'up');
  if (!succeeded(opened)) return fail(tool, hud, opened.reason ?? 'precondition_failed', opened.reasonDetail ?? 'could not open furnace');
  const win = await waitWindow(ctx, (w) => w !== undefined && w.windowId > 0, 1500);
  if (!win) return fail(tool, hud, 'insufficient_evidence', 'furnace window did not open');
  try {
    const state = windowState(ctx)!;
    const output = state.slots.find((s) => s.section === 'output')?.menuSlot;
    if (output === undefined) return fail(tool, hud, 'precondition_failed', 'output slot missing');
    const before = inventory(ctx);
    const clicked = await ctx.kernel.click(output, 'shift_left');
    if (!succeeded(clicked)) return fail(tool, hud, 'effect_not_observed', clicked.reasonDetail ?? 'take rejected');
    const after = await waitInventory(ctx, (inv) => inv.length !== before.length || inv.some((s, i) => s.count !== before[i]?.count), 1500);
    if (!after) return { tool, effectStatus: 'ambiguous', controlStatus: 'completed', reason: 'effect_not_observed', reasonDetail: 'output not observed', hud };
    return ok(tool, hud, { resolvedPos: pos });
  } finally {
    await ctx.kernel.close();
  }
}

async function loadSlot(ctx: L2Context, menuSlot: number, item: string, count: number): Promise<void> {
  const stack = inventory(ctx).find((s) => sameItem(s, item));
  if (!stack) throw new Error(`missing ${item}`);
  await click(ctx, stack.invSlot, 'left');
  for (let i = 0; i < count; i += 1) await ctx.kernel.click(menuSlot, 'right');
  await click(ctx, stack.invSlot, 'left');
}

async function waitInventory(ctx: L2Context, pred: (inv: InvItemStack[]) => boolean, ms: number): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (pred(inventory(ctx))) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return pred(inventory(ctx));
}

async function waitWindow(ctx: L2Context, pred: (w: WindowState | undefined) => boolean, ms: number): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (pred(windowState(ctx))) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return pred(windowState(ctx));
}

function findNearby(store: WorldStore, id: string, radius: number): Vec3 | undefined {
  const self = store.self?.value;
  if (!self) return undefined;
  for (let dy = -2; dy <= 2; dy += 1) {
    for (let dz = -radius; dz <= radius; dz += 1) {
      for (let dx = -radius; dx <= radius; dx += 1) {
        const pos: Vec3 = [self.feetCell[0] + dx, self.feetCell[1] + dy, self.feetCell[2] + dz];
        const f = store.blockAt(pos);
        if (!isUnknown(f) && normalizeId(f.value.id) === normalizeId(id)) return pos;
      }
    }
  }
  return undefined;
}

async function waitBlock(ctx: L2Context, pos: Vec3, pred: (spec: BlockSpec) => boolean, ms: number): Promise<BlockSpec | undefined> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const f = ctx.store.blockAt(pos);
    if (!isUnknown(f) && pred(f.value)) return f.value;
    await new Promise((r) => setTimeout(r, 50));
  }
  const f = ctx.store.blockAt(pos);
  return !isUnknown(f) && pred(f.value) ? f.value : undefined;
}

function samePos(a: Vec3, b: Vec3): boolean {
  return a[0] === b[0] && a[1] === b[1] && a[2] === b[2];
}

export async function collect(
  ctx: L2Context,
  args: { radius?: number; filter?: string; maxPickups?: number },
): Promise<RawExecutionResult> {
  const tool = 'act.inv.collect';
  const hud = ctx.hud();
  const radius = Math.max(0, args.radius ?? 8);
  const max = Math.max(1, args.maxPickups ?? 16);
  const self = ctx.store.self?.value;
  if (!self) return fail(tool, hud, 'insufficient_evidence', 'self not observed');
  const drops = ctx.store.entityList()
    .filter((e) => (args.filter ? normalizeId(e.itemDrop?.item ?? '') === normalizeId(args.filter) : e.itemDrop !== undefined))
    .filter((e) => Math.hypot(e.pos[0] - self.pos[0], e.pos[1] - self.pos[1], e.pos[2] - self.pos[2]) <= radius)
    .sort((a, b) => Math.hypot(a.pos[0] - self.pos[0], a.pos[2] - self.pos[2]) - Math.hypot(b.pos[0] - self.pos[0], b.pos[2] - self.pos[2]))
    .slice(0, max);
  const unreachable: Array<{ id: number; item: string; pos: Vec3 }> = [];
  let picked = 0;
  for (const drop of drops) {
    const walked = await ctx.kernel.walk({ kind: 'cell', pos: [Math.floor(drop.pos[0]), Math.floor(drop.pos[1]), Math.floor(drop.pos[2])] }, 1.5);
    if (!succeeded(walked)) {
      unreachable.push({ id: drop.id, item: drop.itemDrop?.item ?? '', pos: drop.pos });
      continue;
    }
    picked += 1;
  }
  return ok(tool, hud, { picked, unreachableDrops: unreachable });
}

export async function farmTill(ctx: L2Context, args: { target: Target }): Promise<RawExecutionResult> {
  const tool = 'act.farm.till';
  const hud = ctx.hud();
  const pos = resolveTarget(ctx.store, args.target);
  if (!pos) return fail(tool, hud, 'precondition_failed', 'target did not resolve');
  const equipped = await equip(ctx, { item: { kind: 'any_of', ids: ['minecraft:wooden_hoe', 'minecraft:stone_hoe', 'minecraft:iron_hoe', 'minecraft:diamond_hoe', 'minecraft:netherite_hoe'] } });
  if (!succeeded(equipped)) return equipped;
  const used = await ctx.kernel.useBlock(pos, 'up');
  if (!succeeded(used)) return fail(tool, hud, used.reason ?? 'effect_not_observed', used.reasonDetail ?? 'till rejected');
  const after = ctx.store.blockAt(pos);
  if (isUnknown(after)) return fail(tool, hud, 'insufficient_evidence', after.reason);
  if (!normalizeId(after.value.id).endsWith('farmland')) return { tool, effectStatus: 'fail', controlStatus: 'completed', reason: 'effect_not_observed', reasonDetail: 'not farmland', hud };
  return ok(tool, hud, { resolvedPos: pos });
}

export async function farmPlant(ctx: L2Context, args: { target: Target; seed: string }): Promise<RawExecutionResult> {
  const tool = 'act.farm.plant';
  const hud = ctx.hud();
  const pos = resolveTarget(ctx.store, args.target);
  if (!pos) return fail(tool, hud, 'precondition_failed', 'target did not resolve');
  const equipped = await equip(ctx, { item: args.seed });
  if (!succeeded(equipped)) return equipped;
  const used = await ctx.kernel.useBlock(pos, 'up');
  if (!succeeded(used)) return fail(tool, hud, used.reason ?? 'effect_not_observed', used.reasonDetail ?? 'plant rejected');
  return ok(tool, hud, { resolvedPos: pos });
}

export async function farmHarvest(ctx: L2Context, args: { target: Target }): Promise<RawExecutionResult> {
  const tool = 'act.farm.harvest';
  const hud = ctx.hud();
  const pos = resolveTarget(ctx.store, args.target);
  if (!pos) return fail(tool, hud, 'precondition_failed', 'target did not resolve');
  const mined = await mineBlock(ctx, { target: { kind: 'cell', pos }, autoApproach: false, breakThrough: false });
  return { ...mined, tool };
}
