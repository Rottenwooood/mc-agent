package com.mcagent.client;

import com.google.gson.JsonArray;
import com.google.gson.JsonObject;
import net.minecraft.client.Minecraft;
import net.minecraft.client.multiplayer.ClientLevel;
import net.minecraft.client.player.LocalPlayer;
import net.minecraft.core.BlockPos;
import net.minecraft.core.Direction;
import net.minecraft.core.registries.BuiltInRegistries;
import net.minecraft.resources.ResourceKey;
import net.minecraft.world.InteractionHand;
import net.minecraft.world.level.Level;
import net.minecraft.world.level.block.state.BlockState;
import net.minecraft.world.phys.BlockHitResult;
import net.minecraft.world.phys.Vec3;

import java.util.List;
import java.util.concurrent.atomic.AtomicBoolean;

/**
 * Walks, climbs, crawls, or swims the local player along a bounded A* path by writing movement
 * input (never by setting position/velocity). Automatically opens hand-openable doors/fence gates
 * encountered on the path and detects being stuck or crossing dimensions.
 *
 * <p>This is the pure navigation primitive: it never digs or places. Terrain modification belongs
 * to the single-block mining/placing primitives, not to navigation.
 */
public final class WalkTask extends ControlTask {

    /** Supplies the current target block; return {@code null} to give up this tick. */
    public interface GoalSource {
        BlockPos target(LocalPlayer p, ClientLevel level);
    }

    private static final double MAX_DIST = 256.0;
    private static final float MAX_PITCH_STEP = 12.0F;

    private final Minecraft mc;
    private final ControlledInput input;
    private final GoalSource goal;
    private final double range;
    private final int maxNodes;
    private final long thinkTimeoutMs;
    private final boolean allowSprint;
    private final int maxDrop;
    private final boolean allowWater;
    private final boolean allowSwim;

    private ResourceKey<Level> startDimension;
    private List<BlockPos> path = List.of();
    private int index;
    private int nodeTicks;
    private int recomputes;
    private int settle;
    private int doorCooldown;
    private Vec3 progressAnchor;
    private int progressTicks;

    public WalkTask(Minecraft mc, ControlledInput input, String label, long budgetMs,
                    GoalSource goal, double range, int maxNodes, long thinkTimeoutMs,
                    boolean allowSprint, int maxDrop, boolean allowWater) {
        this(mc, input, label, budgetMs, goal, range, maxNodes, thinkTimeoutMs,
                allowSprint, maxDrop, allowWater, false);
    }

    public WalkTask(Minecraft mc, ControlledInput input, String label, long budgetMs,
                    GoalSource goal, double range, int maxNodes, long thinkTimeoutMs,
                    boolean allowSprint, int maxDrop, boolean allowWater, boolean allowSwim) {
        super(label, budgetMs);
        this.mc = mc;
        this.input = input;
        this.goal = goal;
        this.range = Math.max(0, range);
        this.maxNodes = Math.max(1, maxNodes);
        this.thinkTimeoutMs = Math.max(10, thinkTimeoutMs);
        this.allowSprint = allowSprint;
        this.maxDrop = Math.max(0, Math.min(4, maxDrop));
        this.allowWater = allowWater;
        this.allowSwim = allowWater && allowSwim;
    }

    @Override
    public boolean autoProgress() {
        return false;
    }

