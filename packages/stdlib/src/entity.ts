// L2 entity actions: act.entity.combat and act.entity.interact.

import type { ActionBudget, ControlFlags, EntityFact, GuardSpec, Hand, InvItemStack, TagSelector, Target, Vec3 } from '@mc-agent/schema';
import { isUnknown, normalizeGuardSpec, normalizeId } from '@mc-agent/schema';
import { resolveTarget } from '@mc-agent/kernel';
import type { L2Context, RawExecutionResult } from './types.js';
import {
  abortedFailure, checkActive, fail, inventory, itemCount, matchItem,
  noOp, ok, resolveEntityId, succeeded, waitForEvent,
} from './shared.js';
import { approach } from './nav.js';
import { equip } from './inv.js';

function pickBestWeapon(
  ctx: L2Context,
  mode: 'melee' | 'ranged',
  explicit?: string | TagSelector,
): InvItemStack | undefined {
  const inv = inventory(ctx).filter((s) => s.count > 0 && (s.invSlot < 36 || s.invSlot === 40));
  if (explicit !== undefined) return inv.find((s) => matchItem(s, explicit, ctx));
  if (mode === 'ranged') {
    const hasArrows = inv.some((s) => normalizeId(s.item).includes('arrow'));
    return inv.find((s) => {
      const anim = s.meta?.useAnim;
      if (anim === 'spear') return true;
      return hasArrows && (anim === 'bow' || anim === 'crossbow');
    });
  }
  // Authoritative server attackDamage (Attributes.ATTACK_DAMAGE + Sharpness) — zero hardcoded weapon lists.
  const weapons = inv
    .filter((s) => (s.meta?.attackDamage ?? 0) > 1)
    .sort((a, b) => {
      const dpsA = (a.meta?.attackDamage ?? 1) * Math.min(4, a.meta?.attackSpeed ?? 1.6);
      const dpsB = (b.meta?.attackDamage ?? 1) * Math.min(4, b.meta?.attackSpeed ?? 1.6);
      if (dpsB !== dpsA) return dpsB - dpsA;
      return (b.meta?.attackDamage ?? 1) - (a.meta?.attackDamage ?? 1);
    });
  return weapons[0];
}

function entityDistance(selfPos: readonly [number, number, number], target: EntityFact): number {
  const ref = target.aimPos ?? target.pos;
  const raw = Math.hypot(ref[0] - selfPos[0], ref[1] - selfPos[1], ref[2] - selfPos[2]);
  // Subtract entity bounding-box radius generically so large/multi-part mobs (e.g. Ghast, EnderDragon)
  // are evaluated by surface reach rather than buried center distance.
  const radius = target.aimPos ? 0.6 : Math.max(0, ((target.bbWidth ?? 0.6) - 0.6) * 0.45);
  return Math.max(0, raw - radius);
}

