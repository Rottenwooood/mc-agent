package com.mcagent.observer;

import java.util.ArrayList;
import java.util.BitSet;
import java.util.List;
import java.util.Random;

/**
 * Standalone multi-scale correctness + performance verification for {@link SurfaceGrid}.
 *
 * <p>Verifies bit-for-bit equivalence against ground-truth full BFS across all mutation types
 * (bamboo open->open, open-air mining, cave breakthrough, open-air placing, 1x1 and 1x2 tunnel
 * sealing, and randomized fuzz sequences) and prints scaling measurements across radii R=8..48
 * and burst sizes N=1..200.
 */
public final class SurfaceGridScaleTest {

    // Cell states in synthetic world: 0 = solid, 1 = open non-air (e.g. bamboo/torch), 2 = air
    private static final class SyntheticWorld {
        final int minX, minY, minZ, w, h;
        final byte[] data;

        SyntheticWorld(int minX, int minY, int minZ, int w, int h) {
            this.minX = minX;
            this.minY = minY;
            this.minZ = minZ;
            this.w = w;
            this.h = h;
            this.data = new byte[w * w * h];
        }

        int idx(int x, int y, int z) {
            int lx = x - minX, ly = y - minY, lz = z - minZ;
            if (lx < 0 || lx >= w || ly < 0 || ly >= h || lz < 0 || lz >= w) return -1;
            return (lz * w + lx) * h + ly;
        }

        void set(int x, int y, int z, byte v) {
            int i = idx(x, y, z);
            if (i >= 0) data[i] = v;
        }

        byte get(int x, int y, int z) {
            int i = idx(x, y, z);
            return i < 0 ? 0 : data[i];
        }

        void fill(int x0, int y0, int z0, int x1, int y1, int z1, byte v) {
            for (int z = z0; z <= z1; z++) {
                for (int x = x0; x <= x1; x++) {
                    for (int y = y0; y <= y1; y++) {
                        set(x, y, z, v);
                    }
                }
            }
        }

        SurfaceGrid.CellSampler sampler() {
            return (x, y, z) -> {
                byte v = get(x, y, z);
                if (v == 2) return SurfaceGrid.FLAG_OPEN | SurfaceGrid.FLAG_AIR;
                if (v == 1) return SurfaceGrid.FLAG_OPEN;
                return 0;
            };
        }
    }

    private static void assertEqualToFullBfs(String label, SurfaceGrid inc, SyntheticWorld world) {
        SurfaceGrid ref = new SurfaceGrid(inc.minX, inc.minY, inc.minZ, inc.width, inc.height,
                inc.rootX, inc.rootY, inc.rootZ);
        ref.buildFromScratch(world.sampler());
        if (!inc.open.equals(ref.open)) {
            BitSet diff = (BitSet) inc.open.clone();
            diff.xor(ref.open);
            throw new AssertionError(label + ": open BitSet mismatch! differing bits=" + diff.cardinality()
                    + " first=" + diff.nextSetBit(0));
        }
        if (!inc.air.equals(ref.air)) {
            BitSet diff = (BitSet) inc.air.clone();
            diff.xor(ref.air);
            throw new AssertionError(label + ": air BitSet mismatch! differing bits=" + diff.cardinality()
                    + " first=" + diff.nextSetBit(0));
        }
        // Verify forEachAirSpan matches air BitSet cell-for-cell.
        BitSet reconstructedAir = new BitSet(inc.volume);
        int[] min = {inc.minX, inc.minY, inc.minZ};
        int[] max = {inc.minX + inc.width - 1, inc.minY + inc.height - 1, inc.minZ + inc.width - 1};
        inc.forEachAirSpan(min, max, (x, z, minY, maxY) -> {
            for (int y = minY; y <= maxY; y++) {
                reconstructedAir.set(inc.index(x - inc.minX, y - inc.minY, z - inc.minZ));
            }
        });
        if (!reconstructedAir.equals(inc.air)) {
            throw new AssertionError(label + ": forEachAirSpan mismatch against air BitSet!");
        }
    }

