// L2 workstation actions: craft, smeltLoad, smeltTake, stripLog, enchant, anvil, and trade.

import type { ItemStackData, Target, Vec3 } from '@mc-agent/schema';
import { isUnknown, normalizeId } from '@mc-agent/schema';
import { planRecipe } from '@mc-agent/world/v2';
import { resolveTarget } from '@mc-agent/kernel';
import type { L2Context, RawExecutionResult } from './types.js';
import {
  AIR, abortedFailure, checkActive, click, clickMenu, closeWindowCleanup, emptySlot, fail, findNearby,
  furnaceRecipeKindFromWindow, inventory, isLogBlock, itemCount, itemTagEntries,
  loadSlot, menuForInv, noOp, ok, sameItem, samePos, sameStack, succeeded, waitForEvent,
  waitInventory, waitWindow, windowState,
} from './shared.js';
import { approach } from './nav.js';
import { placeBlock } from './block.js';
import { equip } from './inv.js';

export async function enchant(
  ctx: L2Context,
  args: { target: Target; item?: string; lapis?: string; option?: number },
): Promise<RawExecutionResult> {
  const tool = 'act.work.enchant';
  const hud = ctx.hud();
  const pos = resolveTarget(ctx.store, args.target);
  if (!pos) return fail(tool, hud, 'precondition_failed', 'enchanting table target did not resolve');
  const approached = await approach(ctx, tool, hud, pos);
  if (approached) return approached;
  const opened = await ctx.kernel.useBlock(pos, 'up');
  if (!succeeded(opened)) return fail(tool, hud, opened.reason ?? 'precondition_failed', opened.reasonDetail ?? 'could not open enchanting table');
  if (!(await waitWindow(ctx, (w) => w !== undefined && w.windowId > 0
    && w.slots.some((s) => s.section === 'enchant_item') && w.slots.some((s) => s.section === 'enchant_lapis'), 1500))) return fail(tool, hud, 'insufficient_evidence', 'enchant window did not open');
  const openedWindowId = windowState(ctx)?.windowId;
  if (openedWindowId === undefined) return fail(tool, hud, 'insufficient_evidence', 'enchant window id missing');
  let completed: RawExecutionResult | undefined;
  try {
    const state = windowState(ctx)!;
    const itemSlot = state.slots.find((s) => s.section === 'enchant_item')?.menuSlot;
    const lapisSlot = state.slots.find((s) => s.section === 'enchant_lapis')?.menuSlot;
    if (itemSlot === undefined || lapisSlot === undefined) return fail(tool, hud, 'precondition_failed', 'enchant slots missing');
    const option = args.option ?? 0;
    const requiredLapis = Math.min(3, Math.max(1, Math.floor(option) + 1));
    const lapisNow = state.slots.find((s) => s.menuSlot === lapisSlot)?.stack;
    if (args.lapis) await loadSlot(ctx, lapisSlot, args.lapis, requiredLapis, openedWindowId);
    else if (!lapisNow || lapisNow.count < requiredLapis) {
      return fail(tool, hud, 'precondition_failed', `option ${option} needs ${requiredLapis} lapis`);
    }
    const lapisBefore = windowState(ctx)?.slots.find((s) => s.menuSlot === lapisSlot)?.stack?.count ?? 0;
    if (lapisBefore < requiredLapis) return fail(tool, hud, 'precondition_failed', `option ${option} needs ${requiredLapis} lapis`);
    if (args.item) await loadSlot(ctx, itemSlot, args.item, 1, openedWindowId);
    const beforeEnchants = JSON.stringify(windowState(ctx)?.slots.find((s) => s.menuSlot === itemSlot)?.stack?.meta?.enchants ?? {});
    const button = await ctx.kernel.button(option, openedWindowId);
    if (!succeeded(button)) return fail(tool, hud, button.reason ?? 'effect_not_observed', button.reasonDetail ?? 'enchant button rejected');
    // The enchantment metadata arrives on a later server window update; do not read the
    // pre-click stack and call it unobservable immediately.
    const enchanted = await waitWindow(ctx, (w) => {
      if (!w || w.windowId === 0) return false;
      const item = w.slots.find((s) => s.menuSlot === itemSlot)?.stack;
      const now = JSON.stringify(item?.meta?.enchants ?? {});
      return !!item && Object.keys(item.meta?.enchants ?? {}).length > 0 && now !== beforeEnchants;
    }, 1500);
    const afterState = windowState(ctx);
    if (!enchanted || !afterState) {
      return { tool, effectStatus: 'ambiguous', controlStatus: 'completed', reason: 'effect_not_observed', reasonDetail: 'enchantment not observed', hud };
    }
    const after = afterState.slots.find((s) => s.menuSlot === itemSlot)?.stack;
    if (!after || Object.keys(after.meta?.enchants ?? {}).length === 0 || JSON.stringify(after.meta?.enchants) === beforeEnchants) {
      return { tool, effectStatus: 'ambiguous', controlStatus: 'completed', reason: 'effect_not_observed', reasonDetail: 'enchantment not observed', hud };
    }
    const lapisAfter = afterState.slots.find((s) => s.menuSlot === lapisSlot)?.stack?.count ?? 0;
    if (lapisAfter > lapisBefore - requiredLapis) {
      return { tool, effectStatus: 'ambiguous', controlStatus: 'completed', reason: 'effect_not_observed', reasonDetail: 'lapis was not consumed for the selected option', hud };
    }
    completed = ok(tool, hud, { item: after.item, enchants: after.meta?.enchants ?? {}, option, lapisBefore, lapisAfter });
    return completed;
  } catch (e) {
    const aborted = abortedFailure(ctx);
    return fail(tool, hud, aborted?.reason ?? 'effect_not_observed', aborted?.detail ?? String((e as Error)?.message ?? e));
  } finally {
    const closed = await closeWindowCleanup(ctx, openedWindowId);
    if (!closed && completed && (completed.effectStatus === 'pass' || completed.effectStatus === 'no_op')) {
      throw new Error('window close not confirmed');
    }
  }
}

