package com.mcagent.observer;

import com.google.gson.JsonObject;
import net.fabricmc.api.ModInitializer;
import net.fabricmc.fabric.api.event.lifecycle.v1.ServerLifecycleEvents;
import net.fabricmc.fabric.api.event.lifecycle.v1.ServerTickEvents;
import net.fabricmc.fabric.api.event.player.PlayerBlockBreakEvents;
import net.fabricmc.fabric.api.networking.v1.ServerPlayConnectionEvents;
import net.fabricmc.loader.api.FabricLoader;
import net.minecraft.core.BlockPos;
import net.minecraft.network.protocol.Packet;
import net.minecraft.network.protocol.game.ClientboundSoundPacket;
import net.minecraft.network.protocol.game.ClientboundSoundEntityPacket;
import net.minecraft.network.protocol.game.ClientboundSystemChatPacket;
import net.minecraft.network.chat.Component;
import net.minecraft.world.phys.Vec3;
import net.minecraft.server.MinecraftServer;
import net.minecraft.server.level.ServerLevel;
import net.minecraft.server.level.ServerPlayer;
import net.minecraft.world.level.block.state.BlockState;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

import java.util.List;
import java.util.HashMap;
import java.util.HashSet;
import java.util.Set;

/**
 * Server-side, read-only observation mod. Exposes authoritative world facts over a local
 * HTTP/SSE API for an external agent. It never mutates the world.
 */
public class ObserverMod implements ModInitializer {

    public static final String MOD_ID = "mcagent";
    public static final Logger LOGGER = LoggerFactory.getLogger(MOD_ID);
    public static final String MOD_VERSION = FabricLoader.getInstance()
            .getModContainer(MOD_ID)
            .map(c -> c.getMetadata().getVersion().getFriendlyString())
            .orElse("unknown");

    public static volatile MinecraftServer server = null;
    public static volatile long tick = 0L;
    public static final EventLog events = new EventLog(4096);

    private static volatile StreamHub hub = null;
    private static volatile PlayerDiffTracker tracker = new PlayerDiffTracker();
    private static volatile EntityDiffTracker entityTracker = new EntityDiffTracker();

    @Override
    public void onInitialize() {
        ServerLifecycleEvents.SERVER_STARTED.register(s -> {
            server = s;
            tick = 0L;
            events.bumpEpoch();
            tracker = new PlayerDiffTracker();
            entityTracker = new EntityDiffTracker();
            hub = new StreamHub(events::epoch, events::latestSeq);
            HttpApi.start(s, hub);
            LOGGER.info("[{}] server started; observer HTTP+SSE at {}", MOD_ID, HttpApi.address());
        });
        ServerLifecycleEvents.SERVER_STOPPING.register(s -> {
            StreamHub h = hub;
            hub = null;
            if (h != null) {
                h.close();
            }
            HttpApi.stop();
            Surface.clearCache();
            EntityVisibility.clearAll();
            server = null;
        });
        ServerPlayConnectionEvents.DISCONNECT.register((handler, s) -> {
            String name = handler.player.getName().getString();
            PlayerDiffTracker t = tracker;
            if (t != null) {
                t.forget(handler.player.getUUID());
            }
            EntityDiffTracker et = entityTracker;
            if (et != null) {
                et.forget(handler.player.getUUID());
            }
            Surface.forget(handler.player.getUUID());
            EntityVisibility.forget(handler.player.getUUID());
            StreamHub h = hub;
            if (h != null) {
                h.closeFor(name);
            }
        });
        ServerTickEvents.START_SERVER_TICK.register(s -> tick += 1L);
        ServerTickEvents.END_SERVER_TICK.register(ObserverMod::endTick);
        PlayerBlockBreakEvents.AFTER.register((world, player, pos, state, blockEntity) -> {
            if (!(world instanceof ServerLevel level)) {
                return;
            }
            String actor = (player == null) ? "unknown" : player.getName().getString();
            // Read the real post-state: breaking a waterlogged block yields water, not air.
            recordBlockChange(level, pos, state, level.getBlockState(pos), actor);
        });
        LOGGER.info("[{}] initialized", MOD_ID);
    }

    /** Called by mixins for any observed block-state change within 48 blocks of a player. */
    public static void recordBlockChange(ServerLevel level, BlockPos pos, BlockState before,
                                          BlockState after, String actor) {
        if (level == null || pos == null || before == null || after == null || before.equals(after)) {
            return;
        }
        for (ServerPlayer p : level.players()) {
            double dx = p.getX() - (pos.getX() + 0.5);
            double dz = p.getZ() - (pos.getZ() + 0.5);
            if (dx * dx + dz * dz <= 48.0 * 48.0) {
                // §1.1: events are observations too. Observability is checked on the final
                // tick state in endTick, where a transient fill cannot leak a buried centre.
                events.record(tick, level.dimension().location().toString(),
                        pos.getX(), pos.getY(), pos.getZ(), before, after, actor);
                return;
            }
        }
    }

