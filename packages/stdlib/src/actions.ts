import type {
  ActionBudget,
  ActionResult,
  AmbientHud,
  BlockSpec,
  Expr,
  Face,
  GuardSpec,
  Hand,
  InvItemStack,
  ItemStackData,
  ResolvedWalkProfile,
  SelfState,
  TagSelector,
  Target,
  ToolCapabilityCandidate,
  Vec3,
  WalkProfile,
  WindowState,
} from '@mc-agent/schema';
import {
  INVENTORY_MENU,
  invSlotToMenuSlot,
  isUnknown,
  matchBlockSpec,
  normalizeGuardSpec,
  normalizeId,
  resolveWalkProfile,
  resolveWalkSearch,
} from '@mc-agent/schema';
import { planRecipe, stableSpecKey, type WorldStore } from '@mc-agent/world/v2';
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

function abortedFailure(ctx: L2Context): { reason: ActionResult['reason'] & string; detail: string } | undefined {
  if (!ctx.signal.aborted) return undefined;
  const signal = ctx.signal.reason as { reason?: ActionResult['reason']; detail?: string } | undefined;
  return {
    reason: signal?.reason ?? 'cancelled',
    detail: signal?.detail ?? 'cancelled',
  };
}

async function approach(
  ctx: L2Context,
  tool: string,
  hud: AmbientHud,
  pos: Vec3,
  range = 3.5,
  trigger = 3.5,
  allowModify = false,
): Promise<RawExecutionResult | undefined> {
  const self = ctx.store.self?.value;
  if (!self) return fail(tool, hud, 'insufficient_evidence', 'self not observed');
  const distance = Math.hypot(self.pos[0] - pos[0] - 0.5, self.pos[1] - pos[1], self.pos[2] - pos[2] - 0.5);
  if (distance <= trigger) return undefined;
  const nav = await goto(ctx, { target: { kind: 'cell', pos }, range, allowMine: allowModify, allowBridge: allowModify });
  if (succeeded(nav)) return undefined;
  return fail(tool, hud, nav.reason ?? 'no_path', nav.reasonDetail ?? 'cannot approach target');
}

function playerMenuSlot(invSlot: number): number {
  if (invSlot === 39) return INVENTORY_MENU.armor.head;
  if (invSlot === 38) return INVENTORY_MENU.armor.chest;
  if (invSlot === 37) return INVENTORY_MENU.armor.legs;
  if (invSlot === 36) return INVENTORY_MENU.armor.feet;
  if (invSlot === 40) return INVENTORY_MENU.offhand;
  return invSlotToMenuSlot(invSlot);
}

function menuForInv(ctx: L2Context, invSlot: number): number {
  const win = windowState(ctx);
  if (!win || win.windowId === 0) return playerMenuSlot(invSlot);
  const slot = win.slots.find((s) => s.invIndex === invSlot);
  if (slot) return slot.menuSlot;
  throw new Error(`invSlot ${invSlot} is not in the current window`);
}

function checkActive(ctx: L2Context): void {
  if (ctx.signal.aborted) throw new Error('cancelled');
}
const AIR = new Set(['minecraft:air', 'minecraft:cave_air', 'minecraft:void_air']);
const DEFAULT_BRIDGE_BLOCKS: TagSelector = { kind: 'block', id: 'minecraft:cobblestone' };

const FACE_DELTA: Record<Face, Vec3> = {
  up: [0, 1, 0],
  down: [0, -1, 0],
  north: [0, 0, -1],
  south: [0, 0, 1],
  east: [1, 0, 0],
  west: [-1, 0, 0],
};

function furnaceRecipeKindFromWindow(windowType: string, blockId: string): string {
  const normWin = normalizeId(windowType);
  const normBlock = normalizeId(blockId);
  if (normWin.includes('blast') || normBlock.includes('blast')) return 'blasting';
  if (normWin.includes('smoker') || normBlock.includes('smoker')) return 'smoking';
  if (normWin === 'minecraft:furnace' || normBlock === 'minecraft:furnace') return 'smelting';
  return normWin;
}

function isLogBlock(ctx: L2Context, id: string): boolean {
  const norm = normalizeId(id);
  const blockTags = ctx.store.tags?.value.blocks ?? {};
  for (const [tag, members] of Object.entries(blockTags)) {
    if (!normalizeId(tag).endsWith(':logs')) continue;
    if (members.some((m) => normalizeId(m) === norm)) return true;
  }
  return false;
}

/**
 * Event-driven wait on WorldStore's EventBus (wakes immediately on matching SSE frame)
 * with a lightweight fallback check for synthetic test stores that mutate state directly.
 */
async function waitForEvent(
  ctx: L2Context,
  events: ReadonlyArray<'self_tick' | 'block_changed' | 'inventory_changed' | 'window_changed' | 'entity_delta'>,
  check: () => boolean,
  ms: number,
  respectAbort = true,
): Promise<boolean> {
  if (respectAbort && ctx.signal.aborted) return false;
  if (check()) return true;
  return new Promise<boolean>((resolve) => {
    let done = false;
    const unsubs: Array<() => void> = [];
    const finish = (value: boolean): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      clearInterval(fallback);
      for (const u of unsubs) u();
      if (respectAbort) ctx.signal.removeEventListener('abort', onAbort);
      resolve(value);
    };
    const onAbort = (): void => finish(false);
    const evaluate = (): void => {
      if (respectAbort && ctx.signal.aborted) { finish(false); return; }
      if (check()) finish(true);
    };
    const bus = ctx.store.eventBus;
    if (bus && typeof bus.on === 'function') {
      for (const ev of events) {
        unsubs.push(bus.on(ev, evaluate));
      }
    }
    const fallback = setInterval(evaluate, 50);
    const timer = setTimeout(() => finish(!respectAbort || !ctx.signal.aborted ? check() : false), ms);
    if (respectAbort) ctx.signal.addEventListener('abort', onAbort, { once: true });
  });
}