    @Override
    public boolean step() {
        LocalPlayer p = mc.player;
        ClientLevel level = mc.level;
        if (p == null || level == null) {
            input.reset();
            complete(Wire.rejected("no player in world"));
            return true;
        }
        if (startDimension == null) {
            startDimension = level.dimension();
        } else if (!level.dimension().equals(startDimension)) {
            input.reset();
            p.setSprinting(false);
            complete(Wire.rejected("dimension_changed", "dimension changed during walk"));
            return true;
        }
        if (doorCooldown > 0) {
            doorCooldown--;
        }

        BlockPos target = goal.target(p, level);
        if (target == null) {
            input.reset();
            complete(Wire.rejected("no target"));
            return true;
        }

        BlockPos pblock = p.blockPosition();
        if (arrived(p, pblock, target)) {
            input.reset();
            p.setSprinting(false);
            boolean stable = p.onGround() || p.onClimbable() || (allowSwim && p.isInWater());
            if (stable) {
                settle++;
                if (settle >= 2) {
                    complete(Wire.accepted("path resolved"));
                    return true;
                }
            } else {
                settle = 0;
            }
            return false;
        }
        settle = 0;

        boolean lowClearance = p.getBbHeight() <= 1.0F;
        if (path.isEmpty() || index >= path.size()) {
            AtomicBoolean timedOut = new AtomicBoolean(false);
            path = Nav.findPath(level, pblock, target, range, maxNodes, MAX_DIST, thinkTimeoutMs,
                    maxDrop, allowWater, allowSwim, lowClearance, this::cancelled, timedOut);
            index = 0;
            nodeTicks = 0;
            progressAnchor = p.position();
            progressTicks = 0;
            if (cancelled()) {
                input.reset();
                p.setSprinting(false);
                complete(Wire.cancelled("path search interrupted"));
                return true;
            }
            if (path.isEmpty()) {
                input.reset();
                p.setSprinting(false);
                JsonObject receipt = Wire.rejected("no_path", timedOut.get()
                        ? "no_path: path search budget exceeded"
                        : "no_path: no walkable path to target");
                JsonObject blocker = findBlocker(level, pblock, target, allowWater, allowSwim, lowClearance);
                if (blocker != null) receipt.add("blocker", blocker);
                complete(receipt);
                return true;
            }
        }

        // Skip backwards steps: if already past path[index] on the same Y and closer to path[index+1], advance immediately.
        while (index + 1 < path.size() && p.onGround()) {
            BlockPos curNode = path.get(index);
            BlockPos nextNode = path.get(index + 1);
            if (curNode.getY() != nextNode.getY() || Math.abs(p.getY() - curNode.getY()) > 0.5) break;
            double dPlayerNext = Math.hypot((nextNode.getX() + 0.5) - p.getX(), (nextNode.getZ() + 0.5) - p.getZ());
            double dNodeNext = Math.hypot(nextNode.getX() - curNode.getX(), nextNode.getZ() - curNode.getZ());
            double dPlayerCur = Math.hypot((curNode.getX() + 0.5) - p.getX(), (curNode.getZ() + 0.5) - p.getZ());
            if (dPlayerNext < dNodeNext - 0.15 && dPlayerCur < 1.25) {
                noteMoved();
                index++;
                nodeTicks = 0;
                progressAnchor = p.position();
                progressTicks = 0;
            } else {
                break;
            }
        }

        BlockPos next = path.get(index);
        boolean isLastNode = index == path.size() - 1;
        double aimX = next.getX() + 0.5;
        double aimZ = next.getZ() + 0.5;
        // If the final node sits right on the continuous `range` boundary (e.g. target is a solid
        // chest/ore next to `next`), bias the aim slightly within `next` toward `target` so the
        // player settles safely inside `range` instead of oscillating across the boundary.
        if (isLastNode && range > 0.0) {
            double tdx = (target.getX() + 0.5) - aimX;
            double tdz = (target.getZ() + 0.5) - aimZ;
            double tdy = target.getY() - next.getY();
            double centerDist = Math.sqrt(tdx * tdx + tdy * tdy + tdz * tdz);
            double horizT = Math.hypot(tdx, tdz);
            if (centerDist > range - 0.18 && horizT > 1e-3) {
                double shift = Math.min(0.24, Math.max(0.0, centerDist - (range - 0.18)));
                aimX += (tdx / horizT) * shift;
                aimZ += (tdz / horizT) * shift;
            }
        }
        double dx = aimX - p.getX();
        double dz = aimZ - p.getZ();
        double hd = Math.hypot(dx, dz);
        double dy = next.getY() - p.getY();

        boolean climbingMode = p.onClimbable()
                || Nav.isClimbable(level, pblock)
                || Nav.isClimbable(level, next)
                || Nav.isScaffolding(level, pblock.below());
        boolean swimMode = allowSwim && (p.isInWater() || Nav.isWater(level, next));
        boolean inTrap = Nav.isTrapped(level, pblock);

        // Advance only when close to the waypoint at its height. Climbing, swimming, and hazard
        // escape advance without requiring onGround().
        boolean reachedNode;
        if (climbingMode) {
            reachedNode = hd < 0.65 && Math.abs(dy) < 0.6;
        } else if (swimMode) {
            reachedNode = hd < 0.75 && Math.abs(dy) < 0.75;
        } else if (inTrap) {
            reachedNode = hd < 0.75 && Math.abs(dy) < 0.8;
        } else {
            reachedNode = hd < 0.7 && Math.abs(dy) < 0.7 && p.onGround();
        }
        if (index < path.size() - 1 && reachedNode) {
            noteMoved();
            index++;
            nodeTicks = 0;
            progressAnchor = p.position();
            progressTicks = 0;
            return false;
        }

        // Oscillation / lack-of-progress detector: catch ping-ponging within 35 ticks (~1.75s)
        // instead of spinning at one spot for 120 ticks x 5 recomputes.
        if (progressAnchor == null) {
            progressAnchor = p.position();
            progressTicks = 0;
        }
        progressTicks++;
        int progressWindow = (inTrap || climbingMode) ? 90 : 35;
        boolean oscillating = false;
        if (progressTicks >= progressWindow) {
            double netMoved = p.position().distanceTo(progressAnchor);
            if (netMoved < 0.25) {
                oscillating = true;
            } else {
                progressAnchor = p.position();
                progressTicks = 0;
            }
        }

        int stuckBudget = inTrap ? 200 : 80;
        if (++nodeTicks > stuckBudget || oscillating) {
            nodeTicks = 0;
            progressTicks = 0;
            progressAnchor = p.position();
            recomputes++;
            path = List.of();
            input.reset();
            p.setSprinting(false);
            if (recomputes > 3) {
                complete(Wire.rejected(oscillating
                        ? "stalled: oscillating near " + pblock.getX() + "," + pblock.getY() + "," + pblock.getZ()
                        : "stalled: could not reach target"));
                return true;
            }
            return false;
        }

        // Open any closed hand-openable door or fence gate along the immediate path before walking in.
        if (tryOpenBlockingDoor(p, level, pblock, next)) {
            return false;
        }

        // Mode A: 3D swimming in water.
        if (allowSwim && p.isInWater()) {
            stepSwim(p, level, pblock, next, dx, dy, dz, hd);
            return false;
        }

        // Mode B: climbing ladders, scaffolding, or vines.
        boolean onOrInClimbable = p.onClimbable()
                || Nav.isClimbable(level, pblock)
                || Nav.isScaffolding(level, pblock.below());
        if (onOrInClimbable && Math.abs(dy) > 0.2) {
            stepClimb(p, level, pblock, next, dx, dy, dz, hd);
            return false;
        }

        // Mode C: ordinary walking, 1-block crawling, or escaping enterable traps.
        BlockPos ahead = path.get(Math.min(index + 2, path.size() - 1));
        double lookDist = Math.max(1.5, Math.hypot(ahead.getX() + 0.5 - p.getX(), ahead.getZ() + 0.5 - p.getZ()));
        float pitch = lowClearance
                ? 0.0F
                : (float) -Math.toDegrees(Math.atan2(ahead.getY() - p.getY() - 0.25, lookDist));
        if (hd > 0.06) {
            p.setYRot((float) Math.toDegrees(Math.atan2(dz, dx)) - 90.0F);
        }
        p.setXRot(p.getXRot() + Math.max(-MAX_PITCH_STEP, Math.min(MAX_PITCH_STEP, pitch - p.getXRot())));

        // Damp throttle near the final target to prevent overshoot and 180-degree ping-ponging.
        float forwardThrottle;
        if (isLastNode && hd < 0.08 && Math.abs(dy) < 0.5) {
            forwardThrottle = 0.0F;
        } else if (isLastNode && hd < 0.70) {
            forwardThrottle = (float) Math.max(0.28, hd / 0.70);
        } else {
            forwardThrottle = 1.0F;
        }
        input.move(forwardThrottle, 0.0F);

        boolean stepUp = dy > 0.4 && dy <= 1.35 && hd < 1.6;
        input.jumping = stepUp && (p.onGround()
                || inTrap
                || (allowWater && p.isInWater() && Nav.standable(level, pblock, true)));
        input.shiftKeyDown = false;
        boolean inFluid = !level.getBlockState(pblock).getFluidState().isEmpty();
        boolean approachingClimbable = Nav.isClimbable(level, next) || Nav.isClimbable(level, pblock);
        boolean hasRunway = (path.size() - index) >= 2 && (!isLastNode || hd >= 1.5);
        boolean steppingDown = dy < -0.35;
        boolean sharpTurn = false;
        if (index + 1 < path.size() && hd < 1.2) {
            BlockPos afterNext = path.get(index + 1);
            double ndx = (afterNext.getX() + 0.5) - aimX;
            double ndz = (afterNext.getZ() + 0.5) - aimZ;
            double nLen = Math.hypot(ndx, ndz);
            if (hd > 0.1 && nLen > 0.1) {
                double cos = (dx * ndx + dz * ndz) / (hd * nLen);
                sharpTurn = cos < 0.35;
            }
        }
        p.setSprinting(allowSprint && !inFluid && !inTrap && !lowClearance && !approachingClimbable
                && !input.jumping && !steppingDown && !sharpTurn && forwardThrottle >= 0.99F
                && dy <= 0.1 && hasRunway && p.onGround()
                && p.getFoodData().getFoodLevel() > 6);
        return false;
    }

