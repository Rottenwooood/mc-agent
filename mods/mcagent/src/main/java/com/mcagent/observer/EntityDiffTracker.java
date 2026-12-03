package com.mcagent.observer;

import com.google.gson.JsonArray;
import com.google.gson.JsonObject;
import net.minecraft.server.level.ServerLevel;
import net.minecraft.server.level.ServerPlayer;
import net.minecraft.world.entity.Entity;
import net.minecraft.world.entity.LivingEntity;
import net.minecraft.world.entity.item.ItemEntity;

import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;

/**
 * Per-player entity differ. Emits spawned/updated/removed frames for entities within 48 blocks,
 * with an update threshold so a wandering mob does not produce 20 frames per second.
 */
public final class EntityDiffTracker {

    private static final double MOVE_EPSILON = 0.15;
    private static final double RADIUS = 48.0;

    private record Snap(int id, String type, double x, double y, double z,
                        double hp, boolean onGround, int itemCount, JsonObject metadata) {}

    private final Map<UUID, Map<Integer, Snap>> snapshots = new HashMap<>();

    public void tick(ServerPlayer player, StreamHub hub, long tick, EventLog log) {
        ServerLevel level = player.serverLevel();
        List<Entity> nearby = level.getEntities(player, player.getBoundingBox().inflate(RADIUS),
                e -> e != player && e.isAlive());
        Map<Integer, Snap> current = new HashMap<>(nearby.size());
        for (Entity e : nearby) {
            current.put(e.getId(), snapshot(e, player));
        }
        Map<Integer, Snap> previous = snapshots.put(player.getUUID(), current);
        if (previous == null) {
            previous = Map.of();
        }

        JsonArray spawned = new JsonArray();
        JsonArray updated = new JsonArray();
        for (Entity e : nearby) {
            Snap now = current.get(e.getId());
            Snap old = previous.get(e.getId());
            if (old == null) {
                spawned.add(JsonViews.entity(e, player));
            } else if (changed(old, now)) {
                updated.add(JsonViews.entity(e, player));
            }
        }
        JsonArray removed = new JsonArray();
        for (Integer id : previous.keySet()) {
            if (!current.containsKey(id)) {
                removed.add(id);
            }
        }
        if (spawned.size() == 0 && updated.size() == 0 && removed.size() == 0) {
            return;
        }
        JsonObject frame = new JsonObject();
        frame.addProperty("seq", log.nextSeq());
        frame.addProperty("tick", tick);
        frame.addProperty("dimension", level.dimension().location().toString());
        frame.add("spawned", spawned);
        frame.add("updated", updated);
        frame.add("removed", removed);
        hub.sendToPlayer(player.getName().getString(), "entity_delta", frame.toString());
    }

    public void forget(UUID player) {
        snapshots.remove(player);
    }

    private static Snap snapshot(Entity e, ServerPlayer viewer) {
        double hp = e instanceof LivingEntity living ? living.getHealth() : -1.0;
        // Two item stacks merging in place keeps position and health; only the count changes.
        int itemCount = e instanceof ItemEntity item ? item.getItem().getCount() : -1;
        JsonObject metadata = new JsonObject();
        JsonViews.entityMetadata(e, viewer, metadata);
        return new Snap(e.getId(), entityType(e), e.getX(), e.getY(), e.getZ(), hp, e.onGround(), itemCount, metadata);
    }

    private static boolean changed(Snap old, Snap now) {
        if (old == null) return true;
        if (!old.type.equals(now.type)) return true;
        if (old.hp != now.hp) return true;
        if (old.onGround != now.onGround) return true;
        if (old.itemCount != now.itemCount) return true;
        if (!old.metadata.equals(now.metadata)) return true;
        double dx = old.x - now.x;
        double dy = old.y - now.y;
        double dz = old.z - now.z;
        return dx * dx + dy * dy + dz * dz > MOVE_EPSILON * MOVE_EPSILON;
    }

    private static String entityType(Entity e) {
        var key = net.minecraft.core.registries.BuiltInRegistries.ENTITY_TYPE.getKey(e.getType());
        return key == null ? "unknown" : key.toString();
    }
}
