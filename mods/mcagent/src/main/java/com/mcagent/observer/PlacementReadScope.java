package com.mcagent.observer;

import net.minecraft.core.BlockPos;
import net.minecraft.server.level.ServerPlayer;
import net.minecraft.world.level.Level;
import net.minecraft.world.level.block.Blocks;
import net.minecraft.world.level.block.state.BlockState;
import net.minecraft.world.phys.shapes.CollisionContext;

/** Restricts vanilla placement and collision reads to the same loaded surface as snapshots. */
public record PlacementReadScope(Level level, Surface surface, BlockPos cleared, ServerPlayer player) {
    private static final ThreadLocal<PlacementReadScope> ACTIVE = new ThreadLocal<>();

    static final class Unobserved extends RuntimeException {
        Unobserved() { super(null, null, false, false); }
    }

    <T> T read(java.util.function.Supplier<T> fn) {
        ACTIVE.set(this);
        try {
            return fn.get();
        } finally {
            ACTIVE.remove();
        }
    }

    /** Null leaves the vanilla read unchanged. The only overlay is a known target after a hypothetical clear. */
    public static BlockState beforeRead(Level level, BlockPos pos) {
        PlacementReadScope scope = ACTIVE.get();
        if (scope == null || scope.level != level || level.isOutsideBuildHeight(pos)) return null;
        if (!level.isLoaded(pos) || !scope.surface.isExposed(pos)) throw new Unobserved();
        return pos.equals(scope.cleared) ? Blocks.AIR.defaultBlockState() : null;
    }

    /** The forecast checks the stance separately, so the real player's old location must not block it. */
    public static boolean unobstructed(Level level, BlockState state, BlockPos pos, CollisionContext context) {
        PlacementReadScope scope = ACTIVE.get();
        if (scope == null || scope.level != level) return level.isUnobstructed(state, pos, context);
        return level.isUnobstructed(scope.player, state.getCollisionShape(level, pos, context)
                .move(pos.getX(), pos.getY(), pos.getZ()));
    }
}