    private void stepSwim(LocalPlayer p, ClientLevel level, BlockPos pblock, BlockPos next,
                          double dx, double dy, double dz, double hd) {
        // Exiting water onto a dry bank: push forward and jump onto the ledge.
        if (!Nav.isWater(level, next) && next.getY() >= pblock.getY()) {
            if (hd > 0.05) {
                p.setYRot((float) Math.toDegrees(Math.atan2(dz, dx)) - 90.0F);
            }
            p.setXRot(0.0F);
            input.move(1.0F, 0.0F);
            input.jumping = true;
            input.shiftKeyDown = false;
            p.setSprinting(false);
            return;
        }
        if (hd > 0.1) {
            p.setYRot((float) Math.toDegrees(Math.atan2(dz, dx)) - 90.0F);
        }
        double targetCenterY = next.getY() + 0.35;
        double bodyCenterY = p.getY() + 0.35;
        double pitchDy = targetCenterY - bodyCenterY;
        float desiredPitch;
        if (hd <= 0.4 && dy < -0.35) {
            desiredPitch = 70.0F;
        } else if (hd <= 0.4 && dy > 0.35) {
            desiredPitch = -55.0F;
        } else {
            desiredPitch = (float) -Math.toDegrees(Math.atan2(pitchDy, Math.max(0.3, hd)));
            desiredPitch = Math.max(-75.0F, Math.min(75.0F, desiredPitch));
        }
        p.setXRot(p.getXRot() + Math.max(-MAX_PITCH_STEP, Math.min(MAX_PITCH_STEP, desiredPitch - p.getXRot())));

        boolean canSprintFood = p.getFoodData().getFoodLevel() > 6;
        if (dy > 0.35) {
            input.jumping = true;
            input.shiftKeyDown = false;
            input.move(hd > 0.2 ? 1.0F : 0.0F, 0.0F);
            p.setSprinting(allowSprint && canSprintFood && hd > 0.5 && p.isUnderWater());
        } else if (dy < -0.25) {
            input.jumping = false;
            input.shiftKeyDown = false;
            input.move(1.0F, 0.0F);
            p.setSprinting(allowSprint && canSprintFood);
        } else {
            boolean lowCeiling = !Nav.passable(level, next.above(), true, true, false);
            input.jumping = !p.isUnderWater() && dy > 0.05;
            input.shiftKeyDown = false;
            input.move(1.0F, 0.0F);
            p.setSprinting((allowSprint || lowCeiling) && canSprintFood);
        }
    }

