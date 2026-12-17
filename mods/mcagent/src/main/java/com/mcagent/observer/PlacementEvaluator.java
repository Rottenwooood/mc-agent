package com.mcagent.observer;

import com.google.gson.JsonArray;
import com.google.gson.JsonObject;
import com.mcagent.observer.mixin.BlockItemPlacementAccessor;
import net.minecraft.core.BlockPos;
import net.minecraft.core.Direction;
import net.minecraft.core.registries.BuiltInRegistries;
import net.minecraft.resources.ResourceLocation;
import net.minecraft.server.level.ServerLevel;
import net.minecraft.server.level.ServerPlayer;
import net.minecraft.world.InteractionHand;
import net.minecraft.world.entity.Pose;
import net.minecraft.world.item.BedItem;
import net.minecraft.world.item.BlockItem;
import net.minecraft.world.item.DoubleHighBlockItem;
import net.minecraft.world.item.ItemStack;
import net.minecraft.world.item.context.BlockPlaceContext;
import net.minecraft.world.level.ClipContext;
import net.minecraft.world.level.block.BedBlock;
import net.minecraft.world.level.block.Block;
import net.minecraft.world.level.block.StairBlock;
import net.minecraft.world.level.block.state.BlockState;
import net.minecraft.world.level.block.state.properties.BlockStateProperties;
import net.minecraft.world.phys.AABB;
import net.minecraft.world.phys.BlockHitResult;
import net.minecraft.world.phys.HitResult;
import net.minecraft.world.phys.Vec3;

import java.util.ArrayList;
import java.util.Arrays;
import java.util.Comparator;
import java.util.HashSet;
import java.util.List;
import java.util.Set;

/** Searches bounded, executable clicks. Block semantics come from the vanilla item, not this search. */
final class PlacementEvaluator {
    private static final double REACH_SQ = 4.5 * 4.5;
    private static final int MAX_STANCES = 12;
    private static final Direction[] FACES = {
            Direction.UP, Direction.NORTH, Direction.SOUTH, Direction.WEST, Direction.EAST, Direction.DOWN
    };
    private static final double[] UV = {0.5, 0.2, 0.8};

    private record Reference(BlockPos pos, Direction face) {}
    private record Stance(Vec3 feet, BlockPos walkCell) {}

    static JsonObject evaluate(ServerPlayer player, Surface surface, BlockPos target, JsonObject expected,
                               boolean clearTarget, boolean allowMove, boolean sneak) {
        JsonObject out = new JsonObject();
        JsonArray plans = new JsonArray();
        out.add("plans", plans);
        String id = expected.has("id") && expected.get("id").isJsonPrimitive() ? expected.get("id").getAsString() : "";
        ResourceLocation key = ResourceLocation.tryParse(id);
        Block block = key == null ? null : BuiltInRegistries.BLOCK.getOptional(key).orElse(null);
        if (block == null || !(block.asItem() instanceof BlockItem item)) {
            out.addProperty("item", id);
            out.addProperty("issue", "no_placement");
            return out;
        }
        out.addProperty("item", BuiltInRegistries.ITEM.getKey(item).toString());
        ServerLevel level = player.serverLevel();
        if (!item.isEnabled(level.enabledFeatures()) || player.isSpectator()) {
            out.addProperty("issue", "no_placement");
            return out;
        }
        var refs = new ArrayList<Reference>();
        for (Direction face : FACES) {
            BlockPos ref = target.relative(face.getOpposite());
            if (level.isOutsideBuildHeight(ref) || !level.isLoaded(ref) || !surface.isExposed(ref)) continue;
            BlockState state = level.getBlockState(ref);
            if (!state.isAir()) refs.add(new Reference(ref, face));
        }
        if (refs.isEmpty()) {
            out.addProperty("issue", "no_reference");
            return out;
        }
        Set<BlockPos> strictCells = new HashSet<>();
        strictCells.add(target);
        strictCells.add(target.below());
        for (Reference ref : refs) strictCells.add(ref.pos());
        if (item instanceof DoubleHighBlockItem || block.defaultBlockState().hasProperty(BlockStateProperties.DOUBLE_BLOCK_HALF)) {
            strictCells.add(target.above());
        }
        if (item instanceof BedItem || block instanceof BedBlock) {
            for (Direction d : Direction.Plane.HORIZONTAL) strictCells.add(target.relative(d));
        }
        var scope = new PlacementReadScope(level, surface, clearTarget ? target : null, player, strictCells);
        // Use the real stack when present, without equipping it or changing its tag.
        ItemStack stack = new ItemStack(item);
        for (int i = 0; i < player.getInventory().getContainerSize(); i++) {
            ItemStack candidate = player.getInventory().getItem(i);
            if (candidate.is(item)) {
                stack = candidate.copy();
                break;
            }
        }
        JsonObject live = atStance(player, surface, scope, target, expected, sneak, item, stack, refs, new Stance(player.position(), null));
        if (live != null) {
            plans.add(live);
            return out;
        }
        if (allowMove) {
            for (Stance stance : stances(player, surface, target, item)) {
                JsonObject plan = atStance(player, surface, scope, target, expected, sneak, item, stack, refs, stance);
                if (plan != null) plans.add(plan);
                if (plans.size() >= MAX_STANCES) break;
            }
        }
        if (plans.isEmpty()) out.addProperty("issue", "no_placement");
        return out;
    }

