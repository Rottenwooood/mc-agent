package com.mcagent.observer;

import com.google.gson.JsonArray;
import net.minecraft.core.BlockPos;
import net.minecraft.core.Direction;
import net.minecraft.server.level.ServerLevel;
import net.minecraft.server.level.ServerPlayer;
import net.minecraft.world.level.block.Block;
import net.minecraft.world.level.block.state.BlockState;

import java.util.BitSet;
import java.util.HashMap;
import java.util.Map;
import java.util.UUID;

/** The single authority for player-relative exposure. Does not load chunks. */
final class Surface {
    static final int RADIUS = 24;
    static final int HEIGHT = 17;
    private static final Direction[] DIRECTIONS = Direction.values();

    private record CacheEntry(
            String dimension, long tick, long eventSeq, int eyeX, int eyeY, int eyeZ, int radius, Surface surface
    ) {}

    private static final Map<UUID, CacheEntry> CACHE = new HashMap<>();
    private static int[] reusableQueue = new int[0];

    private final int minX, minY, minZ, width, height, volume;
    private final BitSet open;

    private Surface(ServerLevel level, BlockPos eye, int radius) {
        minX = eye.getX() - radius;
        minY = Math.max(level.getMinBuildHeight(), eye.getY() - HEIGHT);
        minZ = eye.getZ() - radius;
        width = radius * 2 + 1;
        height = Math.max(0, Math.min(level.getMaxBuildHeight() - 1, eye.getY() + HEIGHT) - minY + 1);
        volume = width * width * height;
        open = new BitSet(volume);
        int root = index(eye);
        if (root < 0) return;
        BitSet scanned = new BitSet(volume);
        if (reusableQueue.length < volume) {
            reusableQueue = new int[volume];
        }
        int[] queue = reusableQueue;
        scanned.set(root);
        queue[0] = root;
        int tail = 1;
        BlockPos.MutableBlockPos pos = new BlockPos.MutableBlockPos();
        for (int head = 0; head < tail; head++) {
            int cell = queue[head];
            int x = cell / height % width;
            int z = cell / height / width;
            int y = cell % height;
            pos.set(x + minX, y + minY, z + minZ);
            if (!level.isLoaded(pos)) continue;
            BlockState state = level.getBlockState(pos);
            if (!state.isAir() && (Block.isShapeFullBlock(state.getCollisionShape(level, pos)) || state.isSolidRender(level, pos))) continue;
            open.set(cell);
            for (Direction dir : DIRECTIONS) {
                int next = index(x + dir.getStepX(), y + dir.getStepY(), z + dir.getStepZ());
                if (next < 0 || scanned.get(next)) continue;
                scanned.set(next);
                queue[tail++] = next;
            }
        }
    }

    static Surface of(ServerPlayer player, int radius) {
        BlockPos eye = BlockPos.containing(player.getEyePosition());
        String dim = player.serverLevel().dimension().location().toString();
        long tick = ObserverMod.tick;
        long seq = ObserverMod.events.latestSeq();
        UUID id = player.getUUID();
        CacheEntry cached = CACHE.get(id);
        if (cached != null
                && cached.tick == tick
                && cached.eventSeq == seq
                && cached.radius == radius
                && cached.eyeX == eye.getX()
                && cached.eyeY == eye.getY()
                && cached.eyeZ == eye.getZ()
                && cached.dimension.equals(dim)) {
            return cached.surface;
        }
        Surface built = new Surface(player.serverLevel(), eye, radius);
        if (CACHE.size() >= 64 && !CACHE.containsKey(id)) {
            CACHE.clear();
        }
        CACHE.put(id, new CacheEntry(dim, tick, seq, eye.getX(), eye.getY(), eye.getZ(), radius, built));
        return built;
    }

    static void forget(UUID playerId) {
        CACHE.remove(playerId);
    }

    static void clearCache() {
        CACHE.clear();
    }

    boolean isExposed(BlockPos pos) {
        if (contains(pos)) return true;
        for (Direction dir : DIRECTIONS) {
            if (contains(pos.relative(dir))) return true;
        }
        return false;
    }

    /** Inclusive scan bounds covering every block that can satisfy {@link #isExposed(BlockPos)}. */
    int[] exposedMin(int[] reqMin) {
        return new int[] {
                Math.max(reqMin[0], minX - 1),
                Math.max(reqMin[1], minY - 1),
                Math.max(reqMin[2], minZ - 1),
        };
    }

    int[] exposedMax(int[] reqMax) {
        return new int[] {
                Math.min(reqMax[0], minX + width),
                Math.min(reqMax[1], minY + height),
                Math.min(reqMax[2], minZ + width),
        };
    }

    JsonArray airSpans(ServerLevel level, int[] min, int[] max) {
        JsonArray spans = new JsonArray();
        BlockPos.MutableBlockPos pos = new BlockPos.MutableBlockPos();
        for (int z = Math.max(min[2], minZ); z <= Math.min(max[2], minZ + width - 1); z++) {
            for (int x = Math.max(min[0], minX); x <= Math.min(max[0], minX + width - 1); x++) {
                int start = -1;
                for (int y = Math.max(min[1], minY); y <= Math.min(max[1], minY + height - 1); y++) {
                    pos.set(x, y, z);
                    if (contains(pos) && level.getBlockState(pos).isAir()) {
                        if (start < 0) start = y - minY;
                    } else if (start >= 0) {
                        addSpan(spans, x, z, start + minY, y - 1);
                        start = -1;
                    }
                }
                if (start >= 0) addSpan(spans, x, z, start + minY, Math.min(max[1], minY + height - 1));
            }
        }
        return spans;
    }

    private static void addSpan(JsonArray spans, int x, int z, int minY, int maxY) {
        JsonArray span = new JsonArray(4);
        span.add(x);
        span.add(z);
        span.add(minY);
        span.add(maxY);
        spans.add(span);
    }

    private boolean contains(BlockPos pos) {
        int n = index(pos);
        return n >= 0 && open.get(n);
    }

    private int index(BlockPos pos) {
        return index(pos.getX() - minX, pos.getY() - minY, pos.getZ() - minZ);
    }

    private int index(int x, int y, int z) {
        if (x < 0 || x >= width || y < 0 || y >= height || z < 0 || z >= width) return -1;
        return (z * width + x) * height + y;
    }
}
