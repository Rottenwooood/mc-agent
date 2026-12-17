package com.mcagent.observer;

import net.minecraft.server.level.ServerLevel;
import net.minecraft.server.level.ServerPlayer;
import net.minecraft.world.entity.Entity;
import net.minecraft.world.entity.item.ItemEntity;
import net.minecraft.world.level.ClipContext;
import net.minecraft.world.phys.AABB;
import net.minecraft.world.phys.HitResult;
import net.minecraft.world.phys.Vec3;

import java.util.HashMap;
import java.util.Iterator;
import java.util.Map;
import java.util.UUID;

/**
 * 360-degree omnidirectional entity line-of-sight check (no x-ray through opaque blocks).
 *
 * <p>Uses {@link ClipContext.Block#VISUAL} from the viewer's eye to sample points on the
 * entity's bounding box, caches per-entity results across unchanged poses/blocks, and applies
 * occlusion debounce (2 ticks for mobs/entities, 10 ticks for small bobbing {@link ItemEntity}
 * drops) so wall corners or bounce edges do not cause spawned/removed flicker.
 */
public final class EntityVisibility {

    private static final double POSE_EPS_SQ = 0.05 * 0.05;
    private static final int INVISIBLE_DEBOUNCE_TICKS = 2;
    private static final int ITEM_INVISIBLE_DEBOUNCE_TICKS = 10;

    private static final class Entry {
        boolean rawVisible;
        boolean publishedVisible;
        int invisibleStreak;
        String dim;
        long blockSeq;
        double px, py, pz;
        double ex, ey, ez;
    }

    private static final Map<UUID, Map<Integer, Entry>> CACHE = new HashMap<>();

    private EntityVisibility() {}

    /** Tick-driven check used by EntityDiffTracker (advances debounce streak). */
    public static boolean isVisibleTick(ServerPlayer viewer, Entity entity, long blockSeq) {
        return check(viewer, entity, blockSeq, true);
    }

    /** Read-only snapshot check (reuses cached debounced visibility or computes raw LOS). */
    public static boolean isVisibleSnapshot(ServerPlayer viewer, Entity entity, long blockSeq) {
        return check(viewer, entity, blockSeq, false);
    }

    public static void forget(UUID playerId) {
        CACHE.remove(playerId);
    }

    public static void pruneMissing(ServerPlayer viewer, Iterable<Entity> aliveEntities) {
        Map<Integer, Entry> perPlayer = CACHE.get(viewer.getUUID());
        if (perPlayer == null || perPlayer.isEmpty()) return;
        java.util.Set<Integer> keep = new java.util.HashSet<>();
        for (Entity e : aliveEntities) keep.add(e.getId());
        for (Iterator<Integer> it = perPlayer.keySet().iterator(); it.hasNext(); ) {
            if (!keep.contains(it.next())) it.remove();
        }
    }

    public static void clearAll() {
        CACHE.clear();
    }

