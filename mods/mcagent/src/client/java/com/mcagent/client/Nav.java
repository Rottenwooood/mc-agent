package com.mcagent.client;

import net.minecraft.client.multiplayer.ClientLevel;
import net.minecraft.core.BlockPos;
import net.minecraft.tags.FluidTags;
import net.minecraft.world.level.block.state.BlockState;
import net.minecraft.world.level.material.FluidState;

import java.util.ArrayList;
import java.util.Comparator;
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.PriorityQueue;
import java.util.Set;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.function.BooleanSupplier;

/**
 * Bounded A* over the client's loaded chunks, producing a walking path on standable surfaces.
 * Movement is then executed through {@link ControlledInput} (player-legal input), never by
 * teleporting or writing velocity.
 *
 * <p>Pure walking only: never treats solid terrain as traversable and never digs. Conservative
 * by design: avoids fluids, steps up at most 1, falls at most 3, never cuts diagonal corners,
 * and gives up past a node/distance budget.
 */
public final class Nav {

    private Nav() {}

    /** True when a position is a place a player can stand (feet+head free, solid support). */
    public static boolean standable(ClientLevel level, BlockPos pos) {
        return standable(level, pos, false);
    }

    /** True when a position is standable under WalkProfile water rules (never allows swimming/lava). */
    public static boolean standable(ClientLevel level, BlockPos pos, boolean allowWater) {
        if (!level.hasChunk(pos.getX() >> 4, pos.getZ() >> 4)) {
            return false;
        }
        BlockPos belowPos = pos.below();
        BlockState below = level.getBlockState(belowPos);
        return passable(level, pos, allowWater)
                && passable(level, pos.above(), allowWater)
                && !below.getCollisionShape(level, belowPos).isEmpty();
    }

    /** Free of collision and of unsafe fluids (when allowWater=true, only water is passable, never lava). */
    public static boolean passable(ClientLevel level, BlockPos pos) {
        return passable(level, pos, false);
    }

    public static boolean passable(ClientLevel level, BlockPos pos, boolean allowWater) {
        BlockState st = level.getBlockState(pos);
        FluidState fs = st.getFluidState();
        if (!fs.isEmpty()) {
            if (!allowWater || !fs.is(FluidTags.WATER)) {
                return false;
            }
        }
        return st.getCollisionShape(level, pos).isEmpty();
    }

    /**
     * Find a walking path from {@code start} to within {@code range} (3D) of {@code goal}.
     *
     * @return ordered path of standable nodes, excluding {@code start}; empty if none found.
     */
    public static List<BlockPos> findPath(ClientLevel level, BlockPos start, BlockPos goal,
                                          double range, int maxNodes, double maxDist, long thinkTimeoutMs) {
        return findPath(level, start, goal, range, maxNodes, maxDist, thinkTimeoutMs, 3, false);
    }

    public static List<BlockPos> findPath(ClientLevel level, BlockPos start, BlockPos goal,
                                          double range, int maxNodes, double maxDist, long thinkTimeoutMs,
                                          int maxDrop, boolean allowWater) {
        return findPath(level, start, goal, range, maxNodes, maxDist, thinkTimeoutMs, maxDrop, allowWater, null, null);
    }

