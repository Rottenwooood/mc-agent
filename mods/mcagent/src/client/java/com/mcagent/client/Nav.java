package com.mcagent.client;

import net.minecraft.client.multiplayer.ClientLevel;
import net.minecraft.core.BlockPos;
import net.minecraft.core.Direction;
import net.minecraft.tags.BlockTags;
import net.minecraft.tags.FluidTags;
import net.minecraft.world.level.block.BaseFireBlock;
import net.minecraft.world.level.block.Block;
import net.minecraft.world.level.block.BubbleColumnBlock;
import net.minecraft.world.level.block.CactusBlock;
import net.minecraft.world.level.block.CampfireBlock;
import net.minecraft.world.level.block.DoorBlock;
import net.minecraft.world.level.block.FenceGateBlock;
import net.minecraft.world.level.block.LadderBlock;
import net.minecraft.world.level.block.MagmaBlock;
import net.minecraft.world.level.block.PowderSnowBlock;
import net.minecraft.world.level.block.ScaffoldingBlock;
import net.minecraft.world.level.block.SweetBerryBushBlock;
import net.minecraft.world.level.block.WebBlock;
import net.minecraft.world.level.block.WitherRoseBlock;
import net.minecraft.world.level.block.state.BlockState;
import net.minecraft.world.level.material.FluidState;
import net.minecraft.world.phys.shapes.VoxelShape;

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
 * Bounded A* over the client's loaded chunks, producing a walking/climbing/swimming path.
 * Movement is then executed through {@link ControlledInput} (player-legal input), never by
 * teleporting or writing velocity.
 *
 * <p>Pure navigation only: never treats solid terrain as traversable and never digs. Uses
 * engine tags and block classes (zero vanilla block-ID hardcoding) for climbables, doors/gates,
 * enterable hazards, 3D swimming, and 1-block crawling clearance.
 */
public final class Nav {

    private Nav() {}

    public static boolean isClimbable(ClientLevel level, BlockPos pos) {
        return isClimbable(level.getBlockState(pos));
    }

    public static boolean isClimbable(BlockState st) {
        return st.is(BlockTags.CLIMBABLE);
    }

    public static boolean isScaffolding(ClientLevel level, BlockPos pos) {
        return level.getBlockState(pos).getBlock() instanceof ScaffoldingBlock;
    }

    public static boolean isWater(ClientLevel level, BlockPos pos) {
        BlockState st = level.getBlockState(pos);
        return st.getFluidState().is(FluidTags.WATER) || st.getBlock() instanceof BubbleColumnBlock;
    }

    public static boolean isHandOpenableDoor(BlockState st) {
        Block b = st.getBlock();
        return (b instanceof DoorBlock door && door.type().canOpenByHand())
                || b instanceof FenceGateBlock;
    }

    public static boolean isClosedDoor(BlockState st) {
        Block b = st.getBlock();
        if (b instanceof DoorBlock door && door.type().canOpenByHand()) {
            return !st.getValue(DoorBlock.OPEN);
        }
        if (b instanceof FenceGateBlock) {
            return !st.getValue(FenceGateBlock.OPEN);
        }
        return false;
    }

    /** Enterable blocks that trap, severely slow, or damage the player. */
    public static boolean isHazardousInterior(ClientLevel level, BlockPos pos, BlockState st) {
        Block b = st.getBlock();
        if (b instanceof WebBlock
                || b instanceof SweetBerryBushBlock
                || b instanceof PowderSnowBlock
                || b instanceof WitherRoseBlock
                || b instanceof BaseFireBlock
                || b instanceof CactusBlock
                || b instanceof CampfireBlock) {
            return true;
        }
        return st.getCollisionShape(level, pos).isEmpty() && b.getSpeedFactor() < 0.8F;
    }

    /** Floor blocks that damage or sink a standing player. */
    public static boolean isHazardousFloor(BlockState st) {
        Block b = st.getBlock();
        return b instanceof MagmaBlock
                || b instanceof CampfireBlock
                || b instanceof CactusBlock
                || b instanceof BaseFireBlock
                || b instanceof SweetBerryBushBlock
                || b instanceof WitherRoseBlock
                || b instanceof PowderSnowBlock;
    }

    /** True when the player's current cell is inside or standing on an enterable hazard/trap. */
    public static boolean isTrapped(ClientLevel level, BlockPos pos) {
        return isHazardousInterior(level, pos, level.getBlockState(pos))
                || isHazardousInterior(level, pos.above(), level.getBlockState(pos.above()))
                || isHazardousFloor(level.getBlockState(pos.below()));
    }

