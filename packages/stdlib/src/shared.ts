// Shared L2 helpers: result constructors, inventory/window/block queries, event-driven waits, and cursor/window cleanup.

import type {
  ActionResult, AmbientHud, BlockSpec, Face, InvItemStack, ItemStackData,
  TagSelector, Vec3, WindowState,
} from '@mc-agent/schema';
import { INVENTORY_MENU, invSlotToMenuSlot, isUnknown, normalizeId } from '@mc-agent/schema';
import type { WorldStore } from '@mc-agent/world/v2';
import type { L2Context, RawExecutionResult } from './types.js';

export const ok = <T>(tool: string, hud: AmbientHud, data?: T, delta?: ActionResult['delta']): RawExecutionResult<T> => ({
  tool, effectStatus: 'pass', controlStatus: 'completed', hud, ...(data !== undefined ? { data } : {}), ...(delta ? { delta } : {}),
});
export const noOp = <T>(tool: string, hud: AmbientHud, data?: T): RawExecutionResult<T> => ({
  tool, effectStatus: 'no_op', controlStatus: 'completed', hud, ...(data !== undefined ? { data } : {}),
});
export const fail = (tool: string, hud: AmbientHud, reason: ActionResult['reason'] & string, detail: string): RawExecutionResult => ({
  tool, effectStatus: 'unobservable', controlStatus: 'blocked', reason, reasonDetail: detail, hud,
});

export function abortedFailure(ctx: L2Context): { reason: ActionResult['reason'] & string; detail: string } | undefined {
  if (!ctx.signal.aborted) return undefined;
  const signal = ctx.signal.reason as { reason?: ActionResult['reason']; detail?: string } | undefined;
  return {
    reason: signal?.reason ?? 'cancelled',
    detail: signal?.detail ?? 'cancelled',
  };
}


export function playerMenuSlot(invSlot: number): number {
  if (invSlot === 39) return INVENTORY_MENU.armor.head;
  if (invSlot === 38) return INVENTORY_MENU.armor.chest;
  if (invSlot === 37) return INVENTORY_MENU.armor.legs;
  if (invSlot === 36) return INVENTORY_MENU.armor.feet;
  if (invSlot === 40) return INVENTORY_MENU.offhand;
  return invSlotToMenuSlot(invSlot);
}

export function menuForInv(ctx: L2Context, invSlot: number): number {
  const win = windowState(ctx);
  if (win) {
    const slot = win.slots.find((s) => s.invIndex === invSlot);
    if (slot) return slot.menuSlot;
    if (win.windowId > 0) {
      throw new Error(`invSlot ${invSlot} is not in the current window`);
    }
  }
  return playerMenuSlot(invSlot);
}

export function resolveEntityId(
  ctx: L2Context,
  args: { target?: import('@mc-agent/schema').Target; entityId?: number },
): { entityId?: number; error?: { reason: ActionResult['reason'] & string; detail: string } } {
  if (args.entityId !== undefined) return { entityId: args.entityId };
  if (args.target?.kind !== 'entity') {
    return { error: { reason: 'precondition_failed', detail: 'entityId or entity target is required' } };
  }
  if (args.target.id !== undefined) return { entityId: args.target.id };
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
  if (!match) {
    return { error: { reason: 'insufficient_evidence', detail: `no observed entity matching ${wantedType ?? 'any'} within ${radius}m` } };
  }
  return { entityId: match.id };
}

export function checkActive(ctx: L2Context): void {
  if (ctx.signal.aborted) throw new Error('cancelled');
}
export const AIR = new Set(['minecraft:air', 'minecraft:cave_air', 'minecraft:void_air']);
export const DEFAULT_BRIDGE_BLOCKS: TagSelector = { kind: 'block', id: 'minecraft:cobblestone' };

export const FACE_DELTA: Record<Face, Vec3> = {
  up: [0, 1, 0],
  down: [0, -1, 0],
  north: [0, 0, -1],
  south: [0, 0, 1],
  east: [1, 0, 0],
  west: [-1, 0, 0],
};

export function furnaceRecipeKindFromWindow(windowType: string, blockId: string): string {
  const normWin = normalizeId(windowType);
  const normBlock = normalizeId(blockId);
  if (normWin.includes('blast') || normBlock.includes('blast')) return 'blasting';
  if (normWin.includes('smoker') || normBlock.includes('smoker')) return 'smoking';
  if (normWin === 'minecraft:furnace' || normBlock === 'minecraft:furnace') return 'smelting';
  return normWin;
}

