// L2 block & fluid manipulation actions: act.block.place, act.block.mine, act.block.use, and act.block.fluid.

import type { ActionBudget, AmbientHud, BlockSpec, Face, InvItemStack, MaybeFact, PlacementEvaluation, SelfState, TagSelector, Target, Vec3 } from '@mc-agent/schema';
import { isUnknown, matchBlockSpec, normalizeId } from '@mc-agent/schema';
import { stableSpecKey } from '@mc-agent/world/v2';
import { resolveTarget } from '@mc-agent/kernel';
import type { L2Context, RawExecutionResult } from './types.js';
import {
  AIR, FACE_DELTA, abortedFailure, bringInvSlotToHotbar0, fail, hazardNeighbor, inventory,
  itemCount, matchItem, noOp, ok, sameItem, samePos, succeeded, waitBlock, waitForEvent,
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
    const approached = await approach(ctx, tool, hud, pos, 3.5, 3.5, false, true);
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
  const item = normalizeId(evaluated.value.item);
  const stack = inventory(ctx).find((s) => sameItem(s, item) && s.count > 0);
  if (!stack) return fail(tool, hud, 'precondition_failed', `no ${item} in inventory`);

  // When elevated on a wall/roof (feet >= target.y) and every normal stance would force a
  // multi-block drop (>= 2 blocks off the structure) or none exist, use Minecraft crouch-edge
  // placement from an adjacent solid block at target.y instead of jumping down to the ground.
  const hasSafeElevatedPlan = evaluated.value.plans.some((p) => !p.standAt || p.standAt[1] >= self.feetCell[1] - 1);
  if (args.autoApproach !== false && self.feetCell[1] >= pos[1] && !hasSafeElevatedPlan) {
    const edgePlaced = await tryCrouchEdgePlace(ctx, tool, hud, pos, blockSpec, stack, evaluate, clearTarget);
    if (edgePlaced) return edgePlaced;
  }

  if (!evaluated.value.plans.length) {
    return evaluated.value.issue === 'no_reference'
      ? fail(tool, hud, 'blocked_by_obstacle', 'no reference face')
      : fail(tool, hud, 'precondition_failed', 'no safe placement stance or click matches the requested block state');
  }
  const evalPos = [...self.pos] as Vec3;
  let moved = false;
  let cleared = false;
  let plan = evaluated.value.plans.find((p) => !p.standAt);
  if (!plan) {
    for (const candidate of evaluated.value.plans) {
      if (!candidate.standAt) continue;
      const keepElev = candidate.standAt[1] >= self.feetCell[1];
      let walked = keepElev
        ? await ctx.kernel.walk({ kind: 'cell', pos: candidate.standAt }, 0.2, { profile: { maxDrop: 1 } })
        : await ctx.kernel.walk({ kind: 'cell', pos: candidate.standAt }, 0.2);
      if (keepElev && !succeeded(walked) && !ctx.signal.aborted && walked.controlStatus !== 'interrupted' && walked.controlStatus !== 'cancelled') {
        walked = await ctx.kernel.walk({ kind: 'cell', pos: candidate.standAt }, 0.2);
      }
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

const EDGE_DIRS: ReadonlyArray<{ dx: number; dz: number; face: Face }> = [
  { dx: -1, dz: 0, face: 'east' },
  { dx: 1, dz: 0, face: 'west' },
  { dx: 0, dz: -1, face: 'south' },
  { dx: 0, dz: 1, face: 'north' },
];

async function tryCrouchEdgePlace(
  ctx: L2Context,
  tool: string,
  hud: AmbientHud,
  pos: Vec3,
  blockSpec: BlockSpec,
  stack: InvItemStack,
  evaluate: (allowMove: boolean, clear: boolean) => Promise<MaybeFact<PlacementEvaluation>>,
  clearTarget: boolean,
): Promise<RawExecutionResult | undefined> {
  const self = ctx.store.self?.value;
  if (!self || !ctx.kernel.steer) return undefined;
  const candidates: Array<{ refPos: Vec3; standPos: Vec3; face: Face; outX: number; outZ: number; dist: number }> = [];
  for (const { dx, dz, face } of EDGE_DIRS) {
    const refPos: Vec3 = [pos[0] + dx, pos[1], pos[2] + dz];
    if (ctx.store.solidAt(refPos) !== true) continue;
    const standPos: Vec3 = [refPos[0], refPos[1] + 1, refPos[2]];
    const headPos: Vec3 = [refPos[0], refPos[1] + 2, refPos[2]];
    const standBlk = ctx.store.blockAt(standPos);
    const headBlk = ctx.store.blockAt(headPos);
    if (isUnknown(standBlk) || !AIR.has(normalizeId(standBlk.value.id))) continue;
    if (isUnknown(headBlk) || !AIR.has(normalizeId(headBlk.value.id))) continue;
    const dist = Math.hypot(standPos[0] + 0.5 - self.pos[0], standPos[1] - self.pos[1], standPos[2] + 0.5 - self.pos[2]);
    candidates.push({ refPos, standPos, face, outX: -dx, outZ: -dz, dist });
  }
  candidates.sort((a, b) => a.dist - b.dist);

  for (const cand of candidates) {
    const walked = await ctx.kernel.walk({ kind: 'cell', pos: cand.standPos }, 0.25, { profile: { maxDrop: 1 } });
    if (ctx.signal.aborted || walked.controlStatus === 'interrupted' || walked.controlStatus === 'cancelled') return { ...walked, tool };
    if (!succeeded(walked)) continue;

    let hotbarSlot = stack.invSlot;
    if (hotbarSlot >= 9) {
      await bringInvSlotToHotbar0(ctx, hotbarSlot);
      hotbarSlot = 0;
    }
    const selected = await ctx.kernel.select(hotbarSlot);
    if (!succeeded(selected)) return undefined;

    const backYaw = Math.atan2(cand.outX, -cand.outZ) * (180 / Math.PI);
    await ctx.kernel.aim({ yaw: backYaw, pitch: 78 });
    await ctx.kernel.steer({ sneak: true, back: true }, 14, 'generic', {
      op: 'and',
      args: [
        { op: '!=', args: [{ query: { kind: 'crosshair' } }, null] },
        { op: '==', args: [{ op: 'at', args: [{ query: { kind: 'crosshair' } }, 'face'] }, cand.face] },
      ],
    });
    if (ctx.signal.aborted) return undefined;

    const ready = await evaluate(false, clearTarget);
    const livePlan = !isUnknown(ready) ? ready.value.plans.find((p) => !p.standAt) : undefined;
    const placed = livePlan
      ? await ctx.kernel.useBlock(livePlan.refPos, livePlan.face, { hitUv: livePlan.hitUv, sneak: true })
      : (!blockSpec.props || Object.keys(blockSpec.props).length === 0)
        ? await ctx.kernel.useBlock(cand.refPos, cand.face, { sneak: true })
        : undefined;
    // Step safely back onto the roof block center after crouching at the edge.
    await ctx.kernel.steer({ sneak: true, forward: true }, 3).catch(() => {});
    if (!placed || !succeeded(placed)) continue;
    const confirmed = await waitBlock(ctx, pos, (spec) => matchBlockSpec(spec, blockSpec), 1500);
    if (confirmed) return ok(tool, hud, { resolvedPos: pos }, placed.delta);
  }
  return undefined;
}

async function equipBestToolFor(
  ctx: L2Context,
  tool: string,
  hud: AmbientHud,
  pos: Vec3,
  expected: BlockSpec,
): Promise<RawExecutionResult | undefined> {
  const capFact = await ctx.store.toolCapability([{ pos, expected }]);
  if (isUnknown(capFact)) return fail(tool, hud, 'insufficient_evidence', capFact.reason);
  const cap = capFact.value.targets[0];
  if (!cap) return fail(tool, hud, 'insufficient_evidence', 'missing tool capability result');
  const qualified = cap.tools.filter((t) => t.correctForDrops && (t.invSlot === null || t.invSlot < 36 || t.invSlot > 39));
  if (qualified.length === 0) {
    return fail(tool, hud, 'precondition_failed', `no qualified tool for ${normalizeId(expected.id)}`);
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
  return undefined;
}

const MINE_FACES: readonly Face[] = ['up', 'down', 'north', 'south', 'east', 'west'];

async function findClearMineRay(
  ctx: L2Context,
  pos: Vec3,
): Promise<MaybeFact<{ block?: { pos: Vec3; face: Face; block: BlockSpec; dist: number } | null }>> {
  const centerRay = await ctx.store.raycast({ targetPos: pos, maxDistance: 4.5 });
  if (isUnknown(centerRay)) return centerRay;
  if (centerRay.value.block && samePos(centerRay.value.block.pos, pos)) return centerRay;

  // Center ray grazed a corner/neighbor; try each air-exposed face of `pos` closest to eye first.
  const self = ctx.store.self?.value;
  const eye: Vec3 | undefined = self ? [self.pos[0], self.pos[1] + self.eyeHeight, self.pos[2]] : undefined;
  const exposedFaces: Array<{ face: Face; distSq: number }> = [];
  for (const face of MINE_FACES) {
    const [dx, dy, dz] = FACE_DELTA[face];
    const adj = ctx.store.blockAt([pos[0] + dx, pos[1] + dy, pos[2] + dz]);
    if (isUnknown(adj) || !AIR.has(normalizeId(adj.value.id))) continue;
    const fx = pos[0] + 0.5 + dx * 0.5;
    const fy = pos[1] + 0.5 + dy * 0.5;
    const fz = pos[2] + 0.5 + dz * 0.5;
    const distSq = eye ? (fx - eye[0]) ** 2 + (fy - eye[1]) ** 2 + (fz - eye[2]) ** 2 : 0;
    exposedFaces.push({ face, distSq });
  }
  exposedFaces.sort((a, b) => a.distSq - b.distSq);
  for (const { face } of exposedFaces) {
    const faceRay = await ctx.store.raycast({ targetPos: pos, face, maxDistance: 4.5 });
    if (!isUnknown(faceRay) && faceRay.value.block && samePos(faceRay.value.block.pos, pos)) {
      return faceRay;
    }
  }
  return centerRay;
}

export async function mineBlock(
  ctx: L2Context,
  args: {
    target: Target;
    autoApproach?: boolean;
    allowModifyApproach?: boolean;
    breakThrough?: boolean;
    equipBest?: boolean;
    allowWrongTool?: boolean;
    budget?: ActionBudget;
  },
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
    const equippedErr = await equipBestToolFor(ctx, tool, hud, pos, before.value);
    if (equippedErr) return equippedErr;
  }
  if (args.autoApproach !== false) {
    const approached = await approach(ctx, tool, hud, pos, 3.5, 4.5, args.allowModifyApproach === true);
    if (approached) return approached;
  }
  let ray = await findClearMineRay(ctx, pos);
  if (isUnknown(ray)) return fail(tool, hud, 'insufficient_evidence', ray.reason);
  // If actually occluded by another block from mid-range (e.g. tunnel corner) and autoApproach is enabled,
  // step closer once before failing or breaking through.
  if (ray.value.block && !samePos(ray.value.block.pos, pos) && args.autoApproach !== false) {
    const closer = await approach(ctx, tool, hud, pos, 1.8, 2.2, args.allowModifyApproach === true);
    if (!closer) {
      const retryRay = await findClearMineRay(ctx, pos);
      if (!isUnknown(retryRay)) ray = retryRay;
    }
  }
  if (ray.value.block && !samePos(ray.value.block.pos, pos)) {
    if (!args.breakThrough) {
      const blk = ray.value.block;
      return {
        ...fail(tool, hud, 'blocked_by_obstacle', `raycast hit ${normalizeId(blk.block.id)} at ${blk.pos.join(',')} instead of ${pos.join(',')}`),
        evidence: [{ claim: 'raycast_blocker', source: 'authoritative', value: blk }],
      };
    }
    let cleared = 0;
    while (ray.value.block && !samePos(ray.value.block.pos, pos) && cleared < 4) {
      const blocker = ray.value.block;
      const blockerSpec = ctx.store.blockAt(blocker.pos);
      if (isUnknown(blockerSpec)) return fail(tool, hud, 'insufficient_evidence', blockerSpec.reason);
      if (hazardNeighbor(ctx, blocker.pos, true)) {
        return fail(tool, hud, 'blocked_by_obstacle', `blocker ${normalizeId(blockerSpec.value.id)} is dangerous`);
      }
      if (args.equipBest !== false) {
        const blockerEquipErr = await equipBestToolFor(ctx, tool, hud, blocker.pos, blockerSpec.value);
        if (blockerEquipErr) return blockerEquipErr;
      }
      const removed = await ctx.kernel.mine(blocker.pos, blocker.face, undefined, args.allowWrongTool === true);
      if (!succeeded(removed)) return fail(tool, removed.hud, removed.reason ?? 'blocked_by_obstacle', removed.reasonDetail ?? 'blocker not cleared');
      cleared += 1;
      ray = await ctx.store.raycast({ targetPos: pos, maxDistance: 4.5 });
      if (isUnknown(ray)) return fail(tool, hud, 'insufficient_evidence', ray.reason);
    }
    if (ray.value.block && !samePos(ray.value.block.pos, pos)) {
      const blk = ray.value.block;
      return fail(tool, hud, 'blocked_by_obstacle', `still occluded by ${normalizeId(blk.block.id)} at ${blk.pos.join(',')} after clearing ${cleared} blocks`);
    }
    // Re-equip best tool for the primary target if clearing blockers switched tools.
    if (cleared > 0 && args.equipBest !== false) {
      const targetNow = ctx.store.blockAt(pos);
      if (!isUnknown(targetNow) && !AIR.has(normalizeId(targetNow.value.id))) {
        const reEquipErr = await equipBestToolFor(ctx, tool, hud, pos, targetNow.value);
        if (reEquipErr) return reEquipErr;
      }
    }
  }
  const mined = await ctx.kernel.mine(pos, ray.value.block?.face, args.budget, args.allowWrongTool === true);
  if (!succeeded(mined)) return fail(tool, mined.hud, mined.reason ?? 'effect_not_observed', mined.reasonDetail ?? 'mine rejected');
  const after = await waitBlock(ctx, pos, (spec) => AIR.has(normalizeId(spec.id)), 1500);
  if (!after) {
    const now = ctx.store.blockAt(pos);
    if (isUnknown(now)) return fail(tool, hud, 'insufficient_evidence', now.reason);
    return { tool, effectStatus: 'fail', controlStatus: 'completed', reason: 'effect_not_observed', reasonDetail: 'target still present', hud };
  }
  const drops = (mined.delta?.drops.spawned ?? []).map((d) => ({
    ...d,
    ...(ctx.store.entities.has(d.id) ? {} : { occluded: true }),
  }));
  return ok(tool, hud, { resolvedPos: pos, drops }, mined.delta);
}

function isBedBlock(ctx: L2Context, blockId: string): boolean {
  const norm = normalizeId(blockId);
  const beds = ctx.store.tags?.value.blocks?.['minecraft:beds'] ?? ctx.store.tags?.value.blocks?.['beds'] ?? [];
  if (beds.length > 0) return beds.some((b) => normalizeId(b) === norm);
  return norm.endsWith('_bed');
}

export async function useBlockAction(
  ctx: L2Context,
  args: {
    target: Target;
    item?: string | TagSelector;
    face?: Face;
    sneak?: boolean;
    autoApproach?: boolean;
    expectBlock?: BlockSpec;
    sleep?: boolean;
    allowUnsafeBed?: boolean;
    waitTicks?: number;
  },
): Promise<RawExecutionResult> {
  const tool = 'act.block.use';
  const hud = ctx.hud();
  const pos = resolveTarget(ctx.store, args.target);
  if (!pos) return fail(tool, hud, 'precondition_failed', 'target did not resolve');
  const beforeFact = ctx.store.blockAt(pos);
  if (isUnknown(beforeFact)) return fail(tool, hud, 'insufficient_evidence', beforeFact.reason);
  const blockId = normalizeId(beforeFact.value.id);
  const bed = isBedBlock(ctx, blockId);
  const selfBefore = ctx.store.self?.value;
  if (!selfBefore) return fail(tool, hud, 'insufficient_evidence', 'self not observed');

  if (bed && selfBefore.dimension !== 'minecraft:overworld' && args.allowUnsafeBed !== true) {
    return fail(
      tool,
      hud,
      'precondition_failed',
      `refusing to use bed in ${selfBefore.dimension} (beds explode outside overworld; pass allowUnsafeBed:true to override)`,
    );
  }

  if (args.autoApproach !== false) {
    const approached = await approach(ctx, tool, hud, pos, 3.0, 3.5);
    if (approached) return approached;
  }
  if (args.item !== undefined) {
    const equipped = await equip(ctx, { item: args.item, dest: 'hand' });
    if (!succeeded(equipped)) return equipped;
  }

  const checkpoint = ctx.diff?.checkpoint();
  const dayTimeBefore = ctx.store.self?.value?.dayTime ?? 0;
  const used = await ctx.kernel.useBlock(pos, args.face ?? 'up', { ...(args.sneak !== undefined ? { sneak: args.sneak } : {}) });
  if (!succeeded(used)) {
    return fail(tool, used.hud ?? hud, used.reason ?? 'effect_not_observed', used.reasonDetail ?? 'use_block rejected');
  }

  const waitMs = Math.max(250, Math.min(6000, (args.waitTicks ?? (bed ? 25 : 10)) * 50));
  if (args.expectBlock) {
    const matched = await waitBlock(ctx, pos, (spec) => matchBlockSpec(spec, args.expectBlock!), waitMs);
    if (!matched) {
      const now = ctx.store.blockAt(pos);
      return {
        tool,
        effectStatus: 'fail',
        controlStatus: 'completed',
        reason: 'effect_not_observed',
        reasonDetail: `block at ${pos.join(',')} did not match ${args.expectBlock.id}`,
        hud,
        data: { resolvedPos: pos, actual: isUnknown(now) ? undefined : now.value },
      };
    }
    return ok(tool, hud, { resolvedPos: pos, block: matched }, used.delta);
  }

  if (bed && args.sleep !== false) {
    let bedMsg: string | undefined;
    let sleeping = false;
    let nightSkipped = false;
    let respawnSet = false;
    await waitForEvent(
      ctx,
      ['self_tick', 'block_changed'],
      () => {
        const s = ctx.store.self?.value;
        if (s?.sleeping) {
          sleeping = true;
          return true;
        }
        if (s && dayTimeBefore >= 12000 && s.dayTime < 2000) {
          nightSkipped = true;
          return true;
        }
        const delta = checkpoint && ctx.diff ? ctx.diff.diff(checkpoint) : undefined;
        const msgs = delta?.systemMessages ?? [];
        for (const m of msgs) {
          const raw = typeof m.component === 'string' ? m.component : JSON.stringify(m.component ?? '');
          const txt = raw.toLowerCase();
          if (txt.includes('set_spawn') || txt.includes('respawn point set')) respawnSet = true;
          if (
            txt.includes('bed.not_safe') || txt.includes('bed.no_sleep') || txt.includes('bed.occupied')
            || txt.includes('bed.obstructed') || txt.includes('bed.too_far_away')
            || txt.includes('may not rest') || txt.includes('sleep only at night')
            || txt.includes('bed is occupied') || txt.includes('bed is obstructed') || txt.includes('too far away')
          ) {
            bedMsg = raw;
            return true;
          }
        }
        return respawnSet && args.sleep !== true;
      },
      waitMs,
    );
    const delta = checkpoint && ctx.diff ? ctx.diff.diff(checkpoint) : used.delta;
    if (bedMsg) {
      return {
        tool,
        effectStatus: 'fail',
        controlStatus: 'completed',
        reason: 'precondition_failed',
        reasonDetail: bedMsg,
        hud,
        data: { resolvedPos: pos, block: blockId, sleeping: false, respawnSet, message: bedMsg },
        delta,
      };
    }
    if (sleeping || nightSkipped || respawnSet) {
      return ok(tool, hud, { resolvedPos: pos, block: blockId, sleeping, nightSkipped, respawnSet }, delta);
    }
    if (args.sleep === true) {
      return {
        tool,
        effectStatus: 'fail',
        controlStatus: 'completed',
        reason: 'effect_not_observed',
        reasonDetail: 'player did not enter bed sleep state',
        hud,
        data: { resolvedPos: pos, block: blockId, sleeping: false },
        delta,
      };
    }
    return ok(tool, hud, { resolvedPos: pos, block: blockId, sleeping: false }, delta);
  }

  // Generic block interaction: observe block/window/inventory/entity/self change.
  const beforeKey = stableSpecKey(beforeFact.value);
  await waitForEvent(
    ctx,
    ['block_changed', 'window_changed', 'inventory_changed', 'self_tick'],
    () => {
      const now = ctx.store.blockAt(pos);
      if (!isUnknown(now) && stableSpecKey(now.value) !== beforeKey) return true;
      if ((ctx.store.window?.value?.windowId ?? 0) > 0) return true;
      return false;
    },
    Math.min(waitMs, 500),
  );
  const nowFact = ctx.store.blockAt(pos);
  const delta = checkpoint && ctx.diff ? ctx.diff.diff(checkpoint) : used.delta;
  return ok(tool, hud, {
    resolvedPos: pos,
    before: beforeFact.value,
    after: isUnknown(nowFact) ? undefined : nowFact.value,
    windowOpen: (ctx.store.window?.value?.windowId ?? 0) > 0 ? ctx.store.window?.value?.type : null,
  }, delta);
}

const FLUID_REF_FACES: readonly Face[] = ['up', 'north', 'south', 'east', 'west', 'down'];

function faceHitPoint(refPos: Vec3, face: Face): Vec3 {
  switch (face) {
    case 'up': return [refPos[0] + 0.5, refPos[1] + 0.99, refPos[2] + 0.5];
    case 'down': return [refPos[0] + 0.5, refPos[1] + 0.01, refPos[2] + 0.5];
    case 'north': return [refPos[0] + 0.5, refPos[1] + 0.5, refPos[2] + 0.01];
    case 'south': return [refPos[0] + 0.5, refPos[1] + 0.5, refPos[2] + 0.99];
    case 'east': return [refPos[0] + 0.99, refPos[1] + 0.5, refPos[2] + 0.5];
    case 'west': return [refPos[0] + 0.01, refPos[1] + 0.5, refPos[2] + 0.5];
  }
}

export async function fluidBlock(
  ctx: L2Context,
  args: {
    target: Target;
    mode: 'place' | 'pickup';
    item?: string | TagSelector;
    face?: Face;
    allowLava?: boolean;
    autoApproach?: boolean;
    budget?: ActionBudget;
  },
): Promise<RawExecutionResult> {
  const tool = 'act.block.fluid';
  const hud = ctx.hud();
  const pos = resolveTarget(ctx.store, args.target);
  if (!pos) return fail(tool, hud, 'precondition_failed', 'fluid target did not resolve');
  const beforeFact = ctx.store.blockAt(pos);
  if (isUnknown(beforeFact)) return fail(tool, hud, 'insufficient_evidence', beforeFact.reason);
  const targetId = normalizeId(beforeFact.value.id);
  const isCauldron = targetId === 'minecraft:cauldron' || targetId.endsWith('_cauldron');

  const inv = inventory(ctx);
  if (args.mode === 'place') {
    const bucketStack = args.item !== undefined
      ? inv.find((s) => s.count > 0 && matchItem(s, args.item!, ctx))
      : inv.find((s) => s.count > 0 && (s.meta?.isBucket === true || normalizeId(s.item).endsWith('_bucket'))
        && normalizeId(s.item) !== 'minecraft:bucket' && normalizeId(s.item) !== 'minecraft:milk_bucket');
    if (!bucketStack) {
      return fail(tool, hud, 'precondition_failed', `no filled fluid bucket matching ${args.item ? String(args.item) : 'any fluid bucket'} in inventory`);
    }
    const bucketId = normalizeId(bucketStack.item);
    if (bucketId === 'minecraft:lava_bucket' && args.allowLava !== true) {
      return fail(tool, hud, 'precondition_failed', 'placing lava requires allowLava:true');
    }
    if (args.autoApproach !== false) {
      const approached = await approach(ctx, tool, hud, pos, 3.2, 4.0);
      if (approached) return approached;
    }
    const equipped = await equip(ctx, { item: bucketId, dest: 'hand', invSlot: bucketStack.invSlot });
    if (!succeeded(equipped)) return equipped;

    const beforeBucketCount = itemCount(inventory(ctx), bucketId);
    const beforeEmptyCount = itemCount(inventory(ctx), 'minecraft:bucket');
    const beforeKey = stableSpecKey(beforeFact.value);

    if (isCauldron) {
      const used = await ctx.kernel.useBlock(pos, args.face ?? 'up');
      if (!succeeded(used)) return fail(tool, used.hud ?? hud, used.reason ?? 'effect_not_observed', used.reasonDetail ?? 'cauldron fill rejected');
    } else if (bucketId === 'minecraft:powder_snow_bucket') {
      // SolidBucketItem is a BlockItem: place against an adjacent solid face via useBlock.
      const refFace = args.face ?? FLUID_REF_FACES.find((f) => {
        const d = FACE_DELTA[f];
        return ctx.store.solidAt([pos[0] - d[0], pos[1] - d[1], pos[2] - d[2]]) === true;
      });
      if (!refFace) return fail(tool, hud, 'blocked_by_obstacle', 'no adjacent solid reference face for powder snow');
      const d = FACE_DELTA[refFace];
      const refPos: Vec3 = [pos[0] - d[0], pos[1] - d[1], pos[2] - d[2]];
      const used = await ctx.kernel.useBlock(refPos, refFace);
      if (!succeeded(used)) return fail(tool, used.hud ?? hud, used.reason ?? 'effect_not_observed', used.reasonDetail ?? 'powder snow place rejected');
    } else {
      // Vanilla BucketItem.use() raycasts against solid faces (ClipContext.Fluid.NONE) and places into hit.relative(face).
      // Verify LOS via authoritative raycast so we pick an actually unobstructed adjacent reference face
      // (e.g. inside wall of a recessed basin when the floor is occluded by a rim wall).
      const candidateFaces: readonly Face[] = args.face ? [args.face] : FLUID_REF_FACES;
      const findClearFace = async (): Promise<{ hit: Vec3; fallback?: Vec3 } | { hit?: undefined; fallback?: Vec3 }> => {
        let fallback: Vec3 | undefined;
        for (const f of candidateFaces) {
          const d = FACE_DELTA[f];
          const refPos: Vec3 = [pos[0] - d[0], pos[1] - d[1], pos[2] - d[2]];
          if (ctx.store.solidAt(refPos) !== true) continue;
          const pt = faceHitPoint(refPos, f);
          fallback ??= pt;
          const ray = await ctx.store.raycast({ targetPos: refPos, face: f, maxDistance: 4.5 });
          if (!isUnknown(ray) && ray.value.block && samePos(ray.value.block.pos, refPos) && ray.value.block.face === f) {
            return { hit: pt, fallback };
          }
        }
        return { fallback };
      };
      let found = await findClearFace();
      if (!found.hit && args.autoApproach !== false) {
        // Step closer to the target rim so steep-angle faces inside a 1x1 basin become directly visible.
        const closer = await approach(ctx, tool, hud, pos, 1.8, 1.8);
        if (!closer) found = await findClearFace();
      }
      const hitTarget = found.hit ?? found.fallback ?? [pos[0] + 0.5, pos[1] + 0.5, pos[2] + 0.5];
      if (!ctx.kernel.hold) return fail(tool, hud, 'precondition_failed', 'kernel does not support hand.hold for bucket use');
      const held = await ctx.kernel.hold('main', 2, undefined, args.budget, { aim: { pos: hitTarget } });
      if (!succeeded(held)) return fail(tool, held.hud ?? hud, held.reason ?? 'effect_not_observed', held.reasonDetail ?? 'bucket use rejected');
    }

    const confirmed = await waitForEvent(
      ctx,
      ['block_changed', 'inventory_changed', 'self_tick'],
      () => {
        const now = ctx.store.blockAt(pos);
        const blockChanged = !isUnknown(now) && (now.value.fluid !== undefined || stableSpecKey(now.value) !== beforeKey);
        if (ctx.store.self?.value.gameMode === 'creative') {
          if (isUnknown(now) || stableSpecKey(now.value) === beforeKey) return false;
          if (isCauldron || bucketId === 'minecraft:powder_snow_bucket') return true;
          const expected = bucketId === 'minecraft:water_bucket' ? 'water' : bucketId === 'minecraft:lava_bucket' ? 'lava' : undefined;
          return now.value.fluid?.source === true && (!expected || now.value.fluid.kind === expected);
        }
        const invNow = inventory(ctx);
        const bucketChanged = itemCount(invNow, bucketId) < beforeBucketCount || itemCount(invNow, 'minecraft:bucket') > beforeEmptyCount;
        return blockChanged || bucketChanged;
      },
      1500,
    );
    const afterFact = ctx.store.blockAt(pos);
    if (!confirmed) {
      return fail(tool, hud, 'effect_not_observed', `fluid placement with ${bucketId} at ${pos.join(',')} was not observed`);
    }
    return ok(tool, hud, {
      mode: 'place',
      resolvedPos: pos,
      bucket: bucketId,
      block: isUnknown(afterFact) ? undefined : afterFact.value,
    });
  }

  // mode === 'pickup'
  const isFluidSource = beforeFact.value.fluid?.source === true;
  const isPowderSnow = targetId === 'minecraft:powder_snow';
  const isFilledCauldron = isCauldron && targetId !== 'minecraft:cauldron';
  if (!isFluidSource && !isPowderSnow && !isFilledCauldron) {
    const detail = beforeFact.value.fluid
      ? `fluid at ${pos.join(',')} is flowing (not a source block)`
      : `block ${targetId} at ${pos.join(',')} is not a scoopable fluid source, powder snow, or filled cauldron`;
    return fail(tool, hud, 'precondition_failed', detail);
  }
  const containerSelector: string | TagSelector = args.item ?? 'minecraft:bucket';
  const containerStack = inv.find((s) => s.count > 0 && matchItem(s, containerSelector, ctx));
  if (!containerStack) {
    return fail(tool, hud, 'precondition_failed', `no ${typeof containerSelector === 'string' ? containerSelector : 'container'} in inventory`);
  }
  const containerId = normalizeId(containerStack.item);
  if (args.autoApproach !== false) {
    const approached = await approach(ctx, tool, hud, pos, 3.2, 4.0);
    if (approached) return approached;
  }
  const equipped = await equip(ctx, { item: containerId, dest: 'hand', invSlot: containerStack.invSlot });
  if (!succeeded(equipped)) return equipped;

  const beforeSnapshot = new Map<string, number>();
  for (const s of inventory(ctx)) {
    const id = normalizeId(s.item);
    beforeSnapshot.set(id, (beforeSnapshot.get(id) ?? 0) + s.count);
  }
  const beforeContainerCount = beforeSnapshot.get(containerId) ?? 0;

  if (isFilledCauldron) {
    const used = await ctx.kernel.useBlock(pos, args.face ?? 'up');
    if (!succeeded(used)) return fail(tool, used.hud ?? hud, used.reason ?? 'effect_not_observed', used.reasonDetail ?? 'cauldron scoop rejected');
  } else {
    if (!ctx.kernel.hold) return fail(tool, hud, 'precondition_failed', 'kernel does not support hand.hold for fluid pickup');
    const center: Vec3 = [pos[0] + 0.5, pos[1] + 0.5, pos[2] + 0.5];
    const held = await ctx.kernel.hold('main', 2, undefined, args.budget, { aim: { pos: center } });
    if (!succeeded(held)) return fail(tool, held.hud ?? hud, held.reason ?? 'effect_not_observed', held.reasonDetail ?? 'fluid pickup rejected');
  }

  let filledItem: string | undefined;
  const confirmed = await waitForEvent(
    ctx,
    ['inventory_changed', 'block_changed', 'self_tick'],
    () => {
      const invNow = inventory(ctx);
      for (const s of invNow) {
        const id = normalizeId(s.item);
        if (id === containerId) continue;
        const prev = beforeSnapshot.get(id) ?? 0;
        if (ctx.store.self?.value.gameMode !== 'creative' && itemCount(invNow, id) > prev) {
          filledItem = id;
          return true;
        }
      }
      // Creative inventory may already contain a filled bucket. Verify removal at the source.
      if (ctx.store.self?.value.gameMode === 'creative') {
        const now = ctx.store.blockAt(pos);
        if (isUnknown(now)) return false;
        return isFluidSource ? now.value.fluid?.source !== true : stableSpecKey(now.value) !== stableSpecKey(beforeFact.value);
      }
      return itemCount(invNow, containerId) < beforeContainerCount;
    },
    1500,
  );
  if (!confirmed) {
    return fail(tool, hud, 'effect_not_observed', `fluid pickup from ${pos.join(',')} with ${containerId} was not observed`);
  }
  return ok(tool, hud, {
    mode: 'pickup',
    resolvedPos: pos,
    container: containerId,
    ...(filledItem ? { filledItem } : {}),
  });
}
