package com.mcagent.client;

import com.google.gson.JsonArray;
import com.google.gson.JsonObject;
import net.minecraft.client.Minecraft;
import net.minecraft.client.multiplayer.ClientLevel;
import net.minecraft.client.player.LocalPlayer;
import net.minecraft.core.BlockPos;
import net.minecraft.core.registries.BuiltInRegistries;
import net.minecraft.world.level.block.state.BlockState;

import java.util.List;

/**
 * Walks the local player along a bounded A* path by writing movement input (never by setting
 * position/velocity). Recomputes on a dynamic goal (follow) and detects being stuck.
 *
 * <p>This is the pure walking primitive: it never digs or places. Terrain modification belongs to
 * the single-block mining primitive, not to navigation.
 */
public final class WalkTask extends ControlTask {

    /** Supplies the current target block; return {@code null} to give up this tick. */
    public interface GoalSource {
        BlockPos target(LocalPlayer p, ClientLevel level);
    }

    private static final double MAX_DIST = 256.0;

    private final Minecraft mc;
    private final ControlledInput input;
    private final GoalSource goal;
    private final int range;
    private final long stopAtMs;
    private final int maxNodes;
    private final long thinkTimeoutMs;
    private final boolean allowSprint;
    private final int maxDrop;
    private final boolean allowWater;

    private List<BlockPos> path = List.of();
    private int index;
    private int nodeTicks;
    private int recomputes;
    private int settle;

    public WalkTask(Minecraft mc, ControlledInput input, String label, long budgetMs,
                    GoalSource goal, int range, long stopAtMs, int maxNodes, long thinkTimeoutMs) {
        this(mc, input, label, budgetMs, goal, range, stopAtMs, maxNodes, thinkTimeoutMs, true, 3, false);
    }

    public WalkTask(Minecraft mc, ControlledInput input, String label, long budgetMs,
                    GoalSource goal, int range, long stopAtMs, int maxNodes, long thinkTimeoutMs,
                    boolean allowSprint, int maxDrop, boolean allowWater) {
        super(label, budgetMs);
        this.mc = mc;
        this.input = input;
        this.goal = goal;
        this.range = Math.max(0, range);
        this.stopAtMs = stopAtMs;
        this.maxNodes = Math.max(1, maxNodes);
        this.thinkTimeoutMs = Math.max(10, thinkTimeoutMs);
        this.allowSprint = allowSprint;
        this.maxDrop = Math.max(0, Math.min(4, maxDrop));
        this.allowWater = allowWater;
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
        if (stopAtMs > 0 && System.currentTimeMillis() >= stopAtMs) {
            input.reset();
            complete(Wire.accepted("duration elapsed"));
            return true;
        }

        BlockPos target = goal.target(p, level);
        if (target == null) {
            input.reset();
            complete(Wire.rejected("no target"));
            return true;
        }

        BlockPos pblock = p.blockPosition();
        if (Nav.dist3(pblock, target) <= Math.max(0, range)) {
            input.reset();
            p.setSprinting(false);
            if (p.onGround()) {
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

        if (path.isEmpty() || index >= path.size()) {
            path = Nav.findPath(level, pblock, target, Math.max(0, range), maxNodes, MAX_DIST, thinkTimeoutMs, maxDrop, allowWater);
            index = 0;
            nodeTicks = 0;
            if (path.isEmpty()) {
                input.reset();
                p.setSprinting(false);
                JsonObject receipt = Wire.rejected("no_path: no walkable path to target");
                JsonObject blocker = findBlocker(level, pblock, target, allowWater);
                if (blocker != null) receipt.add("blocker", blocker);
                complete(receipt);
                return true;
            }
        }

        BlockPos next = path.get(index);
        double dx = (next.getX() + 0.5) - p.getX();
        double dz = (next.getZ() + 0.5) - p.getZ();
        double hd = Math.hypot(dx, dz);
        double dy = next.getY() - p.getY();
        // Advance only when standing near the node at its level: advancing while still
        // overhanging an upper ledge (|dy| >= 1) skips the descent step or causes bouncing.
        if (hd < 0.7 && Math.abs(dy) < 0.7 && p.onGround()) {
            noteMoved();
            index++;
            nodeTicks = 0;
            return false;
        }
        if (++nodeTicks > 100) {
            nodeTicks = 0;
            recomputes++;
            path = List.of();
            if (recomputes > 4) {
                input.reset();
                complete(Wire.rejected("stuck: could not reach target"));
                return true;
            }
            return false;
        }

        Aim.look(p, next.getX() + 0.5, next.getY() + 0.5, next.getZ() + 0.5);
        input.move(1.0F, 0.0F);
        // Shallow water can lift the player off its solid floor while stepping onto the bank.
        boolean stepUp = next.getY() == pblock.getY() + 1 && dy > 0.5 && hd < 1.6;
        input.jumping = stepUp && (p.onGround()
                || (allowWater && p.isInWater() && Nav.standable(level, pblock, true)));
        input.shiftKeyDown = false;
        boolean inFluid = !level.getBlockState(pblock).getFluidState().isEmpty();
        boolean hasRunway = (path.size() - index) >= 2 || Nav.dist3(pblock, target) >= 2.0;
        p.setSprinting(allowSprint && !inFluid && !input.jumping && dy <= 0.1 && hasRunway && p.onGround() && p.getFoodData().getFoodLevel() > 6);
        return false;
    }

    @Override
    protected void onCancel() {
        input.reset();
        LocalPlayer p = mc.player;
        if (p != null) p.setSprinting(false);
    }

    /** Best known blocking cell/block when the pure-walk search finds no path. */
    private static JsonObject findBlocker(ClientLevel level, BlockPos start, BlockPos target, boolean allowWater) {
        if (!Nav.standable(level, target, allowWater)) {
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
            if (!Nav.passable(level, pos.above(), allowWater)) return blocker(level, pos.above());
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
