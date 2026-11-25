package com.mcagent.observer;

import com.google.gson.JsonObject;
import net.fabricmc.api.ModInitializer;
import net.fabricmc.fabric.api.event.lifecycle.v1.ServerLifecycleEvents;
import net.fabricmc.fabric.api.event.lifecycle.v1.ServerTickEvents;
import net.fabricmc.fabric.api.event.player.PlayerBlockBreakEvents;
import net.fabricmc.fabric.api.networking.v1.ServerPlayConnectionEvents;
import net.fabricmc.loader.api.FabricLoader;
import net.minecraft.core.BlockPos;
import net.minecraft.core.registries.BuiltInRegistries;
import net.minecraft.resources.ResourceLocation;
import net.minecraft.server.MinecraftServer;
import net.minecraft.server.level.ServerLevel;
import net.minecraft.server.level.ServerPlayer;
import net.minecraft.world.level.block.state.BlockState;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

import java.util.List;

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
        String dimension = level.dimension().location().toString();
        // Remember the pre-tick state even for changes outside the 48-block radius: a
        // neighbour of an observed change may have moved first in the same tick.
        events.noteStart(dimension, pos.getX(), pos.getY(), pos.getZ(), before);
        for (ServerPlayer p : level.players()) {
            double dx = p.getX() - (pos.getX() + 0.5);
            double dz = p.getZ() - (pos.getZ() + 0.5);
            if (dx * dx + dz * dz <= 48.0 * 48.0) {
                events.record(tick, dimension, pos.getX(), pos.getY(), pos.getZ(), before, after, actor);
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

    private static void endTick(MinecraftServer s) {
        StreamHub h = hub;
        if (h == null) {
            return;
        }
        boolean[] structural = {false};
        List<EventLog.BlockChange> changes = events.flush(
                (dimension, x, y, z) -> {
                    ServerLevel level = levelOf(s, dimension);
                    if (level == null) {
                        return null;
                    }
                    BlockPos pos = new BlockPos(x, y, z);
                    return level.isLoaded(pos) ? level.getBlockState(pos) : null;
                },
                (change, start) -> {
                    ServerLevel level = levelOf(s, change.dimension());
                    if (level == null) {
                        return false;
                    }
                    BlockPos pos = new BlockPos(change.x(), change.y(), change.z());
                    boolean openBefore = Surface.isOpen(change.before());
                    boolean openAfter = Surface.isOpen(change.after());
                    boolean startExposed = Surface.isExposedAt(start, change.dimension(), pos);
                    boolean endExposed = Surface.isExposed(level, pos);
                    // A spec-carrying event is only safe when both ends are observable: an
                    // open (air/fluid) state or a cell that was surface before/after the tick.
                    // A buried diamond mined together with its neighbours fails startExposed,
                    // so the old spec never reaches /events or the SSE stream.
                    if ((openBefore || startExposed) && (openAfter || endExposed)) {
                        return true;
                    }
                    if (openBefore != openAfter || startExposed != endExposed) {
                        // Live invalidation only: reconnects recover the shell from the
                        // subscribed boundary's snapshot, not from replayed block frames.
                        structural[0] = true;
                    }
                    return false;
                });
        for (EventLog.BlockChange change : changes) {
            h.broadcastRaw(StreamHub.frame("block_changed", JsonViews.blockChange(change).toString()));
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
        if (structural[0]) {
            h.broadcastRaw(StreamHub.resetFrame(events.epoch(), events.latestSeq(), "surface_dirty"));
        }
    }

    /** Registry id (e.g. minecraft:mangrove_log), consistent with /snapshot. */
    public static String id(BlockState state) {
        ResourceLocation rl = BuiltInRegistries.BLOCK.getKey(state.getBlock());
        return rl == null ? "unknown" : rl.toString();
    }
}