    private void stepClimb(LocalPlayer p, ClientLevel level, BlockPos pblock, BlockPos next,
                           double dx, double dy, double dz, double hd) {
        if (hd > 0.1) {
            p.setYRot((float) Math.toDegrees(Math.atan2(dz, dx)) - 90.0F);
        }
        float desiredPitch = dy > 0 ? -35.0F : 35.0F;
        p.setXRot(p.getXRot() + Math.max(-MAX_PITCH_STEP, Math.min(MAX_PITCH_STEP, desiredPitch - p.getXRot())));
        p.setSprinting(false);
        if (dy > 0.2) {
            input.jumping = true;
            input.shiftKeyDown = false;
            // Stepping off the top of a ladder onto a higher adjacent ledge needs full forward drive.
            if (!Nav.isClimbable(level, next) && hd > 0.25) {
                input.move(1.0F, 0.0F);
            } else {
                input.move(hd > 0.15 ? 0.5F : 0.0F, 0.0F);
            }
        } else {
            boolean scaffold = Nav.isScaffolding(level, pblock)
                    || Nav.isScaffolding(level, pblock.below())
                    || Nav.isScaffolding(level, next);
            input.jumping = false;
            if (scaffold && hd > 0.22) {
                // Center over the scaffolding column before sneaking down so an adjacent solid
                // ledge does not catch the player's bounding box.
                input.shiftKeyDown = false;
                input.move(0.55F, 0.0F);
            } else {
                input.shiftKeyDown = scaffold;
                input.move(hd > 0.18 ? 0.45F : 0.0F, 0.0F);
            }
        }
    }