export async function anvil(
  ctx: L2Context,
  args: { target: Target; item?: string; material?: string; name?: string; count?: number },
): Promise<RawExecutionResult> {
  const tool = 'act.work.anvil';
  const hud = ctx.hud();
  const pos = resolveTarget(ctx.store, args.target);
  if (!pos) return fail(tool, hud, 'precondition_failed', 'anvil target did not resolve');
  const approached = await approach(ctx, tool, hud, pos);
  if (approached) return approached;
  const opened = await ctx.kernel.useBlock(pos, 'up');
  if (!succeeded(opened)) return fail(tool, hud, opened.reason ?? 'precondition_failed', opened.reasonDetail ?? 'could not open anvil');
  if (!(await waitWindow(ctx, (w) => w !== undefined && w.windowId > 0
    && w.slots.some((s) => s.section === 'anvil_out'), 1500))) return fail(tool, hud, 'insufficient_evidence', 'anvil window did not open');
  const openedWindowId = windowState(ctx)?.windowId;
  if (openedWindowId === undefined) return fail(tool, hud, 'insufficient_evidence', 'anvil window id missing');
  let completed: RawExecutionResult | undefined;
  try {
    const state = windowState(ctx)!;
    const in1 = state.slots.find((s) => s.section === 'anvil_in1')?.menuSlot;
    const in2 = state.slots.find((s) => s.section === 'anvil_in2')?.menuSlot;
    const out = state.slots.find((s) => s.section === 'anvil_out')?.menuSlot;
    if (in1 === undefined || in2 === undefined || out === undefined) return fail(tool, hud, 'precondition_failed', 'anvil slots missing');
    if (args.item) await loadSlot(ctx, in1, args.item, args.count ?? 1, openedWindowId);
    if (args.material) await loadSlot(ctx, in2, args.material, 1, openedWindowId);
    if (args.name) {
      const renamed = await ctx.kernel.rename(args.name, openedWindowId);
      if (!succeeded(renamed)) return fail(tool, hud, renamed.reason ?? 'effect_not_observed', renamed.reasonDetail ?? 'rename rejected');
    }
    const wantedName = args.name;
    const resultReady = await waitWindow(ctx, (w) => {
      if (!w || w.windowId !== openedWindowId) return false;
      const stack = w.slots.find((s) => s.menuSlot === out)?.stack;
      return !!stack && (wantedName === undefined || stack.meta?.customName === wantedName);
    }, 1500);
    const before = inventory(ctx);
    const result = windowState(ctx)?.slots.find((s) => s.menuSlot === out)?.stack;
    if (!resultReady || !result || (wantedName !== undefined && result.meta?.customName !== wantedName)) {
      return { tool, effectStatus: 'ambiguous', controlStatus: 'completed', reason: 'effect_not_observed', reasonDetail: 'anvil output not produced', hud };
    }
    const beforeCount = before.filter((s) => normalizeId(s.item) === normalizeId(result.item)).reduce((n, s) => n + s.count, 0);
    const clicked = await ctx.kernel.click(out, 'shift_left', undefined, openedWindowId);
    if (!succeeded(clicked)) return fail(tool, hud, 'effect_not_observed', clicked.reasonDetail ?? 'anvil output rejected');
    const after = await waitInventory(ctx, (inv) => {
      const total = inv.filter((s) => normalizeId(s.item) === normalizeId(result.item)).reduce((n, s) => n + s.count, 0);
      if (total < beforeCount + result.count) return false;
      const name = result.meta?.customName;
      return name === undefined || inv.some((s) => normalizeId(s.item) === normalizeId(result.item) && s.meta?.customName === name);
    }, 1500);
    if (!after) return { tool, effectStatus: 'ambiguous', controlStatus: 'completed', reason: 'effect_not_observed', reasonDetail: 'anvil output not observed', hud };
    completed = ok(tool, hud, { result });
    return completed;
  } catch (e) {
    const aborted = abortedFailure(ctx);
    return fail(tool, hud, aborted?.reason ?? 'effect_not_observed', aborted?.detail ?? String((e as Error)?.message ?? e));
  } finally {
    const closed = await closeWindowCleanup(ctx, openedWindowId);
    if (!closed && completed && (completed.effectStatus === 'pass' || completed.effectStatus === 'no_op')) {
      throw new Error('window close not confirmed');
    }
  }
}

