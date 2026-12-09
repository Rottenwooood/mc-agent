// L2 farming actions: act.farm.till, act.farm.plant, and act.farm.harvest.

import type { BlockSpec, Face, Target, Vec3 } from '@mc-agent/schema';
import { isUnknown, matchBlockSpec, normalizeId } from '@mc-agent/schema';
import { stableSpecKey } from '@mc-agent/world/v2';
import { resolveTarget } from '@mc-agent/kernel';
import type { L2Context, RawExecutionResult } from './types.js';
import {
  AIR, FACE_DELTA, abortedFailure, fail, itemTagEntries, noOp, ok,
  samePos, succeeded, waitBlock, waitForEvent,
} from './shared.js';
import { approach } from './nav.js';
import { mineBlock } from './block.js';
import { equip } from './inv.js';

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