    /** True when a position is standable under WalkProfile water rules (non-swim, standing height). */
    public static boolean standable(ClientLevel level, BlockPos pos, boolean allowWater) {
        return standable(level, pos, allowWater, false, false, false);
    }

    /** Full standability check supporting climbables, 3D swimming, 1-block crawling, doors, and hazard escape. */
    public static boolean standable(ClientLevel level, BlockPos pos, boolean allowWater,
                                    boolean allowSwim, boolean lowClearance, boolean allowHazardEscape) {
        if (!level.hasChunk(pos.getX() >> 4, pos.getZ() >> 4)) {
            return false;
        }
        if (!passable(level, pos, allowWater, true, allowHazardEscape)) {
            return false;
        }
        boolean waterSwimCell = allowWater && allowSwim && isWater(level, pos);
        boolean needsHead = !lowClearance && !waterSwimCell;
        if (needsHead && !passable(level, pos.above(), allowWater, true, allowHazardEscape)) {
            return false;
        }
        if (waterSwimCell) {
            return true;
        }
        if (isClimbable(level, pos)) {
            return true;
        }
        BlockPos belowPos = pos.below();
        BlockState below = level.getBlockState(belowPos);
        if (below.getFluidState().is(FluidTags.LAVA)) {
            return false;
        }
        if (below.getBlock() instanceof ScaffoldingBlock) {
            return true;
        }
        if (below.getBlock() instanceof LadderBlock) {
            return false;
        }
        if (!allowHazardEscape && isHazardousFloor(below)) {
            return false;
        }
        VoxelShape floorShape = below.getCollisionShape(level, belowPos);
        if (floorShape.isEmpty() || floorShape.max(Direction.Axis.Y) > 1.05) {
            return false;
        }
        double widthX = floorShape.max(Direction.Axis.X) - floorShape.min(Direction.Axis.X);
        double widthZ = floorShape.max(Direction.Axis.Z) - floorShape.min(Direction.Axis.Z);
        return widthX >= 0.45 && widthZ >= 0.45;
    }

    /** Exact Y height of the standing surface at {@code feet} (accounts for partial-height blocks). */
    private static double floorSurfaceY(ClientLevel level, BlockPos feet) {
        BlockPos belowPos = feet.below();
        VoxelShape floor = level.getBlockState(belowPos).getCollisionShape(level, belowPos);
        if (floor.isEmpty()) {
            return feet.getY();
        }
        return belowPos.getY() + floor.max(Direction.Axis.Y);
    }

    /** Free of collision and of unsafe fluids (when allowWater=true, only water is passable, never lava). */
    public static boolean passable(ClientLevel level, BlockPos pos, boolean allowWater) {
        return passable(level, pos, allowWater, true, false);
    }

    public static boolean passable(ClientLevel level, BlockPos pos, boolean allowWater,
                                   boolean allowDoors, boolean allowHazardEscape) {
        BlockState st = level.getBlockState(pos);
        FluidState fs = st.getFluidState();
        if (!fs.isEmpty()) {
            if (!allowWater || !fs.is(FluidTags.WATER)) {
                return false;
            }
        }
        if (st.getBlock() instanceof BubbleColumnBlock) {
            return allowWater;
        }
        if (isClimbable(st)) {
            return true;
        }
        if (allowDoors && isHandOpenableDoor(st)) {
            return true;
        }
        if (isHazardousInterior(level, pos, st)) {
            return allowHazardEscape;
        }
        return st.getCollisionShape(level, pos).isEmpty();
    }

    /** Backwards-compatible overload (non-swim, standing clearance). */
    public static List<BlockPos> findPath(ClientLevel level, BlockPos start, BlockPos goal,
                                          double range, int maxNodes, double maxDist, long thinkTimeoutMs,
                                          int maxDrop, boolean allowWater,
                                          BooleanSupplier cancelled, AtomicBoolean timedOut) {
        return findPath(level, start, goal, range, maxNodes, maxDist, thinkTimeoutMs,
                maxDrop, allowWater, false, false, cancelled, timedOut);
    }