export async function trade(
  ctx: L2Context,
  args: { target?: Target; entityId?: number; index: number },
): Promise<RawExecutionResult> {
  const tool = 'act.work.trade';
  const hud = ctx.hud();
  let entityId = args.entityId;
  if (entityId === undefined && args.target?.kind === 'entity') {
    if (args.target.id !== undefined) {
      entityId = args.target.id;
    } else {
      const selfPos = ctx.store.self?.value?.pos;
      const radius = args.target.radius ?? 16;
      const wantedType = args.target.type ? normalizeId(args.target.type) : undefined;
      const match = ctx.store.entityList()
        .filter((e) => (!wantedType || normalizeId(e.type) === wantedType)
          && (!selfPos || Math.hypot(e.pos[0] - selfPos[0], e.pos[1] - selfPos[1], e.pos[2] - selfPos[2]) <= radius))
        .sort((a, b) => {
          if (!selfPos) return a.id - b.id;
          return Math.hypot(a.pos[0] - selfPos[0], a.pos[1] - selfPos[1], a.pos[2] - selfPos[2])
            - Math.hypot(b.pos[0] - selfPos[0], b.pos[1] - selfPos[1], b.pos[2] - selfPos[2]);
        })[0];
      if (!match) return fail(tool, hud, 'insufficient_evidence', 'trade entity target did not match any observed entity');
      entityId = match.id;
    }
  }
  if (entityId === undefined) return fail(tool, hud, 'precondition_failed', 'trade needs entityId or entity target');
  const entityPos = resolveTarget(ctx.store, { kind: 'entity', id: entityId });
  if (!entityPos) return fail(tool, hud, 'insufficient_evidence', 'trade entity is not observed');
  const approached = await approach(ctx, tool, hud, entityPos, 2.8, 3.0);
  if (approached) return approached;
  const used = await ctx.kernel.useEntity(entityId);
  if (!succeeded(used)) return fail(tool, hud, used.reason ?? 'precondition_failed', used.reasonDetail ?? 'could not open trade');
  if (!(await waitWindow(ctx, (w) => w !== undefined && w.windowId > 0
    && w.slots.some((s) => s.section === 'trade_out'), 1500))) return fail(tool, hud, 'insufficient_evidence', 'trade window did not open');
  const openedWindowId = windowState(ctx)?.windowId;
  if (openedWindowId === undefined) return fail(tool, hud, 'insufficient_evidence', 'trade window id missing');
  let completed: RawExecutionResult | undefined;
  try {
    const state = windowState(ctx)!;
    const offer = state.merchant?.offers[args.index];
    if (!offer) return fail(tool, hud, 'precondition_failed', `trade offer ${args.index} missing`);
    if (offer.uses >= offer.maxUses) return fail(tool, hud, 'precondition_failed', `trade offer ${args.index} is sold out`);
    const original = inventory(ctx);
    const destination = emptySlot(original, new Set());
    if (destination === undefined || state.carried !== null) {
      return fail(tool, hud, 'precondition_failed', 'trade requires an empty inventory slot and cursor');
    }
    const out = state.slots.find((s) => s.section === 'trade_out')?.menuSlot;
    if (out === undefined) return fail(tool, hud, 'precondition_failed', 'trade output slot missing');
    const in1 = state.slots.find((s) => s.section === 'trade_in1')?.menuSlot;
    const in2 = state.slots.find((s) => s.section === 'trade_in2')?.menuSlot;
    const selected = await ctx.kernel.trade(args.index, openedWindowId);
    if (!succeeded(selected)) return fail(tool, hud, selected.reason ?? 'effect_not_observed', selected.reasonDetail ?? 'trade selection rejected');
    // The select ACK only proves a packet was written. Require the same menu's input
    // costs and output to match the offer before taking anything; this also permits an
    // equal-valued refresh while rejecting a stale output from the previously selected offer.
    const outReady = await waitWindow(ctx, (w) => {
      if (!w || w.windowId !== openedWindowId) return false;
      const stack = w.slots.find((s) => s.menuSlot === out)?.stack;
      if (!stack || !sameStack(stack, offer.result) || stack.count !== offer.result.count) return false;
      const costOk = (slot: number | undefined, cost: { item: string; count: number } | undefined): boolean => {
        if (slot === undefined) return true;
        const now = w.slots.find((s) => s.menuSlot === slot)?.stack;
        if (!cost) return !now;
        return !!now && normalizeId(now.item) === normalizeId(cost.item) && now.count >= cost.count;
      };
      return costOk(in1, offer.costA) && costOk(in2, offer.costB);
    }, 1500);
    const outputStack = windowState(ctx)?.slots.find((s) => s.menuSlot === out)?.stack;
    if (!outReady || !outputStack || !sameStack(outputStack, offer.result) || outputStack.count !== offer.result.count) {
      return { tool, effectStatus: 'ambiguous', controlStatus: 'completed', reason: 'effect_not_observed', reasonDetail: 'trade output not produced', hud };
    }
    // Selecting a vanilla offer can load enough payment for multiple trades.
    // A normal click takes one result, unlike a shift-click on the output.
    await clickMenu(ctx, out, 'left', undefined, openedWindowId);
    if (!(await waitWindow(ctx, (w) => w?.windowId === openedWindowId && !!w.carried &&
      sameStack(w.carried, outputStack) && w.carried.count === outputStack.count, 1500))) {
      return fail(tool, hud, 'effect_not_observed', 'trade result was not observed on cursor');
    }
    await click(ctx, destination, 'left', undefined, openedWindowId);
    const after = await waitInventory(ctx, (inv) => {
      const saved = inv.find((s) => s.invSlot === destination);
      return !!saved && sameStack(saved, outputStack) && saved.count === outputStack.count;
    }, 1500);
    if (!after) return { tool, effectStatus: 'ambiguous', controlStatus: 'completed', reason: 'effect_not_observed', reasonDetail: 'trade result not observed', hud };
    completed = ok(tool, hud, { result: outputStack, uses: offer.uses });
    return completed;
  } catch (e) {
    const aborted = abortedFailure(ctx);
    return fail(tool, hud, aborted?.reason ?? 'effect_not_observed', aborted?.detail ?? String((e as Error)?.message ?? e));
  } finally {
    const closed = await closeWindowCleanup(ctx, openedWindowId);
    if (!closed && completed && (completed.effectStatus === 'pass' || completed.effectStatus === 'no_op')) {
      throw new Error('window close not confirmed');
    }
  }
}

