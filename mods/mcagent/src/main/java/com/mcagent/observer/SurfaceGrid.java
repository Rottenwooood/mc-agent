package com.mcagent.observer;

import java.util.Arrays;
import java.util.BitSet;

/**
 * Pure 3D connected-open exposure grid over a bounded axis-aligned volume.
 *
 * <p>Decoupled from Minecraft runtime classes via {@link CellSampler} so its exact
 * incremental update algorithm can be rigorously stress-tested and benchmarked standalone.
 *
 * <p>Invariant: after {@link #buildFromScratch} or {@link #applyMutations}, {@code open}
 * holds the exact 6-connected component of open cells reachable from {@code root} inside
 * the box, and {@code air} holds the exact subset of {@code open} cells that are air.
 */
final class SurfaceGrid {

    /** Bit flags returned by {@link CellSampler#sample(int, int, int)}. */
    static final int FLAG_OPEN = 1;
    static final int FLAG_AIR = 2;

    /** Maximum pops for the local reconnection check when solid blocks are placed. */
    static final int LOCAL_RECONNECT_BUDGET = 192;

    @FunctionalInterface
    interface CellSampler {
        /** Returns a bitmask of {@link #FLAG_OPEN} and {@link #FLAG_AIR} (0 for solid/unloaded). */
        int sample(int x, int y, int z);
    }

    record UpdateOutcome(boolean topologyChanged, boolean rebuilt, int bfsVisited) {}

    private static final int[] DX = {1, -1, 0, 0, 0, 0};
    private static final int[] DY = {0, 0, 1, -1, 0, 0};
    private static final int[] DZ = {0, 0, 0, 0, 1, -1};

    final int minX, minY, minZ, width, height, volume;
    final int rootX, rootY, rootZ;
    final BitSet open;
    final BitSet air;

    // Reusable scratch buffers (Surface is accessed exclusively on the server main thread).
    private static int[] scratchQueue = new int[0];
    private static int[] localQueue = new int[LOCAL_RECONNECT_BUDGET * 4];
    private static int[] localVisited = new int[LOCAL_RECONNECT_BUDGET * 4];
    private static final BitSet scratchReconnectVisited = new BitSet();

    SurfaceGrid(int minX, int minY, int minZ, int width, int height, int rootX, int rootY, int rootZ) {
        this.minX = minX;
        this.minY = minY;
        this.minZ = minZ;
        this.width = width;
        this.height = height;
        this.volume = width * width * height;
        this.rootX = rootX;
        this.rootY = rootY;
        this.rootZ = rootZ;
        this.open = new BitSet(volume);
        this.air = new BitSet(volume);
    }

    int buildFromScratch(CellSampler sampler) {
        open.clear();
        air.clear();
        int root = index(rootX - minX, rootY - minY, rootZ - minZ);
        if (root < 0) return 0;

        BitSet scanned = new BitSet(volume);
        int[] queue = ensureScratchQueue(volume);
        scanned.set(root);
        queue[0] = root;
        int tail = 1;
        for (int head = 0; head < tail; head++) {
            int cell = queue[head];
            int y = cell % height;
            int col = cell / height;
            int x = col % width;
            int z = col / width;
            int flags = sampler.sample(x + minX, y + minY, z + minZ);
            if ((flags & FLAG_OPEN) == 0) continue;
            open.set(cell);
            if ((flags & FLAG_AIR) != 0) air.set(cell);
            for (int d = 0; d < 6; d++) {
                int nx = x + DX[d];
                int ny = y + DY[d];
                int nz = z + DZ[d];
                int next = index(nx, ny, nz);
                if (next < 0 || scanned.get(next)) continue;
                scanned.set(next);
                queue[tail++] = next;
            }
        }
        return tail;
    }

