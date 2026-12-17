package com.mcagent.observer;

import com.google.gson.JsonArray;
import net.minecraft.core.BlockPos;
import net.minecraft.server.level.ServerLevel;
import net.minecraft.server.level.ServerPlayer;
import net.minecraft.world.level.block.Block;
import net.minecraft.world.level.block.state.BlockState;
import net.minecraft.world.level.chunk.LevelChunk;

import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;

/**
 * The single authority for player-relative exposure. Does not load chunks.
 *
 * <p>Backed by {@link SurfaceGrid} with:
 * <ul>
 *   <li>Cache keyed by {@code (dimension, blockMutationSeq, eye, radius)} — never invalidated
 *       by ticks or non-block events (inventory, entity, sound, chat).</li>
 *   <li>Exact incremental updates for block mutations ({@code open -> open} like bamboo/leaves
 *       is O(1) with zero BFS; solid breaks flood only newly reachable cells; solid placements
 *       verify local reconnection before falling back to a full rebuild).</li>
 *   <li>Flat loaded-chunk grid caching during scans and BitSet-accelerated {@link #airSpans}.</li>
 * </ul>
 */
final class Surface {
    static final int RADIUS = 24;
    static final int HEIGHT = 17;
    private static final int MAX_INCREMENTAL_MUTATIONS = 128;

    record Acquired(Surface surface, boolean topologyChanged) {}

    private static final class CacheEntry {
        final String dimension;
        final int eyeX, eyeY, eyeZ, radius;
        final Surface surface;
        long blockMutationSeq;

        CacheEntry(String dimension, long blockMutationSeq, int eyeX, int eyeY, int eyeZ, int radius, Surface surface) {
            this.dimension = dimension;
            this.blockMutationSeq = blockMutationSeq;
            this.eyeX = eyeX;
            this.eyeY = eyeY;
            this.eyeZ = eyeZ;
            this.radius = radius;
            this.surface = surface;
        }
    }

    private static final Map<UUID, CacheEntry> CACHE = new HashMap<>();

    private final SurfaceGrid grid;

    private Surface(ServerLevel level, BlockPos eye, int radius) {
        int minX = eye.getX() - radius;
        int minY = Math.max(level.getMinBuildHeight(), eye.getY() - HEIGHT);
        int minZ = eye.getZ() - radius;
        int width = radius * 2 + 1;
        int height = Math.max(0, Math.min(level.getMaxBuildHeight() - 1, eye.getY() + HEIGHT) - minY + 1);
        this.grid = new SurfaceGrid(minX, minY, minZ, width, height, eye.getX(), eye.getY(), eye.getZ());
        this.grid.buildFromScratch(chunkSampler(level, minX, minZ, width));
    }

    static Surface of(ServerPlayer player, int radius) {
        return acquire(player, radius).surface();
    }

    static Acquired acquire(ServerPlayer player, int radius) {
        BlockPos eye = BlockPos.containing(player.getEyePosition());
        ServerLevel level = player.serverLevel();
        String dim = level.dimension().location().toString();
        long mutSeq = ObserverMod.events.latestBlockMutationSeq();
        UUID id = player.getUUID();
        CacheEntry cached = CACHE.get(id);

        boolean sameOrigin = cached != null
                && cached.radius == radius
                && cached.eyeX == eye.getX()
                && cached.eyeY == eye.getY()
                && cached.eyeZ == eye.getZ()
                && cached.dimension.equals(dim);

        if (sameOrigin) {
            if (cached.blockMutationSeq == mutSeq) {
                return new Acquired(cached.surface, false);
            }
            List<EventLog.BlockMutation> mutations = ObserverMod.events.mutationsSince(cached.blockMutationSeq, dim);
            if (mutations != null && mutations.size() <= MAX_INCREMENTAL_MUTATIONS) {
                if (mutations.isEmpty()) {
                    cached.blockMutationSeq = mutSeq;
                    return new Acquired(cached.surface, false);
                }
                int n = mutations.size();
                int[] xs = new int[n];
                int[] ys = new int[n];
                int[] zs = new int[n];
                for (int i = 0; i < n; i++) {
                    EventLog.BlockMutation m = mutations.get(i);
                    xs[i] = m.x();
                    ys[i] = m.y();
                    zs[i] = m.z();
                }
                SurfaceGrid g = cached.surface.grid;
                SurfaceGrid.UpdateOutcome outcome = g.applyMutations(xs, ys, zs, n, chunkSampler(level, g.minX, g.minZ, g.width));
                cached.blockMutationSeq = mutSeq;
                return new Acquired(cached.surface, outcome.topologyChanged());
            }
        }

        Surface built = new Surface(level, eye, radius);
        if (CACHE.size() >= 64 && !CACHE.containsKey(id)) {
            CACHE.clear();
        }
        CACHE.put(id, new CacheEntry(dim, mutSeq, eye.getX(), eye.getY(), eye.getZ(), radius, built));
        // If the origin didn't move, we fell through due to mutation ring overflow / >128-block batch:
        // signal topologyChanged so SurfaceShell resyncs cleanly.
        return new Acquired(built, sameOrigin);
    }

