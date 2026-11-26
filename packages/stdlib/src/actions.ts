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
import { INVENTORY_MENU, invSlotToMenuSlot, isUnknown, matchBlockSpec, normalizeId } from '@mc-agent/schema';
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

type ToolKind = 'pickaxe' | 'axe' | 'shovel' | 'hoe';

const TOOL_IDS: Record<ToolKind, string[]> = {
  pickaxe: ['minecraft:netherite_pickaxe', 'minecraft:diamond_pickaxe', 'minecraft:iron_pickaxe', 'minecraft:stone_pickaxe', 'minecraft:golden_pickaxe', 'minecraft:wooden_pickaxe'],
  axe: ['minecraft:netherite_axe', 'minecraft:diamond_axe', 'minecraft:iron_axe', 'minecraft:stone_axe', 'minecraft:golden_axe', 'minecraft:wooden_axe'],
  shovel: ['minecraft:netherite_shovel', 'minecraft:diamond_shovel', 'minecraft:iron_shovel', 'minecraft:stone_shovel', 'minecraft:golden_shovel', 'minecraft:wooden_shovel'],
  hoe: ['minecraft:netherite_hoe', 'minecraft:diamond_hoe', 'minecraft:iron_hoe', 'minecraft:stone_hoe', 'minecraft:golden_hoe', 'minecraft:wooden_hoe'],
};

function blockTags(ctx: L2Context): Record<string, string[]> {
  return ctx.store.tags?.value.blocks ?? {};
}

function inBlockTag(ctx: L2Context, id: string, tag: string): boolean {
  const normalized = normalizeId(id);
  return (blockTags(ctx)[tag] ?? []).some((entry) => normalizeId(entry) === normalized);
}

function toolKindForBlock(ctx: L2Context, id: string): ToolKind | undefined {
  for (const kind of ['pickaxe', 'axe', 'shovel', 'hoe'] as const) {
    if (inBlockTag(ctx, id, `minecraft:mineable/${kind}`)) return kind;
  }
  const block = normalizeId(id);
  // Fallback for harnesses without the server tag table; production tags win above.
  if (block.includes('log') || block.includes('wood') || block.includes('planks') || block.includes('stem') || block.includes('hyphae')) return 'axe';
  if (block.includes('stone') || block.includes('ore') || block.includes('deepslate') || block.includes('obsidian') || block.includes('netherite') || block.includes('brick')) return 'pickaxe';
  if (block.includes('dirt') || block.includes('grass') || block.includes('sand') || block.includes('gravel') || block.includes('clay') || block.includes('snow') || block.includes('soul')) return 'shovel';
  if (block.includes('wheat') || block.includes('carrot') || block.includes('potato') || block.includes('beetroot')) return 'hoe';
  return undefined;
}

function requiredToolTier(ctx: L2Context, id: string): number | undefined {
  if (inBlockTag(ctx, id, 'minecraft:needs_diamond_tool')) return 5;
  if (inBlockTag(ctx, id, 'minecraft:needs_iron_tool')) return 4;
  if (inBlockTag(ctx, id, 'minecraft:needs_stone_tool')) return 3;
  return undefined;
}

function toolRank(item: string): number {
  const id = normalizeId(item);
  if (id.includes('netherite')) return 6;
  if (id.includes('diamond')) return 5;
  if (id.includes('iron')) return 4;
  if (id.includes('stone')) return 3;
  if (id.includes('golden')) return 2;
  if (id.includes('wooden')) return 1;
  return 0;
}

const FURNACE_KINDS: Record<string, { recipeKind: 'smelting' | 'blasting' | 'smoking'; ticks: number }> = {
  'minecraft:furnace': { recipeKind: 'smelting', ticks: 200 },
  'minecraft:blast_furnace': { recipeKind: 'blasting', ticks: 100 },
  'minecraft:smoker': { recipeKind: 'smoking', ticks: 100 },
};