    private boolean tryOpenBlockingDoor(LocalPlayer p, ClientLevel level, BlockPos pblock, BlockPos next) {
        if (doorCooldown > 0 || mc.gameMode == null) {
            return false;
        }
        BlockPos ahead = index + 1 < path.size() ? path.get(index + 1) : null;
        BlockPos[] candidates = ahead != null
                ? new BlockPos[] {pblock, next, next.above(), ahead, ahead.above()}
                : new BlockPos[] {pblock, next, next.above()};
        Vec3 eye = p.getEyePosition();
        for (BlockPos c : candidates) {
            BlockState st = level.getBlockState(c);
            if (!Nav.isClosedDoor(st)) continue;
            Vec3 center = Vec3.atCenterOf(c);
            if (eye.distanceToSqr(center) > 2.8 * 2.8) continue;
            input.shiftKeyDown = false;
            Aim.look(p, center.x, center.y, center.z);
            Direction face = Direction.getNearest(center.x - eye.x, center.y - eye.y, center.z - eye.z).getOpposite();
            BlockHitResult hit = new BlockHitResult(center, face, c, false);
            mc.gameMode.useItemOn(p, InteractionHand.MAIN_HAND, hit);
            p.swing(InteractionHand.MAIN_HAND);
            doorCooldown = 8;
            return true;
        }
        return false;
    }

    private boolean arrived(LocalPlayer player, BlockPos feet, BlockPos target) {
        if (range == 0) return feet.equals(target);
        double dx = player.getX() - (target.getX() + 0.5);
        double dy = player.getY() - target.getY();
        double dz = player.getZ() - (target.getZ() + 0.5);
        return dx * dx + dy * dy + dz * dz <= range * range;
    }

    @Override
    protected void onCancel() {
        input.reset();
        LocalPlayer p = mc.player;
        if (p != null) p.setSprinting(false);
    }

    /** Best known blocking cell/block when the pure-walk search finds no path. */
    private static JsonObject findBlocker(ClientLevel level, BlockPos start, BlockPos target,
                                          boolean allowWater, boolean allowSwim, boolean lowClearance) {
        if (!Nav.standable(level, target, allowWater, allowSwim, lowClearance, false)) {
            return blocker(level, target);
        }
        double dx = target.getX() - start.getX();
        double dy = target.getY() - start.getY();
        double dz = target.getZ() - start.getZ();
        int steps = Math.max(1, (int) Math.ceil(Math.sqrt(dx * dx + dy * dy + dz * dz)));
        for (int i = 1; i <= steps; i++) {
            double t = i / (double) steps;
            BlockPos pos = new BlockPos(
                    (int) Math.floor(start.getX() + dx * t),
                    (int) Math.floor(start.getY() + dy * t),
                    (int) Math.floor(start.getZ() + dz * t));
            if (!Nav.passable(level, pos, allowWater)) return blocker(level, pos);
            if (!lowClearance && !Nav.passable(level, pos.above(), allowWater)) return blocker(level, pos.above());
        }
        return null;
    }

    private static JsonObject blocker(ClientLevel level, BlockPos pos) {
        BlockState state = level.getBlockState(pos);
        JsonObject out = new JsonObject();
        JsonArray vec = new JsonArray();
        vec.add(pos.getX());
        vec.add(pos.getY());
        vec.add(pos.getZ());
        out.add("pos", vec);
        out.addProperty("block", BuiltInRegistries.BLOCK.getKey(state.getBlock()).toString());
        return out;
    }
}
