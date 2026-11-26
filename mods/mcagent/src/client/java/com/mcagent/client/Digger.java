package com.mcagent.client;

import net.minecraft.client.Minecraft;
import net.minecraft.client.player.LocalPlayer;
import net.minecraft.core.BlockPos;
import net.minecraft.core.Direction;
import net.minecraft.world.InteractionHand;
import net.minecraft.world.level.ClipContext;
import net.minecraft.world.level.block.state.BlockState;
import net.minecraft.world.phys.BlockHitResult;
import net.minecraft.world.phys.HitResult;
import net.minecraft.world.phys.Vec3;

import java.util.function.Consumer;

/**
 * Strict single-block breaker used by the mining primitive.
 *
 * <p>It digs one <em>goal</em> block with strict line of sight: aim at the goal centre and
 * ray-cast from the eye; only a first hit equal to the goal is breakable. Any occluder returns
 * {@code blocked_by}; there is no tunnelling mode. Face selection prefers an air-exposed face
 * nearest the eye with clear line of sight.
 *
 * <p>Destroy progress is <b>continuous</b>: the client's start/continue destroy sequence is only
 * restarted when the chosen block or face actually changes (never on a timer), otherwise the block
 * would never break.
 */
public final class Digger {

    /** Ticks on a single block before we give up (60s at 20tps). */
    private static final int BLOCK_TICKS_LIMIT = 1200;
    /** Ticks spent on the whole goal before we give up (handles plan oscillation). */
    private static final int GOAL_TICKS_LIMIT = 2400;

    private final Minecraft mc;
    private BlockPos goal;
    private BlockPos current;
    private Direction face;
    private Direction preferredFace;
    private boolean started;
    private int ticks;
    private int goalTicks;
    private String reason;
    private Consumer<BlockPos> onBreak;

    public Digger(Minecraft mc) {
        this.mc = mc;
    }

    /** Called once for every block this digger finishes breaking (for progress accounting). */
    public void setOnBreak(Consumer<BlockPos> cb) {
        this.onBreak = cb;
    }

    public boolean digging() {
        return goal != null;
    }

    public String reason() {
        return reason;
    }

    public void goal(BlockPos g, Direction preferred) {
        if (g != null && g.equals(goal) && preferred == preferredFace) {
            return;
        }
        stop();
        goal = g;
        preferredFace = preferred;
        reason = null;
        goalTicks = 0;
    }

    public void stop() {
        stopDestroy();
        current = null;
        ticks = 0;
    }

    public void clear() {
        stop();
        goal = null;
        preferredFace = null;
        reason = null;
        goalTicks = 0;
    }

    private void stopDestroy() {
        if (started) {
            try {
                mc.gameMode.stopDestroyBlock();
            } catch (Throwable ignored) {
                // no-op
            }
            started = false;
        }
    }

    private void fireBreak(BlockPos pos) {
        if (onBreak != null) {
            onBreak.accept(pos);
        }
    }

    /** One tick of digging the goal; returns true when the goal is gone or unreachable. */
    public boolean tick(LocalPlayer p) {
        if (goal == null || mc.level == null) {
            return true;
        }
        // A block we were digging is now gone -> record it as progress.
        if (current != null && started && mc.level.getBlockState(current).isAir()) {
            fireBreak(current);
            current = null;
            started = false;
            ticks = 0;
        }
        if (mc.level.getBlockState(goal).isAir()) {
            clear();
            return true;
        }
        Plan plan = plan(p);
        if (plan == null) {
            clear();
            if (reason == null) {
                reason = "no reachable face";
            }
            return true;
        }
        Vec3 hit = faceCenter(goal, plan.face);
        Aim.look(p, hit.x, hit.y, hit.z);

        // Restart the destroy sequence ONLY when the target block/face changed.
        if (current == null || !current.equals(plan.block) || face != plan.face) {
            stopDestroy();
            current = plan.block;
            face = plan.face;
            ticks = 0;
        }
        if (!started) {
            mc.gameMode.startDestroyBlock(current, face);
            started = true;
        }

        ticks++;
        goalTicks++;
        if (ticks > BLOCK_TICKS_LIMIT || goalTicks > GOAL_TICKS_LIMIT) {
            String stuck = current.toShortString();
            clear();
            reason = "dig stalled at " + stuck;
            return true;
        }

        mc.gameMode.continueDestroyBlock(current, face);
        p.swing(InteractionHand.MAIN_HAND);
        return false;
    }

    private static final class Plan {
        final BlockPos block;
        final Direction face;

