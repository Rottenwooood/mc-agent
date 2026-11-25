package com.mcagent.observer;

import net.minecraft.core.BlockPos;
import net.minecraft.core.Direction;
import net.minecraft.server.level.ServerLevel;
import net.minecraft.world.level.block.state.BlockState;

/**
 * The single read-only exposure predicate (spec §1.1). Snapshot scanning and event
 * recording must agree on what counts as a surface cell; otherwise a shell can keep
 * stale neighbours or the log can leak buried specs.
 *
 * <p>Nothing here forces a chunk load: an unloaded neighbour is simply unknown.
 */
final class Surface {

    private Surface() {}

    static boolean isOpen(BlockState state) {
        return state.isAir() || !state.getFluidState().isEmpty();
    }

    /** True when the cell touches air or a fluid on any face. Never loads a chunk. */
    static boolean isExposed(ServerLevel level, BlockPos pos) {
        for (Direction d : Direction.values()) {
            BlockPos neighbour = pos.relative(d);
            if (!level.isLoaded(neighbour)) {
                continue;
            }
            if (isOpen(level.getBlockState(neighbour))) {
                return true;
            }
        }
        return false;
    }

    /**
     * Exposure at the start of the tick, resolved from the change log's pre-states so a
     * same-tick batch is judged against the world as it was, not the cavity it created.
     */
    static boolean isExposedAt(EventLog.BlockStateLookup start, String dimension, BlockPos pos) {
        for (Direction d : Direction.values()) {
            BlockPos neighbour = pos.relative(d);
            BlockState state = start.get(dimension, neighbour.getX(), neighbour.getY(), neighbour.getZ());
            if (state != null && isOpen(state)) {
                return true;
            }
        }
        return false;
    }
}