export async function craft(
  ctx: L2Context,
  args: { item: string; count?: number; table?: Target; autoPlaceTable?: boolean; recipeIndex?: number; preferIngredients?: string[] },
): Promise<RawExecutionResult> {
  const tool = 'act.work.craft';
  const hud = ctx.hud();
  const count = Math.max(1, args.count ?? 1);
  const recipes = await ctx.store.recipes(args.item);
  if (isUnknown(recipes)) return fail(tool, hud, 'insufficient_evidence', recipes.reason);
  const plan = planRecipe(recipes.value, inventory(ctx), args.item, count, {
    ...(args.recipeIndex !== undefined ? { recipeIndex: args.recipeIndex } : {}),
    ...(args.preferIngredients !== undefined ? { preferIngredients: args.preferIngredients } : {}),
  });
  if (!plan) {
    const msg = args.recipeIndex !== undefined
      ? `invalid or non-matching recipeIndex ${args.recipeIndex} for ${args.item}`
      : `no recipe for ${args.item}`;
    return { ...fail(tool, hud, 'precondition_failed', msg), failedPhase: 'plan_recipe' };
  }
  if (plan.missing.length > 0) return { ...fail(tool, hud, 'precondition_failed', `missing ${plan.missing.map((m) => `${m.need - m.have} ${m.item}`).join(', ')}`), failedPhase: 'plan_recipe' };

  let tablePos: Vec3 | undefined;
  let openedWindowId: number | undefined;
  if (plan.requiresTable) {
    if (args.table) tablePos = resolveTarget(ctx.store, args.table);
    else tablePos = findNearby(ctx.store, 'minecraft:crafting_table', 6);
    if (!tablePos && args.autoPlaceTable) {
      const table = inventory(ctx).find((s) => normalizeId(s.item) === 'minecraft:crafting_table');
      if (table) {
        const self = ctx.store.self?.value;
        if (self) {
          for (const d of [[1,0,0],[-1,0,0],[0,0,1],[0,0,-1],[1,0,1],[-1,0,1],[1,0,-1],[-1,0,-1]] as const) {
            const p: Vec3 = [self.feetCell[0] + d[0], self.feetCell[1], self.feetCell[2] + d[2]];
            const f = ctx.store.blockAt(p);
            if (isUnknown(f) || !AIR.has(normalizeId(f.value.id))) continue;
            const placed = await placeBlock(ctx, { target: { kind: 'cell', pos: p }, block: { id: 'minecraft:crafting_table' }, autoApproach: false });
            if (succeeded(placed)) { tablePos = p; break; }
          }
        }
      }
    }
    if (!tablePos) return { ...fail(tool, hud, 'precondition_failed', 'crafting table required'), failedPhase: 'acquire_table' };
    const approached = await approach(ctx, tool, hud, tablePos);
    if (approached) return { ...approached, failedPhase: 'acquire_table' };
    const opened = await ctx.kernel.useBlock(tablePos, 'up');
    if (!succeeded(opened)) return { ...fail(tool, opened.hud, opened.reason ?? 'precondition_failed', opened.reasonDetail ?? 'could not open table'), failedPhase: 'acquire_table' };
    const ready = await waitWindow(ctx, (w) => w !== undefined && w.windowId > 0
      && w.slots.some((s) => s.section === 'craft_out'), 1500);
    if (!ready) return { ...fail(tool, hud, 'insufficient_evidence', 'crafting window did not open'), failedPhase: 'acquire_table' };
    openedWindowId = windowState(ctx)?.windowId;
    // Opening a menu can deliver window_id before the player inventory snapshot; wait for
    // the authoritative player-side stacks before planning clicks.
    await waitForEvent(ctx, ['inventory_changed', 'window_changed', 'self_tick'], () => inventory(ctx).length > 0, 1000);
  } else if (windowState(ctx)?.windowId !== 0) {
    const currentId = windowState(ctx)?.windowId;
    const closed = await closeWindowCleanup(ctx, currentId);
    if (!closed) return fail(tool, hud, 'precondition_failed', 'could not close window');
  }
  if (openedWindowId === undefined) openedWindowId = windowState(ctx)?.windowId ?? 0;

  const before = inventory(ctx);
  const beforeCount = itemCount(before, args.item);
  let lastResult: RawExecutionResult | undefined;
  try {
    // Place each recipe position once; a position may require several items and those
    // items may arrive as several inventory stacks. Keep the cursor return in a finally
    // so a rejected grid click cannot leave items held.
    const activeWin = windowState(ctx);
    const craftInSlots = activeWin?.slots
      .filter((s) => s.section === 'craft_in')
      .map((s) => s.menuSlot)
      .sort((a, b) => a - b) ?? [];
    const craftOutSlot = activeWin?.slots.find((s) => s.section === 'craft_out')?.menuSlot ?? 0;
    for (const [index, ing] of plan.ingredients.entries()) {
      checkActive(ctx);
      const targetSlot = craftSlot(plan, ing.slot, index, craftInSlots);
      // Reuse the same window-slot confirmation as furnace loading: each source stack
      // must leave the cursor and land in the grid slot before the next stack is chosen.
      await loadSlot(ctx, targetSlot, ing.item, ing.count, openedWindowId);
    }
    // shift-click the output once; vanilla expands that one receipt into as many
    // crafts as the grouped grid ingredients allow. Clicking once per craft would
    // return a partial product for a batched request and inflate the click budget.
    await clickMenu(ctx, craftOutSlot, 'shift_left', undefined, openedWindowId);
    await waitInventory(ctx, (inv) => itemCount(inv, args.item) >= beforeCount + count, 2000);
    const after = inventory(ctx);
    const gained = itemCount(after, args.item) - beforeCount;
    if (gained < count) {
      lastResult = {
        tool,
        effectStatus: 'ambiguous',
        controlStatus: 'completed',
        reason: 'effect_not_observed',
        reasonDetail: `gained ${gained}/${count}`,
        hud,
        data: { recipeIndex: plan.recipeIndex, ...(plan.recipeId ? { recipeId: plan.recipeId } : {}), plan: plan.recipe, after },
      };
      return lastResult;
    }
    lastResult = ok(tool, hud, {
      item: args.item,
      gained,
      recipeIndex: plan.recipeIndex,
      ...(plan.recipeId ? { recipeId: plan.recipeId } : {}),
      plan: plan.recipe,
    });
    return lastResult;
  } catch (e) {
    const aborted = abortedFailure(ctx);
    lastResult = {
      ...fail(tool, hud, aborted?.reason ?? 'effect_not_observed', aborted?.detail ?? String((e as Error)?.message ?? e)),
      failedPhase: 'open_and_craft',
    };
    return lastResult;
  } finally {
    const closed = await closeWindowCleanup(ctx, openedWindowId);
    if (!closed) {
      if (lastResult?.reason) return lastResult;
      const aborted = abortedFailure(ctx);
      if (aborted) {
        return {
          ...fail(tool, hud, aborted.reason, aborted.detail),
          failedPhase: 'close_window',
          ...(lastResult?.data !== undefined ? { data: lastResult.data } : {}),
        };
      }
      if (!lastResult || lastResult.effectStatus === 'pass' || lastResult.effectStatus === 'no_op') {
        const base = lastResult ?? fail(tool, hud, 'effect_not_observed', 'window close not confirmed');
        const data = typeof base.data === 'object' && base.data !== null ? base.data : {};
        return {
          ...base,
          effectStatus: 'ambiguous',
          controlStatus: 'completed',
          reason: 'effect_not_observed',
          reasonDetail: 'window close not confirmed',
          data: { ...data, windowClosed: false },
          failedPhase: 'close_window',
        };
      }
    }
  }
}

function craftSlot(
  plan: { recipe: { width?: number }; requiresTable?: boolean },
  slot: number | undefined,
  fallback: number,
  craftInSlots: readonly number[] = [],
): number {
  const grid = plan.requiresTable ? 3 : 2;
  const gridIdx = slot !== undefined
    ? Math.floor(slot / (plan.recipe.width ?? grid)) * grid + (slot % (plan.recipe.width ?? grid))
    : fallback;
  return craftInSlots[gridIdx] ?? (1 + gridIdx);
}

