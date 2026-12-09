package com.mcagent.client;

import net.minecraft.client.Minecraft;
import net.minecraft.client.player.LocalPlayer;
import net.minecraft.core.BlockPos;
import net.minecraft.core.Direction;
import net.minecraft.world.InteractionHand;
import net.minecraft.world.level.ClipContext;
import net.minecraft.world.level.block.state.BlockState;
import net.minecraft.world.phys.AABB;
import net.minecraft.world.phys.BlockHitResult;
import net.minecraft.world.phys.HitResult;
import net.minecraft.world.phys.Vec3;
import net.minecraft.world.phys.shapes.VoxelShape;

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
    private String code;
    private BlockPos blockerPos;
    private String blockerId;
    private Consumer<BlockPos> onBreak;

    public Digger(Minecraft mc) {
        this.mc = mc;
    }

    /** Called once for every block this digger finishes breaking (for progress accounting). */
    public void setOnBreak(Consumer<BlockPos> cb) {
        this.onBreak = cb;
    }

    public String reason() {
        return reason;
    }

    public String code() {
        return code;
    }

    public BlockPos blockerPos() {
        return blockerPos;
    }

    public String blockerId() {
        return blockerId;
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
        Aim.look(p, plan.aim.x, plan.aim.y, plan.aim.z);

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
        final Vec3 aim;

        Plan(BlockPos block, Direction face, Vec3 aim) {
            this.block = block;
            this.face = face;
            this.aim = aim;
        }
    }

    /** Decide which block to break this tick. Sets {@link #reason} on failure. */
    private Plan plan(LocalPlayer p) {
        code = null;
        blockerPos = null;
        blockerId = null;
        double reach = mc.gameMode.getPickRange();
        Vec3 eye = p.getEyePosition();
        BlockState goalState = mc.level.getBlockState(goal);

        if (goalState.getDestroySpeed(mc.level, goal) < 0) {
            code = "blocked_by";
            reason = "blocked_by: unbreakable " + goal.toShortString();
            blockerPos = goal;
            blockerId = net.minecraft.core.registries.BuiltInRegistries.BLOCK.getKey(goalState.getBlock()).toString();
            return null;
        }
        VoxelShape shape = goalState.getShape(mc.level, goal);
        if (shape.isEmpty()) {
            code = "blocked_by";
            reason = "blocked_by: no selectable shape at " + goal.toShortString();
            return null;
        }

        Vec3 aim = aimAt(goalState, goal, preferredFace);
        BlockHitResult hit = mc.level.clip(new ClipContext(eye, aim,
                ClipContext.Block.OUTLINE, ClipContext.Fluid.NONE, p));
        if (hit.getType() != HitResult.Type.BLOCK) {
            code = "blocked_by";
            reason = "blocked_by: no actual hit at " + goal.toShortString();
            return null;
        }
        BlockPos hp = hit.getBlockPos();
        if (!hp.equals(goal)) {
            code = "blocked_by";
            reason = "blocked_by: " + hp.toShortString();
            blockerPos = hp;
            blockerId = net.minecraft.core.registries.BuiltInRegistries.BLOCK.getKey(mc.level.getBlockState(hp).getBlock()).toString();
            return null;
        }
        double d = eye.distanceTo(hit.getLocation());
        if (d > reach + 1.0E-6) {
            code = "out_of_reach";
            reason = "out_of_reach: " + goal.toShortString();
            return null;
        }
        Direction chosen = hit.getDirection();
        if (preferredFace != null && chosen != preferredFace) {
            code = "blocked_by";
            reason = "blocked_by: requested face " + preferredFace.getName();
            return null;
        }
        return new Plan(goal, chosen, hit.getLocation());
    }

    /** Aim at the real selectable geometry, including the face-specific surface point. */
    private Vec3 aimAt(BlockState state, BlockPos pos, Direction face) {
        VoxelShape shape = state.getShape(mc.level, pos);
        double cx = 0.5;
        double cy = 0.5;
        double cz = 0.5;
        if (!shape.isEmpty()) {
            AABB box = shape.bounds();
            cx = (box.minX + box.maxX) / 2.0;
            cy = (box.minY + box.maxY) / 2.0;
            cz = (box.minZ + box.maxZ) / 2.0;
            if (face != null) {
                double eps = 0.005;
                switch (face) {
                    case UP -> cy = box.maxY - eps;
                    case DOWN -> cy = box.minY + eps;
                    case EAST -> cx = box.maxX - eps;
                    case WEST -> cx = box.minX + eps;
                    case SOUTH -> cz = box.maxZ - eps;
                    case NORTH -> cz = box.minZ + eps;
                }
            }
        }
        return new Vec3(pos.getX() + cx, pos.getY() + cy, pos.getZ() + cz);
    }

}
