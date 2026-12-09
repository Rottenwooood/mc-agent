// L2 inventory actions: act.inv.distribute, act.inv.transfer, act.inv.equip, and act.inv.collect.

import type { Expr, InvItemStack, TagSelector, Target, ToolCapabilityCandidate, Vec3, WindowState } from '@mc-agent/schema';
import { INVENTORY_MENU, isUnknown, normalizeId } from '@mc-agent/schema';
import { resolveTarget } from '@mc-agent/kernel';
import type { L2Context, RawExecutionResult } from './types.js';
import {
  abortedFailure, bringInvSlotToHotbar0, checkActive, checkedClick, clearCursor, click, clickMenu,
  closeWindowCleanup, describeSelector, emptySlot, fail, inventory, itemCount, matchItem,
  menuForInv, noOp, ok, sameItem, sameStack, succeeded, waitCursorEmpty, waitForEvent, waitInventory,
  waitWindow, windowState,
} from './shared.js';
import { approach } from './nav.js';

export async function distribute(
  ctx: L2Context,
  args: { item: string; layout: Array<{ slot: number; count: number }>; clearOthers?: boolean },
): Promise<RawExecutionResult> {
  const tool = 'act.inv.distribute';
  const hud = ctx.hud();
  let inv = [...inventory(ctx)];
  const item = normalizeId(args.item);
  if (args.layout.some((l) => !Number.isInteger(l.slot) || l.slot < 0 || l.slot > 35 || l.count < 0 || l.count > 64)) {
    return fail(tool, hud, 'precondition_failed', 'layout slot must be 0..35 and count 0..64');
  }
  const target = new Map<number, number>();
  for (const entry of args.layout) target.set(entry.slot, entry.count);
  const total = [...target.values()].reduce((a, b) => a + b, 0);
  if (itemCount(inv, item) < total) return fail(tool, hud, 'precondition_failed', `need ${total} ${item}`);

  if (windowState(ctx)?.windowId !== 0) {
    const currentId = windowState(ctx)?.windowId;
    const closed = await closeWindowCleanup(ctx, currentId);
    if (!closed) return fail(tool, hud, 'precondition_failed', 'could not close open window');
  }

  // A satisfied layout is a no-op: do not pick up and park stacks that already sit in
  // their target slots. Foreign/unexpected contents still fail (or are cleared below).
  const layoutSatisfied = windowState(ctx)?.carried === null && args.layout.every((entry) => {
    const stack = inv.find((s) => s.invSlot === entry.slot);
    if (entry.count === 0) return stack === undefined;
    return !!stack && sameItem(stack, item) && stack.count === entry.count;
  });
  if (layoutSatisfied) return noOp(tool, hud, { layout: args.layout, inventory: inv });

  const model = new Map<number, number>();
  for (const stack of inv) if (normalizeId(stack.item) === item) model.set(stack.invSlot, stack.count);
  const targetSlots = new Set(target.keys());

  let heldSource: number | undefined;
  try {
    // Move foreign items out of target slots first; a target slot must be empty or hold the item.
    for (const slot of target.keys()) {
      const stack = inv.find((s) => s.invSlot === slot);
      if (stack && !sameItem(stack, item)) {
        if (args.clearOthers !== true) return fail(tool, hud, 'precondition_failed', `target ${slot} holds ${stack.item}; clearOthers is false`);
        const park = emptySlot(inv, targetSlots);
        if (park === undefined) return fail(tool, hud, 'precondition_failed', `no empty slot to clear target ${slot}`);
        await click(ctx, slot, 'left');
        heldSource = slot;
        await click(ctx, park, 'left');
        heldSource = undefined;
        inv = [...inventory(ctx)];
      }
    }

    const sources = [...model.keys()].sort((a, b) => a - b);
    for (const source of sources) {
      checkActive(ctx);
      let cursor = model.get(source) ?? 0;
      if (cursor <= 0) continue;
      if (target.has(source) && cursor <= (target.get(source) ?? 0)) continue;
      if (args.layout.every((entry) => (model.get(entry.slot) ?? 0) >= entry.count)) break;
      await click(ctx, source, 'left');
      heldSource = source;
      inv = inv.filter((s) => s.invSlot !== source);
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
        // The source slot is the natural return slot when it is not itself a target.
        // A target source may only receive its desired count, so any excess parks elsewhere.
        const park = targetSlots.has(source) ? emptySlot(inv, targetSlots) : source;
        if (park === undefined) return fail(tool, hud, 'precondition_failed', 'leftover items have no safe parking slot');
        await click(ctx, park, 'left');
        heldSource = undefined;
        model.set(park, (model.get(park) ?? 0) + cursor);
        inv.push({ invSlot: park, item, count: cursor });
      } else {
        heldSource = undefined;
      }
    }
    // Normal completion: allow the trailing window frame to clear before finally checks the cursor.
    await waitCursorEmpty(ctx, 0, 1000);
  } catch (e) {
    const aborted = abortedFailure(ctx);
    return {
      ...fail(tool, hud, aborted?.reason ?? 'effect_not_observed', aborted?.detail ?? String((e as Error)?.message ?? e)),
      failedPhase: 'distribute',
    };
  } finally {
    // An interrupted layout is no longer a constraint on where to recover its cursor stack.
    const recoverySlots = ctx.signal.aborted ? new Set<number>() : targetSlots;
    if (!(await clearCursor(ctx, heldSource, recoverySlots, 0))) {
      const aborted = abortedFailure(ctx);
      return aborted
        ? { ...fail(tool, hud, aborted.reason, `${aborted.detail}; cursor cleanup failed`), failedPhase: 'distribute' }
        : fail(tool, hud, 'insufficient_evidence', 'cursor could not be returned safely');
    }
  }

  // The last click's authoritative window/inventory update may trail the receipt by a tick.
  await waitForEvent(
    ctx,
    ['window_changed', 'inventory_changed', 'self_tick'],
    () => {
      const win = windowState(ctx);
      const inv2 = inventory(ctx);
      return win !== undefined && win.carried === null
        && args.layout.every((l) => (inv2.find((s) => s.invSlot === l.slot)?.count ?? 0) === l.count);
    },
    1500,
  );
  checkActive(ctx);
  const win = windowState(ctx);
  if (!win) return fail(tool, hud, 'insufficient_evidence', 'window not observed after distribute');
  if (win.carried !== null) {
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

export async function transfer(
  ctx: L2Context,
  args: { target: Target; items: Array<{ item: string; count?: number; metaFilter?: { minDamage?: number; maxDamage?: number; enchanted?: boolean } }>; direction: 'deposit' | 'withdraw' },
): Promise<RawExecutionResult> {
  const tool = 'act.inv.transfer';
  const hud = ctx.hud();
  const pos = resolveTarget(ctx.store, args.target);
  if (!pos) return fail(tool, hud, 'precondition_failed', 'container target did not resolve');
  const approached = await approach(ctx, tool, hud, pos);
  if (approached) return approached;
  const opened = await ctx.kernel.useBlock(pos, 'up');
  if (!succeeded(opened)) return fail(tool, hud, opened.reason ?? 'precondition_failed', opened.reasonDetail ?? 'could not open container');
  if (!(await waitWindow(ctx, (w) => w !== undefined && w.windowId > 0
    && w.slots.some((s) => s.section === 'container'), 1500))) return fail(tool, hud, 'insufficient_evidence', 'container window did not open');
  const openedWindowId = windowState(ctx)?.windowId;
  if (openedWindowId === undefined) return fail(tool, hud, 'insufficient_evidence', 'container window id missing');
  const moved: Array<{ item: string; count: number }> = [];
  let currentItem: string | undefined;
  let currentConfirmed = 0;
  let uncertain = false;
  let completed: RawExecutionResult | undefined;
  try {
    const win = (): WindowState => windowState(ctx)!;
    const ensureWindow = (): void => {
      if (ctx.signal.aborted) throw new Error('transfer cancelled');
      const current = windowState(ctx);
      if (!current || current.windowId !== openedWindowId) throw new Error('window changed during transfer');
    };
    const containerSlots = (): number[] => win().slots.filter((s) => s.section === 'container').map((s) => s.menuSlot);
    const invSlots = (): number[] => win().slots.filter((s) => s.invIndex !== undefined && (s.section === 'main' || s.section === 'hotbar')).map((s) => s.menuSlot);
    const matches = (stack: { item: string; count: number; meta?: { damage?: number; enchants?: Record<string, number> } } | null | undefined, item: string, filter?: { minDamage?: number; maxDamage?: number; enchanted?: boolean }): boolean => {
      if (!stack || normalizeId(stack.item) !== normalizeId(item)) return false;
      const damage = stack.meta?.damage;
      if (filter?.minDamage !== undefined && (damage ?? 0) < filter.minDamage) return false;
      if (filter?.maxDamage !== undefined && (damage ?? 0) > filter.maxDamage) return false;
      if (filter?.enchanted === true && Object.keys(stack.meta?.enchants ?? {}).length === 0) return false;
      if (filter?.enchanted === false && Object.keys(stack.meta?.enchants ?? {}).length > 0) return false;
      return true;
    };
    for (const want of args.items) {
      currentItem = want.item;
      currentConfirmed = 0;
      const count = Math.max(1, want.count ?? 1);
      const sourcePool = args.direction === 'deposit' ? invSlots() : containerSlots();
      const destPool = args.direction === 'deposit' ? containerSlots() : invSlots();
      let left = count;
      for (const src of sourcePool) {
        ensureWindow();
        if (left <= 0) break;
        const stack = win().slots.find((s) => s.menuSlot === src)?.stack;
        if (!matches(stack, want.item, want.metaFilter)) continue;
        const n = Math.min(left, stack!.count);
        const sourceCapacity = stack!.meta?.maxStack;
        const chooseDestination = (): number[] => destPool.filter((slot) => slot !== src).filter((slot) => {
          const s = win().slots.find((x) => x.menuSlot === slot)?.stack;
          if (!s) return true;
          if (normalizeId(s.item) !== normalizeId(want.item)) return false;
          const capacity = s.meta?.maxStack ?? sourceCapacity;
          return capacity === undefined || s.count < capacity;
        }).sort((a, b) => {
          const aEmpty = !win().slots.find((x) => x.menuSlot === a)?.stack;
          const bEmpty = !win().slots.find((x) => x.menuSlot === b)?.stack;
          return Number(bEmpty) - Number(aEmpty);
        });
        if (chooseDestination().length === 0) {
          return { ...fail(tool, hud, 'precondition_failed', 'no destination slot'), data: { moved, direction: args.direction } };
        }
        // A left click picks the stack up; right clicks place one item at a time.
        // Keep one in-flight placement: a timeout is not proof that the destination
        // refused it, so never retry a second slot and double-move.
        await checkedClick(ctx, src, 'left', undefined, openedWindowId);
        for (let i = 0; i < n; i += 1) {
          ensureWindow();
          const candidates = chooseDestination();
          const dest = candidates[0];
          if (dest === undefined) {
            uncertain = true;
            throw new Error(`no destination accepted ${want.item}`);
          }
          const beforeDest = win().slots.find((x) => x.menuSlot === dest)?.stack;
          await checkedClick(ctx, dest, 'right', undefined, openedWindowId);
          const advanced = await waitWindow(ctx, (w) => {
            if (!w || w.windowId !== openedWindowId) return false;
            const now = w.slots.find((x) => x.menuSlot === dest)?.stack;
            const nowCount = now && normalizeId(now.item) === normalizeId(want.item) ? now.count : 0;
            const oldCount = beforeDest && normalizeId(beforeDest.item) === normalizeId(want.item) ? beforeDest.count : 0;
            return nowCount > oldCount;
          }, 750);
          if (!advanced) {
            uncertain = true;
            throw new Error(`destination slot ${dest} was not confirmed`);
          }
          currentConfirmed += 1;
        }
        ensureWindow();
        if (win().carried) await checkedClick(ctx, src, 'left', undefined, openedWindowId);
        if (!(await waitWindow(ctx, (w) => w !== undefined && w.windowId === openedWindowId && w.carried === null, 1000))) {
          throw new Error('cursor did not clear after transfer');
        }
        left -= n;
        moved.push({ item: want.item, count: n });
        currentConfirmed = 0;
      }
      if (left > 0) return fail(tool, hud, 'precondition_failed', `not enough ${want.item}`);
    }
    if (!(await waitWindow(ctx, (w) => w !== undefined && w.windowId === openedWindowId && w.carried === null, 1000))) {
      throw new Error('window changed or cursor did not clear after transfer');
    }
    if (win().carried !== null) return fail(tool, hud, 'effect_not_observed', 'cursor not empty after transfer');
    completed = ok(tool, hud, { moved, direction: args.direction });
    return completed;
  } catch (e) {
    // Return a held stack before reporting failure so a rejected destination cannot
    // lose items; the original receipt remains the reason.
    try { if (ctx.kernel.returnCursor) await ctx.kernel.returnCursor(undefined, openedWindowId); } catch { /* best-effort cleanup */ }
    if (uncertain) {
      if (currentItem && currentConfirmed > 0) moved.push({ item: currentItem, count: currentConfirmed });
      return { tool, effectStatus: 'ambiguous', controlStatus: 'completed', reason: 'effect_not_observed', reasonDetail: String((e as Error)?.message ?? e), hud, data: { moved, direction: args.direction } };
    }
    return fail(tool, hud, abortedFailure(ctx)?.reason ?? 'effect_not_observed', abortedFailure(ctx)?.detail ?? String((e as Error)?.message ?? e));
  } finally {
    const closed = await closeWindowCleanup(ctx, openedWindowId);
    if (!closed && completed && (completed.effectStatus === 'pass' || completed.effectStatus === 'no_op')) {
      throw new Error('window close not confirmed');
    }
  }
}


export async function equip(
  ctx: L2Context,
  args: {
    item?: string | TagSelector;
    dest?: 'hand' | 'offhand' | 'head' | 'chest' | 'legs' | 'feet';
    invSlot?: number;
    bestFor?: Target;
    prefer?: string[];
  },
): Promise<RawExecutionResult> {
  const tool = 'act.inv.equip';
  const hud = ctx.hud();
  if (args.item === undefined && args.bestFor === undefined && args.invSlot === undefined) {
    return fail(tool, hud, 'precondition_failed', 'item, bestFor, or invSlot is required');
  }
  const inv = inventory(ctx);
  const dest = args.dest ?? 'hand';
  const preferOrder = (args.prefer ?? []).map(normalizeId);
  const preferRank = (itemId: string): number => {
    const idx = preferOrder.indexOf(normalizeId(itemId));
    return idx >= 0 ? idx : Number.MAX_SAFE_INTEGER;
  };

  let candidates: InvItemStack[];
  if (args.invSlot !== undefined) {
    const exact = inv.find((s) => s.invSlot === args.invSlot && s.count > 0);
    if (!exact) return fail(tool, hud, 'precondition_failed', `no item at invSlot ${args.invSlot}`);
    if (args.item !== undefined && !matchItem(exact, args.item, ctx)) {
      return fail(tool, hud, 'precondition_failed', `invSlot ${args.invSlot} (${exact.item}) does not match ${describeSelector(args.item)}`);
    }
    candidates = [exact];
  } else if (args.item !== undefined) {
    const selector = args.item;
    candidates = inv
      .filter((s) => s.count > 0 && matchItem(s, selector, ctx))
      .sort((a, b) => a.invSlot - b.invSlot);
  } else {
    candidates = inv
      .filter((s) => s.count > 0 && (dest !== 'hand' || s.invSlot < 36 || s.invSlot === 40))
      .sort((a, b) => a.invSlot - b.invSlot);
  }
  if (candidates.length === 0) {
    const desc = args.item !== undefined ? describeSelector(args.item) : 'item';
    return fail(tool, hud, 'precondition_failed', `no ${desc} in inventory`);
  }

  let stack: InvItemStack;
  if (args.bestFor !== undefined) {
    const targetPos = resolveTarget(ctx.store, args.bestFor);
    if (!targetPos) return fail(tool, hud, 'precondition_failed', 'bestFor target did not resolve');
    const capFact = await ctx.store.toolCapability([targetPos]);
    if (isUnknown(capFact)) return fail(tool, hud, 'insufficient_evidence', capFact.reason);
    const cap = capFact.value.targets[0];
    if (!cap) return fail(tool, hud, 'insufficient_evidence', 'missing tool capability result');
    const bySlot = new Map<number, ToolCapabilityCandidate>();
    for (const cand of cap.tools) {
      if (cand.invSlot !== null) bySlot.set(cand.invSlot, cand);
    }
    const qualified = candidates.filter((s) => {
      const c = bySlot.get(s.invSlot);
      if (!c) return false;
      return !cap.requiresCorrectToolForDrops || c.correctForDrops;
    });
    if (qualified.length === 0) {
      return fail(tool, hud, 'precondition_failed', `no qualified tool for ${normalizeId(cap.spec.id)}`);
    }
    qualified.sort((a, b) => {
      const ca = bySlot.get(a.invSlot)!;
      const cb = bySlot.get(b.invSlot)!;
      if (cb.baseDestroySpeed !== ca.baseDestroySpeed) return cb.baseDestroySpeed - ca.baseDestroySpeed;
      const ra = preferRank(a.item);
      const rb = preferRank(b.item);
      if (ra !== rb) return ra - rb;
      return a.invSlot - b.invSlot;
    });
    stack = qualified[0]!;
  } else {
    if (preferOrder.length > 0) {
      candidates = [...candidates].sort((a, b) => preferRank(a.item) - preferRank(b.item) || a.invSlot - b.invSlot);
    }
    stack = candidates[0]!;
  }

  const beforeSelf = ctx.store.self?.value;
  const armorInvSlot = dest === 'head' ? 39 : dest === 'chest' ? 38 : dest === 'legs' ? 37 : 36;
  const explicitHotbar = args.invSlot !== undefined && dest === 'hand' && stack.invSlot < 9;
  const already = !explicitHotbar && (
    dest === 'hand'
      ? sameStack(beforeSelf?.mainHand, stack)
      : dest === 'offhand'
        ? sameStack(beforeSelf?.offHand, stack)
        : inv.some((s) => s.invSlot === armorInvSlot && sameStack(s, stack))
  );
  if (already) return noOp(tool, hud, { equipped: stack.item, dest, invSlot: stack.invSlot });

  if (dest === 'hand') {
    if (stack.invSlot < 9) {
      const r = await ctx.kernel.select(stack.invSlot);
      if (!succeeded(r)) return fail(tool, hud, 'precondition_failed', r.reasonDetail ?? 'select failed');
    } else {
      try {
        await bringInvSlotToHotbar0(ctx, stack.invSlot);
      } catch (e) {
        return fail(tool, hud, 'precondition_failed', String((e as Error)?.message ?? e));
      }
      const r = await ctx.kernel.select(0);
      if (!succeeded(r)) return fail(tool, hud, 'precondition_failed', r.reasonDetail ?? 'select failed');
    }
  } else {
    const win = windowState(ctx);
    if (win && win.windowId > 0) {
      const closed = await closeWindowCleanup(ctx, win.windowId);
      if (!closed) return fail(tool, hud, 'effect_not_observed', `failed to close container before ${dest} equip`);
    }
    const targetMenuSlot = dest === 'offhand' ? INVENTORY_MENU.offhand : menuForInv(ctx, armorInvSlot);
    await click(ctx, stack.invSlot, 'left');
    await ctx.kernel.click(targetMenuSlot, 'left');
    if (windowState(ctx)?.carried !== null) {
      // Only return a displaced stack to the source slot when it belongs to general inventory
      // (0..35), or to offhand (40) when equipping back to armor. Otherwise park into 0..35.
      if (stack.invSlot <= 35 || stack.invSlot === 40) {
        await click(ctx, stack.invSlot, 'left');
      }
      if (windowState(ctx)?.carried !== null) {
        const parked = await clearCursor(ctx, undefined, new Set(), 0);
        if (!parked && windowState(ctx)?.carried !== null) {
          await checkedClick(ctx, targetMenuSlot, 'left');
          if (windowState(ctx)?.carried !== null) await click(ctx, stack.invSlot, 'left');
          return fail(tool, hud, 'precondition_failed', 'no empty slot for displaced item');
        }
      }
    }
  }

  const after = await waitInventory(ctx, (inv2) => {
    const self = ctx.store.self?.value;
    if (dest === 'hand') return !!self && sameStack(self.mainHand, stack);
    if (dest === 'offhand') return !!self && sameStack(self.offHand, stack);
    return inv2.some((s) => s.invSlot === armorInvSlot && sameStack(s, stack));
  }, 1500);
  if (!after) return fail(tool, hud, 'effect_not_observed', `could not equip ${stack.item} to ${dest}`);
  return ok(tool, hud, { equipped: stack.item, dest, invSlot: stack.invSlot });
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
  const accounted = new Map<string, number>();
  for (const drop of drops) {
    if (drop.itemDrop) accounted.set(drop.itemDrop.item, itemCount(inventory(ctx), drop.itemDrop.item));
  }
  let picked = 0;
  for (const drop of drops) {
    checkActive(ctx);
    const item = drop.itemDrop?.item ?? '';
    const present = ctx.store.entities.get(drop.id);
    const before = present ? itemCount(inventory(ctx), item) : (accounted.get(item) ?? 0);
    const gained = (inv: InvItemStack[]): boolean => itemCount(inv, item) > before;
    if (present && !gained(inventory(ctx))) {
      const until: Expr = { op: 'or', args: [
        { op: '>', args: [{ query: { kind: 'inv_count', item } }, before] },
        { op: 'not', args: [{ query: { kind: 'entity_alive', entityId: drop.id } }] },
      ] };
      const [x, y, z] = present.pos;
      const walked = await ctx.kernel.walk({ kind: 'cell', pos: [Math.floor(x), Math.floor(y), Math.floor(z)] }, 0.6, { until });
      if (walked.controlStatus === 'cancelled' || walked.controlStatus === 'interrupted') return { ...walked, tool };
      if (!succeeded(walked) && !gained(inventory(ctx)) && ctx.store.entities.has(drop.id)) {
        unreachable.push({ id: drop.id, item, pos: drop.pos });
        continue;
      }
    }
    const got = item && (gained(inventory(ctx)) || await waitInventory(ctx, gained, 1000));
    checkActive(ctx);
    if (!got) {
      unreachable.push({ id: drop.id, item, pos: drop.pos });
      continue;
    }
    accounted.set(item, before + Math.min(drop.itemDrop?.count ?? 1, itemCount(inventory(ctx), item) - before));
    picked += 1;
  }
  if (picked === 0) return noOp(tool, hud, { picked, unreachableDrops: unreachable });
  return ok(tool, hud, { picked, unreachableDrops: unreachable });
}