    /**
     * Incrementally updates {@code open} and {@code air} for a batch of mutated world
     * coordinates {@code (xs[i], ys[i], zs[i])} without scanning the whole volume.
     *
     * <p>Mathematically guaranteed to produce the exact same {@code open}/{@code air} BitSets
     * as {@link #buildFromScratch(CellSampler)}:
     * <ul>
     *   <li>{@code open -> open} (bamboo, crops, leaves, water, doors): O(1), zero BFS.</li>
     *   <li>{@code solid -> solid}: O(1), zero BFS.</li>
     *   <li>{@code open -> solid}: removes all closed cells, partitions them into 6-connected
     *       components {@code C}, and checks if the remaining open boundary {@code B(C)} stays
     *       mutually connected within {@link #LOCAL_RECONNECT_BUDGET} pops. If not (e.g. a
     *       sealed room was cut off), falls back to an exact full rebuild and sets
     *       {@code topologyChanged = true}.</li>
     *   <li>{@code solid -> open}: runs a local BFS seeded ONLY at newly opened cells that
     *       touch existing {@code open} (or {@code root}). If it opens any cell outside the
     *       mutated set itself (broke into a sealed cavity), sets {@code topologyChanged = true}.</li>
     * </ul>
     */
    UpdateOutcome applyMutations(int[] xs, int[] ys, int[] zs, int count, CellSampler sampler) {
        if (count <= 0) {
            return new UpdateOutcome(false, false, 0);
        }
        int root = index(rootX - minX, rootY - minY, rootZ - minZ);
        if (root < 0) {
            return new UpdateOutcome(false, false, 0);
        }

        // Deduplicate in-box cell indices.
        int[] unique = new int[count];
        int uniqueCount = 0;
        for (int i = 0; i < count; i++) {
            int cell = index(xs[i] - minX, ys[i] - minY, zs[i] - minZ);
            if (cell < 0) continue;
            boolean dup = false;
            for (int j = 0; j < uniqueCount; j++) {
                if (unique[j] == cell) {
                    dup = true;
                    break;
                }
            }
            if (!dup) unique[uniqueCount++] = cell;
        }
        if (uniqueCount == 0) {
            return new UpdateOutcome(false, false, 0);
        }

        int[] closedCells = new int[uniqueCount];
        int closedCount = 0;
        int[] openedCells = new int[uniqueCount];
        int[] openedFlags = new int[uniqueCount];
        int openedCount = 0;

        for (int i = 0; i < uniqueCount; i++) {
            int cell = unique[i];
            int y = cell % height;
            int col = cell / height;
            int x = col % width;
            int z = col / width;
            boolean wasOpen = open.get(cell);
            int flags = sampler.sample(x + minX, y + minY, z + minZ);
            boolean nowOpen = (flags & FLAG_OPEN) != 0;
            boolean nowAir = (flags & FLAG_AIR) != 0;

            if (wasOpen && nowOpen) {
                if (nowAir) air.set(cell);
                else air.clear(cell);
            } else if (wasOpen) {
                // open -> solid
                open.clear(cell);
                air.clear(cell);
                closedCells[closedCount++] = cell;
            } else if (nowOpen) {
                // solid -> open
                openedCells[openedCount] = cell;
                openedFlags[openedCount] = flags;
                openedCount++;
            }
        }

        int totalVisited = 0;
        boolean topologyChanged = false;

        // 1. Handle open -> solid: check whether each 6-connected component of closedCells
        //    leaves its open boundary mutually connected in the remaining open graph.
        if (closedCount > 0) {
            for (int i = 0; i < closedCount; i++) {
                if (closedCells[i] == root) {
                    int visited = buildFromScratch(sampler);
                    return new UpdateOutcome(true, true, visited);
                }
            }
            boolean[] compDone = new boolean[closedCount];
            int[] comp = new int[closedCount];
            int[] boundary = new int[closedCount * 6];
            for (int i = 0; i < closedCount; i++) {
                if (compDone[i]) continue;
                int compLen = 0;
                compDone[i] = true;
                comp[compLen++] = closedCells[i];
                for (int h = 0; h < compLen; h++) {
                    int c = comp[h];
                    int cy = c % height;
                    int ccol = c / height;
                    int cx = ccol % width;
                    int cz = ccol / width;
                    for (int j = 0; j < closedCount; j++) {
                        if (compDone[j]) continue;
                        int o = closedCells[j];
                        int oy = o % height;
                        int ocol = o / height;
                        int ox = ocol % width;
                        int oz = ocol / width;
                        if (Math.abs(cx - ox) + Math.abs(cy - oy) + Math.abs(cz - oz) == 1) {
                            compDone[j] = true;
                            comp[compLen++] = o;
                        }
                    }
                }
                // Gather distinct open neighbors of this closed component.
                int bLen = 0;
                for (int h = 0; h < compLen; h++) {
                    int c = comp[h];
                    int cy = c % height;
                    int ccol = c / height;
                    int cx = ccol % width;
                    int cz = ccol / width;
                    for (int d = 0; d < 6; d++) {
                        int n = index(cx + DX[d], cy + DY[d], cz + DZ[d]);
                        if (n < 0 || !open.get(n)) continue;
                        boolean seenB = false;
                        for (int b = 0; b < bLen; b++) {
                            if (boundary[b] == n) {
                                seenB = true;
                                break;
                            }
                        }
                        if (!seenB) boundary[bLen++] = n;
                    }
                }
                if (bLen <= 1) {
                    continue; // Cannot disconnect open graph.
                }
                int res = checkBoundaryConnected(boundary, bLen, scratchReconnectVisited);
                if (res < 0) {
                    // Could have sealed off a cavity: exact full rebuild.
                    int visited = buildFromScratch(sampler);
                    return new UpdateOutcome(true, true, totalVisited + visited);
                }
                totalVisited += res;
            }
        }

        // 2. Handle solid -> open: local flood-fill from opened cells adjacent to open (or root).
        if (openedCount > 0) {
            int[] queue = ensureScratchQueue(volume);
            int tail = 0;
            for (int i = 0; i < openedCount; i++) {
                int cell = openedCells[i];
                if (open.get(cell)) continue;
                if (cell == root || hasOpenNeighbor(cell)) {
                    open.set(cell);
                    if ((openedFlags[i] & FLAG_AIR) != 0) air.set(cell);
                    else air.clear(cell);
                    queue[tail++] = cell;
                }
            }
            int extraOpened = 0;
            for (int head = 0; head < tail; head++) {
                int cell = queue[head];
                totalVisited++;
                int y = cell % height;
                int col = cell / height;
                int x = col % width;
                int z = col / width;
                for (int d = 0; d < 6; d++) {
                    int nx = x + DX[d];
                    int ny = y + DY[d];
                    int nz = z + DZ[d];
                    int next = index(nx, ny, nz);
                    if (next < 0 || open.get(next)) continue;
                    int flags = sampler.sample(nx + minX, ny + minY, nz + minZ);
                    if ((flags & FLAG_OPEN) == 0) continue;
                    open.set(next);
                    if ((flags & FLAG_AIR) != 0) air.set(next);
                    else air.clear(next);
                    queue[tail++] = next;
                    if (!containsInt(openedCells, openedCount, next)) {
                        extraOpened++;
                    }
                }
            }
            if (extraOpened > 0) {
                topologyChanged = true;
            }
        }

        return new UpdateOutcome(topologyChanged, false, totalVisited);
    }