export async function combat(
  ctx: L2Context,
  args: {
    target?: Target;
    entityId?: number;
    weapon?: string | TagSelector;
    mode?: 'melee' | 'ranged' | 'auto';
    minRange?: number;
    maxRange?: number;
    preferredRange?: number;
    strafe?: 'left' | 'right' | 'alternate' | 'none';
    useShield?: boolean;
    attackCooldownThreshold?: number;
    retreatHp?: number;
    maxAttacks?: number;
    maxTicks?: number;
    guards?: unknown[];
    budget?: ActionBudget;
  },
): Promise<RawExecutionResult> {
  const tool = 'act.entity.combat';
  const hud = ctx.hud();
  const resolved = resolveEntityId(ctx, args);
  if (resolved.error || resolved.entityId === undefined) {
    return fail(tool, hud, resolved.error?.reason ?? 'precondition_failed', resolved.error?.detail ?? 'combat target did not resolve');
  }
  const entityId = resolved.entityId;
  const initialTarget = ctx.store.entities.get(entityId);
  if (!initialTarget) {
    return fail(tool, hud, 'insufficient_evidence', `combat target entity ${entityId} is not observed`);
  }
  const selfStart = ctx.store.self?.value;
  if (!selfStart) return fail(tool, hud, 'insufficient_evidence', 'self not observed');

  let resolvedGuards: GuardSpec[] = [];
  if (args.guards && args.guards.length > 0) {
    try {
      resolvedGuards = ctx.resolveGuards
        ? ctx.resolveGuards(args.guards)
        : args.guards.map((g) => normalizeGuardSpec(g));
    } catch (e) {
      return fail(tool, hud, 'precondition_failed', String((e as Error)?.message ?? e));
    }
  }
  const guardScope = resolvedGuards.length > 0 && ctx.kernel.pushGuardScope
    ? ctx.kernel.pushGuardScope(`combat:${Date.now()}`, resolvedGuards)
    : undefined;

  try {
    const initDist = entityDistance(selfStart.pos, initialTarget);
    const requestedMode = args.mode ?? 'auto';
    const rangedWeapon = requestedMode !== 'melee' ? pickBestWeapon(ctx, 'ranged', args.weapon) : undefined;
    const meleeWeapon = requestedMode !== 'ranged' ? pickBestWeapon(ctx, 'melee', args.weapon) : undefined;
    const effectiveMode: 'melee' | 'ranged' = requestedMode === 'ranged'
      ? 'ranged'
      : requestedMode === 'melee'
        ? 'melee'
        : (initDist > 6 && rangedWeapon ? 'ranged' : 'melee');

    if (effectiveMode === 'ranged' && !rangedWeapon && !args.weapon) {
      return fail(tool, hud, 'precondition_failed', 'ranged combat requested but no bow/crossbow (with arrows) or trident in inventory');
    }
    const chosenWeapon = effectiveMode === 'ranged' ? rangedWeapon : meleeWeapon;
    if (chosenWeapon) {
      const eq = await equip(ctx, { item: chosenWeapon.item, dest: 'hand', invSlot: chosenWeapon.invSlot });
      if (!succeeded(eq)) return eq;
    } else if (args.weapon !== undefined) {
      const eq = await equip(ctx, { item: args.weapon, dest: 'hand' });
      if (!succeeded(eq)) return eq;
    }

    // Equip shield to offhand when requested and available (detected generically via server useAnim === 'block').
    const wantShield = args.useShield !== false;
    let hasShield = ctx.store.self?.value?.offHand?.meta?.useAnim === 'block';
    if (wantShield && !hasShield) {
      const shieldStack = inventory(ctx).find((s) => s.count > 0 && s.meta?.useAnim === 'block');
      if (shieldStack) {
        const eqShield = await equip(ctx, { item: shieldStack.item, dest: 'offhand', invSlot: shieldStack.invSlot });
        hasShield = succeeded(eqShield);
      }
    }

    const minRange = args.minRange ?? (effectiveMode === 'ranged' ? 5.0 : 1.8);
    const maxRange = args.maxRange ?? (effectiveMode === 'ranged' ? 20.0 : 3.2);
    const preferredRange = Math.max(minRange, Math.min(maxRange, args.preferredRange ?? (effectiveMode === 'ranged' ? 10.0 : 2.7)));
    const strafeMode = args.strafe ?? 'alternate';
    const cooldownMin = args.attackCooldownThreshold ?? 0.92;
    const retreatHp = args.retreatHp ?? 0;
    const maxAttacks = args.maxAttacks ?? 20;
    const maxTicks = args.maxTicks ?? 400;
    const startTick = ctx.store.serverTick;

    let attacks = 0;
    let shieldBlocks = 0;
    let failedCloses = 0;
    let occludedRetries = 0;
    let zeroDamageShots = 0;
    let prevRangedHp: number | undefined;
    let strafeLeft = strafeMode !== 'right';

    while (true) {
      checkActive(ctx);
      const trip = guardScope?.trip();
      if (trip) {
        return {
          tool,
          effectStatus: attacks > 0 ? 'pass' : 'no_op',
          controlStatus: trip.mode === 'halt' ? 'completed' : 'interrupted',
          reason: 'guard_tripped',
          reasonDetail: `combat stopped by guard ${trip.guardId}: ${trip.detail}`,
          hud: ctx.hud(),
          data: { entityId, mode: effectiveMode, attacks, shieldBlocks, outcome: 'guard_tripped' },
        };
      }
      if (ctx.store.serverTick - startTick >= maxTicks) {
        return {
          tool,
          effectStatus: attacks > 0 ? 'pass' : 'unobservable',
          controlStatus: 'interrupted',
          reason: 'budget_exceeded',
          reasonDetail: `combat exceeded maxTicks (${maxTicks}) after ${attacks} attack(s)`,
          hud: ctx.hud(),
          data: { entityId, mode: effectiveMode, attacks, shieldBlocks, outcome: 'max_ticks_reached' },
        };
      }

      const self = ctx.store.self?.value;
      if (!self) return fail(tool, hud, 'insufficient_evidence', 'self observation lost during combat');
      if (retreatHp > 0 && self.hp <= retreatHp) {
        return {
          tool,
          effectStatus: attacks > 0 ? 'pass' : 'no_op',
          controlStatus: 'interrupted',
          reason: 'guard_tripped',
          reasonDetail: `hp ${self.hp.toFixed(1)} <= retreatHp ${retreatHp}; disengaging from ${initialTarget.type}`,
          hud: ctx.hud(),
          data: { entityId, mode: effectiveMode, attacks, shieldBlocks, hp: self.hp, outcome: 'retreat_hp' },
        };
      }

      const target = ctx.store.entities.get(entityId);
      if (!target) {
        const gone = ctx.store.removedEntities.get(entityId);
        if (gone?.hp !== undefined && gone.hp <= 0) {
          return ok(tool, ctx.hud(), {
            entityId,
            targetType: initialTarget.type,
            mode: effectiveMode,
            attacks,
            shieldBlocks,
            outcome: 'target_eliminated',
          });
        }
        return {
          tool,
          effectStatus: 'unobservable',
          controlStatus: 'completed',
          reason: 'insufficient_evidence',
          reasonDetail: `target ${initialTarget.type} (#${entityId}) left line of sight or despawned`,
          hud: ctx.hud(),
          data: { entityId, targetType: initialTarget.type, mode: effectiveMode, attacks, shieldBlocks, outcome: 'target_lost' },
        };
      }

      if (attacks >= maxAttacks) break;
      const dist = entityDistance(self.pos, target);
      const aimCenter = target.aimPos
        ? target.aimPos
        : ([target.pos[0], target.pos[1] + Math.min(2.0, (target.bbHeight ?? 1.8) * 0.55), target.pos[2]] as const);

      // 1. Reactive shield raise against creeper swell, ranged mob draw, or incoming moving projectile.
      const incomingProj = wantShield && hasShield && ctx.kernel.hold
        ? ctx.store.entityList().find((e) => {
            if (!e.projectile || e.type === 'minecraft:eye_of_ender' || !e.vel) return false;
            const spd = Math.hypot(e.vel[0], e.vel[1], e.vel[2]);
            if (spd < 0.1) return false;
            const toSelfX = self.pos[0] - e.pos[0];
            const toSelfY = (self.pos[1] + 1.0) - e.pos[1];
            const toSelfZ = self.pos[2] - e.pos[2];
            const d = Math.hypot(toSelfX, toSelfY, toSelfZ);
            if (d > 10 || d < 0.2) return false;
            const dot = (e.vel[0] * toSelfX + e.vel[1] * toSelfY + e.vel[2] * toSelfZ) / (spd * d);
            return dot > 0.55;
          })
        : undefined;
      const imminentThreat = (target.swell !== undefined && target.swell > 0.2) || target.usingItem === true;
      if (wantShield && hasShield && (imminentThreat || incomingProj) && ctx.kernel.hold) {
        const blockTarget = incomingProj ?? target;
        const blockPos = incomingProj ? incomingProj.pos : aimCenter;
        await ctx.kernel.aim({ pos: blockPos });
        const blocked = await ctx.kernel.hold('off', incomingProj ? 8 : 10, undefined, undefined, { aim: { entityId: blockTarget.id, aimMode: 'center' } });
        shieldBlocks += 1;
        if (blocked.controlStatus === 'interrupted' || blocked.controlStatus === 'cancelled') return { ...blocked, tool };
        if (target.swell !== undefined && target.swell > 0.2 && ctx.kernel.steer) {
          await ctx.kernel.steer({ back: true, sprint: true }, 6, 'motion');
        }
        continue;
      }

      // 2. Maintain configured engagement distance [minRange, maxRange].
      if (dist > maxRange) {
        // Project walk goal onto ground-level X/Z under aimPos/pos so hovering or multi-part bosses
        // (e.g. EnderDragon perched above portal, Blaze, Ghast) never ask Nav to stand on mid-air cells.
        const goalRef = target.aimPos ?? target.pos;
        const walkGoal: Target = (target.aimPos || Math.abs(goalRef[1] - self.pos[1]) > 1.5)
          ? { kind: 'cell', pos: [Math.floor(goalRef[0]), self.feetCell[1], Math.floor(goalRef[2])] }
          : { kind: 'entity', id: entityId };
        const walked = await ctx.kernel.walk(walkGoal, Math.max(1.0, preferredRange), {
          budget: { stallTicks: 20, maxTicks: 60 },
        });
        if (walked.controlStatus === 'interrupted' || walked.controlStatus === 'cancelled') return { ...walked, tool };
        const afterSelf = ctx.store.self?.value;
        const afterTarget = ctx.store.entities.get(entityId);
        const afterDist = afterSelf && afterTarget ? entityDistance(afterSelf.pos, afterTarget) : dist;
        if (afterDist > maxRange && !succeeded(walked)) {
          failedCloses += 1;
          if (walked.reason === 'no_path' || failedCloses >= 2) {
            return fail(tool, walked.hud ?? ctx.hud(), walked.reason ?? 'out_of_reach', `cannot close distance to ${target.type} (${afterDist.toFixed(1)}m > maxRange ${maxRange}m): ${walked.reasonDetail ?? 'approach failed'}`);
          }
        } else if (afterDist < dist - 0.2) {
          failedCloses = 0;
        } else if (afterDist > maxRange && ctx.kernel.steer) {
          // Walk considered itself within range of projected cell, but 3D reach to aimPos is still short: step forward briefly.
          await ctx.kernel.aim({ pos: aimCenter });
          await ctx.kernel.steer({ forward: true }, 6, 'motion');
          failedCloses += 1;
          if (failedCloses >= 3) {
            return fail(tool, ctx.hud(), 'out_of_reach', `target ${target.type} remains out of reach (${afterDist.toFixed(1)}m > maxRange ${maxRange}m)`);
          }
        }
        continue;
      }
      failedCloses = 0;

      if (dist < minRange && ctx.kernel.steer) {
        await ctx.kernel.aim({ pos: aimCenter });
        const controls: ControlFlags = { back: true };
        if (strafeMode !== 'none') {
          if (strafeLeft) controls.left = true;
          else controls.right = true;
        }
        const backed = await ctx.kernel.steer(controls, 5, 'motion');
        if (backed.controlStatus === 'interrupted' || backed.controlStatus === 'cancelled') return { ...backed, tool };
      }

      // 3. Execute attack (ranged vs melee).
      if (effectiveMode === 'ranged') {
        if (!ctx.kernel.hold) return fail(tool, hud, 'precondition_failed', 'kernel does not support hand.hold for ranged attack');
        // Track whether the previous ranged shot actually damaged the target (prevents emptying arrows into geometry or immune phases).
        if (attacks > 0 && prevRangedHp !== undefined && target.hp !== undefined) {
          if (target.hp < prevRangedHp - 0.01) zeroDamageShots = 0;
          else zeroDamageShots += 1;
          if (zeroDamageShots >= 3) {
            return fail(
              tool,
              ctx.hud(),
              'effect_not_observed',
              `${zeroDamageShots} consecutive ranged shots dealt no damage to ${target.type} (hp=${target.hp.toFixed(1)}); line of fire may be blocked or target immune`,
            );
          }
        }
        // Authoritative LOS check before drawing bow so we don't shoot straight into pillars/walls/fences.
        const eye: Vec3 = [self.pos[0], self.pos[1] + (self.eyeHeight ?? 1.62), self.pos[2]];
        const dist3 = Math.hypot(aimCenter[0] - eye[0], aimCenter[1] - eye[1], aimCenter[2] - eye[2]);
        if (dist3 > 1.5 && dist3 <= 48 && typeof ctx.store.raycast === 'function') {
          const targetCell: Vec3 = [Math.floor(aimCenter[0]), Math.floor(aimCenter[1]), Math.floor(aimCenter[2])];
          const ray = await ctx.store.raycast({ targetPos: targetCell, maxDistance: Math.min(48, dist3 + 0.5) });
          if (!isUnknown(ray)) {
            const hit = ray.value.block;
            const blocked = ray.value.clearToTarget === false || (hit !== undefined && hit.dist < dist3 - 0.9);
            if (blocked) {
              if (occludedRetries < 2 && strafeMode !== 'none' && ctx.kernel.steer) {
                occludedRetries += 1;
                await ctx.kernel.aim({ pos: aimCenter });
                const controls: ControlFlags = strafeLeft ? { left: true } : { right: true };
                strafeLeft = !strafeLeft;
                const peeked = await ctx.kernel.steer(controls, 7, 'motion');
                if (peeked.controlStatus === 'interrupted' || peeked.controlStatus === 'cancelled') return { ...peeked, tool };
                continue;
              }
              const blkDesc = hit ? `${hit.block} at [${hit.pos.join(',')}] (${hit.dist.toFixed(1)}m)` : 'intervening blocks';
              return fail(
                tool,
                ctx.hud(),
                'blocked_by_obstacle',
                `ranged line of sight to ${target.type} (${dist3.toFixed(1)}m) is blocked by ${blkDesc}; reposition before shooting`,
              );
            }
          }
        }
        occludedRetries = 0;
        prevRangedHp = target.hp;
        const shot = await ctx.kernel.hold('main', 22, undefined, args.budget, {
          aim: { entityId, aimMode: 'lead', projectileSpeed: 3.0, gravity: 0.05 },
        });
        if (shot.controlStatus === 'interrupted' || shot.controlStatus === 'cancelled') return { ...shot, tool };
        attacks += 1;
        if (strafeMode === 'alternate') strafeLeft = !strafeLeft;
        // Brief settle so arrows in flight at short/mid range register HP change before zeroDamage check.
        await waitForEvent(ctx, ['entity_delta', 'self_tick'], () => {
          const live = ctx.store.entities.get(entityId);
          return !live || (prevRangedHp !== undefined && live.hp !== undefined && live.hp < prevRangedHp - 0.01);
        }, Math.min(600, Math.max(150, Math.round(dist3 * 20))));
        continue;
      }

      // Melee: raise shield during attack cooldown when target is within strike range (blocks Wither Skeleton / Piglin Brute / Zombie hits),
      // otherwise wait for attack cooldown while optionally strafing, then strike.
      if ((ctx.store.self?.value?.attackCooldown ?? 1) < cooldownMin) {
        if (wantShield && hasShield && dist <= 4.5 && ctx.kernel.hold) {
          await ctx.kernel.aim({ pos: aimCenter });
          const guardHold = await ctx.kernel.hold(
            'off',
            8,
            { op: '>=', args: [{ query: { kind: 'self', field: 'attack_cooldown' } }, cooldownMin] },
            undefined,
            { aim: { entityId, aimMode: 'center' } },
          );
          shieldBlocks += 1;
          if (guardHold.controlStatus === 'interrupted' || guardHold.controlStatus === 'cancelled') return { ...guardHold, tool };
        } else if (strafeMode !== 'none' && ctx.kernel.steer) {
          await ctx.kernel.aim({ pos: aimCenter });
          const controls: ControlFlags = strafeLeft ? { left: true } : { right: true };
          await ctx.kernel.steer(controls, 3, 'generic', { op: '>=', args: [{ query: { kind: 'self', field: 'attack_cooldown' } }, cooldownMin] });
        } else {
          await waitForEvent(ctx, ['self_tick'], () => (ctx.store.self?.value?.attackCooldown ?? 1) >= cooldownMin, 800);
        }
      }
      checkActive(ctx);
      const liveTarget = ctx.store.entities.get(entityId);
      const liveSelf = ctx.store.self?.value;
      if (!liveTarget || !liveSelf) continue;
      if (entityDistance(liveSelf.pos, liveTarget) > Math.max(maxRange, 3.5)) continue;
      if (!ctx.kernel.attack) return fail(tool, hud, 'precondition_failed', 'kernel does not support hand.attack');
      const struck = await ctx.kernel.attack(liveTarget.partEntityId ?? entityId);
      if (struck.controlStatus === 'interrupted' || struck.controlStatus === 'cancelled') return { ...struck, tool };
      if (!succeeded(struck)) {
        return fail(tool, struck.hud ?? ctx.hud(), struck.reason ?? 'effect_not_observed', struck.reasonDetail ?? 'attack rejected');
      }
      attacks += 1;
      if (strafeMode === 'alternate') strafeLeft = !strafeLeft;
    }

    return ok(tool, ctx.hud(), {
      entityId,
      targetType: initialTarget.type,
      mode: effectiveMode,
      attacks,
      shieldBlocks,
      outcome: 'max_attacks_reached',
    });
  } catch (e) {
    const aborted = abortedFailure(ctx);
    return fail(tool, ctx.hud(), aborted?.reason ?? 'cancelled', aborted?.detail ?? String((e as Error)?.message ?? e));
  } finally {
    guardScope?.pop();
  }
}