        Plan(BlockPos block, Direction face) {
            this.block = block;
            this.face = face;
        }
    }

    /** Decide which block to break this tick. Sets {@link #reason} on failure. */
    private Plan plan(LocalPlayer p) {
        double reach = mc.gameMode.getPickRange() + 0.5;
        Vec3 eye = p.getEyePosition();
        Vec3 center = new Vec3(goal.getX() + 0.5, goal.getY() + 0.5, goal.getZ() + 0.5);
        BlockState goalState = mc.level.getBlockState(goal);

        if (goalState.getDestroySpeed(mc.level, goal) < 0) {
            reason = "unbreakable: " + goal.toShortString();
            return null;
        }

        BlockHitResult hit = mc.level.clip(new ClipContext(eye, center, ClipContext.Block.COLLIDER, ClipContext.Fluid.NONE, p));
        if (hit.getType() == HitResult.Type.BLOCK) {
            BlockPos hp = hit.getBlockPos();
            double d = eye.distanceTo(hit.getLocation());
            if (hp.equals(goal)) {
                if (d <= reach) {
                    Direction chosen = preferredFace != null ? preferredFace : hit.getDirection();
                    if (!faceUsable(p, goal, chosen, reach)) {
                        reason = "blocked_by: requested face " + chosen.getName();
                        return null;
                    }
                    return new Plan(goal, chosen);
                }
                reason = "out_of_reach: " + goal.toShortString();
                return null;
            }
            // Strict LOS: any first hit other than the goal is an obstruction.
            reason = "blocked_by: " + hp.toShortString();
            return null;
        }

        // Ray missed: goal is non-solid (grass/flower/torch/…) — break it directly.
        if (preferredFace != null) {
            if (!faceUsable(p, goal, preferredFace, reach)) {
                reason = "blocked_by: requested face " + preferredFace.getName();
                return null;
            }
            return new Plan(goal, preferredFace);
        }
        Direction f = bestExposedFace(p, goal, reach);
        return new Plan(goal, f != null ? f : Direction.UP);
    }

    private boolean faceUsable(LocalPlayer p, BlockPos pos, Direction d, double reach) {
        if (d == null) return false;
        BlockPos n = pos.relative(d);
        BlockState ns = mc.level.getBlockState(n);
        if (!ns.getCollisionShape(mc.level, n).isEmpty() || !ns.getFluidState().isEmpty()) return false;
        Vec3 fc = faceCenter(pos, d);
        if (p.getEyePosition().distanceTo(fc) > reach) return false;
        BlockHitResult h = mc.level.clip(new ClipContext(p.getEyePosition(), fc,
                ClipContext.Block.COLLIDER, ClipContext.Fluid.NONE, p));
        return h.getType() == HitResult.Type.MISS || h.getBlockPos().equals(pos);
    }

    private static Vec3 faceCenter(BlockPos pos, Direction d) {
        return new Vec3(pos.getX() + 0.5 + d.getStepX() * 0.5,
                pos.getY() + 0.5 + d.getStepY() * 0.5,
                pos.getZ() + 0.5 + d.getStepZ() * 0.5);
    }

    /** Air-exposed face of {@code pos} whose centre is nearest the eye and has line of sight. */
    private Direction bestExposedFace(LocalPlayer p, BlockPos pos, double reach) {
        Vec3 eye = p.getEyePosition();
        double cx = pos.getX() + 0.5;
        double cy = pos.getY() + 0.5;
        double cz = pos.getZ() + 0.5;
        Direction best = null;
        double bestD = Double.MAX_VALUE;
        for (Direction d : Direction.values()) {
            BlockPos n = pos.relative(d);
            BlockState ns = mc.level.getBlockState(n);
            boolean exposed = ns.getCollisionShape(mc.level, n).isEmpty() && ns.getFluidState().isEmpty();
            if (!exposed) {
                continue;
            }
            Vec3 fc = new Vec3(cx + d.getStepX() * 0.5, cy + d.getStepY() * 0.5, cz + d.getStepZ() * 0.5);
            double dist = eye.distanceTo(fc);
            if (dist > reach || dist >= bestD) {
                continue;
            }
            BlockHitResult h = mc.level.clip(new ClipContext(eye, fc, ClipContext.Block.COLLIDER, ClipContext.Fluid.NONE, p));
            boolean clear = h.getType() == HitResult.Type.MISS || h.getBlockPos().equals(pos);
            if (clear) {
                best = d;
                bestD = dist;
            }
        }
        return best;
    }
}