    /**
     * Checks if all {@code boundary[0..bLen-1]} cells lie in a single connected component
     * of {@code open} within {@link #LOCAL_RECONNECT_BUDGET} BFS pops.
     *
     * @return number of popped nodes if connected, or {@code -1} if budget exceeded / disconnected.
     */
    private int checkBoundaryConnected(int[] boundary, int bLen, BitSet visited) {
        int remaining = bLen - 1;
        int start = boundary[0];
        if (localQueue.length < LOCAL_RECONNECT_BUDGET + 64) {
            localQueue = new int[LOCAL_RECONNECT_BUDGET + 64];
            localVisited = new int[LOCAL_RECONNECT_BUDGET + 64];
        }
        int qTail = 0;
        int vCount = 0;
        visited.set(start);
        localVisited[vCount++] = start;
        localQueue[qTail++] = start;

        int popped = 0;
        for (int qHead = 0; qHead < qTail && popped < LOCAL_RECONNECT_BUDGET && remaining > 0; qHead++) {
            int cell = localQueue[qHead];
            popped++;
            int y = cell % height;
            int col = cell / height;
            int x = col % width;
            int z = col / width;
            for (int d = 0; d < 6; d++) {
                int next = index(x + DX[d], y + DY[d], z + DZ[d]);
                if (next < 0 || visited.get(next) || !open.get(next)) continue;
                visited.set(next);
                if (vCount >= localVisited.length) {
                    localVisited = Arrays.copyOf(localVisited, localVisited.length * 2);
                }
                localVisited[vCount++] = next;
                for (int b = 1; b < bLen; b++) {
                    if (boundary[b] == next) {
                        remaining--;
                        break;
                    }
                }
                if (remaining == 0) break;
                if (qTail >= localQueue.length) {
                    localQueue = Arrays.copyOf(localQueue, localQueue.length * 2);
                }
                localQueue[qTail++] = next;
            }
        }

        // Clean only the bits we touched: O(vCount) instead of O(volume).
        for (int i = 0; i < vCount; i++) {
            visited.clear(localVisited[i]);
        }
        return remaining == 0 ? popped : -1;
    }