export function isLogBlock(ctx: L2Context, id: string): boolean {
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
export async function waitForEvent(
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

export function itemTagEntries(ctx: L2Context, tag: string): string[] {
  const table = ctx.store.tags?.value.items ?? {};
  const bare = tag.replace(/^#/, '');
  return table[bare] ?? table[normalizeId(bare)] ?? [];
}

export function describeSelector(sel: string | TagSelector): string {
  if (typeof sel === 'string') return sel;
  if (sel.kind === 'block') return sel.id;
  if (sel.kind === 'any_of') return sel.ids.join('|');
  return `#${sel.tag}`;
}

export function hazardNeighbor(ctx: L2Context, pos: Vec3, includeFluid = false): { pos: Vec3; id: string } | undefined {
  for (const d of [[0,0,0],[1,0,0],[-1,0,0],[0,1,0],[0,-1,0],[0,0,1],[0,0,-1]] as const) {
    const p: Vec3 = [pos[0] + d[0], pos[1] + d[1], pos[2] + d[2]];
    const f = ctx.store.blockAt(p);
    if (isUnknown(f) || (!ctx.store.hazards.isHazard(f.value) && !(includeFluid && ctx.store.hazards.isFluid(f.value)))) continue;
    return { pos: p, id: normalizeId(f.value.id) };
  }
  return undefined;
}

export function succeeded(r: ActionResult): boolean {
  return r.controlStatus === 'completed' && (r.effectStatus === 'pass' || r.effectStatus === 'no_op');
}

export function inventory(ctx: L2Context): InvItemStack[] {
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

export function windowState(ctx: L2Context): WindowState | undefined {
  return ctx.store.window?.value;
}

export function itemCount(inv: InvItemStack[], item: string): number {
  return inv.filter((s) => normalizeId(s.item) === normalizeId(item)).reduce((n, s) => n + s.count, 0);
}

export function sameItem(stack: { item: string } | null | undefined, item: string): boolean {
  return !!stack && normalizeId(stack.item) === normalizeId(item);
}

export function sameStack(stack: ItemStackData | null | undefined, candidate: ItemStackData): boolean {
  if (!stack || normalizeId(stack.item) !== normalizeId(candidate.item)) return false;
  const a = stack.meta ?? {};
  const b = candidate.meta ?? {};
  return (a.damage ?? 0) === (b.damage ?? 0)
    && (a.customName ?? '') === (b.customName ?? '')
    && JSON.stringify(a.enchants ?? {}) === JSON.stringify(b.enchants ?? {});
}

export function matchItem(stack: ItemStackData, item: string | TagSelector, ctx: L2Context): boolean {
  if (typeof item === 'string') return normalizeId(stack.item) === normalizeId(item);
  if (item.kind === 'any_of') return item.ids.some((id) => normalizeId(id) === normalizeId(stack.item));
  if (item.kind === 'block') return normalizeId(item.id) === normalizeId(stack.item);
  const tags = itemTagEntries(ctx, item.tag);
  return tags.some((id: string) => normalizeId(id) === normalizeId(stack.item));
}

export async function checkedClick(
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

export async function click(
  ctx: L2Context,
  invSlot: number,
  mode: Parameters<L2Context['kernel']['click']>[1],
  hotbar?: number,
  expectedWindowId?: number,
): Promise<void> {
  await checkedClick(ctx, menuForInv(ctx, invSlot), mode, hotbar, expectedWindowId);
}

/** Click a menu slot directly; grid/output slots are not inventory indices. */
export async function clickMenu(
  ctx: L2Context,
  menuSlot: number,
  mode: Parameters<L2Context['kernel']['click']>[1],
  hotbar?: number,
  expectedWindowId?: number,
): Promise<void> {
  await checkedClick(ctx, menuSlot, mode, hotbar, expectedWindowId);
}

export async function waitCursorEmpty(ctx: L2Context, windowId: number, ms: number): Promise<boolean> {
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
export async function cleanupScope(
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

export async function clearCursor(ctx: L2Context, preferred: number | undefined, targetSlots: Set<number>, expectedWindowId?: number): Promise<boolean> {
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

export async function closeWindowCleanup(ctx: L2Context, expectedWindowId?: number): Promise<boolean> {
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

export function emptySlot(inv: InvItemStack[], exclude: Set<number>): number | undefined {
  for (let i = 0; i < 36; i += 1) {
    if (exclude.has(i)) continue;
    if (!inv.some((s) => s.invSlot === i)) return i;
  }
  return undefined;
}


export async function bringInvSlotToHotbar0(ctx: L2Context, invSlot: number): Promise<void> {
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


export async function loadSlot(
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

export async function waitInventory(ctx: L2Context, pred: (inv: InvItemStack[]) => boolean, ms: number): Promise<boolean> {
  return waitForEvent(ctx, ['inventory_changed', 'self_tick'], () => pred(inventory(ctx)), ms);
}

export async function waitWindow(ctx: L2Context, pred: (w: WindowState | undefined) => boolean, ms: number): Promise<boolean> {
  return waitForEvent(ctx, ['window_changed', 'self_tick'], () => pred(windowState(ctx)), ms);
}

export function findNearby(store: WorldStore, id: string, radius: number): Vec3 | undefined {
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

export async function waitBlock(ctx: L2Context, pos: Vec3, pred: (spec: BlockSpec) => boolean, ms: number): Promise<BlockSpec | undefined> {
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

export function samePos(a: Vec3, b: Vec3): boolean {
  return a[0] === b[0] && a[1] === b[1] && a[2] === b[2];
}