export async function smeltLoad(
  ctx: L2Context,
  args: {
    target: Target;
    input?: { item: string; count?: number };
    fuel?: { item: string; count?: number };
    watch?: false | { id?: string; policy?: 'notify' | 'preempt' };
    mode?: 'add' | 'ensure_at_least';
  },
): Promise<RawExecutionResult> {
  const tool = 'act.work.smelt_load';
  const hud = ctx.hud();
  const pos = resolveTarget(ctx.store, args.target);
  if (!pos) return fail(tool, hud, 'precondition_failed', 'furnace target did not resolve');
  const target = ctx.store.blockAt(pos);
  if (isUnknown(target)) return fail(tool, hud, 'insufficient_evidence', target.reason);
  const blockId = normalizeId(target.value.id);
  const approached = await approach(ctx, tool, hud, pos);
  if (approached) return approached;
  const opened = await ctx.kernel.useBlock(pos, 'up');
  if (!succeeded(opened)) return fail(tool, hud, opened.reason ?? 'precondition_failed', opened.reasonDetail ?? 'could not open furnace');
  const win = await waitWindow(ctx, (w) => w !== undefined && w.windowId > 0
    && w.slots.some((s) => s.section === 'input') && w.slots.some((s) => s.section === 'fuel'), 1500);
  if (!win) return fail(tool, hud, 'insufficient_evidence', 'furnace window did not open');
  const openedWindow = windowState(ctx);
  const openedWindowId = openedWindow?.windowId;
  if (openedWindowId === undefined) return fail(tool, hud, 'insufficient_evidence', 'furnace window id missing');
  const recipeKind = furnaceRecipeKindFromWindow(openedWindow!.type, blockId);
  const furnace = { id: blockId, recipeKind };
  let loadedInput = args.input?.count ?? 0;
  let observedInput: { item: string; count: number } | undefined;
  let observedFuel: { item: string; count: number } | undefined;
  let cleanupOk = true;
  try {
    const state = windowState(ctx)!;
    const inputSlot = state.slots.find((s) => s.section === 'input')?.menuSlot;
    const fuelSlot = state.slots.find((s) => s.section === 'fuel')?.menuSlot;
    if (inputSlot === undefined || fuelSlot === undefined) return fail(tool, hud, 'precondition_failed', 'furnace slots missing');
    const mode = args.mode ?? 'ensure_at_least';
    const existingInput = state.slots.find((s) => s.menuSlot === inputSlot)?.stack?.count ?? 0;
    const existingFuel = state.slots.find((s) => s.menuSlot === fuelSlot)?.stack?.count ?? 0;
    const targetInput = mode === 'add' ? existingInput + (args.input?.count ?? 0) : (args.input?.count ?? 1);
    const targetFuel = mode === 'add' ? existingFuel + (args.fuel?.count ?? 0) : (args.fuel?.count ?? 1);
    if (args.input) await loadSlot(ctx, inputSlot, args.input.item, args.input.count ?? 1, openedWindowId, mode);
    const fuelConsumed = args.fuel
      ? await loadSlot(ctx, fuelSlot, args.fuel.item, args.fuel.count ?? 1, openedWindowId, mode, (before, now) =>
          (now.furnace?.litTime ?? 0) > (before.furnace?.litTime ?? 0)
          || (now.furnace?.cookProgress ?? 0) > (before.furnace?.cookProgress ?? 0))
      : 0;
    const fuelReached = (stack: ItemStackData | null | undefined) => !args.fuel ||
      (stack == null || sameItem(stack, args.fuel.item)) && (stack?.count ?? 0) + fuelConsumed >= targetFuel;
    const filled = await waitWindow(ctx, (w) => {
      if (!w || w.windowId !== openedWindowId || w.carried !== null) return false;
      const inStack = w.slots.find((s) => s.menuSlot === inputSlot)?.stack;
      const fuelStack = w.slots.find((s) => s.menuSlot === fuelSlot)?.stack;
      const okInput = !args.input || (!!inStack && sameItem(inStack, args.input.item) && inStack.count >= targetInput);
      return okInput && fuelReached(fuelStack);
    }, 2000);
    if (!filled) return fail(tool, hud, 'effect_not_observed', 'furnace load was not confirmed');
    const after = windowState(ctx);
    if (!after || after.windowId !== openedWindowId) return fail(tool, hud, 'insufficient_evidence', 'furnace window changed after loading');
    const inNow = after.slots.find((s) => s.menuSlot === inputSlot)?.stack;
    loadedInput = inNow?.count ?? loadedInput;
    if (inNow) observedInput = { item: inNow.item, count: inNow.count };
    const fuelNow = after.slots.find((s) => s.menuSlot === fuelSlot)?.stack;
    if (fuelNow) observedFuel = { item: fuelNow.item, count: fuelNow.count };
    if (args.input && (!inNow || !sameItem(inNow, args.input.item) || inNow.count < targetInput)) {
      return fail(tool, hud, 'effect_not_observed', 'input slot did not reach requested count');
    }
    if (!fuelReached(fuelNow)) {
      return fail(tool, hud, 'effect_not_observed', 'fuel slot did not reach requested count');
    }
    if (after.carried !== null) return fail(tool, hud, 'effect_not_observed', 'cursor not empty after loading furnace');
  } catch (e) {
    const message = String((e as Error)?.message ?? e);
    return fail(tool, hud, /already holds|missing|no empty/.test(message) ? 'precondition_failed' : 'effect_not_observed', message);
  } finally {
    cleanupOk = await closeWindowCleanup(ctx, openedWindowId);
  }
  if (!cleanupOk) return fail(tool, hud, 'effect_not_observed', 'furnace window close was not confirmed');

  const loadedSummary = {
    furnace: furnace.id,
    recipeKind: furnace.recipeKind,
    loadedInput,
    ...(observedInput ? { input: observedInput } : {}),
    ...(observedFuel ? { fuel: observedFuel } : {}),
  };

  const sessionWatch = ctx.defaults?.smeltWatch;
  const recipeItem = observedInput?.item ?? args.input?.item;
  if (args.watch === false || (args.watch === undefined && sessionWatch === false) || (!args.watch && !recipeItem)) {
    return ok(tool, hud, { ...loadedSummary, watchRegistered: false });
  }

  const watchId = args.watch?.id ?? `smelt:${pos.join(',')}:${Date.now()}`;
  const policy = args.watch?.policy ?? (sessionWatch ? sessionWatch.policy : 'notify');
  let cookingTicks: number | undefined;
  if (recipeItem) {
    const rec = await ctx.kernel.recipes(recipeItem, { includeSmelting: true, byIngredient: true });
    if (succeeded(rec)) {
      const recipes = (rec.data as { recipes?: Array<{ kind: string; recipeType?: string; cookingTicks?: number }> } | undefined)?.recipes ?? [];
      const exact = recipes.find((r) => r.kind === furnace.recipeKind || r.recipeType === furnace.recipeKind);
      const found = exact?.cookingTicks ?? recipes.find((r) => typeof r.cookingTicks === 'number' && r.cookingTicks > 0)?.cookingTicks;
      if (typeof found === 'number' && Number.isFinite(found) && found > 0) {
        cookingTicks = found;
      }
    }
  }
  if (cookingTicks === undefined) {
    return {
      tool,
      effectStatus: 'ambiguous',
      controlStatus: 'completed',
      reason: 'insufficient_evidence',
      reasonDetail: 'authoritative cookingTicks unavailable; watch not registered',
      hud,
      data: { ...loadedSummary, watchRegistered: false },
    };
  }
  const ticks = Math.max(1, Math.max(1, loadedInput) * cookingTicks);
  const watchRes = ctx.kernel.addWatch(watchId, {
    kind: 'any_of',
    branches: [
      { kind: 'timer', afterTicks: ticks },
      { kind: 'predicate', predicate: { query: { kind: 'match_block', pos: { array: [pos[0], pos[1], pos[2]] }, expect: { object: { id: furnace.id, props: { object: { lit: 'false' } } } } } } },
    ],
  }, policy);
  if (!succeeded(watchRes)) {
    return {
      tool,
      effectStatus: 'ambiguous',
      controlStatus: 'completed',
      reason: watchRes.reason ?? 'precondition_failed',
      reasonDetail: watchRes.reasonDetail ?? 'failed to register furnace watch',
      hud,
      data: { ...loadedSummary, watchRegistered: false },
    };
  }
  return ok(tool, hud, { ...loadedSummary, watchId, policy, expectedTicks: ticks, cookingTicks, watchRegistered: true });
}