    private boolean hasOpenNeighbor(int cell) {
        int y = cell % height;
        int col = cell / height;
        int x = col % width;
        int z = col / width;
        for (int d = 0; d < 6; d++) {
            int n = index(x + DX[d], y + DY[d], z + DZ[d]);
            if (n >= 0 && open.get(n)) return true;
        }
        return false;
    }

    private static boolean containsInt(int[] arr, int len, int value) {
        for (int i = 0; i < len; i++) {
            if (arr[i] == value) return true;
        }
        return false;
    }

    private static int[] ensureScratchQueue(int size) {
        if (scratchQueue.length < size) {
            scratchQueue = new int[size];
        }
        return scratchQueue;
    }

    boolean isOpen(int wx, int wy, int wz) {
        int n = index(wx - minX, wy - minY, wz - minZ);
        return n >= 0 && open.get(n);
    }

    boolean isKnownAir(int wx, int wy, int wz) {
        int n = index(wx - minX, wy - minY, wz - minZ);
        return n >= 0 && air.get(n);
    }

    boolean isExposed(int wx, int wy, int wz) {
        int lx = wx - minX;
        int ly = wy - minY;
        int lz = wz - minZ;
        int n = index(lx, ly, lz);
        if (n >= 0 && open.get(n)) return true;
        if (indexOpen(lx + 1, ly, lz)) return true;
        if (indexOpen(lx - 1, ly, lz)) return true;
        if (indexOpen(lx, ly + 1, lz)) return true;
        if (indexOpen(lx, ly - 1, lz)) return true;
        if (indexOpen(lx, ly, lz + 1)) return true;
        return indexOpen(lx, ly, lz - 1);
    }

    private boolean indexOpen(int x, int y, int z) {
        int n = index(x, y, z);
        return n >= 0 && open.get(n);
    }

    int index(int x, int y, int z) {
        if (x < 0 || x >= width || y < 0 || y >= height || z < 0 || z >= width) return -1;
        return (z * width + x) * height + y;
    }

    @FunctionalInterface
    interface SpanConsumer {
        void accept(int x, int z, int minY, int maxY);
    }

    /**
     * Emits maximal vertical air intervals in {@code [reqMin..reqMax]} using direct BitSet
     * jumps along the contiguous Y axis — zero world block lookups.
     */
    void forEachAirSpan(int[] reqMin, int[] reqMax, SpanConsumer out) {
        int z0 = Math.max(reqMin[2], minZ);
        int z1 = Math.min(reqMax[2], minZ + width - 1);
        int x0 = Math.max(reqMin[0], minX);
        int x1 = Math.min(reqMax[0], minX + width - 1);
        int y0 = Math.max(reqMin[1], minY);
        int y1 = Math.min(reqMax[1], minY + height - 1);
        if (x0 > x1 || y0 > y1 || z0 > z1) return;

        int ly0 = y0 - minY;
        int ly1 = y1 - minY;
        for (int z = z0; z <= z1; z++) {
            int lz = z - minZ;
            int zBase = lz * width;
            for (int x = x0; x <= x1; x++) {
                int base = (zBase + (x - minX)) * height;
                int startBit = base + ly0;
                int endBit = base + ly1;
                int cur = air.nextSetBit(startBit);
                while (cur >= 0 && cur <= endBit) {
                    int clear = air.nextClearBit(cur + 1);
                    int runEnd = (clear < 0 || clear - 1 > endBit) ? endBit : clear - 1;
                    out.accept(x, z, (cur - base) + minY, (runEnd - base) + minY);
                    cur = runEnd < endBit ? air.nextSetBit(runEnd + 1) : -1;
                }
            }
        }
    }
}