function furnaceKind(id: string): { id: string; recipeKind: 'smelting' | 'blasting' | 'smoking'; ticks: number } | undefined {
  const normalized = normalizeId(id);
  const kind = FURNACE_KINDS[normalized];
  return kind ? { id: normalized, ...kind } : undefined;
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
  const table = ctx.store.tags?.value.items ?? {};
  const tags = table[item.tag.replace(/^#/, '')] ?? [];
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
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const win = windowState(ctx);
    if (!win) return false;
    if (win.windowId !== windowId) return false;
    if (win.carried === null) return true;
    await new Promise((r) => setTimeout(r, 25));
  }
  const win = windowState(ctx);
  return !!win && win.windowId === windowId && win.carried === null;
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
  const destination = preferred ?? emptySlot(inventory(ctx), targetSlots);
  if (destination === undefined) return false;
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
  } catch (e) {
    const aborted = abortedFailure(ctx);
    return {
      ...fail(tool, hud, aborted?.reason ?? 'effect_not_observed', aborted?.detail ?? String((e as Error)?.message ?? e)),
      failedPhase: 'distribute',
    };
  } finally {
    if (!(await clearCursor(ctx, heldSource, targetSlots, 0))) {
      const aborted = abortedFailure(ctx);
      return aborted
        ? { ...fail(tool, hud, aborted.reason, `${aborted.detail}; cursor cleanup failed`), failedPhase: 'distribute' }
        : fail(tool, hud, 'insufficient_evidence', 'cursor could not be returned safely');
    }
  }

  // The last click's authoritative window/inventory update may trail the receipt by a tick.
  const deadline = Date.now() + 1500;
  while (Date.now() < deadline) {
    checkActive(ctx);
    const win = windowState(ctx);
    const inv2 = inventory(ctx);
    const ready = win !== undefined && win.carried === null
      && args.layout.every((l) => (inv2.find((s) => s.invSlot === l.slot)?.count ?? 0) === l.count);
    if (ready) break;
    await new Promise((r) => setTimeout(r, 50));
  }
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
  if (entityId === undefined && args.target?.kind === 'entity') entityId = args.target.id;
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
      if (!stack || normalizeId(stack.item) !== normalizeId(offer.result.item) || stack.count < offer.result.count) return false;
      const costOk = (slot: number | undefined, cost: { item: string; count: number } | undefined): boolean => {
        if (slot === undefined) return true;
        const now = w.slots.find((s) => s.menuSlot === slot)?.stack;
        if (!cost) return !now;
        return !!now && normalizeId(now.item) === normalizeId(cost.item) && now.count === cost.count;
      };
      return costOk(in1, offer.costA) && costOk(in2, offer.costB);
    }, 1500);
    const before = inventory(ctx);
    const outputStack = windowState(ctx)?.slots.find((s) => s.menuSlot === out)?.stack;
    if (!outReady || !outputStack || normalizeId(outputStack.item) !== normalizeId(offer.result.item)) {
      return { tool, effectStatus: 'ambiguous', controlStatus: 'completed', reason: 'effect_not_observed', reasonDetail: 'trade output not produced', hud };
    }
    const beforeCount = before.filter((s) => normalizeId(s.item) === normalizeId(outputStack.item)).reduce((n, s) => n + s.count, 0);
    const clicked = await ctx.kernel.click(out, 'shift_left', undefined, openedWindowId);
    if (!succeeded(clicked)) return fail(tool, hud, 'effect_not_observed', clicked.reasonDetail ?? 'trade output rejected');
    const after = await waitInventory(ctx, (inv) => {
      const total = inv.filter((s) => normalizeId(s.item) === normalizeId(outputStack.item)).reduce((n, s) => n + s.count, 0);
      if (total < beforeCount + outputStack.count) return false;
      const name = outputStack.meta?.customName;
      return name === undefined || inv.some((s) => normalizeId(s.item) === normalizeId(outputStack.item) && s.meta?.customName === name);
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
    const hint = toolKindForBlock(ctx, args.bestForBlock);
    const suffix = hint ? `_${hint}` : undefined;
    const remaining = (stack: InvItemStack): number =>
      stack.meta?.maxDamage !== undefined ? stack.meta.maxDamage - (stack.meta.damage ?? 0) : Number.MAX_SAFE_INTEGER;
    candidates = [...candidates].sort((a, b) => {
      const hintDelta = suffix
        ? Number(normalizeId(b.item).endsWith(suffix)) - Number(normalizeId(a.item).endsWith(suffix))
        : 0;
      return hintDelta || remaining(b) - remaining(a) || toolRank(b.item) - toolRank(a.item);
    });
  }
  const undamaged = candidates.filter((s) => !(s.meta?.damage !== undefined && s.meta.maxDamage !== undefined && s.meta.damage >= s.meta.maxDamage - 1));
  const stack = (undamaged.length > 0 ? undamaged : candidates).find((s) => s.count > 0);
  if (!stack) return fail(tool, hud, 'precondition_failed', `no ${String(args.item)} in inventory`);

  const beforeSelf = ctx.store.self?.value;
  const armorInvSlot = dest === 'head' ? 39 : dest === 'chest' ? 38 : dest === 'legs' ? 37 : 36;
  const already = dest === 'hand'
    ? sameStack(beforeSelf?.mainHand, stack)
    : dest === 'offhand'
      ? sameStack(beforeSelf?.offHand, stack)
      : inv.some((s) => s.invSlot === armorInvSlot && sameStack(s, stack));
  if (already) return noOp(tool, hud, { equipped: stack.item, dest });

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
    await click(ctx, stack.invSlot, 'left');
    await ctx.kernel.click(menuForInv(ctx, armorInvSlot), 'left');
    if (windowState(ctx)?.carried !== null) await click(ctx, stack.invSlot, 'left');
  }

  const after = await waitInventory(ctx, (inv2) => {
    const self = ctx.store.self?.value;
    if (dest === 'hand') return !!self && sameStack(self.mainHand, stack);
    if (dest === 'offhand') return !!self && sameStack(self.offHand, stack);
    return inv2.some((s) => s.invSlot === armorInvSlot && sameStack(s, stack));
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
  const before = ctx.store.blockAt(pos);
  if (!isUnknown(before)) {
    if (matchBlockSpec(before.value, args.block)) return noOp(tool, hud, { resolvedPos: pos });
    if (!AIR.has(normalizeId(before.value.id)) && !args.replaceExisting) {
      return fail(tool, hud, 'precondition_failed', 'target is occupied');
    }
  } else if (args.autoApproach === false) {
    return fail(tool, hud, 'insufficient_evidence', before.reason);
  }
  if (args.autoApproach !== false) {
    const approached = await approach(ctx, tool, hud, pos);
    if (approached) return approached;
  }
  // Approach may move the shell or another actor may change the target; re-read the same
  // explicit cell before mining or placing.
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
  let self = ctx.store.self?.value;
  if (self && ((self.feetCell[0] === pos[0] && self.feetCell[2] === pos[2] && (self.feetCell[1] === pos[1] || self.feetCell[1] + 1 === pos[1])))) {
    const retreats: Vec3[] = [[1,0,0],[-1,0,0],[0,0,1],[0,0,-1]];
    let moved = false;
    for (const d of retreats) {
      const r = await ctx.kernel.walk({ kind: 'cell', pos: [pos[0] + d[0], pos[1], pos[2] + d[2]] }, 0.45);
      if (succeeded(r)) { moved = true; break; }
    }
    if (!moved) return fail(tool, hud, 'precondition_failed', 'player occupies target cell and cannot retreat');
    self = ctx.store.self?.value;
    if (self && self.feetCell[0] === pos[0] && self.feetCell[2] === pos[2] && (self.feetCell[1] === pos[1] || self.feetCell[1] + 1 === pos[1])) {
      return fail(tool, hud, 'precondition_failed', 'player still occupies target cell');
    }
  }

  if (args.block.props?.facing) {
    const horizontal: Record<string, Vec3> = {
      north: [0, 0, -1], south: [0, 0, 1], west: [-1, 0, 0], east: [1, 0, 0],
    };
    const d = horizontal[args.block.props.facing];
    if (d) {
      // Player look direction determines the placed stair's facing; stand on the
      // opposite side so the look ray points along the requested facing.
      const stand: Vec3 = [pos[0] - d[0], pos[1], pos[2] - d[2]];
      const walked = await ctx.kernel.walk({ kind: 'cell', pos: stand }, 0.45);
      if (!succeeded(walked)) return fail(tool, hud, walked.reason ?? 'no_path', walked.reasonDetail ?? 'cannot stand opposite desired facing');
      const deadline = Date.now() + 1500;
      while (Date.now() < deadline) {
        const self = ctx.store.self?.value;
        if (self && self.feetCell[0] === stand[0] && self.feetCell[1] === stand[1] && self.feetCell[2] === stand[2]) break;
        await new Promise((r) => setTimeout(r, 50));
      }
    }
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

  const half = args.block.props?.half ?? args.block.props?.type;
  const side: Array<[Vec3, Face]> = [
    [[0, 0, -1], 'south'], [[0, 0, 1], 'north'], [[-1, 0, 0], 'east'], [[1, 0, 0], 'west'],
  ];
  const candidates: Array<[Vec3, Face]> = half === 'top'
    ? [...side, [[0, -1, 0], 'up'], [[0, 1, 0], 'down']]
    : [[[0, -1, 0], 'up'], [[0, 1, 0], 'down'], ...side];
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
  const uv: [number, number] = half === 'top' ? [0.5, 0.8] : half === 'bottom' ? [0.5, 0.2] : [0.5, 0.5];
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
  const danger = hazardNeighbor(ctx, pos);
  if (danger) return fail(tool, hud, 'blocked_by_obstacle', `target is adjacent to hazard ${danger.id} at ${danger.pos.join(',')}`);
  if (args.equipBest !== false) {
    const kind = toolKindForBlock(ctx, before.value.id);
    const requiredTier = requiredToolTier(ctx, before.value.id);
    if (kind || requiredTier !== undefined) {
      const toolIds = kind ? TOOL_IDS[kind] : TOOL_IDS.pickaxe;
      const eligible = requiredTier === undefined ? toolIds : toolIds.filter((id) => toolRank(id) >= requiredTier);
      const available = eligible.filter((id) => inventory(ctx).some((stack) => normalizeId(stack.item) === normalizeId(id)));
      if (available.length === 0) {
        // Axe/shovel/hoe targets remain hand-breakable; pickaxe-class and needs_* blocks
        // cannot produce their drop without a suitable tool.
        if (kind === 'pickaxe' || requiredTier !== undefined) {
          return fail(tool, hud, 'precondition_failed', `no suitable tool for ${normalizeId(before.value.id)}`);
        }
      } else {
        const equipped = await equip(ctx, { item: { kind: 'any_of', ids: available }, dest: 'hand', bestForBlock: before.value.id });
        if (!succeeded(equipped)) return equipped;
        if (requiredTier !== undefined) {
          const equippedTool = (equipped.data as { equipped?: string } | undefined)?.equipped;
          if (!equippedTool || toolRank(equippedTool) < requiredTier) {
            return fail(tool, hud, 'precondition_failed', `requires tool tier >= ${requiredTier} for ${normalizeId(before.value.id)}`);
          }
        }
      }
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
  // Bounded 3D terrain planner (spec §7.2): A* over observed cells, no fixed-direction digging.
  const self = ctx.store.self?.value;
  if (!self) return fail(tool, hud, 'insufficient_evidence', 'self not observed');
  const startPos: Vec3 = [self.feetCell[0], self.feetCell[1], self.feetCell[2]];
  // Search budget and macro step budget are independent (spec §7.2): maxSteps limits
  // how many path segments may be executed, never how many nodes A* may inspect.
  const searchLimit = 4000;
  const maxSteps = Math.max(1, Math.floor(args.maxSteps ?? 64));
  const range = Math.max(0, args.range ?? 1.5);
  const allowMine = args.allowMine === true;
  const allowBridge = args.allowBridge === true;
  const withinRange = (p: Vec3): boolean => Math.hypot(p[0] - pos[0], p[1] - pos[1], p[2] - pos[2]) <= range;
  const key = (p: Vec3) => `${p[0]},${p[1]},${p[2]}`;
  const solidState = (p: Vec3): boolean | undefined => {
    const f = ctx.store.blockAt(p);
    if (isUnknown(f)) return undefined;
    return ctx.store.solidAt(p);
  };
  const blockedByHazard = (p: Vec3): boolean => {
    const f = ctx.store.blockAt(p);
    return !isUnknown(f) && (ctx.store.hazards.isHazard(f.value) || ctx.store.hazards.isFluid(f.value));
  };
  const canUse = (p: Vec3, standing: boolean): boolean => {
    if (blockedByHazard(p) || blockedByHazard([p[0], p[1] + 1, p[2]]) || blockedByHazard([p[0], p[1] - 1, p[2]])) return false;
    if (!standing) return true;
    const feet = solidState(p);
    const head = solidState([p[0], p[1] + 1, p[2]]);
    if (feet === undefined || head === undefined) return false;
    if (feet && !allowMine) return false;
    if (head && !allowMine) return false;
    const floor = solidState([p[0], p[1] - 1, p[2]]);
    if (floor === undefined) return false;
    if (!floor && !allowBridge) return false;
    return true;
  };
  const h = (p: Vec3) => Math.abs(p[0] - pos[0]) + Math.abs(p[1] - pos[1]) + Math.abs(p[2] - pos[2]);
  const open = new Map<string, { p: Vec3; g: number; f: number; parent?: string }>();
  const nodes = new Map<string, { p: Vec3; g: number; f: number; parent?: string }>();
  const closed = new Set<string>();
  const startNode = { p: startPos, g: 0, f: h(startPos) };
  open.set(key(startPos), startNode);
  nodes.set(key(startPos), startNode);
  let found: string | undefined;
  let visited = 0;
  while (open.size > 0 && visited < searchLimit) {
    let bestKey: string | undefined;
    let best: { p: Vec3; g: number; f: number; parent?: string } | undefined;
    for (const [k, n] of open) if (!best || n.f < best.f) { best = n; bestKey = k; }
    if (!best || bestKey === undefined) break;
    open.delete(bestKey);
    if (closed.has(bestKey)) continue;
    closed.add(bestKey);
    visited += 1;
    if (withinRange(best.p)) { found = bestKey; break; }
    const dirs: Vec3[] = [[1,0,0],[-1,0,0],[0,0,1],[0,0,-1]];
    for (const d of dirs) for (const dy of [0, 1, -1]) {
      const q: Vec3 = [best.p[0] + d[0], best.p[1] + dy, best.p[2] + d[2]];
      if (!canUse(q, true)) continue;
      const k = key(q);
      if (closed.has(k)) continue;
      const g = best.g + 1 + (dy === 0 ? 0 : 1);
      const prev = open.get(k);
      if (!prev || g < prev.g) { const node = { p: q, g, f: g + h(q), parent: bestKey }; open.set(k, node); nodes.set(k, node); }
    }
  }
  if (!found) return fail(tool, walked.hud, 'no_path', 'terrain planner exhausted without a path');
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
    let feetSolid = solidState(next);
    let headSolid = solidState([next[0], next[1] + 1, next[2]]);
    let floorSolid = solidState([next[0], next[1] - 1, next[2]]);
    if (feetSolid === undefined || headSolid === undefined || floorSolid === undefined) {
      return fail(tool, hud, 'insufficient_evidence', 'terrain unknown during execution');
    }
    if (blockedByHazard(next) || blockedByHazard([next[0], next[1] + 1, next[2]]) || blockedByHazard([next[0], next[1] - 1, next[2]])) {
      return fail(tool, hud, 'blocked_by_obstacle', 'terrain cell is hazardous');
    }
    if (feetSolid === true) {
      if (!allowMine) return fail(tool, hud, 'blocked_by_obstacle', 'terrain requires mining but allowMine is false');
      const mined = await mineBlock(ctx, { target: { kind: 'cell', pos: next }, autoApproach: false, breakThrough: false });
      if (!succeeded(mined)) return mined;
      feetSolid = solidState(next);
    }
    if (headSolid === true) {
      if (!allowMine) return fail(tool, hud, 'blocked_by_obstacle', 'terrain head requires mining but allowMine is false');
      const mined = await mineBlock(ctx, { target: { kind: 'cell', pos: [next[0], next[1] + 1, next[2]] }, autoApproach: false, breakThrough: false });
      if (!succeeded(mined)) return mined;
      headSolid = solidState([next[0], next[1] + 1, next[2]]);
    }
    if (floorSolid === false) {
      if (!allowBridge) return fail(tool, hud, 'blocked_by_obstacle', 'terrain requires bridging but allowBridge is false');
      const placed = await placeBlock(ctx, { target: { kind: 'cell', pos: [next[0], next[1] - 1, next[2]] }, block: { id: 'minecraft:cobblestone' }, autoApproach: false });
      if (!succeeded(placed)) return placed;
      floorSolid = solidState([next[0], next[1] - 1, next[2]]);
    }
    // Re-observe the exact support/head/feet immediately before dispatching walk:
    // mining or another actor may have changed the floor while this segment ran.
    const finalFeet = ctx.store.blockAt(next);
    const finalHead = ctx.store.blockAt([next[0], next[1] + 1, next[2]]);
    const finalFloor = ctx.store.blockAt([next[0], next[1] - 1, next[2]]);
    if (isUnknown(finalFeet) || isUnknown(finalHead) || isUnknown(finalFloor)) {
      return fail(tool, hud, 'insufficient_evidence', 'terrain changed to unknown before walk');
    }
    if (blockedByHazard(next) || blockedByHazard([next[0], next[1] + 1, next[2]]) || blockedByHazard([next[0], next[1] - 1, next[2]])) {
      return fail(tool, hud, 'blocked_by_obstacle', 'terrain became hazardous before walk');
    }
    if (solidState(next) !== false || solidState([next[0], next[1] + 1, next[2]]) !== false) {
      return fail(tool, hud, 'blocked_by_obstacle', 'terrain obstruction or unknown remained before walk');
    }
    if (solidState([next[0], next[1] - 1, next[2]]) !== true) {
      return fail(tool, hud, 'blocked_by_obstacle', 'terrain support missing before walk');
    }
    const step = await ctx.kernel.walk({ kind: 'cell', pos: next }, 0.45);
    if (!succeeded(step)) return fail(tool, step.hud, step.reason ?? 'no_path', step.reasonDetail ?? 'terrain step failed');
    cur = next;
  }
  if (!withinRange(cur)) return fail(tool, hud, 'no_path', 'terrain path did not reach the requested range');
  return ok(tool, hud, { resolvedPos: pos, mode: 'terrain_nav', nodes: visited });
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
    const invDeadline = Date.now() + 1000;
    while (Date.now() < invDeadline && inventory(ctx).length === 0) {
      await new Promise((r) => setTimeout(r, 50));
    }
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
    for (const [index, ing] of plan.ingredients.entries()) {
      checkActive(ctx);
      const targetSlot = craftSlot(plan, ing.slot, index);
      // Reuse the same window-slot confirmation as furnace loading: each source stack
      // must leave the cursor and land in the grid slot before the next stack is chosen.
      await loadSlot(ctx, targetSlot, ing.item, ing.count, openedWindowId);
    }
    // shift-click the output once; vanilla expands that one receipt into as many
    // crafts as the grouped grid ingredients allow. Clicking once per craft would
    // return a partial product for a batched request and inflate the click budget.
    await clickMenu(ctx, 0, 'shift_left', undefined, openedWindowId);
    await waitInventory(ctx, (inv) => itemCount(inv, args.item) >= beforeCount + count, 2000);
    const after = inventory(ctx);
    const gained = itemCount(after, args.item) - beforeCount;
    if (gained < count) {
      lastResult = { tool, effectStatus: 'ambiguous', controlStatus: 'completed', reason: 'effect_not_observed', reasonDetail: `gained ${gained}/${count}`, hud, data: { plan: plan.recipe, after } };
      return lastResult;
    }
    lastResult = ok(tool, hud, { item: args.item, gained, plan: plan.recipe });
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

function craftSlot(plan: { recipe: { width?: number }; requiresTable?: boolean }, slot: number | undefined, fallback: number): number {
  const grid = plan.requiresTable ? 3 : 2;
  if (slot !== undefined) {
    const width = plan.recipe.width ?? grid;
    return 1 + Math.floor(slot / width) * grid + (slot % width);
  }
  return 1 + fallback;
}

export async function smeltLoad(
  ctx: L2Context,
  args: { target: Target; input?: { item: string; count?: number }; fuel?: { item: string; count?: number }; watchId?: string; mode?: 'add' | 'ensure_at_least' },
): Promise<RawExecutionResult> {
  const tool = 'act.work.smelt_load';
  const hud = ctx.hud();
  const pos = resolveTarget(ctx.store, args.target);
  if (!pos) return fail(tool, hud, 'precondition_failed', 'furnace target did not resolve');
  const target = ctx.store.blockAt(pos);
  if (isUnknown(target)) return fail(tool, hud, 'insufficient_evidence', target.reason);
  const furnace = furnaceKind(target.value.id);
  if (!furnace) return fail(tool, hud, 'precondition_failed', `target is not a furnace: ${normalizeId(target.value.id)}`);
  const approached = await approach(ctx, tool, hud, pos);
  if (approached) return approached;
  const opened = await ctx.kernel.useBlock(pos, 'up');
  if (!succeeded(opened)) return fail(tool, hud, opened.reason ?? 'precondition_failed', opened.reasonDetail ?? 'could not open furnace');
  const win = await waitWindow(ctx, (w) => w !== undefined && w.windowId > 0
    && w.slots.some((s) => s.section === 'input') && w.slots.some((s) => s.section === 'fuel'), 1500);
  if (!win) return fail(tool, hud, 'insufficient_evidence', 'furnace window did not open');
  const openedWindowId = windowState(ctx)?.windowId;
  if (openedWindowId === undefined) return fail(tool, hud, 'insufficient_evidence', 'furnace window id missing');
  let loadedInput = args.input?.count ?? 0;
  let observedInput: { item: string; count: number } | undefined;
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
    const fuelInventoryBefore = args.fuel ? itemCount(inventory(ctx), args.fuel.item) : 0;
    let fuelConsumed = 0;
    const burnBefore = state.furnace?.litTime ?? 0;
    if (args.input) await loadSlot(ctx, inputSlot, args.input.item, args.input.count ?? 1, openedWindowId, mode);
    if (args.fuel) {
      await loadSlot(ctx, fuelSlot, args.fuel.item, args.fuel.count ?? 1, openedWindowId, mode, (beforeSlot, take) => {
        const now = windowState(ctx);
        if (!now || now.windowId !== openedWindowId || now.carried !== null) return 0;
        const nowCount = now.slots.find((s) => s.menuSlot === fuelSlot)?.stack?.count ?? 0;
        const slotDelta = Math.max(0, nowCount - beforeSlot);
        const moved = fuelInventoryBefore - itemCount(inventory(ctx), args.fuel!.item);
        const burned = (now.furnace?.litTime ?? 0) > burnBefore
          || (now.furnace?.cookProgress ?? 0) > (state.furnace?.cookProgress ?? 0);
        if (!burned) return 0;
        const consumed = Math.max(0, Math.min(take, moved - slotDelta));
        fuelConsumed += consumed;
        return consumed;
      });
    }
    const filled = await waitWindow(ctx, (w) => {
      if (!w || w.windowId !== openedWindowId || w.carried !== null) return false;
      const inStack = w.slots.find((s) => s.menuSlot === inputSlot)?.stack;
      const fuelStack = w.slots.find((s) => s.menuSlot === fuelSlot)?.stack;
      const okInput = !args.input || (!!inStack && sameItem(inStack, args.input.item) && inStack.count >= targetInput);
      const okFuel = !args.fuel || fuelConsumed >= targetFuel || (!!fuelStack && sameItem(fuelStack, args.fuel.item) && fuelStack.count + fuelConsumed >= targetFuel);
      return okInput && okFuel;
    }, 2000);
    if (!filled) return fail(tool, hud, 'effect_not_observed', 'furnace load was not confirmed');
    const after = windowState(ctx);
    if (!after || after.windowId !== openedWindowId) return fail(tool, hud, 'insufficient_evidence', 'furnace window changed after loading');
    const inNow = after.slots.find((s) => s.menuSlot === inputSlot)?.stack;
    loadedInput = inNow?.count ?? loadedInput;
    if (inNow) observedInput = { item: inNow.item, count: inNow.count };
    const fuelNow = after.slots.find((s) => s.menuSlot === fuelSlot)?.stack;
    if (args.input && (!inNow || !sameItem(inNow, args.input.item) || inNow.count < targetInput)) {
      return fail(tool, hud, 'effect_not_observed', 'input slot did not reach requested count');
    }
    if (args.fuel && targetFuel > 0 && (!fuelNow || !sameItem(fuelNow, args.fuel.item) || fuelNow.count + fuelConsumed < targetFuel)) {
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
  const watchId = args.watchId ?? `smelt:${pos.join(',')}:${Date.now()}`;
  let cookingTicks = furnace.ticks;
  const recipeItem = observedInput?.item ?? args.input?.item;
  if (recipeItem) {
    const rec = await ctx.kernel.recipes(recipeItem, { includeSmelting: true, byIngredient: true });
    const recipes = (rec.data as { recipes?: Array<{ kind: string; cookingTicks?: number }> } | undefined)?.recipes ?? [];
    cookingTicks = recipes.find((r) => r.kind === furnace.recipeKind)?.cookingTicks ?? furnace.ticks;
  }
  const ticks = Math.max(1, Math.max(1, loadedInput) * cookingTicks);
  ctx.kernel.addWatch(watchId, {
    kind: 'any_of',
    branches: [
      { kind: 'timer', afterTicks: ticks },
      { kind: 'predicate', predicate: { query: { kind: 'match_block', pos: { array: [pos[0], pos[1], pos[2]] }, expect: { object: { id: furnace.id, props: { object: { lit: 'false' } } } } } } },
    ],
  }, 'notify');
  return ok(tool, hud, { watchId, expectedTicks: ticks, furnace: furnace.id, recipeKind: furnace.recipeKind });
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
  const furnace = furnaceKind(target.value.id);
  if (!furnace) return fail(tool, hud, 'precondition_failed', `target is not a furnace: ${normalizeId(target.value.id)}`);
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
  confirmConsumed?: (beforeSlot: number, take: number) => number,
): Promise<number> {
  const first = windowState(ctx);
  const existing = first?.slots.find((s) => s.menuSlot === menuSlot)?.stack ?? null;
  if (existing && !sameItem(existing, item)) throw new Error(`slot ${menuSlot} already holds ${existing.item}`);
  const target = mode === 'add' ? (existing?.count ?? 0) + Math.max(0, count) : Math.max(0, count);
  let missing = Math.max(0, target - (existing?.count ?? 0));
  if (missing === 0) return 0;
  let confirmedTotal = 0;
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
      const before = windowState(ctx)?.slots.find((s) => s.menuSlot === menuSlot)?.stack?.count ?? 0;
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
      const confirmed = await waitWindow(ctx, (w) => {
        if (!w || w.windowId !== windowId || w.carried !== null) return false;
        const now = w.slots.find((s) => s.menuSlot === menuSlot)?.stack;
        return !!now && sameItem(now, item) && now.count === before + take;
      }, 1000);
      let confirmedCount = take;
      if (!confirmed) {
        const nowCount = windowState(ctx)?.slots.find((s) => s.menuSlot === menuSlot)?.stack?.count ?? 0;
        const slotDelta = Math.max(0, nowCount - before);
        const consumed = confirmConsumed?.(before, take) ?? 0;
        confirmedCount = Math.min(take, slotDelta + consumed);
        if (confirmedCount <= 0) throw new Error(`slot ${menuSlot} did not confirm ${take} ${item}`);
      }
      confirmedTotal += confirmedCount;
      missing -= confirmedCount;
    }
  } catch (e) {
    if (heldSource !== undefined) {
      try { await clearCursor(ctx, heldSource, new Set(), windowId); } catch { /* preserve original */ }
    }
    throw e;
  }
  return confirmedTotal;
}

async function waitInventory(ctx: L2Context, pred: (inv: InvItemStack[]) => boolean, ms: number): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (ctx.signal.aborted) return false;
    if (pred(inventory(ctx))) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return pred(inventory(ctx));
}

async function waitWindow(ctx: L2Context, pred: (w: WindowState | undefined) => boolean, ms: number): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (ctx.signal.aborted) return false;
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
  if (beforeId.includes('stripped_')) return noOp(tool, hud, { resolvedPos: pos, block: before.value });
  if (!/(_log|_wood)$/.test(beforeId)) {
    return fail(tool, hud, 'precondition_failed', `target is not a log: ${beforeId}`);
  }
  const expectedId = beforeId.includes(':')
    ? `${beforeId.slice(0, beforeId.indexOf(':') + 1)}stripped_${beforeId.slice(beforeId.indexOf(':') + 1)}`
    : `minecraft:stripped_${beforeId}`;
  if (args.autoApproach !== false) {
    const approached = await approach(ctx, tool, hud, pos, 3.5, 4.5, args.allowModifyApproach === true);
    if (approached) return approached;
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
  if (!succeeded(used)) return fail(tool, hud, used.reason ?? 'effect_not_observed', used.reasonDetail ?? 'strip interaction rejected');
  const deadline = Date.now() + 1500;
  while (Date.now() < deadline) {
    if (ctx.signal.aborted) {
      const aborted = abortedFailure(ctx);
      return { ...fail(tool, hud, aborted?.reason ?? 'cancelled', aborted?.detail ?? 'strip cancelled'), controlStatus: 'interrupted' };
    }
    const delta = ctx.diff.diff(checkpoint);
    if (delta.incomplete || delta.blocks.truncated) {
      return { tool, effectStatus: 'unobservable', controlStatus: 'completed', reason: 'insufficient_evidence', reasonDetail: 'strip confirmation has an evidence gap', hud };
    }
    const current = ctx.store.blockAt(pos);
    if (isUnknown(current)) {
      return { tool, effectStatus: 'unobservable', controlStatus: 'completed', reason: 'insufficient_evidence', reasonDetail: current.reason, hud };
    }
    if (normalizeId(current.value.id) !== expectedId) {
      return { tool, effectStatus: 'fail', controlStatus: 'completed', reason: 'effect_not_observed', reasonDetail: `target is ${normalizeId(current.value.id)}`, hud };
    }
    const change = delta.blocks.changes.find((entry) => samePos(entry.pos, pos));
    if (change) {
      if (normalizeId(change.before.id) !== beforeId || normalizeId(change.after.id) !== expectedId || change.actor !== ctx.selfName) {
        return { tool, effectStatus: 'unobservable', controlStatus: 'completed', reason: 'attribution_uncertain', reasonDetail: `target event ${normalizeId(change.before.id)}->${normalizeId(change.after.id)} by ${change.actor ?? 'unknown'}`, hud };
      }
      const result = ok(tool, hud, { resolvedPos: pos, block: current.value, from: before.value.id });
      result.evidence = [{ claim: 'state_changed', source: 'authoritative', value: true }];
      return result;
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  return { tool, effectStatus: 'unobservable', controlStatus: 'completed', reason: 'insufficient_evidence', reasonDetail: `target did not become ${expectedId}`, hud };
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
    const item = drop.itemDrop?.item ?? '';
    const before = item ? itemCount(inventory(ctx), item) : 0;
    const walked = await ctx.kernel.walk({ kind: 'cell', pos: [Math.floor(drop.pos[0]), Math.floor(drop.pos[1]), Math.floor(drop.pos[2])] }, 1.5);
    if (!succeeded(walked)) {
      unreachable.push({ id: drop.id, item, pos: drop.pos });
      continue;
    }
    const got = item ? await waitInventory(ctx, (inv) => itemCount(inv, item) > before, 1000) : false;
    if (!got) {
      unreachable.push({ id: drop.id, item, pos: drop.pos });
      continue;
    }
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
  const approached = await approach(ctx, tool, hud, pos);
  if (approached) return approached;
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
  const approached = await approach(ctx, tool, hud, pos);
  if (approached) return approached;
  const equipped = await equip(ctx, { item: args.seed });
  if (!succeeded(equipped)) return equipped;
  const used = await ctx.kernel.useBlock(pos, 'up');
  if (!succeeded(used)) return fail(tool, hud, used.reason ?? 'effect_not_observed', used.reasonDetail ?? 'plant rejected');
  const cropPos: Vec3 = [pos[0], pos[1] + 1, pos[2]];
  const after = await waitBlock(ctx, cropPos, (spec) => {
    const id = normalizeId(spec.id);
    return id.includes('wheat') || id.includes('carrot') || id.includes('potato') || id.includes('beetroot') || id.includes('melon_stem') || id.includes('pumpkin_stem');
  }, 1500);
  if (!after) return { tool, effectStatus: 'ambiguous', controlStatus: 'completed', reason: 'effect_not_observed', reasonDetail: 'crop not observed above target', hud };
  return ok(tool, hud, { resolvedPos: pos, cropPos, crop: after.id });
}

export async function farmHarvest(ctx: L2Context, args: { target: Target }): Promise<RawExecutionResult> {
  const tool = 'act.farm.harvest';
  const hud = ctx.hud();
  const pos = resolveTarget(ctx.store, args.target);
  if (!pos) return fail(tool, hud, 'precondition_failed', 'target did not resolve');
  const mined = await mineBlock(ctx, { target: { kind: 'cell', pos }, breakThrough: false });
  return { ...mined, tool };
}