    private static List<Stance> stances(ServerPlayer player, Surface surface, BlockPos target, BlockItem item) {
        ServerLevel level = player.serverLevel();
        int feetY = player.blockPosition().getY();
        boolean tallItem = item instanceof DoubleHighBlockItem
                || item.getBlock().defaultBlockState().hasProperty(BlockStateProperties.DOUBLE_BLOCK_HALF);
        List<Stance> candidates = new ArrayList<>();
        for (int dy : new int[] {0, -1, 1, -2, 2}) {
            for (int x = -3; x <= 3; x++) {
                for (int z = -3; z <= 3; z++) {
                    BlockPos pos = new BlockPos(target.getX() + x, feetY + dy, target.getZ() + z);
                    if (pos.getX() == target.getX() && pos.getZ() == target.getZ()) {
                        int maxBlockedY = tallItem ? target.getY() + 1 : target.getY();
                        if (pos.getY() <= maxBlockedY && pos.getY() + 1 >= target.getY()) continue;
                    }
                    if (!surface.isExposed(pos) || !surface.isExposed(pos.above()) || !surface.isExposed(pos.below())
                            || !level.isLoaded(pos) || !level.getWorldBorder().isWithinBounds(pos)) continue;
                    BlockState below = level.getBlockState(pos.below());
                    boolean sturdy = below.isFaceSturdy(level, pos.below(), Direction.UP);
                    boolean stair = !sturdy && below.getBlock() instanceof StairBlock;
                    if (!level.getBlockState(pos).isAir() || !level.getBlockState(pos.above()).isAir()
                            || (!sturdy && !stair)) continue;
                    if (!pos.equals(player.blockPosition())) candidates.add(new Stance(Vec3.atBottomCenterOf(pos), pos));
                }
            }
        }
        int targetY = target.getY();
        candidates.sort(Comparator
                .comparingInt((Stance stance) -> stanceElevationTier(stance.walkCell().getY(), feetY, targetY))
                .thenComparingInt((Stance stance) -> targetY >= feetY ? -stance.walkCell().getY() : 0)
                .thenComparingDouble(stance -> stance.feet().distanceToSqr(player.position())));
        return candidates;
    }

    /**
     * When placing at or above current feet, prefer stances that hold or step up (+1)
     * toward the build layer and penalize multi-block drops that strand the player below walls.
     */
    private static int stanceElevationTier(int stanceY, int feetY, int targetY) {
        if (targetY < feetY) return 0;
        if (targetY > feetY) {
            if (stanceY == feetY + 1) return 0;
            if (stanceY >= feetY) return 1;
            if (stanceY == feetY - 1) return 2;
            return 3;
        }
        // targetY == feetY: stay on work layer or step up onto newly placed blocks before dropping.
        if (stanceY >= feetY && stanceY <= feetY + 1) return 0;
        if (stanceY > feetY + 1) return 1;
        if (stanceY == feetY - 1) return 2;
        return 3;
    }

    private static JsonObject atStance(ServerPlayer player, Surface surface, PlacementReadScope scope, BlockPos target,
                                       JsonObject expected, boolean sneak, BlockItem item, ItemStack stack,
                                       List<Reference> refs, Stance stance) {
        Vec3 feet = stance.feet();
        AABB playerBox = new AABB(feet.x - 0.3, feet.y, feet.z - 0.3, feet.x + 0.3, feet.y + 1.8, feet.z + 0.3);
        if (playerBox.intersects(new AABB(target))) return null;
        if ((item instanceof DoubleHighBlockItem
                || item.getBlock().defaultBlockState().hasProperty(BlockStateProperties.DOUBLE_BLOCK_HALF))
                && playerBox.intersects(new AABB(target.above()))) return null;
        Pose pose = sneak ? Pose.CROUCHING : Pose.STANDING;
        double eyeHeight = stance.walkCell() == null && player.isShiftKeyDown() == sneak
                ? player.getEyeHeight()
                : player.getEyeHeight(pose);
        Vec3 eye = feet.add(0, eyeHeight, 0);
        for (Reference ref : refs) {
            for (double u : UV) {
                for (double v : UV) {
                    Vec3 point = hitPoint(ref, u, v);
                    Vec3 look = point.subtract(eye);
                    if (look.lengthSqr() > REACH_SQ || look.horizontalDistanceSqr() < 1e-6) continue;
                    try {
                        if (!scope.read(() -> validClick(player, surface, target, expected, sneak, item, stack, ref, eye, point, playerBox))) continue;
                    } catch (PlacementReadScope.Unobserved ignored) {
                        continue;
                    }
                    JsonObject plan = new JsonObject();
                    plan.add("ref_pos", posJson(ref.pos()));
                    plan.addProperty("face", ref.face().getName());
                    JsonArray uv = new JsonArray(2);
                    uv.add(u);
                    uv.add(v);
                    plan.add("hit_uv", uv);
                    plan.addProperty("look_dir", horizontal(look).getName());
                    plan.addProperty("sneak", sneak);
                    if (stance.walkCell() != null) plan.add("stand_at", posJson(stance.walkCell()));
                    return plan;
                }
            }
        }
        return null;
    }