    private static void testExactScenarios() {
        int r = 12, h = 25;
        SyntheticWorld w = new SyntheticWorld(-r, 50, -r, r * 2 + 1, h);
        // Solid ground up to y=63, open air y=64..74
        w.fill(-r, 64, -r, r, 74, r, (byte) 2);
        // Sealed underground cave at y=55..59, x=2..6, z=-2..2 (strictly below ground!)
        w.fill(2, 55, -2, 6, 59, 2, (byte) 2);
        // Tall bamboo stalk at (3, 64..73, 0)
        w.fill(3, 64, 0, 3, 73, 0, (byte) 1);

        SurfaceGrid grid = new SurfaceGrid(-r, 50, -r, r * 2 + 1, h, 0, 65, 0);
        grid.buildFromScratch(w.sampler());
        assertEqualToFullBfs("initial", grid, w);
        if (grid.isOpen(4, 57, 0)) throw new AssertionError("Sealed cave must not be exposed initially!");

        // 1. Break 10 bamboo blocks one by one (open non-air -> air)
        for (int y = 64; y <= 73; y++) {
            w.set(3, y, 0, (byte) 2);
            SurfaceGrid.UpdateOutcome out = grid.applyMutations(new int[]{3}, new int[]{y}, new int[]{0}, 1, w.sampler());
            if (out.topologyChanged() || out.rebuilt() || out.bfsVisited() != 0) {
                throw new AssertionError("Bamboo break should be O(1) zero-BFS, got: " + out);
            }
            assertEqualToFullBfs("bamboo y=" + y, grid, w);
        }

        // 2. Mine a surface block in open air (does not reach cave)
        w.set(-3, 63, 0, (byte) 2);
        SurfaceGrid.UpdateOutcome mineOut = grid.applyMutations(new int[]{-3}, new int[]{63}, new int[]{0}, 1, w.sampler());
        if (mineOut.topologyChanged() || mineOut.rebuilt() || mineOut.bfsVisited() != 1) {
            throw new AssertionError("Open-air mine should visit 1 cell, got: " + mineOut);
        }
        assertEqualToFullBfs("open-air mine", grid, w);

        // 3. Dig down into the sealed cave: break y=63, 62, 61, 60 at (4, y, 0)
        for (int y = 63; y >= 61; y--) {
            w.set(4, y, 0, (byte) 2);
            SurfaceGrid.UpdateOutcome step = grid.applyMutations(new int[]{4}, new int[]{y}, new int[]{0}, 1, w.sampler());
            if (step.topologyChanged()) throw new AssertionError("Shaft step y=" + y + " should not trigger cave yet");
            assertEqualToFullBfs("shaft y=" + y, grid, w);
        }
        w.set(4, 60, 0, (byte) 2);
        SurfaceGrid.UpdateOutcome breakCave = grid.applyMutations(new int[]{4}, new int[]{60}, new int[]{0}, 1, w.sampler());
        if (!breakCave.topologyChanged() || breakCave.rebuilt() || !grid.isOpen(4, 57, 0)) {
            throw new AssertionError("Breaking into sealed cave must incrementally expose cave & flag topologyChanged: " + breakCave);
        }
        assertEqualToFullBfs("cave breakthrough", grid, w);

        // 4. Place a solid block in open air -> local reconnect succeeds, zero rebuild
        w.set(-2, 64, 0, (byte) 0);
        SurfaceGrid.UpdateOutcome placeOpen = grid.applyMutations(new int[]{-2}, new int[]{64}, new int[]{0}, 1, w.sampler());
        if (placeOpen.topologyChanged() || placeOpen.rebuilt()) {
            throw new AssertionError("Placing block in open air should NOT rebuild: " + placeOpen);
        }
        assertEqualToFullBfs("open-air place", grid, w);

        // 5. Seal the cave with 2 adjacent blocks in ONE batch (the 1x2 tunnel batch edge case!)
        w.set(4, 60, 0, (byte) 0);
        w.set(4, 61, 0, (byte) 0);
        SurfaceGrid.UpdateOutcome sealCave = grid.applyMutations(new int[]{4, 4}, new int[]{60, 61}, new int[]{0, 0}, 2, w.sampler());
        if (!sealCave.topologyChanged() || !sealCave.rebuilt() || grid.isOpen(4, 57, 0)) {
            throw new AssertionError("Sealing 1x2 shaft must detect disconnection & hide sealed cave: " + sealCave);
        }
        assertEqualToFullBfs("seal 1x2 shaft", grid, w);

        System.out.println("[PASS] All exact scenario invariants verified (bamboo, open mine, cave breakthrough, open place, 1x2 seal)");
    }