    private static ServerLevel levelOf(MinecraftServer server, String dimension) {
        for (ServerLevel level : server.getAllLevels()) {
            if (level.dimension().location().toString().equals(dimension)) {
                return level;
            }
        }
        return null;
    }

    public static void observePacket(ServerPlayer p, Packet<?> packet) {
        if (!(packet instanceof ClientboundSystemChatPacket || packet instanceof ClientboundSoundPacket
                || packet instanceof ClientboundSoundEntityPacket)) return;
        MinecraftServer s = server;
        StreamHub h = hub;
        if (s == null || h == null) return;
        if (!s.isSameThread()) {
            s.execute(() -> observePacket(p, packet));
            return;
        }
        JsonObject data = new JsonObject();
        String event;
        if (packet instanceof ClientboundSystemChatPacket msg) {
            event = "system_message";
            data.add("component", Component.Serializer.toJsonTree(msg.content()));
            data.addProperty("overlay", msg.overlay());
        } else {
            event = "sound_event";
            Vec3 pos;
            if (packet instanceof ClientboundSoundPacket snd) {
                pos = new Vec3(snd.getX(), snd.getY(), snd.getZ());
                data.addProperty("sound_id", snd.getSound().value().getLocation().toString());
                data.addProperty("category", snd.getSource().getName());
                data.addProperty("volume", snd.getVolume());
            } else {
                var snd = (ClientboundSoundEntityPacket) packet;
                var e = p.serverLevel().getEntity(snd.getId());
                if (e == null) return;
                pos = e.position();
                data.addProperty("sound_id", snd.getSound().value().getLocation().toString());
                data.addProperty("category", snd.getSource().getName());
                data.addProperty("volume", snd.getVolume());
            }
            Vec3 offset = pos.subtract(p.getEyePosition());
            double yaw = Math.toDegrees(Math.atan2(-offset.x, offset.z)) - p.getYRot();
            double pitch = -Math.toDegrees(Math.atan2(offset.y, offset.horizontalDistance())) - p.getXRot();
            data.add("pos", JsonViews.vec(pos.x, pos.y, pos.z));
            data.addProperty("dist", offset.length());
            if (offset.lengthSqr() > 1e-12) {
                JsonObject dir = new JsonObject();
                dir.addProperty("yaw", net.minecraft.util.Mth.wrapDegrees(yaw));
                dir.addProperty("pitch", pitch);
                data.add("rel_dir", dir);
            }
        }
        data.addProperty("seq", events.nextSeq());
        data.addProperty("tick", tick);
        data.addProperty("dimension", p.level().dimension().location().toString());
        h.sendToPlayer(p.getName().getString(), event, data.toString());
    }

    private static void endTick(MinecraftServer s) {
        StreamHub h = hub;
        if (h == null) {
            return;
        }
        var acquired = new HashMap<ServerPlayer, Surface.Acquired>();
        var topologyChangedPlayers = new HashSet<String>();
        List<EventLog.BlockChange> changes = events.flush(change -> {
            ServerLevel level = levelOf(s, change.dimension());
            if (level == null) return Set.of();
            int cx = change.x(), cy = change.y(), cz = change.z();
            var audience = new HashSet<String>();
            for (ServerPlayer p : level.players()) {
                double dx = p.getX() - (cx + 0.5);
                double dy = p.getEyeY() - (cy + 0.5);
                double dz = p.getZ() - (cz + 0.5);
                if (dx * dx + dy * dy + dz * dz >= 42.0 * 42.0) continue;
                Surface.Acquired acq = acquired.computeIfAbsent(p, key -> Surface.acquire(key, Surface.RADIUS));
                if (acq.topologyChanged()) {
                    topologyChangedPlayers.add(p.getName().getString());
                }
                if (acq.surface().isExposed(cx, cy, cz)) {
                    audience.add(p.getName().getString());
                }
            }
            return audience;
        });
        for (EventLog.BlockChange change : changes) {
            JsonObject base = JsonViews.blockChange(change);
            String local = null;
            String topo = null;
            for (String player : change.audience()) {
                if (topologyChangedPlayers.contains(player)) {
                    if (topo == null) {
                        JsonObject withTopo = base.deepCopy();
                        withTopo.addProperty("topology_changed", true);
                        topo = withTopo.toString();
                    }
                    h.sendToPlayer(player, "block_changed", topo);
                } else {
                    if (local == null) {
                        JsonObject withLocal = base.deepCopy();
                        withLocal.addProperty("topology_changed", false);
                        local = withLocal.toString();
                    }
                    h.sendToPlayer(player, "block_changed", local);
                }
            }
        }
        PlayerDiffTracker t = tracker;
        EntityDiffTracker et = entityTracker;
        for (ServerPlayer p : s.getPlayerList().getPlayers()) {
            String name = p.getName().getString();
            JsonObject self = new JsonObject();
            self.addProperty("tick", tick);
            self.addProperty("dimension", p.level().dimension().location().toString());
            self.add("self", JsonViews.self(p));
            h.sendToPlayer(name, "self_tick", self.toString());
            t.tick(p, h, tick, events);
            et.tick(p, h, tick, events);
        }
    }
}