    private static boolean check(ServerPlayer viewer, Entity entity, long blockSeq, boolean advanceDebounce) {
        String dim = viewer.serverLevel().dimension().location().toString();
        Map<Integer, Entry> perPlayer = CACHE.computeIfAbsent(viewer.getUUID(), k -> new HashMap<>());
        Entry entry = perPlayer.get(entity.getId());
        double px = viewer.getX(), py = viewer.getY(), pz = viewer.getZ();
        double ex = entity.getX(), ey = entity.getY(), ez = entity.getZ();

        boolean stale = entry == null
                || !dim.equals(entry.dim)
                || entry.blockSeq != blockSeq
                || distSq(px, py, pz, entry.px, entry.py, entry.pz) > POSE_EPS_SQ
                || distSq(ex, ey, ez, entry.ex, entry.ey, entry.ez) > POSE_EPS_SQ;

        boolean rawVisible = stale ? hasLineOfSight(viewer, entity) : entry.rawVisible;
        int debounceTicks = entity instanceof ItemEntity ? ITEM_INVISIBLE_DEBOUNCE_TICKS : INVISIBLE_DEBOUNCE_TICKS;

        if (entry == null) {
            entry = new Entry();
            entry.rawVisible = rawVisible;
            entry.publishedVisible = rawVisible;
            entry.invisibleStreak = rawVisible ? 0 : debounceTicks;
            perPlayer.put(entity.getId(), entry);
        } else if (advanceDebounce) {
            entry.rawVisible = rawVisible;
            if (rawVisible) {
                entry.invisibleStreak = 0;
                entry.publishedVisible = true;
            } else {
                entry.invisibleStreak = Math.min(100, entry.invisibleStreak + 1);
                if (entry.invisibleStreak >= debounceTicks) {
                    entry.publishedVisible = false;
                }
            }
        } else if (stale) {
            entry.rawVisible = rawVisible;
            if (rawVisible) {
                entry.invisibleStreak = 0;
                entry.publishedVisible = true;
            }
        }

        if (stale) {
            entry.dim = dim;
            entry.blockSeq = blockSeq;
            entry.px = px;
            entry.py = py;
            entry.pz = pz;
            entry.ex = ex;
            entry.ey = ey;
            entry.ez = ez;
        }
        return entry.publishedVisible;
    }

    private static boolean hasLineOfSight(ServerPlayer viewer, Entity entity) {
        ServerLevel level = viewer.serverLevel();
        Vec3 eye = viewer.getEyePosition();
        AABB bb = entity.getBoundingBox();
        double cx = (bb.minX + bb.maxX) * 0.5;
        double cz = (bb.minZ + bb.maxZ) * 0.5;
        double height = bb.maxY - bb.minY;
        double margin = Math.min(0.1, height * 0.25);
        double midY = (bb.minY + bb.maxY) * 0.5;
        double[] sampleY = new double[] {
                bb.minY + margin,
                midY,
                bb.maxY - margin
        };
        for (double sy : sampleY) {
            if (canSeePoint(level, viewer, eye, new Vec3(cx, sy, cz))) {
                return true;
            }
        }
        if (entity instanceof net.minecraft.world.entity.boss.enderdragon.EnderDragon dragon) {
            for (var part : dragon.getSubEntities()) {
                if (canSeePoint(level, viewer, eye, part.getBoundingBox().getCenter())) return true;
            }
        }
        if (entity instanceof ItemEntity) {
            // ItemEntities render bobbing ~0.15m above their 0.25^3 collision box; also probe
            // slight horizontal offsets so drops sitting against a ledge lip stay fairly visible.
            double bobY = bb.maxY + 0.15;
            if (canSeePoint(level, viewer, eye, new Vec3(cx, bobY, cz))) return true;
            double off = 0.12;
            if (canSeePoint(level, viewer, eye, new Vec3(cx + off, midY, cz))) return true;
            if (canSeePoint(level, viewer, eye, new Vec3(cx - off, midY, cz))) return true;
            if (canSeePoint(level, viewer, eye, new Vec3(cx, midY, cz + off))) return true;
            if (canSeePoint(level, viewer, eye, new Vec3(cx, midY, cz - off))) return true;
        }
        return false;
    }

    private static boolean canSeePoint(ServerLevel level, ServerPlayer viewer, Vec3 eye, Vec3 target) {
        HitResult hit = level.clip(new ClipContext(eye, target, ClipContext.Block.VISUAL, ClipContext.Fluid.NONE, viewer));
        if (hit.getType() == HitResult.Type.MISS) {
            return true;
        }
        return hit.getLocation().distanceToSqr(eye) >= target.distanceToSqr(eye) - 1e-4;
    }

    private static double distSq(double x1, double y1, double z1, double x2, double y2, double z2) {
        double dx = x1 - x2;
        double dy = y1 - y2;
        double dz = z1 - z2;
        return dx * dx + dy * dy + dz * dz;
    }
}