    private static void testRandomizedFuzz() {
        Random rng = new Random(20261216L);
        int r = 10, h = 17;
        SyntheticWorld w = new SyntheticWorld(-r, 56, -r, r * 2 + 1, h);
        // Generate porous terrain with pockets and tunnels
        for (int z = -r; z <= r; z++) {
            for (int x = -r; x <= r; x++) {
                for (int y = 56; y < 56 + h; y++) {
                    byte v = (y >= 64) ? (byte) (rng.nextInt(10) == 0 ? 0 : (rng.nextInt(5) == 0 ? 1 : 2))
                            : (byte) (rng.nextInt(4) == 0 ? 2 : 0);
                    w.set(x, y, z, v);
                }
            }
        }
        w.set(0, 65, 0, (byte) 2);
        SurfaceGrid grid = new SurfaceGrid(-r, 56, -r, r * 2 + 1, h, 0, 65, 0);
        grid.buildFromScratch(w.sampler());
        assertEqualToFullBfs("fuzz-init", grid, w);

        int steps = 300;
        for (int step = 0; step < steps; step++) {
            int batch = 1 + rng.nextInt(8);
            int[] xs = new int[batch];
            int[] ys = new int[batch];
            int[] zs = new int[batch];
            for (int i = 0; i < batch; i++) {
                xs[i] = -r + rng.nextInt(r * 2 + 1);
                ys[i] = 56 + rng.nextInt(h);
                zs[i] = -r + rng.nextInt(r * 2 + 1);
                w.set(xs[i], ys[i], zs[i], (byte) rng.nextInt(3));
            }
            grid.applyMutations(xs, ys, zs, batch, w.sampler());
            assertEqualToFullBfs("fuzz-step-" + step, grid, w);
        }
        System.out.println("[PASS] Randomized fuzz test (" + steps + " multi-cell mutation batches): 100% bit-for-bit identical to full BFS");
    }

