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

    /** The change itself is on the surface and its before/after specs are observable. */
    static final int VISIBLE = 1;
    /**
     * The cell is buried, but its open/closed state flipped: the six neighbours gained or
     * lost their exposed face. The event carries no specs; consumers must re-read the shell.
     */
    static final int STRUCTURAL = 2;
    static final int HIDDEN = 0;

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

    /** Classifies a committed change by what it reveals about the surface. */
    static int classify(ServerLevel level, BlockPos pos, BlockState before, BlockState after) {
        if (isExposed(level, pos)) {
            return VISIBLE;
        }
        if (isOpen(before) != isOpen(after)) {
            return STRUCTURAL;
        }
        return HIDDEN;
    }
}