function itemTagEntries(ctx: L2Context, tag: string): string[] {
  const table = ctx.store.tags?.value.items ?? {};
  const bare = tag.replace(/^#/, '');
  return table[bare] ?? table[normalizeId(bare)] ?? [];
}

function describeSelector(sel: string | TagSelector): string {
  if (typeof sel === 'string') return sel;
  if (sel.kind === 'block') return sel.id;
  if (sel.kind === 'any_of') return sel.ids.join('|');
  return `#${sel.tag}`;
}

function hazardNeighbor(ctx: L2Context, pos: Vec3, includeFluid = false): { pos: Vec3; id: string } | undefined {
  for (const d of [[0,0,0],[1,0,0],[-1,0,0],[0,1,0],[0,-1,0],[0,0,1],[0,0,-1]] as const) {
    const p: Vec3 = [pos[0] + d[0], pos[1] + d[1], pos[2] + d[2]];
    const f = ctx.store.blockAt(p);
    if (isUnknown(f) || (!ctx.store.hazards.isHazard(f.value) && !(includeFluid && ctx.store.hazards.isFluid(f.value)))) continue;
    return { pos: p, id: normalizeId(f.value.id) };
  }
  return undefined;
}

function succeeded(r: ActionResult): boolean {
  return r.controlStatus === 'completed' && (r.effectStatus === 'pass' || r.effectStatus === 'no_op');
}

function inventory(ctx: L2Context): InvItemStack[] {
  const direct = ctx.store.inventory?.value ?? [];
  if (direct.length > 0) return direct;
  const win = ctx.store.window?.value;
  if (win && win.windowId > 0) {
    return win.slots
      .filter((s): s is typeof s & { invIndex: number; stack: NonNullable<typeof s.stack> } => s.invIndex !== undefined && s.stack !== null)
      .map((s) => ({ invSlot: s.invIndex, item: s.stack!.item, count: s.stack!.count, ...(s.stack!.meta ? { meta: s.stack!.meta } : {}) }));
  }
  return direct;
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

function sameStack(stack: ItemStackData | null | undefined, candidate: ItemStackData): boolean {
  if (!stack || normalizeId(stack.item) !== normalizeId(candidate.item)) return false;
  const a = stack.meta ?? {};
  const b = candidate.meta ?? {};
  return (a.damage ?? 0) === (b.damage ?? 0)
    && (a.customName ?? '') === (b.customName ?? '')
    && JSON.stringify(a.enchants ?? {}) === JSON.stringify(b.enchants ?? {});
}

function matchItem(stack: ItemStackData, item: string | TagSelector, ctx: L2Context): boolean {
  if (typeof item === 'string') return normalizeId(stack.item) === normalizeId(item);
  if (item.kind === 'any_of') return item.ids.some((id) => normalizeId(id) === normalizeId(stack.item));
  if (item.kind === 'block') return normalizeId(item.id) === normalizeId(stack.item);
  const tags = itemTagEntries(ctx, item.tag);
  return tags.some((id: string) => normalizeId(id) === normalizeId(stack.item));
}

async function checkedClick(
  ctx: L2Context,
  menuSlot: number,
  mode: Parameters<L2Context['kernel']['click']>[1],
  hotbar?: number,
  expectedWindowId?: number,
): Promise<void> {
  checkActive(ctx);
  const r = await ctx.kernel.click(menuSlot, mode, hotbar, expectedWindowId);
  if (!succeeded(r)) throw new Error(r.reasonDetail ?? r.reason ?? `window click rejected at menu slot ${menuSlot}`);
}

async function click(
  ctx: L2Context,
  invSlot: number,
  mode: Parameters<L2Context['kernel']['click']>[1],
  hotbar?: number,
  expectedWindowId?: number,
): Promise<void> {
  await checkedClick(ctx, menuForInv(ctx, invSlot), mode, hotbar, expectedWindowId);
}

/** Click a menu slot directly; grid/output slots are not inventory indices. */
async function clickMenu(
  ctx: L2Context,
  menuSlot: number,
  mode: Parameters<L2Context['kernel']['click']>[1],
  hotbar?: number,
  expectedWindowId?: number,
): Promise<void> {
  await checkedClick(ctx, menuSlot, mode, hotbar, expectedWindowId);
}

async function waitCursorEmpty(ctx: L2Context, windowId: number, ms: number): Promise<boolean> {
  return waitForEvent(
    ctx,
    ['window_changed', 'self_tick'],
    () => {
      const win = windowState(ctx);
      return !!win && win.windowId === windowId && win.carried === null;
    },
    ms,
    false,
  );
}

/**
 * Run a side-effecting cleanup through the lease's stop-confirmation scope.  A boolean
 * "skip the aborted signal" flag is not enough: after preemption the physical body stop
 * must be acknowledged before cleanup clicks/window closes are sent.
 */
async function cleanupScope(
  ctx: L2Context,
  label: string,
  fn: (cleanCtx: L2Context) => Promise<void>,
): Promise<boolean> {
  const run = async (signal: AbortSignal): Promise<void> => {
    await fn({ ...ctx, signal });
  };
  try {
    if (ctx.lease) {
      await ctx.lease.runCleanup(3, label, (signal) => run(signal));
      return true;
    }
    if (ctx.signal.aborted) return false;
    await run(ctx.signal);
    return true;
  } catch {
    return false;
  }
}

async function clearCursor(ctx: L2Context, preferred: number | undefined, targetSlots: Set<number>, expectedWindowId?: number): Promise<boolean> {
  const before = windowState(ctx);
  if (!before) return false;
  if (before.carried === null) return true;
  const inv = inventory(ctx);
  const destination = preferred !== undefined && !inv.some((s) => s.invSlot === preferred)
    ? preferred
    : emptySlot(inv, targetSlots);
  if (destination === undefined) return await waitCursorEmpty(ctx, before.windowId, 1000);
  let menuSlot: number;
  try {
    menuSlot = menuForInv(ctx, destination);
  } catch {
    return false;
  }
  if (!ctx.kernel.returnCursor) return false;
  return cleanupScope(ctx, 'l2:cursor', async (cleanCtx) => {
    const current = windowState(cleanCtx);
    if (!current) throw new Error('window not observed before cursor cleanup');
    if (current.windowId !== before.windowId) throw new Error('window changed before cursor cleanup');
    if (current.carried === null) return;
    const returned = await cleanCtx.kernel.returnCursor!(menuSlot, expectedWindowId ?? before.windowId);
    if (!(await waitCursorEmpty(cleanCtx, before.windowId, 1000))) {
      throw new Error(returned.reasonDetail ?? returned.reason ?? 'cursor did not clear in the same window');
    }
  });
}

async function closeWindowCleanup(ctx: L2Context, expectedWindowId?: number): Promise<boolean> {
  const before = windowState(ctx);
  if (!before) return false;
  if (before.windowId === 0) return true;
  const expected = expectedWindowId ?? before.windowId;
  return cleanupScope(ctx, 'l2:close', async (cleanCtx) => {
    const current = windowState(cleanCtx);
    if (!current) throw new Error('window not observed before close');
    if (current.windowId === 0) return;
    if (current.windowId !== expected) throw new Error('window changed before close');
    if (cleanCtx.signal.aborted) throw new Error('window close cancelled');
    const closed = await cleanCtx.kernel.close(undefined, expected);
    if (!succeeded(closed)) throw new Error(closed.reasonDetail ?? closed.reason ?? 'window close rejected');
    if (!(await waitWindow(cleanCtx, (w) => w !== undefined && w.windowId === 0, 1000))) {
      throw new Error(cleanCtx.signal.aborted ? 'window close cancelled' : 'window close not observed');
    }
  });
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

async function bringInvSlotToHotbar0(ctx: L2Context, invSlot: number): Promise<void> {
  const win = windowState(ctx);
  if (win && win.windowId > 0) {
    const closed = await closeWindowCleanup(ctx, win.windowId);
    if (!closed) throw new Error('failed to close container before moving player slot');
  }
  if (invSlot <= 35) {
    await click(ctx, invSlot, 'swap_hotbar', 0);
    return;
  }
  if (invSlot < 40) {
    const inv = inventory(ctx);
    if (inv.some((s) => s.invSlot === 0) && emptySlot(inv, new Set([0])) === undefined) {
      throw new Error('inventory full; could not park displaced hotbar item');
    }
  }
  // Offhand (40) and armor (36..39) sit outside 0..35: swap into hotbar 0 via left clicks
  // rather than swap_hotbar, and park any displaced hotbar-0 stack in an empty main slot.
  await click(ctx, invSlot, 'left');
  await click(ctx, 0, 'left');
  if (windowState(ctx)?.carried !== null) {
    const cleared = await clearCursor(ctx, undefined, new Set([0]), 0);
    if (!cleared) {
      if (invSlot === 40) {
        await click(ctx, 40, 'left');
        if (windowState(ctx)?.carried !== null) {
          throw new Error('cursor not empty after offhand swap');
        }
      } else {
        // Roll back armor-slot swap so we never return with a dirty cursor.
        await click(ctx, 0, 'left');
        if (windowState(ctx)?.carried !== null) await click(ctx, invSlot, 'left');
        if (windowState(ctx)?.carried !== null) {
          throw new Error('cursor not empty after armor slot swap rollback');
        }
        throw new Error('inventory full; could not park displaced hotbar item');
      }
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

export async function placeBlock(
  ctx: L2Context,
  args: { target: Target; block: BlockSpec | string; autoApproach?: boolean; replaceExisting?: boolean; sneak?: boolean; selfOverlap?: 'retreat' | 'abort' },
): Promise<RawExecutionResult> {
  const tool = 'act.block.place';
  const hud = ctx.hud();
  const blockSpec: BlockSpec = typeof args.block === 'string' ? { id: args.block } : args.block;
  const pos = resolveTarget(ctx.store, args.target);
  if (!pos) return fail(tool, hud, 'precondition_failed', 'target did not resolve');
  const before = ctx.store.blockAt(pos);
  if (!isUnknown(before)) {
    if (matchBlockSpec(before.value, blockSpec)) return noOp(tool, hud, { resolvedPos: pos });
    if (!AIR.has(normalizeId(before.value.id)) && !args.replaceExisting) {
      return fail(tool, hud, 'precondition_failed', 'target is occupied');
    }
  } else if (args.autoApproach === false) {
    return fail(tool, hud, 'insufficient_evidence', before.reason);
  }
  if (args.autoApproach !== false) {
    const approached = await approach(ctx, tool, hud, pos);
    if (approached) return approached;
  } else {
    const self = ctx.store.self?.value;
    if (!self) return fail(tool, hud, 'insufficient_evidence', 'self not observed');
    const eye = [self.pos[0], self.pos[1] + self.eyeHeight, self.pos[2]];
    // Every usable reference face touches this cell; if even its nearest point
    // is out of reach, no placement click can succeed.
    if (Math.hypot(...pos.map((v, i) => Math.max(0, v - eye[i]!, eye[i]! - (v + 1)))) > 4.5) {
      return fail(tool, hud, 'out_of_reach', 'placement cell is out of reach');
    }
  }
  // Approach may move the shell or another actor may change the target; re-read the same
  // explicit cell before mining or placing.
  const current = ctx.store.blockAt(pos);
  if (isUnknown(current)) return fail(tool, hud, 'insufficient_evidence', current.reason);
  if (matchBlockSpec(current.value, blockSpec)) return noOp(tool, hud, { resolvedPos: pos });
  if (!AIR.has(normalizeId(current.value.id)) && !args.replaceExisting) {
    return fail(tool, hud, 'precondition_failed', 'target is occupied');
  }
  const selfOverlap = args.selfOverlap ?? 'retreat';
  // Standing dimensions are a conservative clearance check for smaller poses.
  const overlapsSelf = ({ pos: [x, y, z] }: SelfState): boolean =>
    x + 0.3 > pos[0] && x - 0.3 < pos[0] + 1
    && y + 1.8 > pos[1] && y < pos[1] + 1
    && z + 0.3 > pos[2] && z - 0.3 < pos[2] + 1;
  const self = ctx.store.self?.value;
  if (!self) return fail(tool, hud, 'insufficient_evidence', 'self not observed');
  const overlap = overlapsSelf(self);
  if (overlap && selfOverlap === 'abort') {
    return fail(tool, hud, 'precondition_failed', 'no safe placement stance at the current position');
  }
  const request = { pos, expected: blockSpec, sneak: args.sneak ?? true };
  const clearTarget = !AIR.has(normalizeId(current.value.id));
  const evaluate = (allowMove: boolean, clear: boolean) => ctx.store.placeCapability({ ...request, allowMove, clearTarget: clear });
  const evaluated = await evaluate(args.autoApproach !== false || (overlap && args.selfOverlap === 'retreat'), clearTarget);
  if (isUnknown(evaluated)) return fail(tool, hud, 'insufficient_evidence', evaluated.reason);
  if (!evaluated.value.plans.length) {
    return evaluated.value.issue === 'no_reference'
      ? fail(tool, hud, 'blocked_by_obstacle', 'no reference face')
      : fail(tool, hud, 'precondition_failed', 'no safe placement stance or click matches the requested block state');
  }
  const item = normalizeId(evaluated.value.item);
  const stack = inventory(ctx).find((s) => sameItem(s, item) && s.count > 0);
  if (!stack) return fail(tool, hud, 'precondition_failed', `no ${item} in inventory`);
  const evalPos = [...self.pos] as Vec3;
  let moved = false;
  let cleared = false;
  let plan = evaluated.value.plans.find((p) => !p.standAt);
  if (!plan) {
    for (const candidate of evaluated.value.plans) {
      if (!candidate.standAt) continue;
      const walked = await ctx.kernel.walk({ kind: 'cell', pos: candidate.standAt }, 0.2);
      if (ctx.signal.aborted || walked.controlStatus === 'interrupted' || walked.controlStatus === 'cancelled') return { ...walked, tool };
      if (!succeeded(walked)) continue;
      moved = true;
      const atStance = await evaluate(false, clearTarget);
      if (isUnknown(atStance)) continue;
      plan = atStance.value.plans.find((p) => !p.standAt);
      if (plan) break;
    }
    if (!plan) return fail(tool, hud, 'no_path', 'cannot reach a safe placement stance');
  }
  const targetNow = ctx.store.blockAt(pos);
  if (isUnknown(targetNow)) return fail(tool, hud, 'insufficient_evidence', targetNow.reason);
  if (matchBlockSpec(targetNow.value, blockSpec)) return noOp(tool, hud, { resolvedPos: pos });
  if (!AIR.has(normalizeId(targetNow.value.id))) {
    if (!args.replaceExisting) return fail(tool, hud, 'precondition_failed', 'target is occupied');
    if (!clearTarget || stableSpecKey(current.value) !== stableSpecKey(targetNow.value)) {
      return fail(tool, hud, 'precondition_failed', 'target changed before replacement');
    }
    const mined = await ctx.kernel.mine(pos);
    if (!succeeded(mined)) return fail(tool, mined.hud, mined.reason ?? 'effect_not_observed', mined.reasonDetail ?? 'could not clear target');
    if (!await waitBlock(ctx, pos, (spec) => AIR.has(normalizeId(spec.id)), 1500)) {
      return fail(tool, hud, 'effect_not_observed', 'target did not clear before placement');
    }
    cleared = true;
  }
  let swapped = false;
  if (stack.invSlot >= 9) {
    await bringInvSlotToHotbar0(ctx, stack.invSlot);
    swapped = true;
  }
  const selected = await ctx.kernel.select(stack.invSlot < 9 ? stack.invSlot : 0);
  if (!succeeded(selected)) return fail(tool, hud, 'precondition_failed', selected.reasonDetail ?? 'select block failed');

  const selfAfter = ctx.store.self?.value;
  const drifted = !selfAfter
    || Math.hypot(selfAfter.pos[0] - evalPos[0], selfAfter.pos[1] - evalPos[1], selfAfter.pos[2] - evalPos[2]) > 0.05;
  if (moved || cleared || swapped || drifted) {
    const ready = await evaluate(false, false);
    if (isUnknown(ready)) return fail(tool, hud, 'insufficient_evidence', ready.reason);
    plan = ready.value.plans.find((p) => !p.standAt);
    if (!plan) return fail(tool, hud, 'precondition_failed', 'placement stance or reference changed before use');
  }
  const placed = await ctx.kernel.useBlock(plan.refPos, plan.face, { hitUv: plan.hitUv, sneak: plan.sneak });
  if (!succeeded(placed)) return fail(tool, placed.hud, placed.reason ?? 'effect_not_observed', placed.reasonDetail ?? 'place rejected');
  const after = await waitBlock(ctx, pos, (spec) => matchBlockSpec(spec, blockSpec), 1500);
  if (!after) {
    const now = ctx.store.blockAt(pos);
    if (isUnknown(now)) return fail(tool, hud, 'insufficient_evidence', now.reason);
    return { tool, effectStatus: 'fail', controlStatus: 'completed', reason: 'effect_not_observed', reasonDetail: 'block did not match', hud, data: { resolvedPos: pos, actual: now.value } };
  }
  return ok(tool, hud, { resolvedPos: pos }, placed.delta);
}

export async function mineBlock(
  ctx: L2Context,
  args: { target: Target; autoApproach?: boolean; allowModifyApproach?: boolean; breakThrough?: boolean; equipBest?: boolean; budget?: ActionBudget },
): Promise<RawExecutionResult> {
  const tool = 'act.block.mine';
  const hud = ctx.hud();
  const pos = resolveTarget(ctx.store, args.target);
  if (!pos) return fail(tool, hud, 'precondition_failed', 'target did not resolve');
  const before = ctx.store.blockAt(pos);
  if (isUnknown(before)) return fail(tool, hud, 'insufficient_evidence', before.reason);
  if (AIR.has(normalizeId(before.value.id))) return noOp(tool, hud, { resolvedPos: pos });
  const danger = hazardNeighbor(ctx, pos);
  if (danger) return fail(tool, hud, 'blocked_by_obstacle', `target is adjacent to hazard ${danger.id} at ${danger.pos.join(',')}`);
  if (args.equipBest !== false) {
    const capFact = await ctx.store.toolCapability([{ pos, expected: before.value }]);
    if (isUnknown(capFact)) return fail(tool, hud, 'insufficient_evidence', capFact.reason);
    const cap = capFact.value.targets[0];
    if (!cap) return fail(tool, hud, 'insufficient_evidence', 'missing tool capability result');
    const qualified = cap.tools.filter((t) => t.correctForDrops && (t.invSlot === null || t.invSlot < 36 || t.invSlot > 39));
    if (qualified.length === 0) {
      return fail(tool, hud, 'precondition_failed', `no qualified tool for ${normalizeId(before.value.id)}`);
    }
    qualified.sort((a, b) => {
      if (b.baseDestroySpeed !== a.baseDestroySpeed) return b.baseDestroySpeed - a.baseDestroySpeed;
      return (a.invSlot ?? Number.MAX_SAFE_INTEGER) - (b.invSlot ?? Number.MAX_SAFE_INTEGER);
    });
    const best = qualified[0]!;
    const handSpeed = cap.tools.find((t) => t.invSlot === null)?.baseDestroySpeed ?? 1;
    if (best.invSlot !== null && (cap.requiresCorrectToolForDrops || best.baseDestroySpeed > handSpeed)) {
      const slotStack = capFact.value.inventory.find((s) => s.invSlot === best.invSlot);
      if (!slotStack) return fail(tool, hud, 'insufficient_evidence', `evaluated slot ${best.invSlot} missing from inventory`);
      const equipped = await equip(ctx, { item: slotStack.item, dest: 'hand', invSlot: best.invSlot });
      if (!succeeded(equipped)) return equipped;
    }
  }
  if (args.autoApproach !== false) {
    const approached = await approach(ctx, tool, hud, pos, 3.5, 4.5, args.allowModifyApproach === true);
    if (approached) return approached;
  }
  let ray = await ctx.store.raycast({ targetPos: pos, maxDistance: 4.5 });
  if (isUnknown(ray)) return fail(tool, hud, 'insufficient_evidence', ray.reason);
  if (ray.value.block && !samePos(ray.value.block.pos, pos)) {
    if (!args.breakThrough) return fail(tool, hud, 'blocked_by_obstacle', 'raycast hit another block');
    let cleared = 0;
    while (ray.value.block && !samePos(ray.value.block.pos, pos) && cleared < 4) {
      const blocker = ray.value.block;
      const blockerSpec = ctx.store.blockAt(blocker.pos);
      if (isUnknown(blockerSpec)) return fail(tool, hud, 'insufficient_evidence', blockerSpec.reason);
      if (hazardNeighbor(ctx, blocker.pos, true)) {
        return fail(tool, hud, 'blocked_by_obstacle', `blocker ${normalizeId(blockerSpec.value.id)} is dangerous`);
      }
      const removed = await ctx.kernel.mine(blocker.pos, blocker.face);
      if (!succeeded(removed)) return fail(tool, removed.hud, removed.reason ?? 'blocked_by_obstacle', removed.reasonDetail ?? 'blocker not cleared');
      cleared += 1;
      ray = await ctx.store.raycast({ targetPos: pos, maxDistance: 4.5 });
      if (isUnknown(ray)) return fail(tool, hud, 'insufficient_evidence', ray.reason);
    }
    if (ray.value.block && !samePos(ray.value.block.pos, pos)) {
      return fail(tool, hud, 'blocked_by_obstacle', `still occluded after clearing ${cleared} blocks`);
    }
  }
  const mined = await ctx.kernel.mine(pos, ray.value.block?.face, args.budget);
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
  args: {
    target: Target;
    range?: number;
    allowMine?: boolean;
    allowBridge?: boolean;
    bridgeBlocks?: TagSelector;
    profile?: WalkProfile;
    maxSteps?: number;
    maxNodes?: number;
    thinkTimeoutMs?: number;
    budget?: ActionBudget;
    guards?: unknown[];
  },
): Promise<RawExecutionResult> {
  const tool = 'act.nav.goto';
  const hud = ctx.hud();
  const pos = resolveTarget(ctx.store, args.target);
  if (!pos) return fail(tool, hud, 'precondition_failed', 'target did not resolve');
  let resolvedGuards: GuardSpec[] = [];
  if (args.guards && args.guards.length > 0) {
    try {
      resolvedGuards = ctx.resolveGuards
        ? ctx.resolveGuards(args.guards)
        : args.guards.map((g) => normalizeGuardSpec(g));
    } catch (e) {
      return fail(tool, hud, 'precondition_failed', String((e as Error)?.message ?? e));
    }
    if (!ctx.kernel.pushGuardScope) {
      return fail(tool, hud, 'precondition_failed', 'scoped guards are not supported in this kernel');
    }
  }
  let profile: ResolvedWalkProfile;
  let search: { maxNodes: number; thinkTimeoutMs: number };
  try {
    profile = resolveWalkProfile(args.profile, ctx.defaults?.walk);
    search = resolveWalkSearch(args, {
      ...(ctx.defaults?.walkMaxNodes !== undefined ? { maxNodes: ctx.defaults.walkMaxNodes } : {}),
      ...(ctx.defaults?.walkThinkTimeoutMs !== undefined ? { thinkTimeoutMs: ctx.defaults.walkThinkTimeoutMs } : {}),
    });
  } catch (e) {
    return fail(tool, hud, 'precondition_failed', String((e as Error)?.message ?? e));
  }
  const range = Math.max(0, args.range ?? 1.5);
  const initialSelfPos = ctx.store.self?.value?.pos;
  const scopeId = `nav:${Date.now()}:${Math.random().toString(36).slice(2)}`;
  const guardScope = resolvedGuards.length > 0
    ? ctx.kernel.pushGuardScope!(scopeId, resolvedGuards)
    : undefined;
  const checkHalted = (navMode: 'pure_walk' | 'terrain_nav', currentHud: AmbientHud): RawExecutionResult | undefined => {
    const trip = guardScope?.trip();
    if (!trip || trip.mode !== 'halt' || ctx.signal.aborted) return undefined;
    const curPos = ctx.store.self?.value?.pos;
    const moved = initialSelfPos !== undefined && curPos !== undefined
      && Math.hypot(curPos[0] - initialSelfPos[0], curPos[1] - initialSelfPos[1], curPos[2] - initialSelfPos[2]) > 0.1;
    const data = {
      resolvedPos: pos,
      mode: navMode,
      profile,
      haltedBy: { guardId: trip.guardId, detail: trip.detail },
    };
    return moved ? ok(tool, currentHud, data) : noOp(tool, currentHud, data);
  };
  try {
    const earlyHalt = checkHalted('pure_walk', hud);
    if (earlyHalt) return earlyHalt;
    const walked = await ctx.kernel.walk({ kind: 'cell', pos }, range, {
      profile,
      maxNodes: search.maxNodes,
      thinkTimeoutMs: search.thinkTimeoutMs,
      ...(args.budget ? { budget: args.budget } : {}),
    });
    if (succeeded(walked)) {
      return { ...walked, tool, data: { resolvedPos: pos, mode: 'pure_walk', profile } };
    }
    const walkHalt = checkHalted('pure_walk', walked.hud ?? hud);
    if (walkHalt) return walkHalt;
    if (walked.reason !== 'no_path') {
      return {
        ...walked,
        tool,
        hud: walked.hud ?? hud,
      };
    }
    if (!args.allowMine && !args.allowBridge) {
      return {
        ...fail(tool, walked.hud, walked.reason ?? 'no_path', walked.reasonDetail ?? 'pure walk has no path'),
        ...(walked.evidence ? { evidence: walked.evidence } : {}),
      };
    }
  // Bounded 3D terrain planner (spec §7.2): A* over observed cells, shared profile/risk rules.
  const self = ctx.store.self?.value;
  if (!self) return fail(tool, hud, 'insufficient_evidence', 'self not observed');
  const startPos: Vec3 = [self.feetCell[0], self.feetCell[1], self.feetCell[2]];
  const searchLimit = Math.min(4000, search.maxNodes);
  const deadline = Date.now() + search.thinkTimeoutMs;
  const maxSteps = Math.max(1, Math.floor(args.maxSteps ?? 64));
  const allowMine = args.allowMine === true;
  const allowBridge = args.allowBridge === true;
  const bridgeSelector = args.bridgeBlocks ?? ctx.defaults?.bridgeBlocks ?? DEFAULT_BRIDGE_BLOCKS;
  const inv = inventory(ctx);
  const availableBridgeCount = inv.filter((s) => s.count > 0 && matchItem(s, bridgeSelector, ctx)).reduce((n, s) => n + s.count, 0);
  const pickBridgeBlock = (): InvItemStack | undefined =>
    inventory(ctx).find((s) => s.count > 0 && matchItem(s, bridgeSelector, ctx));
  const withinRange = (p: Vec3): boolean => Math.hypot(p[0] - pos[0], p[1] - pos[1], p[2] - pos[2]) <= range;
  const key = (p: Vec3) => `${p[0]},${p[1]},${p[2]}`;

  type CellStatus = 'open' | 'water' | 'solid' | 'hazard' | 'fluid_blocked' | 'unknown';
  const cellStatus = (p: Vec3): { status: CellStatus; spec?: BlockSpec } => {
    const f = ctx.store.blockAt(p);
    if (isUnknown(f)) return { status: 'unknown' };
    if (ctx.store.hazards.isHazard(f.value)) return { status: 'hazard', spec: f.value };
    if (ctx.store.hazards.isFluid(f.value)) {
      if (!profile.allowWater || !ctx.store.hazards.isWater(f.value)) {
        return { status: 'fluid_blocked', spec: f.value };
      }
      const solid = ctx.store.solidAt(p);
      if (solid === undefined) return { status: 'unknown', spec: f.value };
      return { status: solid ? 'solid' : 'water', spec: f.value };
    }
    const solid = ctx.store.solidAt(p);
    if (solid === undefined) return { status: 'unknown', spec: f.value };
    return { status: solid ? 'solid' : 'open', spec: f.value };
  };

  let sawUnknownFrontier = false;
  let sawNoBridge = false;
  let firstBlocker: { pos: Vec3; id: string; fluidFlowDir?: string } | undefined;
  const noteBlocker = (p: Vec3, spec?: BlockSpec): void => {
    if (firstBlocker || !spec) return;
    const flow = spec.fluid ? ctx.store.hazards.fluidFlowDir(ctx.store.activeShell ?? { get: () => undefined }, p) : undefined;
    firstBlocker = { pos: p, id: normalizeId(spec.id), ...(flow ? { fluidFlowDir: flow } : {}) };
  };

  const evaluateMove = (
    from: Vec3,
    q: Vec3,
    dy: number,
    usedBridges: number,
  ): { ok: true; bridgeCost: number; stepCost: number } | { ok: false } => {
    const feet = cellStatus(q);
    const head = cellStatus([q[0], q[1] + 1, q[2]]);
    const floorPos: Vec3 = [q[0], q[1] - 1, q[2]];
    const floor = cellStatus(floorPos);
    if (feet.status === 'unknown' || head.status === 'unknown' || floor.status === 'unknown') {
      sawUnknownFrontier = true;
      return { ok: false };
    }
    if (feet.status === 'hazard' || head.status === 'hazard' || floor.status === 'hazard') {
      noteBlocker(feet.status === 'hazard' ? q : head.status === 'hazard' ? [q[0], q[1] + 1, q[2]] : floorPos,
        feet.spec ?? head.spec ?? floor.spec);
      return { ok: false };
    }
    if (feet.status === 'fluid_blocked' || head.status === 'fluid_blocked' || floor.status === 'fluid_blocked') {
      noteBlocker(feet.status === 'fluid_blocked' ? q : head.status === 'fluid_blocked' ? [q[0], q[1] + 1, q[2]] : floorPos,
        feet.spec ?? head.spec ?? floor.spec);
      return { ok: false };
    }
    const needsMine = feet.status === 'solid' || head.status === 'solid';
    if (needsMine && !allowMine) {
      noteBlocker(feet.status === 'solid' ? q : [q[0], q[1] + 1, q[2]], feet.spec ?? head.spec);
      return { ok: false };
    }
    // Water node requires solid support (no swimming over unsupported water).
    const needsBridge = floor.status === 'open' || floor.status === 'water';
    if (needsBridge) {
      if (!allowBridge || floor.status === 'water') {
        noteBlocker(floorPos, floor.spec);
        return { ok: false };
      }
      if (usedBridges + 1 > availableBridgeCount) {
        sawNoBridge = true;
        noteBlocker(floorPos, floor.spec);
        return { ok: false };
      }
    }
    // Terrain modification steps remain bounded to dy in [-1, 1]; pure walk obeys maxDrop.
    if ((needsMine || needsBridge) && dy < -1) return { ok: false };
    if (dy === 1) {
      const stepHead = cellStatus([from[0], from[1] + 2, from[2]]);
      if (stepHead.status === 'unknown') {
        sawUnknownFrontier = true;
        return { ok: false };
      }
      if (stepHead.status !== 'open' && stepHead.status !== 'water') {
        noteBlocker([from[0], from[1] + 2, from[2]], stepHead.spec);
        return { ok: false };
      }
    }
    if (dy < 0) {
      for (let dropY = from[1] + 1; dropY >= q[1] + 2; dropY -= 1) {
        const col = cellStatus([q[0], dropY, q[2]]);
        if (col.status === 'unknown') {
          sawUnknownFrontier = true;
          return { ok: false };
        }
        if (col.status === 'solid' || col.status === 'hazard' || col.status === 'fluid_blocked') {
          noteBlocker([q[0], dropY, q[2]], col.spec);
          return { ok: false };
        }
      }
    }
    const waterPenalty = feet.status === 'water' || head.status === 'water' ? 1.5 : 0;
    const stepCost = 1 + (dy !== 0 ? Math.abs(dy) : 0) + (needsMine ? 1 : 0) + (needsBridge ? 1 : 0) + waterPenalty;
    return { ok: true, bridgeCost: needsBridge ? 1 : 0, stepCost };
  };

  const h = (p: Vec3) => Math.abs(p[0] - pos[0]) + Math.abs(p[1] - pos[1]) + Math.abs(p[2] - pos[2]);
  const open = new Map<string, { p: Vec3; g: number; f: number; bridges: number; parent?: string }>();
  const nodes = new Map<string, { p: Vec3; g: number; f: number; bridges: number; parent?: string }>();
  const closed = new Set<string>();
  const startNode = { p: startPos, g: 0, f: h(startPos), bridges: 0 };
  open.set(key(startPos), startNode);
  nodes.set(key(startPos), startNode);
  let found: string | undefined;
  let visited = 0;
  let timedOut = false;
  while (open.size > 0 && visited < searchLimit) {
    if (Date.now() >= deadline) {
      timedOut = true;
      break;
    }
    let bestKey: string | undefined;
    let best: { p: Vec3; g: number; f: number; bridges: number; parent?: string } | undefined;
    for (const [k, n] of open) if (!best || n.f < best.f) { best = n; bestKey = k; }
    if (!best || bestKey === undefined) break;
    open.delete(bestKey);
    if (closed.has(bestKey)) continue;
    closed.add(bestKey);
    visited += 1;
    if (withinRange(best.p)) { found = bestKey; break; }
    const dirs: Vec3[] = [[1,0,0],[-1,0,0],[0,0,1],[0,0,-1]];
    for (const d of dirs) {
      for (let dy = 1; dy >= -profile.maxDrop; dy -= 1) {
        const q: Vec3 = [best.p[0] + d[0], best.p[1] + dy, best.p[2] + d[2]];
        const k = key(q);
        if (closed.has(k)) continue;
        const evalRes = evaluateMove(best.p, q, dy, best.bridges);
        if (!evalRes.ok) continue;
        const g = best.g + evalRes.stepCost;
        const prev = open.get(k);
        if (!prev || g < prev.g) {
          const node = { p: q, g, f: g + h(q), bridges: best.bridges + evalRes.bridgeCost, parent: bestKey };
          open.set(k, node);
          nodes.set(k, node);
        }
      }
    }
  }
  if (!found) {
    if (timedOut) {
      return fail(tool, walked.hud, 'budget_exceeded', `terrain planner thinkTimeoutMs (${search.thinkTimeoutMs}ms) exceeded`);
    }
    if (sawUnknownFrontier && !firstBlocker) {
      return fail(tool, walked.hud, 'insufficient_evidence', 'terrain coverage unknown');
    }
    return {
      ...fail(tool, walked.hud, 'no_path', sawNoBridge ? 'insufficient bridgeBlocks in inventory' : 'terrain planner exhausted without a path'),
      ...(firstBlocker ? { evidence: [{ claim: 'terrain_blocker', source: 'authoritative' as const, value: firstBlocker }] } : {}),
    };
  }
  const path: Vec3[] = [];
  for (let k: string | undefined = found; k; ) {
    const n = nodes.get(k);
    if (!n) break;
    path.push(n.p);
    k = n.parent;
  }
  path.reverse();
  if (path.length - 1 > maxSteps) {
    return fail(tool, hud, 'no_path', `terrain path has ${path.length - 1} segments, exceeds maxSteps ${maxSteps}`);
  }
  let cur = startPos;
  for (const next of path.slice(1)) {
    checkActive(ctx);
    const preStepHalt = checkHalted('terrain_nav', ctx.hud());
    if (preStepHalt) return preStepHalt;
    let feet = cellStatus(next);
    let head = cellStatus([next[0], next[1] + 1, next[2]]);
    let floor = cellStatus([next[0], next[1] - 1, next[2]]);
    if (feet.status === 'unknown' || head.status === 'unknown' || floor.status === 'unknown') {
      return fail(tool, hud, 'insufficient_evidence', 'terrain unknown during execution');
    }
    if (feet.status === 'hazard' || head.status === 'hazard' || floor.status === 'hazard'
      || feet.status === 'fluid_blocked' || head.status === 'fluid_blocked' || floor.status === 'fluid_blocked') {
      return fail(tool, hud, 'blocked_by_obstacle', 'terrain cell is hazardous or disallowed fluid');
    }
    const headPos: Vec3 = [next[0], next[1] + 1, next[2]];
    // From standing eye height, the head block can occlude the feet block.
    for (const obstruction of [headPos, next]) {
      if (cellStatus(obstruction).status !== 'solid') continue;
      if (!allowMine) return fail(tool, hud, 'blocked_by_obstacle', 'terrain requires mining but allowMine is false');
      const mined = await mineBlock(ctx, { target: { kind: 'cell', pos: obstruction }, autoApproach: false, breakThrough: false });
      if (!succeeded(mined)) return checkHalted('terrain_nav', mined.hud ?? hud) ?? mined;
    }
    if (floor.status === 'open') {
      if (!allowBridge) return fail(tool, hud, 'blocked_by_obstacle', 'terrain requires bridging but allowBridge is false');
      const bridgeStack = pickBridgeBlock();
      if (!bridgeStack) return fail(tool, hud, 'no_path', 'no matching bridgeBlocks in inventory');
      const placed = await placeBlock(ctx, { target: { kind: 'cell', pos: [next[0], next[1] - 1, next[2]] }, block: { id: bridgeStack.item }, autoApproach: false });
      if (!succeeded(placed)) return checkHalted('terrain_nav', placed.hud ?? hud) ?? placed;
      floor = cellStatus([next[0], next[1] - 1, next[2]]);
    }
    // Re-observe support/head/feet immediately before dispatching walk using the same policy.
    feet = cellStatus(next);
    head = cellStatus([next[0], next[1] + 1, next[2]]);
    floor = cellStatus([next[0], next[1] - 1, next[2]]);
    if (feet.status === 'unknown' || head.status === 'unknown' || floor.status === 'unknown') {
      return fail(tool, hud, 'insufficient_evidence', 'terrain changed to unknown before walk');
    }
    if (feet.status === 'hazard' || head.status === 'hazard' || floor.status === 'hazard'
      || feet.status === 'fluid_blocked' || head.status === 'fluid_blocked' || floor.status === 'fluid_blocked') {
      return fail(tool, hud, 'blocked_by_obstacle', 'terrain became hazardous before walk');
    }
    if (feet.status === 'solid' || head.status === 'solid') {
      return fail(tool, hud, 'blocked_by_obstacle', 'terrain obstruction remained before walk');
    }
    if (floor.status !== 'solid') {
      return fail(tool, hud, 'blocked_by_obstacle', 'terrain solid support missing before walk');
    }
    const step = await ctx.kernel.walk({ kind: 'cell', pos: next }, 0.45, {
      profile,
      maxNodes: search.maxNodes,
      thinkTimeoutMs: search.thinkTimeoutMs,
      ...(args.budget ? { budget: args.budget } : {}),
    });
    if (!succeeded(step)) {
      return checkHalted('terrain_nav', step.hud ?? hud) ?? {
        ...fail(tool, step.hud, step.reason ?? 'no_path', step.reasonDetail ?? 'terrain step failed'),
        ...(step.evidence ? { evidence: step.evidence } : {}),
      };
    }
    cur = next;
  }
  const postLoopHalt = checkHalted('terrain_nav', ctx.hud());
  if (postLoopHalt) return postLoopHalt;
  if (!withinRange(cur)) return fail(tool, hud, 'no_path', 'terrain path did not reach the requested range');
  return ok(tool, hud, { resolvedPos: pos, mode: 'terrain_nav', nodes: visited, profile });
  } finally {
    guardScope?.pop();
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

async function loadSlot(
  ctx: L2Context,
  menuSlot: number,
  item: string,
  count: number,
  expectedWindowId?: number,
  mode: 'add' | 'ensure_at_least' = 'ensure_at_least',
  consumedDuringLoad?: (before: WindowState, after: WindowState) => boolean,
): Promise<number> {
  const first = windowState(ctx);
  const existing = first?.slots.find((s) => s.menuSlot === menuSlot)?.stack ?? null;
  if (existing && !sameItem(existing, item)) throw new Error(`slot ${menuSlot} already holds ${existing.item}`);
  const target = mode === 'add' ? (existing?.count ?? 0) + Math.max(0, count) : Math.max(0, count);
  let missing = Math.max(0, target - (existing?.count ?? 0));
  if (missing === 0) return 0;
  let consumedTotal = 0;
  const windowId = expectedWindowId ?? first?.windowId;
  const ensureWindow = (): void => {
    if (ctx.signal.aborted) throw new Error('load cancelled');
    const current = windowState(ctx);
    if (!current || current.windowId !== windowId) throw new Error('window changed during load');
  };
  let heldSource: number | undefined;
  try {
    while (missing > 0) {
      ensureWindow();
      const stack = inventory(ctx)
        .filter((s) => sameItem(s, item) && s.count > 0)
        .sort((a, b) => b.count - a.count)[0];
      if (!stack) throw new Error(`missing ${item}`);
      const take = Math.min(missing, stack.count);
      const before = windowState(ctx)!;
      const beforeCount = before.slots.find((s) => s.menuSlot === menuSlot)?.stack?.count ?? 0;
      const stockBefore = consumedDuringLoad ? itemCount(inventory(ctx), item) : 0;
      await click(ctx, stack.invSlot, 'left', undefined, windowId);
      heldSource = stack.invSlot;
      ensureWindow();
      for (let i = 0; i < take; i += 1) {
        ensureWindow();
        await clickMenu(ctx, menuSlot, 'right', undefined, windowId);
      }
      ensureWindow();
      await click(ctx, stack.invSlot, 'left', undefined, windowId);
      heldSource = undefined;
      let confirmedCount = 0;
      let consumed = 0;
      await waitWindow(ctx, (w) => {
        confirmedCount = 0;
        consumed = 0;
        if (!w || w.windowId !== windowId || w.carried !== null) return false;
        const now = w.slots.find((s) => s.menuSlot === menuSlot)?.stack;
        if (now && !sameItem(now, item)) return false;
        const slotDelta = (now?.count ?? 0) - beforeCount;
        if (slotDelta < take && consumedDuringLoad?.(before, w)) {
          const moved = stockBefore - itemCount(inventory(ctx), item);
          consumed = Math.max(0, Math.min(take, moved) - slotDelta);
        }
        confirmedCount = Math.max(0, Math.min(take, slotDelta + consumed));
        return confirmedCount === take;
      }, 1000);
      if (confirmedCount <= 0) throw new Error(`slot ${menuSlot} did not confirm ${take} ${item}`);
      consumedTotal += consumed;
      missing -= confirmedCount;
    }
  } catch (e) {
    if (heldSource !== undefined) {
      try { await clearCursor(ctx, heldSource, new Set(), windowId); } catch { /* preserve original */ }
    }
    throw e;
  }
  return consumedTotal;
}

async function waitInventory(ctx: L2Context, pred: (inv: InvItemStack[]) => boolean, ms: number): Promise<boolean> {
  return waitForEvent(ctx, ['inventory_changed', 'self_tick'], () => pred(inventory(ctx)), ms);
}

async function waitWindow(ctx: L2Context, pred: (w: WindowState | undefined) => boolean, ms: number): Promise<boolean> {
  return waitForEvent(ctx, ['window_changed', 'self_tick'], () => pred(windowState(ctx)), ms);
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
  const matched = await waitForEvent(
    ctx,
    ['block_changed', 'self_tick'],
    () => {
      const f = ctx.store.blockAt(pos);
      return !isUnknown(f) && pred(f.value);
    },
    ms,
  );
  if (!matched) return undefined;
  const f = ctx.store.blockAt(pos);
  if (!isUnknown(f) && pred(f.value)) {
    // Wait for any 3x3x3 SurfaceShell patch triggered by this block_changed so subsequent
    // staircase/vein steps immediately observe newly exposed adjacent/underlying blocks.
    await ctx.store.activeShell?.whenIdle?.();
    return f.value;
  }
  return undefined;
}

function samePos(a: Vec3, b: Vec3): boolean {
  return a[0] === b[0] && a[1] === b[1] && a[2] === b[2];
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

export async function farmTill(ctx: L2Context, args: { target: Target }): Promise<RawExecutionResult> {
  const tool = 'act.farm.till';
  const hud = ctx.hud();
  const pos = resolveTarget(ctx.store, args.target);
  if (!pos) return fail(tool, hud, 'precondition_failed', 'target did not resolve');
  const isFarmland = (spec: BlockSpec) => normalizeId(spec.id) === 'minecraft:farmland';
  const before = ctx.store.blockAt(pos);
  if (!isUnknown(before) && isFarmland(before.value)) return noOp(tool, hud, { resolvedPos: pos });
  const approached = await approach(ctx, tool, hud, pos);
  if (approached) return approached;
  const current = ctx.store.blockAt(pos);
  if (isUnknown(current)) return fail(tool, hud, 'insufficient_evidence', current.reason);
  if (isFarmland(current.value)) return noOp(tool, hud, { resolvedPos: pos });
  if (itemTagEntries(ctx, 'minecraft:hoes').length === 0) {
    return fail(tool, hud, 'insufficient_evidence', 'minecraft:hoes tag not available');
  }
  const equipped = await equip(ctx, { item: { kind: 'tag', tag: 'minecraft:hoes' } });
  if (!succeeded(equipped)) return equipped;
  const used = await ctx.kernel.useBlock(pos, 'up');
  if (!succeeded(used)) return fail(tool, hud, used.reason ?? 'effect_not_observed', used.reasonDetail ?? 'till rejected');
  const tilled = await waitBlock(ctx, pos, isFarmland, 1500);
  if (!tilled) {
    const after = ctx.store.blockAt(pos);
    if (isUnknown(after)) return fail(tool, hud, 'insufficient_evidence', after.reason);
    return { tool, effectStatus: 'fail', controlStatus: 'completed', reason: 'effect_not_observed', reasonDetail: 'not farmland', hud };
  }
  return ok(tool, hud, { resolvedPos: pos });
}

export async function farmPlant(
  ctx: L2Context,
  args: { target: Target; seed: string; face?: Face; expectBlock?: BlockSpec },
): Promise<RawExecutionResult> {
  const tool = 'act.farm.plant';
  const hud = ctx.hud();
  const supportPos = resolveTarget(ctx.store, args.target);
  if (!supportPos) return fail(tool, hud, 'precondition_failed', 'target did not resolve');
  const face: Face = args.face ?? 'up';
  const deltaFace = FACE_DELTA[face];
  const cropPos: Vec3 = [supportPos[0] + deltaFace[0], supportPos[1] + deltaFace[1], supportPos[2] + deltaFace[2]];
  const supportBefore = ctx.store.blockAt(supportPos);
  if (isUnknown(supportBefore)) return fail(tool, hud, 'insufficient_evidence', supportBefore.reason);
  if (AIR.has(normalizeId(supportBefore.value.id)) || ctx.store.hazards.isFluid(supportBefore.value)) {
    return fail(tool, hud, 'precondition_failed', 'plant support cell is not solid');
  }
  const cropBefore = ctx.store.blockAt(cropPos);
  if (isUnknown(cropBefore)) return fail(tool, hud, 'insufficient_evidence', cropBefore.reason);
  if (!AIR.has(normalizeId(cropBefore.value.id))) {
    return fail(tool, hud, 'precondition_failed', 'crop target cell is not air');
  }
  const selfBefore = ctx.store.self?.value;
  if (!selfBefore) return fail(tool, hud, 'insufficient_evidence', 'self not observed');
  const gameMode = selfBefore.gameMode;
  if (gameMode !== 'survival' && gameMode !== 'creative') {
    return fail(tool, hud, 'insufficient_evidence', `cannot verify planting in gameMode ${String(gameMode)}`);
  }

  const approached = await approach(ctx, tool, hud, supportPos);
  if (approached) return approached;
  const equipped = await equip(ctx, { item: args.seed });
  if (!succeeded(equipped)) return equipped;

  const cropRecheck = ctx.store.blockAt(cropPos);
  if (isUnknown(cropRecheck)) return fail(tool, hud, 'insufficient_evidence', cropRecheck.reason);
  if (!AIR.has(normalizeId(cropRecheck.value.id))) {
    return fail(tool, hud, 'precondition_failed', 'crop target cell ceased to be air');
  }
  const selfNow = ctx.store.self?.value;
  if (!selfNow || (selfNow.gameMode !== 'survival' && selfNow.gameMode !== 'creative')) {
    return fail(tool, hud, 'insufficient_evidence', `cannot verify planting in gameMode ${String(selfNow?.gameMode)}`);
  }
  if (!ctx.selfName) {
    return { tool, effectStatus: 'unobservable', controlStatus: 'completed', reason: 'attribution_uncertain', reasonDetail: 'self actor is not configured', hud };
  }
  if (!ctx.diff) {
    return fail(tool, hud, 'insufficient_evidence', 'completion diff is unavailable');
  }

  const checkpoint = ctx.diff.checkpoint();
  const used = await ctx.kernel.useBlock(supportPos, face);
  if (!succeeded(used)) return fail(tool, used.hud ?? hud, used.reason ?? 'effect_not_observed', used.reasonDetail ?? 'plant rejected');

  const normalizedSeed = normalizeId(args.seed);
  let plantResolved: RawExecutionResult | undefined;
  await waitForEvent(
    ctx,
    ['block_changed', 'inventory_changed', 'self_tick'],
    () => {
      if (ctx.signal.aborted) {
        const aborted = abortedFailure(ctx);
        plantResolved = { ...fail(tool, hud, aborted?.reason ?? 'cancelled', aborted?.detail ?? 'plant cancelled'), controlStatus: 'interrupted' };
        return true;
      }
      const delta = ctx.diff!.diff(checkpoint);
      if (delta.incomplete || delta.blocks.truncated) {
        plantResolved = { tool, effectStatus: 'unobservable', controlStatus: 'completed', reason: 'insufficient_evidence', reasonDetail: 'plant confirmation has an evidence gap', hud, delta };
        return true;
      }
      const current = ctx.store.blockAt(cropPos);
      const change = delta.blocks.changes.find((entry) => samePos(entry.pos, cropPos));
      if (change) {
        if (!AIR.has(normalizeId(change.before.id)) || AIR.has(normalizeId(change.after.id)) || change.actor !== ctx.selfName) {
          plantResolved = {
            tool,
            effectStatus: 'ambiguous',
            controlStatus: 'completed',
            reason: 'attribution_uncertain',
            reasonDetail: `crop event ${normalizeId(change.before.id)}->${normalizeId(change.after.id)} by ${change.actor ?? 'unknown'}`,
            hud,
            delta,
          };
          return true;
        }
        if (isUnknown(current)) {
          plantResolved = fail(tool, hud, 'insufficient_evidence', current.reason);
          return true;
        }
        if (stableSpecKey(current.value) !== stableSpecKey(change.after)) {
          plantResolved = {
            tool,
            effectStatus: 'ambiguous',
            controlStatus: 'completed',
            reason: 'attribution_uncertain',
            reasonDetail: 'crop state diverged from checkpoint event',
            hud,
            delta,
          };
          return true;
        }
        if (args.expectBlock && (!matchBlockSpec(current.value, args.expectBlock) || !matchBlockSpec(change.after, args.expectBlock))) {
          plantResolved = {
            tool,
            effectStatus: 'fail',
            controlStatus: 'completed',
            reason: 'effect_not_observed',
            reasonDetail: `planted block ${current.value.id} did not match ${args.expectBlock.id}`,
            hud,
            delta,
            data: { resolvedPos: supportPos, cropPos, actual: current.value },
          };
          return true;
        }
        if (selfNow.gameMode === 'survival') {
          const netSeedDelta = Object.entries(delta.inventory.netCounts)
            .filter(([k]) => normalizeId(k) === normalizedSeed)
            .reduce((sum, [, v]) => sum + v, 0);
          const seedSlotDecreased = delta.inventory.slotDiffs.some((d) => {
            const prevItem = d.before?.item;
            if (!prevItem || normalizeId(prevItem) !== normalizedSeed) return false;
            const nextCount = d.after && normalizeId(d.after.item) === normalizedSeed ? d.after.count : 0;
            return nextCount < d.before!.count;
          });
          let pickedUpSeedDrop = false;
          for (const [entityId, drop] of checkpoint.dropsNear?.entries?.() ?? []) {
            if (normalizeId(drop.item) === normalizedSeed && !ctx.store.entities.has(entityId)) {
              pickedUpSeedDrop = true;
              break;
            }
          }
          if (netSeedDelta <= -1 || seedSlotDecreased || (netSeedDelta >= 0 && pickedUpSeedDrop)) {
            plantResolved = ok(tool, hud, { resolvedPos: supportPos, cropPos, crop: current.value.id, face, gameMode: 'survival' }, delta);
            return true;
          }
        } else {
          plantResolved = ok(tool, hud, { resolvedPos: supportPos, cropPos, crop: current.value.id, face, gameMode: 'creative' }, delta);
          return true;
        }
      } else if (!isUnknown(current) && !AIR.has(normalizeId(current.value.id))) {
        // Observed a non-air block at cropPos without any checkpoint event: cannot attribute.
        plantResolved = {
          tool,
          effectStatus: 'ambiguous',
          controlStatus: 'completed',
          reason: 'attribution_uncertain',
          reasonDetail: 'crop cell became non-air without a self-attributed checkpoint event',
          hud,
          delta,
        };
        return true;
      }
      return false;
    },
    1500,
  );
  if (plantResolved) return plantResolved;
  if (ctx.signal.aborted) {
    const aborted = abortedFailure(ctx);
    return { ...fail(tool, hud, aborted?.reason ?? 'cancelled', aborted?.detail ?? 'plant cancelled'), controlStatus: 'interrupted' };
  }

  const finalDelta = ctx.diff.diff(checkpoint);
  if (finalDelta.incomplete || finalDelta.blocks.truncated) {
    return { tool, effectStatus: 'unobservable', controlStatus: 'completed', reason: 'insufficient_evidence', reasonDetail: 'plant confirmation has an evidence gap', hud, delta: finalDelta };
  }
  const finalChange = finalDelta.blocks.changes.find((entry) => samePos(entry.pos, cropPos));
  if (finalChange && finalChange.actor === ctx.selfName && selfNow.gameMode === 'survival') {
    return {
      tool,
      effectStatus: 'ambiguous',
      controlStatus: 'completed',
      reason: 'effect_not_observed',
      reasonDetail: 'seed consumption was not confirmed in survival mode',
      hud,
      delta: finalDelta,
    };
  }
  return { tool, effectStatus: 'unobservable', controlStatus: 'completed', reason: 'insufficient_evidence', reasonDetail: 'crop not observed after planting', hud, delta: finalDelta };
}

export async function farmHarvest(ctx: L2Context, args: { target: Target }): Promise<RawExecutionResult> {
  const tool = 'act.farm.harvest';
  const hud = ctx.hud();
  const pos = resolveTarget(ctx.store, args.target);
  if (!pos) return fail(tool, hud, 'precondition_failed', 'target did not resolve');
  const current = ctx.store.blockAt(pos);
  if (isUnknown(current)) return fail(tool, hud, 'insufficient_evidence', current.reason);
  const id = normalizeId(current.value.id);
  if (AIR.has(id)) return noOp(tool, hud, { resolvedPos: pos });
  const isMature = current.value.isMature === true
    || (current.value.maxAge !== undefined && Number(current.value.props?.age) >= current.value.maxAge);
  if (!isMature) {
    return fail(tool, hud, 'precondition_failed', `${id} is not a mature crop`);
  }
  const mined = await mineBlock(ctx, { target: { kind: 'cell', pos }, breakThrough: false });
  return { ...mined, tool };
}