    public static List<BlockPos> findPath(ClientLevel level, BlockPos start, BlockPos goal,
                                          double range, int maxNodes, double maxDist, long thinkTimeoutMs,
                                          int maxDrop, boolean allowWater,
                                          BooleanSupplier cancelled, AtomicBoolean timedOut) {
        if (cancelled != null && cancelled.getAsBoolean()) {
            return List.of();
        }
        int dropLimit = Math.max(0, Math.min(4, maxDrop));
        BlockPos s = nearestStandable(level, start, 3, allowWater);
        if (s == null) {
            return List.of();
        }
        final double goalRange = Math.max(0, range);

        Map<Long, Node> best = new HashMap<>();
        Set<Long> closed = new HashSet<>();
        PriorityQueue<Node> open = new PriorityQueue<>(Comparator.comparingDouble(n -> n.f));

        Node root = new Node(s, 0.0, heuristic(s, goal, goalRange), null);
        best.put(s.asLong(), root);
        open.add(root);

        int expanded = 0;
        long deadline = System.nanoTime() + Math.max(1, thinkTimeoutMs) * 1_000_000L;
        Node found = null;
        while (!open.isEmpty() && expanded < maxNodes) {
            if (cancelled != null && cancelled.getAsBoolean()) {
                break;
            }
            if (System.nanoTime() >= deadline) {
                if (timedOut != null) timedOut.set(true);
                break;
            }
            Node cur = open.poll();
            long key = cur.pos.asLong();
            if (closed.contains(key)) {
                continue;
            }
            closed.add(key);
            expanded++;

            if (dist3(cur.pos, goal) <= goalRange) {
                found = cur;
                break;
            }
            if (horizontalDist(cur.pos, s) > maxDist) {
                continue;
            }

            for (int dx = -1; dx <= 1; dx++) {
                for (int dz = -1; dz <= 1; dz++) {
                    if (dx == 0 && dz == 0) {
                        continue;
                    }
                    boolean diagonal = dx != 0 && dz != 0;
                    if (diagonal && (!clearColumn(level, cur.pos.offset(dx, 0, 0), allowWater)
                            || !clearColumn(level, cur.pos.offset(0, 0, dz), allowWater))) {
                        continue; // never cut a corner through a wall
                    }
                    for (int dy = -dropLimit; dy <= 1; dy++) {
                        BlockPos next = cur.pos.offset(dx, dy, dz);
                        if (!standable(level, next, allowWater) || !level.hasChunk(next.getX() >> 4, next.getZ() >> 4)) {
                            continue;
                        }
                        if (dy == 1 && (!clearColumn(level, cur.pos, allowWater) || !passable(level, cur.pos.above(2), allowWater))) {
                            continue;
                        }
                        if (dy < 0) {
                            boolean shaftClear = true;
                            for (int y = cur.pos.getY() + 1; y >= next.getY() + 2; y--) {
                                if (!passable(level, new BlockPos(next.getX(), y, next.getZ()), allowWater)) {
                                    shaftClear = false;
                                    break;
                                }
                            }
                            if (!shaftClear) {
                                continue;
                            }
                        }
                        long nk = next.asLong();
                        if (closed.contains(nk)) {
                            continue;
                        }
                        double waterCost = !level.getBlockState(next).getFluidState().isEmpty() ? 1.5 : 0.0;
                        double step = (diagonal ? 1.414 : 1.0)
                                + (dy > 0 ? 1.5 : (dy < 0 ? 0.5 * -dy : 0.0)) + waterCost;
                        double g = cur.g + step;
                        Node prev = best.get(nk);
                        if (prev != null && prev.g <= g) {
                            continue;
                        }
                        Node node = new Node(next, g, heuristic(next, goal, goalRange), cur);
                        best.put(nk, node);
                        open.add(node);
                    }
                }
            }
        }

        if (found == null) {
            return List.of();
        }
        List<BlockPos> path = new ArrayList<>();
        for (Node n = found; n.parent != null; n = n.parent) {
            path.add(0, n.pos);
        }
        // A cell can satisfy the search radius before the player's feet satisfy it.
        if (path.isEmpty()) {
            path.add(s);
        }
        return path;
    }

    private static boolean clearColumn(ClientLevel level, BlockPos feet, boolean allowWater) {
        return passable(level, feet, allowWater) && passable(level, feet.above(), allowWater);
    }

    private static double heuristic(BlockPos a, BlockPos goal, double range) {
        double dx = a.getX() - goal.getX();
        double dz = a.getZ() - goal.getZ();
        double dy = a.getY() - goal.getY();
        double horiz = Math.max(0.0, Math.hypot(dx, dz) - range);
        return horiz + Math.abs(dy) * 0.5;
    }

    private static double horizontalDist(BlockPos a, BlockPos b) {
        double dx = a.getX() - b.getX();
        double dz = a.getZ() - b.getZ();
        return Math.hypot(dx, dz);
    }

    /** Euclidean distance between block positions (matches Mineflayer GoalNear semantics). */
    public static double dist3(BlockPos a, BlockPos b) {
        double dx = a.getX() - b.getX();
        double dy = a.getY() - b.getY();
        double dz = a.getZ() - b.getZ();
        return Math.sqrt(dx * dx + dy * dy + dz * dz);
    }

    /** Closest standable node to {@code origin} within {@code radius} (inclusive of origin). */
    public static BlockPos nearestStandable(ClientLevel level, BlockPos origin, int radius) {
        return nearestStandable(level, origin, radius, false);
    }

    public static BlockPos nearestStandable(ClientLevel level, BlockPos origin, int radius, boolean allowWater) {
        if (standable(level, origin, allowWater)) {
            return origin;
        }
        for (int r = 1; r <= radius; r++) {
            for (int dy = -r; dy <= r; dy++) {
                for (int dx = -r; dx <= r; dx++) {
                    for (int dz = -r; dz <= r; dz++) {
                        if (Math.max(Math.abs(dx), Math.max(Math.abs(dy), Math.abs(dz))) != r) {
                            continue;
                        }
                        BlockPos p = origin.offset(dx, dy, dz);
                        if (standable(level, p, allowWater)) {
                            return p;
                        }
                    }
                }
            }
        }
        return null;
    }

    private static final class Node {
        final BlockPos pos;
        final double g;
        final double f;
        final Node parent;

        Node(BlockPos pos, double g, double h, Node parent) {
            this.pos = pos;
            this.g = g;
            this.f = g + HEURISTIC_WEIGHT * h;
            this.parent = parent;
        }
    }

    /** Weighted A*: inflate the heuristic so the search is guided (greedy) and stays tractable
     * inside uniform solid rock, where every cell is traversable and a 1x heuristic explodes. */
    private static final double HEURISTIC_WEIGHT = 2.5;
}