    /**
     * Pre-resolves the small grid of loaded {@link LevelChunk}s covering the Surface box so
     * every cell query reads directly from the chunk without repeated chunk-cache map lookups
     * and never force-loads unloaded chunks.
     */
    private static SurfaceGrid.CellSampler chunkSampler(ServerLevel level, int minX, int minZ, int width) {
        int minCx = minX >> 4;
        int maxCx = (minX + width - 1) >> 4;
        int minCz = minZ >> 4;
        int maxCz = (minZ + width - 1) >> 4;
        int cw = maxCx - minCx + 1;
        int czLen = maxCz - minCz + 1;
        LevelChunk[] chunks = new LevelChunk[cw * czLen];
        var chunkSource = level.getChunkSource();
        for (int cz = 0; cz < czLen; cz++) {
            for (int cx = 0; cx < cw; cx++) {
                chunks[cz * cw + cx] = chunkSource.getChunkNow(minCx + cx, minCz + cz);
            }
        }
        BlockPos.MutableBlockPos mpos = new BlockPos.MutableBlockPos();
        return (x, y, z) -> {
            int cx = (x >> 4) - minCx;
            int cz = (z >> 4) - minCz;
            if (cx < 0 || cx >= cw || cz < 0 || cz >= czLen) return 0;
            LevelChunk chunk = chunks[cz * cw + cx];
            if (chunk == null) return 0;
            mpos.set(x, y, z);
            BlockState state = chunk.getBlockState(mpos);
            if (state.isAir()) {
                return SurfaceGrid.FLAG_OPEN | SurfaceGrid.FLAG_AIR;
            }
            if (Block.isShapeFullBlock(state.getCollisionShape(level, mpos)) || state.isSolidRender(level, mpos)) {
                return 0;
            }
            return SurfaceGrid.FLAG_OPEN;
        };
    }

    static void forget(UUID playerId) {
        CACHE.remove(playerId);
    }

    static void clearCache() {
        CACHE.clear();
    }

    boolean isExposed(BlockPos pos) {
        return grid.isExposed(pos.getX(), pos.getY(), pos.getZ());
    }

    boolean isExposed(int x, int y, int z) {
        return grid.isExposed(x, y, z);
    }

    boolean isKnownAir(int x, int y, int z) {
        return grid.isKnownAir(x, y, z);
    }

    /** Inclusive scan bounds covering every block that can satisfy {@link #isExposed(BlockPos)}. */
    int[] exposedMin(int[] reqMin) {
        return new int[] {
                Math.max(reqMin[0], grid.minX - 1),
                Math.max(reqMin[1], grid.minY - 1),
                Math.max(reqMin[2], grid.minZ - 1),
        };
    }

    int[] exposedMax(int[] reqMax) {
        return new int[] {
                Math.min(reqMax[0], grid.minX + grid.width),
                Math.min(reqMax[1], grid.minY + grid.height),
                Math.min(reqMax[2], grid.minZ + grid.width),
        };
    }

    JsonArray airSpans(int[] min, int[] max) {
        JsonArray spans = new JsonArray();
        grid.forEachAirSpan(min, max, (x, z, minY, maxY) -> {
            JsonArray span = new JsonArray(4);
            span.add(x);
            span.add(z);
            span.add(minY);
            span.add(maxY);
            spans.add(span);
        });
        return spans;
    }
}
