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
import net.minecraft.world.item.BlockItem;
import net.minecraft.world.item.ItemStack;
import net.minecraft.world.item.context.BlockPlaceContext;
import net.minecraft.world.level.ClipContext;
import net.minecraft.world.level.block.Block;
import net.minecraft.world.level.block.StairBlock;
import net.minecraft.world.level.block.state.BlockState;
import net.minecraft.world.phys.AABB;
import net.minecraft.world.phys.BlockHitResult;
import net.minecraft.world.phys.HitResult;
import net.minecraft.world.phys.Vec3;

import java.util.ArrayList;
import java.util.Arrays;
import java.util.Comparator;
import java.util.List;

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
        var scope = new PlacementReadScope(level, surface, clearTarget ? target : null, player);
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
        // Use the real stack when present, without equipping it or changing its tag.
        ItemStack stack = new ItemStack(item);
        for (int i = 0; i < player.getInventory().getContainerSize(); i++) {
            ItemStack candidate = player.getInventory().getItem(i);
            if (candidate.is(item)) {
                stack = candidate.copy();
                break;
            }
        }
        JsonObject live = atStance(player, scope, target, expected, sneak, item, stack, refs, new Stance(player.position(), null));
        if (live != null) {
            plans.add(live);
            return out;
        }
        if (allowMove) {
            for (Stance stance : stances(player, surface, target)) {
                JsonObject plan = atStance(player, scope, target, expected, sneak, item, stack, refs, stance);
                if (plan != null) plans.add(plan);
                if (plans.size() >= MAX_STANCES) break;
            }
        }
        if (plans.isEmpty()) out.addProperty("issue", "no_placement");
        return out;
    }

    private static List<Stance> stances(ServerPlayer player, Surface surface, BlockPos target) {
        ServerLevel level = player.serverLevel();
        int feetY = player.blockPosition().getY();
        List<Stance> candidates = new ArrayList<>();
        for (int dy : new int[] {0, -1, 1, -2, 2}) {
            for (int x = -3; x <= 3; x++) {
                for (int z = -3; z <= 3; z++) {
                    BlockPos pos = new BlockPos(target.getX() + x, feetY + dy, target.getZ() + z);
                    if (pos.getX() == target.getX() && pos.getZ() == target.getZ()
                            && pos.getY() <= target.getY() && pos.getY() + 1 >= target.getY()) continue;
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
        boolean keepElevation = target.getY() >= feetY;
        candidates.sort(Comparator
                .comparingInt((Stance stance) -> (keepElevation && stance.walkCell().getY() < feetY) ? 1 : 0)
                .thenComparingDouble(stance -> stance.feet().distanceToSqr(player.position())));
        return candidates;
    }

    private static JsonObject atStance(ServerPlayer player, PlacementReadScope scope, BlockPos target,
                                       JsonObject expected, boolean sneak, BlockItem item, ItemStack stack,
                                       List<Reference> refs, Stance stance) {
        Vec3 feet = stance.feet();
        if (new AABB(feet.x - 0.3, feet.y, feet.z - 0.3, feet.x + 0.3, feet.y + 1.8, feet.z + 0.3)
                .intersects(new AABB(target))) return null;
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
                        if (!scope.read(() -> validClick(player, target, expected, sneak, item, stack, ref, eye, point))) continue;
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

    private static boolean validClick(ServerPlayer player, BlockPos target, JsonObject expected, boolean sneak,
                                      BlockItem item, ItemStack stack, Reference ref, Vec3 eye, Vec3 point) {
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
        BlockState placed = ((BlockItemPlacementAccessor) item).mcagent$getPlacementState(updated);
        return placed != null && HttpApi.matchesPlacementSpec(JsonViews.spec(placed, true), expected);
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