export async function interactEntity(
  ctx: L2Context,
  args: {
    target?: Target;
    entityId?: number;
    item?: string | TagSelector;
    hand?: Hand;
    sneak?: boolean;
    dismount?: boolean;
    autoApproach?: boolean;
    range?: number;
    budget?: ActionBudget;
  },
): Promise<RawExecutionResult> {
  const tool = 'act.entity.interact';
  const hud = ctx.hud();
  const selfBefore = ctx.store.self?.value;
  if (!selfBefore) return fail(tool, hud, 'insufficient_evidence', 'self not observed');

  if (args.dismount === true) {
    if (!selfBefore.vehicle) return noOp(tool, hud, { dismounted: false, vehicle: null });
    if (!ctx.kernel.steer) return fail(tool, hud, 'precondition_failed', 'kernel does not support steer for dismount');
    const prevVehicle = selfBefore.vehicle;
    const steered = await ctx.kernel.steer({ sneak: true }, 4, 'generic');
    if (steered.controlStatus === 'interrupted' || steered.controlStatus === 'cancelled') return { ...steered, tool };
    const dismounted = await waitForEvent(ctx, ['self_tick'], () => !ctx.store.self?.value?.vehicle, 1000);
    if (!dismounted) return fail(tool, hud, 'effect_not_observed', `could not dismount from ${prevVehicle.type}`);
    return ok(tool, ctx.hud(), { dismounted: true, previousVehicle: prevVehicle });
  }

  const resolved = resolveEntityId(ctx, args);
  if (resolved.error || resolved.entityId === undefined) {
    return fail(tool, hud, resolved.error?.reason ?? 'precondition_failed', resolved.error?.detail ?? 'entity target did not resolve');
  }
  const entityId = resolved.entityId;
  const entityBefore = ctx.store.entities.get(entityId);
  const entityPos = resolveTarget(ctx.store, { kind: 'entity', id: entityId });
  if (!entityPos || !entityBefore) return fail(tool, hud, 'insufficient_evidence', `entity ${entityId} is not observed`);

  const range = args.range ?? 3.0;
  if (args.autoApproach !== false) {
    const approached = await approach(ctx, tool, hud, entityPos, Math.min(range, 2.8), range);
    if (approached) return approached;
  }
  const hand: Hand = args.hand ?? 'main';
  if (args.item !== undefined) {
    const eq = await equip(ctx, { item: args.item, dest: hand === 'off' ? 'offhand' : 'hand' });
    if (!succeeded(eq)) return eq;
  }

  const beforeMeta = JSON.stringify(ctx.store.entities.get(entityId)?.extra ?? {});
  const beforeVehicle = ctx.store.self?.value.vehicle?.entityId;
  const beforeWindow = ctx.store.window?.value?.windowId ?? 0;
  const beforeInv = JSON.stringify(inventory(ctx).map((s) => [s.invSlot, s.item, s.count, s.meta?.damage ?? 0]));
  const used = await ctx.kernel.useEntity(entityId, {
    hand,
    ...(args.sneak !== undefined ? { sneak: args.sneak } : {}),
  });
  if (!succeeded(used)) {
    return fail(tool, used.hud ?? hud, used.reason ?? 'effect_not_observed', used.reasonDetail ?? 'use_entity rejected');
  }

  const observed = await waitForEvent(
    ctx,
    ['inventory_changed', 'entity_delta', 'window_changed', 'self_tick'],
    () => {
      const s = ctx.store.self?.value;
      if (beforeVehicle !== entityId && s?.vehicle?.entityId === entityId) return true;
      const windowId = ctx.store.window?.value?.windowId ?? 0;
      if (windowId > 0 && windowId !== beforeWindow) return true;
      const eNow = ctx.store.entities.get(entityId);
      if (eNow && JSON.stringify(eNow.extra ?? {}) !== beforeMeta) return true;
      const invNow = JSON.stringify(inventory(ctx).map((x) => [x.invSlot, x.item, x.count, x.meta?.damage ?? 0]));
      return invNow !== beforeInv;
    },
    1000,
  );

  const entityAfter = ctx.store.entities.get(entityId);
  const selfAfter = ctx.store.self?.value;
  const data = {
    entityId,
    type: entityBefore.type,
    riding: selfAfter?.vehicle?.entityId === entityId,
    windowOpen: (ctx.store.window?.value?.windowId ?? 0) > 0 ? ctx.store.window?.value?.type : null,
    ...(entityAfter?.extra ? { extra: entityAfter.extra } : {}),
  };
  checkActive(ctx);
  if (!observed) {
    return {
      tool, hud: ctx.hud(), data, effectStatus: 'unobservable', controlStatus: 'completed',
      reason: 'insufficient_evidence', reasonDetail: 'no observable change after entity interaction',
    };
  }
  return ok(tool, ctx.hud(), data, used.delta);
}