    /**
     * Find a path from {@code start} to within {@code range} (3D) of {@code goal}.
     *
     * @return ordered path of navigable nodes, excluding {@code start}; empty if none found.
     */
    public static List<BlockPos> findPath(ClientLevel level, BlockPos start, BlockPos goal,
                                          double range, int maxNodes, double maxDist, long thinkTimeoutMs,
                                          int maxDrop, boolean allowWater, boolean allowSwim, boolean lowClearance,
                                          BooleanSupplier cancelled, AtomicBoolean timedOut) {
        if (cancelled != null && cancelled.getAsBoolean()) {
            return List.of();
        }
        int dropLimit = Math.max(0, Math.min(4, maxDrop));
        boolean canSwim = allowWater && allowSwim;
        BlockPos s = isTrapped(level, start)
                ? start
                : nearestStandable(level, start, 3, allowWater, canSwim, lowClearance);
        if (s == null) {
            return List.of();
        }
        final double goalRange = Math.max(0, range);
        // When the goal block itself is standable and range is tight (<= 1.5), avoid stopping on
        // the exact integer boundary (e.g. dist3 == 1.0 == range), which would otherwise put the
        // player's continuous position on a knife-edge with WalkTask.arrived() and cause oscillation.
        final boolean goalStandable = standable(level, goal, allowWater, canSwim, lowClearance, false);
        final double stopRange = (goalRange > 0.0 && goalRange <= 1.5 && goalStandable)
                ? Math.max(0.0, goalRange - 0.15)
                : goalRange;

        Map<Long, Node> best = new HashMap<>();
        Set<Long> closed = new HashSet<>();
        PriorityQueue<Node> open = new PriorityQueue<>(Comparator.comparingDouble(n -> n.f));

        Node root = new Node(s, 0.0, heuristic(s, goal, stopRange), null);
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

            if (dist3(cur.pos, goal) <= stopRange) {
                found = cur;
                break;
            }
            if (horizontalDist(cur.pos, s) > maxDist) {
                continue;
            }

            BlockState curState = level.getBlockState(cur.pos);
            boolean curInHazard = isTrapped(level, cur.pos);
            boolean allowHazardNext = curInHazard;
            boolean curClimbable = isClimbable(curState);
            boolean curInWater = canSwim && isWater(level, cur.pos);

            // Pure vertical transitions: climbing up/down or 3D swimming up/down.
            if (curClimbable || curInWater) {
                BlockPos up = cur.pos.above();
                if (standable(level, up, allowWater, canSwim, lowClearance, allowHazardNext)
                        && (curInWater || lowClearance || passable(level, up.above(), allowWater, true, allowHazardNext))) {
                    double step = curInWater ? 1.6 : 1.4;
                    if (allowHazardNext && isTrapped(level, up)) step += 20.0;
                    relax(up, cur.g + step, cur, goal, stopRange, best, closed, open);
                }
            }
            boolean canDescendVertically = curClimbable
                    || isClimbable(level, cur.pos.below())
                    || (canSwim && (curInWater || isWater(level, cur.pos.below())));
            if (canDescendVertically) {
                BlockPos down = cur.pos.below();
                if (standable(level, down, allowWater, canSwim, lowClearance, allowHazardNext)) {
                    double step = (canSwim && isWater(level, down)) ? 1.6 : 1.3;
                    if (allowHazardNext && isTrapped(level, down)) step += 20.0;
                    relax(down, cur.g + step, cur, goal, stopRange, best, closed, open);
                }
            }

            int maxDropHere = curInWater ? Math.max(1, dropLimit) : dropLimit;
            for (int dx = -1; dx <= 1; dx++) {
                for (int dz = -1; dz <= 1; dz++) {
                    if (dx == 0 && dz == 0) {
                        continue;
                    }
                    boolean diagonal = dx != 0 && dz != 0;
                    if (diagonal && (!clearCorner(level, cur.pos.offset(dx, 0, 0), allowWater, canSwim, lowClearance)
                            || !clearCorner(level, cur.pos.offset(0, 0, dz), allowWater, canSwim, lowClearance))) {
                        continue; // never cut a corner through a wall, closed door, or hazard
                    }
                    for (int dy = -maxDropHere; dy <= 1; dy++) {
                        BlockPos next = cur.pos.offset(dx, dy, dz);
                        if (!standable(level, next, allowWater, canSwim, lowClearance, allowHazardNext)) {
                            continue;
                        }
                        if (diagonal && dy != 0
                                && (!clearCorner(level, new BlockPos(cur.pos.getX() + dx, next.getY(), cur.pos.getZ()), allowWater, canSwim, lowClearance)
                                || !clearCorner(level, new BlockPos(cur.pos.getX(), next.getY(), cur.pos.getZ() + dz), allowWater, canSwim, lowClearance))) {
                            continue;
                        }
                        boolean nextInWater = canSwim && isWater(level, next);
                        if (dy == 1) {
                            if (!curClimbable && !curInWater
                                    && floorSurfaceY(level, next) - floorSurfaceY(level, cur.pos) > 1.25) {
                                continue;
                            }
                            if (!clearColumn(level, cur.pos, allowWater, canSwim, lowClearance, allowHazardNext)) {
                                continue;
                            }
                            boolean needUpperHead = !lowClearance && !(curInWater && nextInWater);
                            if (needUpperHead && !passable(level, cur.pos.above(2), allowWater, true, allowHazardNext)) {
                                continue;
                            }
                            if (curInWater && nextInWater && !passable(level, cur.pos.above(), allowWater, true, allowHazardNext)) {
                                continue;
                            }
                        }
                        if (dy < 0) {
                            boolean shaftClear = true;
                            int topY = (lowClearance || (curInWater && nextInWater)) ? cur.pos.getY() : cur.pos.getY() + 1;
                            int botY = (lowClearance || nextInWater) ? next.getY() + 1 : next.getY() + 2;
                            for (int y = topY; y >= botY; y--) {
                                if (!passable(level, new BlockPos(next.getX(), y, next.getZ()), allowWater, true, allowHazardNext)) {
                                    shaftClear = false;
                                    break;
                                }
                            }
                            if (!shaftClear) {
                                continue;
                            }
                        }
                        BlockState nextState = level.getBlockState(next);
                        double waterCost = !nextState.getFluidState().isEmpty() ? 1.5 : 0.0;
                        if (nextInWater && !passable(level, next.above(), allowWater, true, allowHazardNext)) {
                            waterCost += 0.5;
                        }
                        double doorCost = (isClosedDoor(nextState) || isClosedDoor(level.getBlockState(next.above()))) ? 2.0 : 0.0;
                        double climbCost = isClimbable(nextState) ? 0.4 : 0.0;
                        double hazardCost = (allowHazardNext && isTrapped(level, next)) ? 20.0 : 0.0;
                        double step = (diagonal ? 1.414 : 1.0)
                                + (dy > 0 ? 1.5 : (dy < 0 ? 0.5 * -dy : 0.0))
                                + waterCost + doorCost + climbCost + hazardCost;
                        relax(next, cur.g + step, cur, goal, stopRange, best, closed, open);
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

    private static void relax(BlockPos next, double g, Node cur, BlockPos goal, double goalRange,
                              Map<Long, Node> best, Set<Long> closed, PriorityQueue<Node> open) {
        long nk = next.asLong();
        if (closed.contains(nk)) {
            return;
        }
        Node prev = best.get(nk);
        if (prev != null && prev.g <= g) {
            return;
        }
        Node node = new Node(next, g, heuristic(next, goal, goalRange), cur);
        best.put(nk, node);
        open.add(node);
    }

    private static boolean clearColumn(ClientLevel level, BlockPos feet, boolean allowWater,
                                       boolean canSwim, boolean lowClearance, boolean allowHazardEscape) {
        if (!passable(level, feet, allowWater, true, allowHazardEscape)) {
            return false;
        }
        if (lowClearance || (canSwim && isWater(level, feet))) {
            return true;
        }
        return passable(level, feet.above(), allowWater, true, allowHazardEscape);
    }

    /** Stricter corner clearance for diagonals: never cut through closed doors or hazards. */
    private static boolean clearCorner(ClientLevel level, BlockPos feet, boolean allowWater,
                                       boolean canSwim, boolean lowClearance) {
        if (!passable(level, feet, allowWater, false, false)) {
            return false;
        }
        if (lowClearance || (canSwim && isWater(level, feet))) {
            return true;
        }
        return passable(level, feet.above(), allowWater, false, false);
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
    public static BlockPos nearestStandable(ClientLevel level, BlockPos origin, int radius, boolean allowWater) {
        return nearestStandable(level, origin, radius, allowWater, false, false);
    }

    public static BlockPos nearestStandable(ClientLevel level, BlockPos origin, int radius,
                                            boolean allowWater, boolean allowSwim, boolean lowClearance) {
        if (standable(level, origin, allowWater, allowSwim, lowClearance, false)) {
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
                        if (standable(level, p, allowWater, allowSwim, lowClearance, false)) {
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

    /** Weighted A*: bias heuristic toward goal to keep open-world walking searches bounded. */
    private static final double HEURISTIC_WEIGHT = 2.5;
}
