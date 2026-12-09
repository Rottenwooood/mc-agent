// L2 block manipulation actions: act.block.place and act.block.mine.

import type { ActionBudget, BlockSpec, SelfState, Target, ToolCapabilityCandidate, Vec3 } from '@mc-agent/schema';
import { isUnknown, matchBlockSpec, normalizeId } from '@mc-agent/schema';
import { stableSpecKey } from '@mc-agent/world/v2';
import { resolveTarget } from '@mc-agent/kernel';
import type { L2Context, RawExecutionResult } from './types.js';
import {
  AIR, bringInvSlotToHotbar0, fail, hazardNeighbor, inventory, noOp, ok,
  sameItem, samePos, succeeded, waitBlock,
} from './shared.js';
import { approach } from './nav.js';
import { equip } from './inv.js';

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
