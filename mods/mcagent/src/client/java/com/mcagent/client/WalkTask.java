package com.mcagent.client;

import net.minecraft.client.Minecraft;
import net.minecraft.client.multiplayer.ClientLevel;
import net.minecraft.client.player.LocalPlayer;
import net.minecraft.core.BlockPos;
import net.minecraft.world.level.block.Blocks;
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

    private static final int MAX_NODES = 60000;
    private static final double MAX_DIST = 256.0;

    private final Minecraft mc;
    private final PlayerActions actions;
    private final ControlledInput input;
    private final GoalSource goal;
    private final int range;
    private final long stopAtMs;

    private List<BlockPos> path = List.of();
    private int index;
    private int nodeTicks;
    private int recomputes;
    private int settle;

    public WalkTask(Minecraft mc, PlayerActions actions, ControlledInput input, String label, long budgetMs,
                    GoalSource goal, int range, long stopAtMs) {
        super(label, budgetMs);
        this.mc = mc;
        this.actions = actions;
        this.input = input;
        this.goal = goal;
        this.range = Math.max(0, range);
        this.stopAtMs = stopAtMs;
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
            path = Nav.findPath(level, pblock, target, Math.max(0, range), MAX_NODES, MAX_DIST);
            index = 0;
            nodeTicks = 0;
            if (path.isEmpty()) {
                input.reset();
                complete(Wire.rejected("no path to target"));
                return true;
            }
        }

        BlockPos next = path.get(index);
        double dx = (next.getX() + 0.5) - p.getX();
        double dz = (next.getZ() + 0.5) - p.getZ();
        double hd = Math.hypot(dx, dz);
        double dy = next.getY() - p.getY();
        // Advance only when standing near the node: advancing mid-air caused the bouncing.
        if (hd < 0.7 && Math.abs(dy) < 1.6 && p.onGround()) {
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
        // Safety: never step into, or fall into, lava/fire/cactus/powder snow.
        if (hazardAhead(level, next)) {
            input.reset();
            complete(Wire.rejected("hazard ahead: refusing to enter lava/fire"));
            return true;
        }
        input.move(1.0F, 0.0F);
        // Jump only when standing right at a one-block step up (never bounce from far away).
        input.jumping = p.onGround() && dy > 0.5 && hd < 1.6;
        input.shiftKeyDown = false;
        return false;
    }

    @Override
    protected void onCancel() {
        input.reset();
    }

    /** Hazard cells the body would touch (feet/head) or land on (up to a 3-block fall). */
    private static boolean hazardAhead(ClientLevel level, BlockPos next) {
        if (isHazard(level, next) || isHazard(level, next.above())) {
            return true;
        }
        for (int dy = 1; dy <= 3; dy++) {
            if (isHazard(level, next.below(dy))) {
                return true;
            }
        }
        return false;
    }

    private static boolean isHazard(ClientLevel level, BlockPos pos) {
        BlockState st = level.getBlockState(pos);
        return st.is(Blocks.LAVA) || st.is(Blocks.FIRE) || st.is(Blocks.SOUL_FIRE)
                || st.is(Blocks.MAGMA_BLOCK) || st.is(Blocks.CACTUS)
                || st.is(Blocks.CAMPFIRE) || st.is(Blocks.SOUL_CAMPFIRE)
                || st.is(Blocks.POWDER_SNOW);
    }
}