    private static void runScalingBenchmarks() {
        System.out.println("\n=== Java SurfaceGrid Scaling Benchmark (Naive Full BFS vs Incremental) ===");
        System.out.printf("%-6s | %-9s | %-8s | %-12s | %-12s | %-10s | %-10s | %-8s%n",
                "Radius", "Volume", "Burst N", "Naive Visits", "Incr Visits", "Naive (ms)", "Incr (ms)", "Speedup");
        System.out.println("-".repeat(94));

        int[] radii = {8, 16, 24, 36, 48};
        int[] bursts = {1, 10, 50, 200};

        // Warmup JIT
        {
            SyntheticWorld w = new SyntheticWorld(-16, 48, -16, 33, 35);
            w.fill(-16, 64, -16, 16, 82, 16, (byte) 2);
            SurfaceGrid g = new SurfaceGrid(-16, 48, -16, 33, 35, 0, 65, 0);
            for (int i = 0; i < 10; i++) g.buildFromScratch(w.sampler());
        }

        for (int r : radii) {
            int width = r * 2 + 1;
            int height = 35; // Surface.HEIGHT * 2 + 1
            int volume = width * width * height;
            SyntheticWorld world = new SyntheticWorld(-r, 48, -r, width, height);
            world.fill(-r, 64, -r, r, 82, r, (byte) 2);
            // Plant bamboo forest + surface logs/stone targets
            List<int[]> bambooTargets = new ArrayList<>();
            for (int x = -Math.min(r - 2, 10); x <= Math.min(r - 2, 10); x += 2) {
                for (int z = -Math.min(r - 2, 10); z <= Math.min(r - 2, 10); z += 2) {
                    for (int y = 64; y <= 79; y++) {
                        world.set(x, y, z, (byte) 1);
                        bambooTargets.add(new int[]{x, y, z});
                    }
                }
            }

            SurfaceGrid.CellSampler sampler = world.sampler();

            for (int burst : bursts) {
                if (r == 8 && burst > bambooTargets.size()) continue;
                int actualBurst = Math.min(burst, bambooTargets.size());

                // Reset bamboo targets to non-air open (1)
                for (int i = 0; i < actualBurst; i++) {
                    int[] p = bambooTargets.get(i);
                    world.set(p[0], p[1], p[2], (byte) 1);
                }

                // 1) Naive: full rebuild per block change (what old Surface.java did)
                SurfaceGrid naive = new SurfaceGrid(-r, 48, -r, width, height, 0, 65, 0);
                naive.buildFromScratch(sampler);
                long naiveVisits = 0;
                long t0 = System.nanoTime();
                for (int i = 0; i < actualBurst; i++) {
                    int[] p = bambooTargets.get(i);
                    world.set(p[0], p[1], p[2], (byte) 2);
                    naiveVisits += naive.buildFromScratch(sampler);
                }
                double naiveMs = (System.nanoTime() - t0) / 1e6;

                // Reset targets for incremental run
                for (int i = 0; i < actualBurst; i++) {
                    int[] p = bambooTargets.get(i);
                    world.set(p[0], p[1], p[2], (byte) 1);
                }

                // 2) Incremental: applyMutations per block change (also mix 25% solid mine/place!)
                SurfaceGrid incr = new SurfaceGrid(-r, 48, -r, width, height, 0, 65, 0);
                incr.buildFromScratch(sampler);
                long incrVisits = 0;
                long t1 = System.nanoTime();
                for (int i = 0; i < actualBurst; i++) {
                    int[] p = bambooTargets.get(i);
                    // Mix bamboo (open->open), stone place (open->solid), and mine (solid->open)
                    byte nextVal = (i % 4 == 1) ? (byte) 0 : (byte) 2;
                    world.set(p[0], p[1], p[2], nextVal);
                    SurfaceGrid.UpdateOutcome out = incr.applyMutations(
                            new int[]{p[0]}, new int[]{p[1]}, new int[]{p[2]}, 1, sampler);
                    incrVisits += out.bfsVisited();
                }
                double incrMs = (System.nanoTime() - t1) / 1e6;
                assertEqualToFullBfs("bench R=" + r + " N=" + actualBurst, incr, world);

                double speedup = incrMs > 0.001 ? naiveMs / incrMs : Double.POSITIVE_INFINITY;
                System.out.printf("R=%-4d | %-9d | %-8d | %-12d | %-12d | %10.2f | %10.3f | %7.0fx%n",
                        r, volume, actualBurst, naiveVisits, incrVisits, naiveMs, incrMs, speedup);

                // Assert incremental visits stay O(N) (tiny) instead of O(N * Volume)
                if (incrVisits > actualBurst * 64L) {
                    throw new AssertionError("Incremental visits too high: " + incrVisits);
                }
            }
        }
    }

    public static void main(String[] args) {
        testExactScenarios();
        testRandomizedFuzz();
        runScalingBenchmarks();
    }
}