    private static boolean validClick(ServerPlayer player, Surface surface, BlockPos target, JsonObject expected, boolean sneak,
                                      BlockItem item, ItemStack stack, Reference ref, Vec3 eye, Vec3 point, AABB playerBox) {
        ServerLevel level = player.serverLevel();
        Vec3 look = point.subtract(eye);
        if (look.dot(Vec3.atLowerCornerOf(ref.face().getNormal())) >= 0) return false;
        BlockHitResult first = level.clip(new ClipContext(eye, point.add(look.normalize().scale(0.51)),
                ClipContext.Block.OUTLINE, ClipContext.Fluid.NONE, player));
        // The body protocol uses the nominal unit face even for inset shapes (e.g. chests).
        if (first.getType() != HitResult.Type.BLOCK || !first.getBlockPos().equals(ref.pos())
                || first.getDirection() != ref.face()) return false;
        var context = new AimedContext(player, stack, new BlockHitResult(point, ref.face(), ref.pos(), false), look, sneak);
        if (!target.equals(context.getClickedPos()) || !context.canPlace()) return false;
        BlockPlaceContext updated = item.updatePlacementContext(context);
        if (updated == null || !target.equals(updated.getClickedPos())) return false;
        BlockItemPlacementAccessor accessor = (BlockItemPlacementAccessor) item;
        BlockState placed = accessor.mcagent$getPlacementState(updated);
        if (placed == null || !accessor.mcagent$canPlace(updated, placed)) return false;
        // Generic multi-block secondary footprint verification (doors, tall plants, beds, etc.)
        for (BlockPos extra : secondaryFootprint(item, target, placed)) {
            if (level.isOutsideBuildHeight(extra) || !level.isLoaded(extra) || !surface.isExposed(extra)) return false;
            if (!level.getBlockState(extra).canBeReplaced(updated)) return false;
            if (playerBox.intersects(new AABB(extra))) return false;
        }
        return HttpApi.matchesPlacementSpec(JsonViews.spec(placed, true), expected);
    }

    private static List<BlockPos> secondaryFootprint(BlockItem item, BlockPos target, BlockState placed) {
        List<BlockPos> extras = new ArrayList<>(1);
        if (item instanceof DoubleHighBlockItem || placed.hasProperty(BlockStateProperties.DOUBLE_BLOCK_HALF)) {
            extras.add(target.above());
        }
        if ((item instanceof BedItem || placed.getBlock() instanceof BedBlock) && placed.hasProperty(BedBlock.FACING)) {
            extras.add(target.relative(placed.getValue(BedBlock.FACING)));
        }
        return extras;
    }

    private static JsonArray posJson(BlockPos pos) {
        return JsonViews.vec(pos.getX(), pos.getY(), pos.getZ());
    }

    private static Vec3 hitPoint(Reference ref, double u, double v) {
        BlockPos p = ref.pos();
        Direction face = ref.face();
        return switch (face.getAxis()) {
            case X -> new Vec3(p.getX() + (face == Direction.EAST ? 1 : 0), p.getY() + v, p.getZ() + u);
            case Y -> new Vec3(p.getX() + u, p.getY() + (face == Direction.UP ? 1 : 0), p.getZ() + v);
            case Z -> new Vec3(p.getX() + u, p.getY() + v, p.getZ() + (face == Direction.SOUTH ? 1 : 0));
        };
    }

    private static float yaw(Vec3 look) {
        return (float) Math.toDegrees(Math.atan2(-look.x, look.z));
    }

    private static Direction horizontal(Vec3 look) {
        return Direction.fromYRot(yaw(look));
    }

    private static final class AimedContext extends BlockPlaceContext {
        private final Vec3 look;
        private final boolean sneak;

        AimedContext(ServerPlayer player, ItemStack stack, BlockHitResult hit, Vec3 look, boolean sneak) {
            super(player, InteractionHand.MAIN_HAND, stack, hit);
            this.look = look;
            this.sneak = sneak;
        }

        @Override public Direction getHorizontalDirection() { return horizontal(look); }
        @Override public boolean isSecondaryUseActive() { return sneak; }
        @Override public float getRotation() { return yaw(look); }
        @Override public Direction getNearestLookingDirection() { return Direction.getNearest(look.x, look.y, look.z); }
        @Override public Direction getNearestLookingVerticalDirection() { return look.y > 0 ? Direction.UP : Direction.DOWN; }

        @Override public Direction[] getNearestLookingDirections() {
            Direction[] directions = Direction.values();
            Direction preferred = replacingClickedOnBlock() ? null : getClickedFace().getOpposite();
            Arrays.sort(directions, Comparator.comparingDouble((Direction d) -> d == preferred
                    ? Double.NEGATIVE_INFINITY : -look.dot(Vec3.atLowerCornerOf(d.getNormal()))));
            return directions;
        }
    }
}