export async function smeltTake(
  ctx: L2Context,
  args: { target: Target; takeOutput?: boolean; takeInput?: boolean; takeFuel?: boolean },
): Promise<RawExecutionResult> {
  const tool = 'act.work.smelt_take';
  const hud = ctx.hud();
  const pos = resolveTarget(ctx.store, args.target);
  if (!pos) return fail(tool, hud, 'precondition_failed', 'furnace target did not resolve');
  const target = ctx.store.blockAt(pos);
  if (isUnknown(target)) return fail(tool, hud, 'insufficient_evidence', target.reason);
  const approached = await approach(ctx, tool, hud, pos);
  if (approached) return approached;
  const opened = await ctx.kernel.useBlock(pos, 'up');
  if (!succeeded(opened)) return fail(tool, hud, opened.reason ?? 'precondition_failed', opened.reasonDetail ?? 'could not open furnace');
  const win = await waitWindow(ctx, (w) => w !== undefined && w.windowId > 0
    && w.slots.some((s) => s.section === 'output'), 1500);
  if (!win) return fail(tool, hud, 'insufficient_evidence', 'furnace window did not open');
  const openedWindowId = windowState(ctx)?.windowId;
  if (openedWindowId === undefined) return fail(tool, hud, 'insufficient_evidence', 'furnace window id missing');
  let completed: RawExecutionResult | undefined;
  try {
    const state = windowState(ctx)!;
    const sectionSlot = (section: 'output' | 'input' | 'fuel'): number | undefined => state.slots.find((s) => s.section === section)?.menuSlot;
    const before = inventory(ctx);
    const countOf = (inv: typeof before, item: string) => inv.filter((s) => normalizeId(s.item) === normalizeId(item)).reduce((n, s) => n + s.count, 0);
    const wanted: Array<{ section: 'output' | 'input' | 'fuel'; take: boolean }> = [
      { section: 'output', take: args.takeOutput !== false },
      { section: 'input', take: args.takeInput === true },
      { section: 'fuel', take: args.takeFuel === true },
    ];
    const taken: Array<{ section: string; item: string; count: number }> = [];
    for (const entry of wanted) {
      if (!entry.take) continue;
      const slot = sectionSlot(entry.section);
      if (slot === undefined) continue;
      const stack = state.slots.find((s) => s.menuSlot === slot)?.stack;
      if (!stack) continue;
      const clicked = await ctx.kernel.click(slot, 'shift_left', undefined, openedWindowId);
      if (!succeeded(clicked)) return fail(tool, hud, 'effect_not_observed', clicked.reasonDetail ?? `take ${entry.section} rejected`);
      await waitInventory(ctx, (inv) => countOf(inv, stack.item) > countOf(before, stack.item), 1500);
      const delta = countOf(inventory(ctx), stack.item) - countOf(before, stack.item);
      if (delta <= 0) return { tool, effectStatus: 'ambiguous', controlStatus: 'completed', reason: 'effect_not_observed', reasonDetail: `${entry.section} output not observed`, hud };
      taken.push({ section: entry.section, item: stack.item, count: delta });
    }
    completed = taken.length === 0 ? noOp(tool, hud, { resolvedPos: pos, taken }) : ok(tool, hud, { resolvedPos: pos, taken });
    return completed;
  } catch (e) {
    const aborted = abortedFailure(ctx);
    return fail(tool, hud, aborted?.reason ?? 'effect_not_observed', aborted?.detail ?? String((e as Error)?.message ?? e));
  } finally {
    const closed = await closeWindowCleanup(ctx, openedWindowId);
    if (!closed && completed && (completed.effectStatus === 'pass' || completed.effectStatus === 'no_op')) {
      throw new Error('window close not confirmed');
    }
  }
}

export async function stripLog(
  ctx: L2Context,
  args: { target: Target; autoApproach?: boolean; allowModifyApproach?: boolean },
): Promise<RawExecutionResult> {
  const tool = 'act.work.strip';
  const hud = ctx.hud();
  const pos = resolveTarget(ctx.store, args.target);
  if (!pos) return fail(tool, hud, 'precondition_failed', 'log target did not resolve');
  const before = ctx.store.blockAt(pos);
  if (isUnknown(before)) return fail(tool, hud, 'insufficient_evidence', before.reason);
  const beforeId = normalizeId(before.value.id);
  if (!isLogBlock(ctx, beforeId)) {
    return fail(tool, hud, 'precondition_failed', `target is not in *:logs tag: ${beforeId}`);
  }
  if (args.autoApproach !== false) {
    const approached = await approach(ctx, tool, hud, pos, 3.5, 4.5, args.allowModifyApproach === true);
    if (approached) return approached;
  }
  if (itemTagEntries(ctx, 'minecraft:axes').length === 0) {
    return fail(tool, hud, 'insufficient_evidence', 'minecraft:axes tag not available');
  }
  const equipped = await equip(ctx, { item: { kind: 'tag', tag: 'minecraft:axes' } });
  if (!succeeded(equipped)) return equipped;
  const ray = await ctx.store.raycast({ targetPos: pos, maxDistance: 4.5 });
  if (isUnknown(ray)) return fail(tool, hud, 'insufficient_evidence', ray.reason);
  if (!ray.value.block || !samePos(ray.value.block.pos, pos)) return fail(tool, hud, 'blocked_by_obstacle', 'log is not directly visible');
  if (!ctx.selfName) return { tool, effectStatus: 'unobservable', controlStatus: 'completed', reason: 'attribution_uncertain', reasonDetail: 'self actor is not configured', hud };
  if (!ctx.diff) return { tool, effectStatus: 'unobservable', controlStatus: 'completed', reason: 'insufficient_evidence', reasonDetail: 'completion diff is unavailable', hud };
  // Bind the observation boundary before the interaction; the confirmation loop reads
  // both the target's current authoritative state and the same delta's target event.
  const checkpoint = ctx.diff.checkpoint();
  const used = await ctx.kernel.useBlock(pos, ray.value.block.face);
  if (!succeeded(used)) {
    return {
      ...used,
      tool,
      hud: used.hud ?? hud,
    };
  }
  let resolved: RawExecutionResult | undefined;
  let lastId = beforeId;
  await waitForEvent(
    ctx,
    ['block_changed', 'self_tick'],
    () => {
      if (ctx.signal.aborted) {
        const aborted = abortedFailure(ctx);
        resolved = { ...fail(tool, hud, aborted?.reason ?? 'cancelled', aborted?.detail ?? 'strip cancelled'), controlStatus: 'interrupted' };
        return true;
      }
      const delta = ctx.diff!.diff(checkpoint);
      if (delta.incomplete || delta.blocks.truncated) {
        resolved = { tool, effectStatus: 'unobservable', controlStatus: 'completed', reason: 'insufficient_evidence', reasonDetail: 'strip confirmation has an evidence gap', hud };
        return true;
      }
      const current = ctx.store.blockAt(pos);
      if (!isUnknown(current)) lastId = normalizeId(current.value.id);
      const change = delta.blocks.changes.find((entry) => samePos(entry.pos, pos));
      if (change) {
        const afterId = normalizeId(change.after.id);
        if (normalizeId(change.before.id) !== beforeId || change.actor !== ctx.selfName) {
          resolved = { tool, effectStatus: 'unobservable', controlStatus: 'completed', reason: 'attribution_uncertain', reasonDetail: `target event ${normalizeId(change.before.id)}->${afterId} by ${change.actor ?? 'unknown'}`, hud };
          return true;
        }
        if (afterId === beforeId || !isLogBlock(ctx, afterId)) {
          resolved = { tool, effectStatus: 'fail', controlStatus: 'completed', reason: 'effect_not_observed', reasonDetail: `target changed to non-log ${afterId}`, hud };
          return true;
        }
        if (!isUnknown(current) && normalizeId(current.value.id) === afterId) {
          const result = ok(tool, hud, { resolvedPos: pos, block: current.value, from: before.value.id });
          result.evidence = [{ claim: 'state_changed', source: 'authoritative', value: true }];
          resolved = result;
          return true;
        }
      }
      return false;
    },
    1500,
  );
  if (resolved) return resolved;
  if (ctx.signal.aborted) {
    const aborted = abortedFailure(ctx);
    return { ...fail(tool, hud, aborted?.reason ?? 'cancelled', aborted?.detail ?? 'strip cancelled'), controlStatus: 'interrupted' };
  }
  if (lastId !== beforeId && !isLogBlock(ctx, lastId)) {
    return { tool, effectStatus: 'fail', controlStatus: 'completed', reason: 'effect_not_observed', reasonDetail: `target is ${lastId}`, hud };
  }
  return { tool, effectStatus: 'unobservable', controlStatus: 'completed', reason: 'insufficient_evidence', reasonDetail: `target ${beforeId} did not strip`, hud };
}

/**
 * Universal generic GUI workstation driver: operates brewing stands, stonecutters,
 * grindstones, smithing tables, looms, cartography tables, beacons, and modded machines
 * strictly through server-exposed WindowState slot roles, sections, buttons, and dataSlots.
 */
export async function station(
  ctx: L2Context,
  args: {
    target: Target;
    inputs?: Array<{ item: string; count?: number; slot?: number; section?: string; mode?: 'add' | 'ensure_at_least' }>;
    button?: number;
    buttons?: number[];
    selectOutputItem?: string;
    rename?: string;
    waitOutput?: { slot?: number; section?: string; item?: string; timeoutMs?: number };
    waitDataSlot?: { index: number; eq?: number; min?: number; max?: number; timeoutMs?: number };
    take?: boolean | Array<{ slot?: number; section?: string; count?: number }>;
    close?: boolean;
    autoApproach?: boolean;
  },
): Promise<RawExecutionResult> {
  const tool = 'act.work.station';
  const hud = ctx.hud();
  const pos = resolveTarget(ctx.store, args.target);
  if (!pos) return fail(tool, hud, 'precondition_failed', 'workstation target did not resolve');
  if (args.autoApproach !== false) {
    const approached = await approach(ctx, tool, hud, pos);
    if (approached) return approached;
  }
  const opened = await ctx.kernel.useBlock(pos, 'up');
  if (!succeeded(opened)) {
    return fail(tool, hud, opened.reason ?? 'precondition_failed', opened.reasonDetail ?? 'could not open workstation');
  }
  const winReady = await waitWindow(ctx, (w) => w !== undefined && w.windowId > 0, 1500);
  if (!winReady) return fail(tool, hud, 'insufficient_evidence', 'workstation window did not open');
  const openedWindow = windowState(ctx)!;
  const openedWindowId = openedWindow.windowId;
  const shouldClose = args.close !== false;
  let completed: RawExecutionResult | undefined;

  try {
    const usedInputSlots = new Set<number>();
    const loaded: Array<{ slot: number; item: string; count: number }> = [];

    // 1. Dynamically resolve and load input slots.
    for (const inp of args.inputs ?? []) {
      checkActive(ctx);
      const state = windowState(ctx);
      if (!state || state.windowId !== openedWindowId) throw new Error('workstation window closed during input load');
      let targetSlot = inp.slot;
      if (targetSlot === undefined) {
        const candidates = state.slots.filter((s) => {
          if (s.invIndex !== undefined || s.active === false) return false;
          if (s.slotRole === 'output') return false;
          if (inp.section && s.section !== inp.section) return false;
          if (s.stack && !sameItem(s.stack, inp.item)) return false;
          return true;
        });
        const unused = candidates.find((s) => !usedInputSlots.has(s.menuSlot));
        targetSlot = (unused ?? candidates[0])?.menuSlot;
      }
      if (targetSlot === undefined) {
        return fail(tool, hud, 'precondition_failed', `no compatible input slot for ${inp.item}${inp.section ? ` in section ${inp.section}` : ''} (${state.type})`);
      }
      usedInputSlots.add(targetSlot);
      const slotMeta = state.slots.find((s) => s.menuSlot === targetSlot);
      const isFuelSlot = slotMeta?.slotRole === 'fuel' || slotMeta?.section === 'fuel' || slotMeta?.section === 'brewing_fuel';
      const consumedCheck = isFuelSlot
        ? (before: NonNullable<ReturnType<typeof windowState>>, now: NonNullable<ReturnType<typeof windowState>>) =>
            (now.brewing?.fuel ?? 0) > (before.brewing?.fuel ?? 0)
            || (now.furnace?.litTime ?? 0) > (before.furnace?.litTime ?? 0)
            || (now.dataSlots?.[1] ?? 0) > (before.dataSlots?.[1] ?? 0)
        : undefined;
      await loadSlot(ctx, targetSlot, inp.item, inp.count ?? 1, openedWindowId, inp.mode ?? 'ensure_at_least', consumedCheck);
      loaded.push({ slot: targetSlot, item: inp.item, count: inp.count ?? 1 });
    }

    // 2. Optional rename (anvil / modded renameable GUI).
    if (args.rename !== undefined) {
      const r = await ctx.kernel.rename(args.rename, openedWindowId);
      if (!succeeded(r)) return fail(tool, hud, r.reason ?? 'effect_not_observed', r.reasonDetail ?? 'workstation rename rejected');
    }

    // 3. Optional dynamic output selection (e.g. Stonecutter recipe list) or explicit button click(s).
    const buttonsToClick: number[] = [];
    if (args.selectOutputItem !== undefined) {
      const wantId = normalizeId(args.selectOutputItem);
      await waitWindow(ctx, (w) => w?.windowId === openedWindowId && (w.stonecutter?.recipes?.length ?? 0) > 0, 1000);
      const scRecipes = windowState(ctx)?.stonecutter?.recipes ?? [];
      const found = scRecipes.find((r) => r.result && normalizeId(r.result.item) === wantId);
      if (!found) {
        return fail(tool, hud, 'precondition_failed', `no selectable recipe producing ${wantId} in ${openedWindow.type}`);
      }
      buttonsToClick.push(found.index);
    }
    if (args.button !== undefined) buttonsToClick.push(args.button);
    if (args.buttons) buttonsToClick.push(...args.buttons);
    for (const btn of buttonsToClick) {
      checkActive(ctx);
      const clicked = await ctx.kernel.button(btn, openedWindowId);
      if (!succeeded(clicked)) return fail(tool, hud, clicked.reason ?? 'effect_not_observed', clicked.reasonDetail ?? `workstation button ${btn} rejected`);
    }

    // 4. Optional DataSlot wait (e.g. brewing stand brew_time == 0 or modded progress bar).
    if (args.waitDataSlot) {
      const { index, eq, min, max, timeoutMs = 15000 } = args.waitDataSlot;
      const okData = await waitWindow(ctx, (w) => {
        if (!w || w.windowId !== openedWindowId) return false;
        const val = w.dataSlots?.[index];
        if (val === undefined) return false;
        if (eq !== undefined && val !== eq) return false;
        if (min !== undefined && val < min) return false;
        if (max !== undefined && val > max) return false;
        return true;
      }, timeoutMs);
      if (!okData) {
        return fail(tool, hud, 'effect_not_observed', `dataSlot[${index}] did not reach expected value within ${timeoutMs}ms`);
      }
    }

    // 5. Optional output-ready wait.
    const findOutputSlots = (w: NonNullable<ReturnType<typeof windowState>>, spec?: { slot?: number; section?: string }) => {
      if (spec?.slot !== undefined) return w.slots.filter((s) => s.menuSlot === spec.slot);
      if (spec?.section !== undefined) return w.slots.filter((s) => s.section === spec.section && s.active !== false);
      const byRole = w.slots.filter((s) => s.slotRole === 'output' && s.active !== false);
      if (byRole.length > 0) return byRole;
      return w.slots.filter((s) => s.invIndex === undefined && s.active !== false && (s.section.endsWith('_out') || s.section === 'output'));
    };

    if (args.waitOutput) {
      const timeoutMs = args.waitOutput.timeoutMs ?? 2000;
      const ready = await waitWindow(ctx, (w) => {
        if (!w || w.windowId !== openedWindowId) return false;
        const outs = findOutputSlots(w, args.waitOutput);
        return outs.some((s) => s.stack !== null && (!args.waitOutput!.item || sameItem(s.stack, args.waitOutput!.item)));
      }, timeoutMs);
      if (!ready) {
        return fail(tool, hud, 'effect_not_observed', `workstation output not produced within ${timeoutMs}ms`);
      }
    }

    // 6. Optional output taking (generic output slots or specified slot/section specs).
    const taken: Array<{ slot: number; item: string; count: number }> = [];
    if (args.take) {
      const takeSpecs = args.take === true ? [{}] : args.take;
      for (const spec of takeSpecs) {
        checkActive(ctx);
        const state = windowState(ctx);
        if (!state || state.windowId !== openedWindowId) throw new Error('workstation window closed before taking output');
        const outSlots = findOutputSlots(state, spec).filter((s) => s.stack !== null && s.mayPickup !== false);
        for (const outSlot of outSlots) {
          const stack = outSlot.stack!;
          const beforeTotal = itemCount(inventory(ctx), stack.item);
          const clicked = await ctx.kernel.click(outSlot.menuSlot, 'shift_left', undefined, openedWindowId);
          if (!succeeded(clicked)) {
            return fail(tool, hud, clicked.reason ?? 'effect_not_observed', clicked.reasonDetail ?? `take from slot ${outSlot.menuSlot} rejected`);
          }
          await waitInventory(ctx, (inv) => itemCount(inv, stack.item) > beforeTotal, 1500);
          const gained = itemCount(inventory(ctx), stack.item) - beforeTotal;
          if (gained <= 0) {
            return {
              tool,
              effectStatus: 'ambiguous',
              controlStatus: 'completed',
              reason: 'effect_not_observed',
              reasonDetail: `output ${stack.item} from slot ${outSlot.menuSlot} was not observed in inventory`,
              hud,
            };
          }
          taken.push({ slot: outSlot.menuSlot, item: stack.item, count: gained });
        }
      }
    }

    const finalWin = windowState(ctx);
    completed = ok(tool, hud, {
      resolvedPos: pos,
      windowType: openedWindow.type,
      loaded,
      buttonsClicked: buttonsToClick,
      taken,
      ...(finalWin?.dataSlots ? { dataSlots: finalWin.dataSlots } : {}),
      ...(finalWin?.brewing ? { brewing: finalWin.brewing } : {}),
      ...(finalWin?.stonecutter ? { stonecutter: finalWin.stonecutter } : {}),
    });
    return completed;
  } catch (e) {
    const aborted = abortedFailure(ctx);
    return fail(tool, hud, aborted?.reason ?? 'effect_not_observed', aborted?.detail ?? String((e as Error)?.message ?? e));
  } finally {
    if (shouldClose) {
      const closed = await closeWindowCleanup(ctx, openedWindowId);
      if (!closed && completed && (completed.effectStatus === 'pass' || completed.effectStatus === 'no_op')) {
        throw new Error('window close not confirmed');
      }
    }
  }
}
