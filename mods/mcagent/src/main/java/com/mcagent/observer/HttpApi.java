package com.mcagent.observer;

import com.google.gson.Gson;
import com.google.gson.JsonArray;
import com.google.gson.JsonElement;
import com.google.gson.JsonObject;
import com.google.gson.JsonParser;
import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;
import net.minecraft.core.BlockPos;
import net.minecraft.core.Direction;
import net.minecraft.core.Holder;
import net.minecraft.core.HolderSet;
import net.minecraft.core.Registry;
import net.minecraft.core.SectionPos;
import net.minecraft.core.registries.BuiltInRegistries;
import net.minecraft.core.registries.Registries;
import net.minecraft.resources.ResourceLocation;
import net.minecraft.server.MinecraftServer;
import net.minecraft.server.level.ServerLevel;
import net.minecraft.server.level.ServerPlayer;
import net.minecraft.tags.BlockTags;
import net.minecraft.tags.FluidTags;
import net.minecraft.tags.TagKey;
import net.minecraft.world.entity.Entity;
import net.minecraft.world.entity.projectile.ProjectileUtil;
import net.minecraft.world.item.Item;
import net.minecraft.world.item.ItemStack;
import net.minecraft.world.item.crafting.AbstractCookingRecipe;
import net.minecraft.world.item.crafting.Ingredient;
import net.minecraft.world.item.crafting.Recipe;
import net.minecraft.world.item.crafting.RecipeManager;
import net.minecraft.world.item.crafting.RecipeType;
import net.minecraft.world.item.crafting.ShapedRecipe;
import net.minecraft.world.item.crafting.ShapelessRecipe;
import net.minecraft.world.level.ClipContext;
import net.minecraft.world.level.biome.BiomeManager;
import net.minecraft.world.level.block.state.BlockState;
import net.minecraft.world.level.levelgen.Heightmap;
import net.minecraft.world.level.material.FluidState;
import net.minecraft.world.level.storage.LevelResource;
import net.minecraft.world.phys.AABB;
import net.minecraft.world.phys.BlockHitResult;
import net.minecraft.world.phys.EntityHitResult;
import net.minecraft.world.phys.HitResult;
import net.minecraft.world.phys.Vec3;
import net.minecraft.world.phys.shapes.VoxelShape;

import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.InetSocketAddress;
import java.net.URLDecoder;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;

/**
 * Local, read-only HTTP + SSE API over authoritative server state.
 *
 * <p>Endpoints: /health, /snapshot, /events, /tags, /stream, /raycast, /recipes, /tool_eval, /place_eval.
 * It never mutates the world. Optional bearer token via {@code mcagent.observer.token}.
 */
public final class HttpApi {

    private static final int PORT = 8765;
    private static final int MAX_ITEMS_CAP = 65536;
    private static final int DEFAULT_ITEMS_CAP = 8192;
    private static final int MAX_TOOL_EVAL_TARGETS = Math.max(1, Integer.getInteger("mcagent.observer.maxToolEvalTargets", 64));
    private static final Gson GSON = new Gson();

    private static HttpServer http;
    private static ExecutorService pool;
    private static ExecutorService ssePool;
    private static long snapshotSeq = 0L;
    private static volatile StreamHub hub;

    private HttpApi() {}

    public static String address() {
        return "127.0.0.1:" + PORT;
    }

    public static synchronized void start(MinecraftServer server, StreamHub streamHub) {
        if (http != null) {
            return;
        }
        hub = streamHub;
        pool = Executors.newCachedThreadPool(r -> {
            Thread t = new Thread(r, "mcagent-http");
            t.setDaemon(true);
            return t;
        });
        ssePool = Executors.newCachedThreadPool(r -> {
            Thread t = new Thread(r, "mcagent-sse");
            t.setDaemon(true);
            return t;
        });
        try {
            http = HttpServer.create(new InetSocketAddress("127.0.0.1", PORT), 0);
            http.createContext("/health", ex -> handle(ex, HttpApi::health));
            http.createContext("/snapshot", ex -> handle(ex, HttpApi::snapshot));
            http.createContext("/events", ex -> handle(ex, HttpApi::events));
            http.createContext("/tags", ex -> handle(ex, HttpApi::tags));
            http.createContext("/raycast", ex -> handle(ex, HttpApi::raycast));
            http.createContext("/recipes", ex -> handle(ex, HttpApi::recipes));
            http.createContext("/tool_eval", ex -> handle(ex, HttpApi::toolEval));
            http.createContext("/place_eval", ex -> handle(ex, HttpApi::placeEval));
            http.createContext("/overview_map", ex -> handle(ex, HttpApi::overviewMap));
            http.createContext("/stream", ex -> ssePool.execute(() -> {
                try {
                    stream(ex);
                } catch (IOException e) {
                    ObserverMod.LOGGER.debug("sse stream closed", e);
                }
            }));
            http.setExecutor(pool);
            http.start();
        } catch (IOException e) {
            ObserverMod.LOGGER.error("failed to start observer HTTP", e);
        }
    }

    public static synchronized void stop() {
        if (http != null) {
            http.stop(0);
            http = null;
        }
        if (pool != null) {
            pool.shutdownNow();
            pool = null;
        }
        if (ssePool != null) {
            ssePool.shutdownNow();
            ssePool = null;
        }
    }

    // ---- dispatch ----

    @FunctionalInterface
    private interface Handler {
        JsonObject run(HttpExchange ex) throws Exception;
    }

    private static void handle(HttpExchange ex, Handler h) throws IOException {
        JsonObject resp;
        try {
            if (!authorized(ex)) {
                send(ex, 401, error("unauthorized"));
                return;
            }
            resp = h.run(ex);
            if (resp == null) {
                resp = error("no response");
            }
            if (!resp.has("ok")) {
                resp.addProperty("ok", !resp.has("error"));
            }
        } catch (Exception e) {
            Throwable root = e;
            while (root.getCause() != null && root.getCause() != root) {
                root = root.getCause();
            }
            ObserverMod.LOGGER.warn("observer handler error", root);
            resp = error(root.getClass().getSimpleName() + ": " + root.getMessage());
        }
        send(ex, 200, resp);
    }

    private static boolean authorized(HttpExchange ex) {
        String token = System.getProperty("mcagent.observer.token", System.getenv("MCAGENT_OBSERVER_TOKEN"));
        if (token == null || token.isEmpty()) {
            return true;
        }
        String h = ex.getRequestHeaders().getFirst("Authorization");
        return ("Bearer " + token).equals(h);
    }

    private static <T> T onServer(java.util.concurrent.Callable<T> c) throws Exception {
        MinecraftServer s = ObserverMod.server;
        if (s == null) {
            throw new IllegalStateException("server not running");
        }
        CompletableFuture<T> f = new CompletableFuture<>();
        s.execute(() -> {
            try {
                f.complete(c.call());
            } catch (Throwable t) {
                f.completeExceptionally(t);
            }
        });
        return f.get(10, TimeUnit.SECONDS);
    }

    private static void send(HttpExchange ex, int code, JsonObject body) throws IOException {
        byte[] bytes = body == null ? new byte[0] : GSON.toJson(body).getBytes(StandardCharsets.UTF_8);
        ex.getResponseHeaders().add("Content-Type", "application/json; charset=utf-8");
        ex.sendResponseHeaders(code, bytes.length);
        try (OutputStream os = ex.getResponseBody()) {
            os.write(bytes);
        }
    }

    private static JsonObject error(String message) {
        JsonObject o = new JsonObject();
        o.addProperty("error", message == null ? "unknown" : message);
        return o;
    }

    private static JsonObject readJson(HttpExchange ex) throws IOException {
        if (!"POST".equalsIgnoreCase(ex.getRequestMethod())) {
            return new JsonObject();
        }
        String raw = readBody(ex);
        if (raw == null || raw.isBlank()) {
            return new JsonObject();
        }
        JsonElement parsed = JsonParser.parseString(raw);
        return parsed.isJsonObject() ? parsed.getAsJsonObject() : new JsonObject();
    }

    // ---- handlers ----

    private static JsonObject health(HttpExchange ex) {
        MinecraftServer s = ObserverMod.server;
        JsonObject o = new JsonObject();
        o.addProperty("server_tick", ObserverMod.tick);
        o.addProperty("mc", s == null ? "" : String.valueOf(s.getServerVersion()));
        o.addProperty("mod_version", ObserverMod.MOD_VERSION);
        o.addProperty("event_epoch", ObserverMod.events.epoch());
        o.addProperty("event_seq", ObserverMod.events.latestSeq());
        o.addProperty("revision", ObserverMod.events.latestSeq());
        if (s != null) {
            try {
                String worldName = s.getWorldData() == null ? "world" : s.getWorldData().getLevelName();
                o.addProperty("world_name", worldName == null ? "world" : worldName);
                ServerLevel overworld = s.overworld();
                if (overworld != null) {
                    o.addProperty("world_game_time", overworld.getGameTime());
                    String dir = s.getWorldPath(LevelResource.ROOT).toAbsolutePath().normalize().toString();
                    long obfuscatedSeed = BiomeManager.obfuscateSeed(overworld.getSeed());
                    o.addProperty("world_fingerprint", sha256Short(dir + ":" + obfuscatedSeed));
                }
            } catch (Exception e) {
                ObserverMod.LOGGER.debug("health world identity unavailable", e);
            }
        }
        return o;
    }

    private static String sha256Short(String input) throws Exception {
        MessageDigest md = MessageDigest.getInstance("SHA-256");
        byte[] digest = md.digest(input.getBytes(StandardCharsets.UTF_8));
        StringBuilder sb = new StringBuilder(12);
        for (int i = 0; i < 6 && i < digest.length; i++) {
            sb.append(String.format("%02x", digest[i]));
        }
        return sb.toString();
    }

    private static JsonObject snapshot(HttpExchange ex) throws Exception {
        JsonObject req = readJson(ex);
        Map<String, String> q = parseQuery(ex.getRequestURI().getRawQuery());
        return onServer(() -> snapshotOnServer(req, q));
    }

    private static JsonObject snapshotOnServer(JsonObject req, Map<String, String> q) {
        MinecraftServer s = ObserverMod.server;
        if (s == null) {
            throw new IllegalStateException("server not running");
        }

        ServerPlayer player = resolvePlayer(s, req, q);
        String dim = str(req, "dimension", q.getOrDefault("dimension",
                player != null ? player.level().dimension().location().toString() : "minecraft:overworld"));
        ServerLevel level = null;
        for (ServerLevel l : s.getAllLevels()) {
            if (l.dimension().location().toString().equals(dim)) {
                level = l;
                break;
            }
        }
        if (level == null) {
            return error("unknown dimension: " + dim);
        }

        JsonObject scope = req.has("scope") && req.get("scope").isJsonObject() ? req.getAsJsonObject("scope") : new JsonObject();
        String kind = str(scope, "kind", "egocentric");
        int[] min = new int[3];
        int[] max = new int[3];
        int[] center = resolveCenter(scope, player);
        int r = scope.has("r") ? scope.get("r").getAsInt()
                : scope.has("radius") ? scope.get("radius").getAsInt() : 16;
        int h = scope.has("height") ? scope.get("height").getAsInt() : r;
        if ("box".equals(kind) && scope.has("min") && scope.has("max")) {
            readVec(scope.getAsJsonArray("min"), min);
            readVec(scope.getAsJsonArray("max"), max);
        } else {
            for (int i = 0; i < 3; i++) {
                int extent = i == 1 ? h : r;
                min[i] = center[i] - extent;
                max[i] = center[i] + extent;
            }
        }
        if (max[1] > level.getMaxBuildHeight() - 1) max[1] = level.getMaxBuildHeight() - 1;
        if (min[1] < level.getMinBuildHeight()) min[1] = level.getMinBuildHeight();

        Set<String> want = stringSet(req.getAsJsonArray("want"));
        if (want.isEmpty()) {
            want.add("self");
            want.add("blocks");
        }
        boolean exposedOnly = req.has("exposed_only") && req.get("exposed_only").getAsBoolean();
        boolean includeProps = req.has("include_props") && req.get("include_props").getAsBoolean();
        Set<String> blockFilter = stringSet((req.has("filters") && req.get("filters").isJsonObject())
                ? req.getAsJsonObject("filters").getAsJsonArray("block_ids") : null);
        // Hard invariant (spec §1.1): the authoritative observer never reveals buried blocks.
        // `exposed_only` therefore only selects the high item cap; it can never disable the
        // surface filter, and `block_ids` cannot be used as a x-ray backdoor.
        int cap = (exposedOnly || !blockFilter.isEmpty()) ? MAX_ITEMS_CAP : DEFAULT_ITEMS_CAP;
        int maxItems = req.has("max_items") ? Math.min(req.get("max_items").getAsInt(), cap) : Math.min(1024, cap);

        long tick = ObserverMod.tick;
        long seq = ++snapshotSeq;

        JsonObject out = new JsonObject();
        out.addProperty("snapshot_seq", seq);
        out.addProperty("server_tick", tick);
        out.addProperty("dimension", dim);
        out.addProperty("revision", ObserverMod.events.latestSeq());

        JsonObject coverage = new JsonObject();
        // Never force-load chunks from a read-only observation request. The loaded check also
        // covers the one-block skirt needed by the exposure test at the box edge.
        boolean loaded = chunksLoaded(level, min, max);
        coverage.addProperty("loaded", loaded);
        coverage.addProperty("truncated", false);
        JsonArray boxes = new JsonArray();
        boxes.add(JsonViews.vec(min[0], min[1], min[2]));
        boxes.add(JsonViews.vec(max[0], max[1], max[2]));
        coverage.add("boxes", boxes);
        out.add("coverage", coverage);

        if (want.contains("self") && player != null) {
            out.add("self", JsonViews.self(player));
        }

        int emitted = 0;
        boolean truncated = false;
        if (loaded && want.contains("blocks")) {
            JsonArray blocks = new JsonArray();
            boolean extended = req.has("extended") && req.get("extended").getAsBoolean();
            Surface surface = player != null && player.serverLevel() == level ? Surface.of(player, extended ? 48 : Surface.RADIUS) : null;
            if (surface != null) {
                int[] scanMin = surface.exposedMin(min);
                int[] scanMax = surface.exposedMax(max);
                if (scanMin[0] <= scanMax[0] && scanMin[1] <= scanMax[1] && scanMin[2] <= scanMax[2]) {
                    BlockPos.MutableBlockPos mpos = new BlockPos.MutableBlockPos();
                    outer:
                    for (int z = scanMin[2]; z <= scanMax[2]; z++) {
                        for (int x = scanMin[0]; x <= scanMax[0]; x++) {
                            for (int y = scanMin[1]; y <= scanMax[1]; y++) {
                                if (surface.isKnownAir(x, y, z) || !surface.isExposed(x, y, z)) {
                                    continue;
                                }
                                mpos.set(x, y, z);
                                BlockState st = level.getBlockState(mpos);
                                if (st.isAir()) {
                                    continue;
                                }
                                String id = JsonViews.blockId(st);
                                if (!blockFilter.isEmpty() && !blockFilter.contains(id)) {
                                    continue;
                                }
                                if (emitted >= maxItems) {
                                    truncated = true;
                                    break outer;
                                }
                                JsonObject b = new JsonObject();
                                b.add("pos", JsonViews.vec(x, y, z));
                                b.add("spec", JsonViews.spec(level, mpos, st, includeProps));
                                b.addProperty("exposed", true);
                                blocks.add(b);
                                emitted += 1;
                            }
                        }
                    }
                }
            }
            if (blockFilter.isEmpty()) {
                out.add("air_spans", surface == null ? new JsonArray() : surface.airSpans(min, max));
            }
            out.add("blocks", blocks);
            out.addProperty("block_count", emitted);
        }

        if (loaded && want.contains("entities")) {
            JsonArray ents = new JsonArray();
            int n = 0;
            // Enforce player-dimension and range bounds so /snapshot cannot x-ray entities
            // across dimensions or beyond the observer radius (matching EntityDiffTracker's 48 blocks).
            if (player != null && player.serverLevel() == level) {
                double px = player.getX();
                double py = player.getY();
                double pz = player.getZ();
                double exMin = Math.max(min[0], px - 96.0);
                double eyMin = Math.max(min[1], py - 96.0);
                double ezMin = Math.max(min[2], pz - 96.0);
                double exMax = Math.min(max[0] + 1.0, px + 96.0);
                double eyMax = Math.min(max[1] + 1.0, py + 96.0);
                double ezMax = Math.min(max[2] + 1.0, pz + 96.0);
                if (exMin < exMax && eyMin < eyMax && ezMin < ezMax) {
                    AABB aabb = new AABB(exMin, eyMin, ezMin, exMax, eyMax, ezMax);
                    List<Entity> list = level.getEntitiesOfClass(Entity.class, aabb, e -> {
                        if (e == player || !e.isAlive()) return false;
                        double lim = EntityDiffTracker.isLongRangeEntity(e) ? 96.0 : 48.0;
                        return Math.abs(e.getX() - px) <= lim && Math.abs(e.getY() - py) <= lim && Math.abs(e.getZ() - pz) <= lim;
                    });
                    long blockSeq = ObserverMod.events.latestBlockSeq();
                    for (Entity e : list) {
                        if (!EntityVisibility.isVisibleSnapshot(player, e, blockSeq)) {
                            continue;
                        }
                        if (n >= maxItems) {
                            truncated = true;
                            break;
                        }
                        ents.add(JsonViews.entity(e, player));
                        n += 1;
                    }
                }
            }
            out.add("entities", ents);
            out.addProperty("entity_count", n);
        }

        if (want.contains("inventory") && player != null) {
            out.add("inventory", inventoryJson(player));
        }
        if (want.contains("window") && player != null) {
            out.add("window", JsonViews.window(player));
        }

        coverage.addProperty("truncated", truncated);
        return out;
    }

    private static JsonObject events(HttpExchange ex) throws Exception {
        Map<String, String> q = parseQuery(ex.getRequestURI().getRawQuery());
        String player = onServer(() -> {
            MinecraftServer server = ObserverMod.server;
            ServerPlayer p = server == null ? null : resolvePlayer(server, new JsonObject(), q);
            return p == null ? null : p.getName().getString();
        });
        long epoch = parseLong(q.get("epoch"), ObserverMod.events.epoch());
        long since = parseLong(q.get("seq"), 0L);
        int max = (int) Math.max(1, Math.min(parseLong(q.get("max"), 256L), 2048L));

        JsonObject out = new JsonObject();
        out.addProperty("epoch", ObserverMod.events.epoch());

        String resetReason = ObserverMod.events.cursorResetReason(epoch, since);
        if (resetReason != null) {
            JsonObject cursor = new JsonObject();
            cursor.addProperty("epoch", ObserverMod.events.epoch());
            cursor.addProperty("seq", ObserverMod.events.latestSeq());
            out.add("cursor", cursor);
            out.addProperty("has_more", false);
            out.addProperty("reset_required", true);
            out.add("events", new JsonArray());
            return out;
        }

        List<EventLog.BlockChange> list = ObserverMod.events.since(since, max);
        JsonArray arr = new JsonArray();
        for (EventLog.BlockChange e : list) {
            if (e.audience().contains(player == null ? "" : player)) arr.add(JsonViews.blockChange(e));
        }
        boolean hasMore = !list.isEmpty() && list.get(list.size() - 1).seq() < ObserverMod.events.latestBlockSeq();
        JsonObject cursor = new JsonObject();
        cursor.addProperty("epoch", ObserverMod.events.epoch());
        cursor.addProperty("seq", list.isEmpty() ? since : list.get(list.size() - 1).seq());
        out.add("cursor", cursor);
        out.addProperty("has_more", hasMore);
        out.addProperty("reset_required", false);
        out.add("events", arr);
        return out;
    }

    private static JsonObject overviewMap(HttpExchange ex) throws Exception {
        JsonObject req = "POST".equalsIgnoreCase(ex.getRequestMethod()) ? readJson(ex) : new JsonObject();
        Map<String, String> q = parseQuery(ex.getRequestURI().getRawQuery());
        return onServer(() -> overviewMapOnServer(req, q));
    }

    private static JsonObject overviewMapOnServer(JsonObject req, Map<String, String> q) {
        MinecraftServer s = ObserverMod.server;
        if (s == null) {
            throw new IllegalStateException("server not running");
        }
        ServerPlayer player = resolvePlayer(s, req, q);
        if (player == null) {
            throw new IllegalStateException("no player online");
        }
        ServerLevel level = player.serverLevel();
        int radius = Math.max(16, Math.min(192,
                req.has("radius") ? req.get("radius").getAsInt() : (int) parseLong(q.get("radius"), 128L)));
        int cellSize = Math.max(2, Math.min(8,
                req.has("cell_size") ? req.get("cell_size").getAsInt() : (int) parseLong(q.get("cell_size"), 4L)));

        BlockPos eyeCell = BlockPos.containing(player.getEyePosition());
        boolean skyVisible = level.canSeeSky(eyeCell);
        if (!skyVisible) {
            // Check immediate sky exposure within 6 blocks so cave entrances still count,
            // while sealed underground tunnels never leak overhead surface terrain.
            outerSky:
            for (int dx = -6; dx <= 6; dx += 2) {
                for (int dz = -6; dz <= 6; dz += 2) {
                    if (level.canSeeSky(eyeCell.offset(dx, 1, dz))) {
                        skyVisible = true;
                        break outerSky;
                    }
                }
            }
        }

        JsonObject out = new JsonObject();
        out.addProperty("server_tick", ObserverMod.tick);
        out.addProperty("dimension", level.dimension().location().toString());
        out.addProperty("cell_size", cellSize);
        out.addProperty("sky_visible", skyVisible);
        JsonArray cells = new JsonArray();
        if (!skyVisible) {
            out.add("cells", cells);
            return out;
        }

        int px = player.getBlockX();
        int pz = player.getBlockZ();
        int minCx = Math.floorDiv(px - radius, cellSize);
        int maxCx = Math.floorDiv(px + radius, cellSize);
        int minCz = Math.floorDiv(pz - radius, cellSize);
        int maxCz = Math.floorDiv(pz + radius, cellSize);

        for (int cz = minCz; cz <= maxCz; cz++) {
            for (int cx = minCx; cx <= maxCx; cx++) {
                int wx = cx * cellSize + cellSize / 2;
                int wz = cz * cellSize + cellSize / 2;
                if (!level.hasChunk(SectionPos.blockToSectionCoord(wx), SectionPos.blockToSectionCoord(wz))) {
                    continue;
                }
                int motionTop = level.getHeight(Heightmap.Types.MOTION_BLOCKING, wx, wz);
                int topY = motionTop - 1;
                BlockPos topPos = new BlockPos(wx, topY, wz);
                BlockState state = level.getBlockState(topPos);
                FluidState fluid = state.getFluidState();

                String terrain;
                if (fluid.is(FluidTags.LAVA)) {
                    terrain = "lava";
                } else if (fluid.is(FluidTags.WATER)) {
                    terrain = "water";
                } else if (state.is(BlockTags.LEAVES) || state.is(BlockTags.LOGS)) {
                    terrain = "forest";
                } else {
                    int hN = level.hasChunk(SectionPos.blockToSectionCoord(wx), SectionPos.blockToSectionCoord(wz - 1))
                            ? level.getHeight(Heightmap.Types.MOTION_BLOCKING, wx, wz - 1) - 1 : topY;
                    int hS = level.hasChunk(SectionPos.blockToSectionCoord(wx), SectionPos.blockToSectionCoord(wz + 1))
                            ? level.getHeight(Heightmap.Types.MOTION_BLOCKING, wx, wz + 1) - 1 : topY;
                    int hW = level.hasChunk(SectionPos.blockToSectionCoord(wx - 1), SectionPos.blockToSectionCoord(wz))
                            ? level.getHeight(Heightmap.Types.MOTION_BLOCKING, wx - 1, wz) - 1 : topY;
                    int hE = level.hasChunk(SectionPos.blockToSectionCoord(wx + 1), SectionPos.blockToSectionCoord(wz))
                            ? level.getHeight(Heightmap.Types.MOTION_BLOCKING, wx + 1, wz) - 1 : topY;
                    int minH = Math.min(topY, Math.min(Math.min(hN, hS), Math.min(hW, hE)));
                    int maxH = Math.max(topY, Math.max(Math.max(hN, hS), Math.max(hW, hE)));
                    terrain = (maxH - minH >= 4) ? "cliff" : "land";
                }
                String biome = level.getBiome(topPos).unwrapKey()
                        .map(k -> k.location().toString()).orElse("unknown");
                JsonObject c = new JsonObject();
                c.addProperty("cx", cx);
                c.addProperty("cz", cz);
                c.addProperty("surface_y", topY);
                c.addProperty("biome", biome);
                c.addProperty("terrain", terrain);
                cells.add(c);
            }
        }
        out.add("cells", cells);
        return out;
    }

    private static JsonObject tags(HttpExchange ex) throws Exception {
        return onServer(HttpApi::tagsOnServer);
    }

    private static JsonObject tagsOnServer() {
        MinecraftServer s = ObserverMod.server;
        if (s == null) {
            throw new IllegalStateException("server not running");
        }
        JsonObject out = new JsonObject();
        out.addProperty("server_tick", ObserverMod.tick);
        out.add("blocks", registryTags(s.registryAccess().registryOrThrow(Registries.BLOCK)));
        out.add("entities", registryTags(s.registryAccess().registryOrThrow(Registries.ENTITY_TYPE)));
        out.add("items", registryTags(s.registryAccess().registryOrThrow(Registries.ITEM)));
        return out;
    }

    private static <T> JsonObject registryTags(Registry<T> reg) {
        JsonObject tags = new JsonObject();
        reg.getTags().forEach(pair -> {
            TagKey<T> key = pair.getFirst();
            HolderSet.Named<T> set = pair.getSecond();
            JsonArray arr = new JsonArray();
            for (Holder<T> h : set) {
                ResourceLocation rl = reg.getKey(h.value());
                if (rl != null) {
                    arr.add(rl.toString());
                }
            }
            tags.add(key.location().toString(), arr);
        });
        return tags;
    }

    private static JsonObject raycast(HttpExchange ex) throws Exception {
        JsonObject req = readJson(ex);
        return onServer(() -> raycastOnServer(req));
    }

    private static JsonObject raycastOnServer(JsonObject req) {
        MinecraftServer s = ObserverMod.server;
        ServerPlayer player = resolvePlayer(s, req, Map.of());
        if (player == null) {
            return error("player not found");
        }
        ServerLevel level = player.serverLevel();
        double maxDistance = req.has("max_distance") ? req.get("max_distance").getAsDouble() : 5.0;
        if (!Double.isFinite(maxDistance) || maxDistance <= 0 || maxDistance > 48.0) {
            return error("invalid max_distance");
        }
        Direction face = req.has("face") ? parseFace(req.get("face").getAsString()) : null;
        Vec3 from = player.getEyePosition();

        BlockPos targetBlock = null;
        Vec3 aim;
        if (req.has("projection")) {
            JsonObject projection = req.getAsJsonObject("projection");
            if (req.has("target_pos") || face != null || maxDistance > 24
                    || !level.dimension().location().toString().equals(str(projection, "dimension", ""))) {
                return error("invalid projected ray");
            }
            Vec3 eye = readVec3(projection.getAsJsonArray("eye"), null);
            Vec3 direction = readVec3(projection.getAsJsonArray("direction"), null);
            if (eye == null || direction == null || !(eye.distanceToSqr(from) <= 0.15 * 0.15)
                    || !(Math.abs(direction.lengthSqr() - 1) < 0.001)) {
                return error("frame eye no longer matches current player eye");
            }
            aim = from.add(direction.scale(maxDistance));
        } else if (req.has("target_pos")) {
            targetBlock = BlockPos.containing(readVec3(req.getAsJsonArray("target_pos"), from));
            int surfRadius = maxDistance > Surface.RADIUS ? 48 : Surface.RADIUS;
            // Never load unloaded chunks or leak geometry of buried targets via aimAt().
            if (!level.isLoaded(targetBlock) || !Surface.of(player, surfRadius).isExposed(targetBlock)) {
                JsonObject blocked = new JsonObject();
                blocked.addProperty("server_tick", ObserverMod.tick);
                blocked.addProperty("clear_to_target", false);
                return blocked;
            }
            aim = aimAt(level, targetBlock, face);
        } else {
            aim = from.add(player.getViewVector(1.0F).scale(maxDistance));
        }
        double aimDistance = from.distanceTo(aim);
        Vec3 to = aimDistance > maxDistance ? from.add(aim.subtract(from).normalize().scale(maxDistance)) : aim;

        int[] rayMin = new int[] {
            (int) Math.floor(Math.min(from.x, to.x)),
            (int) Math.floor(Math.min(from.y, to.y)),
            (int) Math.floor(Math.min(from.z, to.z)),
        };
        int[] rayMax = new int[] {
            (int) Math.floor(Math.max(from.x, to.x)),
            (int) Math.floor(Math.max(from.y, to.y)),
            (int) Math.floor(Math.max(from.z, to.z)),
        };
        if (!chunksLoaded(level, rayMin, rayMax)) {
            JsonObject unloaded = new JsonObject();
            unloaded.addProperty("server_tick", ObserverMod.tick);
            if (targetBlock != null) {
                unloaded.addProperty("clear_to_target", false);
            }
            return unloaded;
        }

        BlockHitResult blockHit = level.clip(new ClipContext(from, to,
                ClipContext.Block.OUTLINE, ClipContext.Fluid.NONE, player));
        JsonObject out = new JsonObject();
        out.addProperty("server_tick", ObserverMod.tick);
        Vec3 end = blockHit.getType() == HitResult.Type.MISS ? to : blockHit.getLocation();
        if (blockHit.getType() != HitResult.Type.MISS) {
            BlockPos pos = blockHit.getBlockPos();
            JsonObject b = new JsonObject();
            b.add("pos", JsonViews.vec(pos.getX(), pos.getY(), pos.getZ()));
            b.addProperty("face", blockHit.getDirection().getName());
            b.add("block", JsonViews.spec(level, pos, level.getBlockState(pos), true));
            b.addProperty("dist", from.distanceTo(end));
            out.add("block", b);
        }

        // level.clip only sees blocks; entities are found separately along the clipped segment.
        double dist = from.distanceTo(end);
        AABB box = new AABB(from, end).inflate(0.3);
        EntityHitResult entityHit = ProjectileUtil.getEntityHitResult(player, from, end, box,
                e -> !e.isSpectator() && e.isPickable() && e != player, dist * dist);
        if (entityHit != null && entityHit.getEntity() != null) {
            Entity e = entityHit.getEntity();
            JsonObject j = new JsonObject();
            j.addProperty("id", e.getId());
            ResourceLocation key = BuiltInRegistries.ENTITY_TYPE.getKey(e.getType());
            j.addProperty("type", key == null ? "unknown" : key.toString());
            j.add("pos", JsonViews.vec(e.getX(), e.getY(), e.getZ()));
            j.addProperty("dist", from.distanceTo(entityHit.getLocation()));
            out.add("entity", j);
        }

        if (targetBlock != null) {
            // Reach is proven by the actual hit point, not by the auxiliary aim vector.
            boolean withinReach = from.distanceTo(end) <= maxDistance + 1.0E-6;
            boolean hitTarget = blockHit.getType() != HitResult.Type.MISS
                    && blockHit.getBlockPos().equals(targetBlock);
            boolean faceMatches = face == null || blockHit.getDirection() == face;
            out.addProperty("clear_to_target", withinReach && hitTarget && faceMatches);
        }
        return out;
    }

    /**
     * Aim at the real geometry of the target, not the block cube: a bottom slab, carpet,
     * torch or crop occupies only part of its cell, so the cell centre or a 0.5 offset can
     * miss it entirely (or aim past it into air).
     */
    private static Vec3 aimAt(ServerLevel level, BlockPos pos, Direction face) {
        VoxelShape shape = level.getBlockState(pos).getShape(level, pos);
        double cx = 0.5, cy = 0.5, cz = 0.5;
        if (!shape.isEmpty()) {
            AABB box = shape.bounds();
            cx = (box.minX + box.maxX) / 2.0;
            cy = (box.minY + box.maxY) / 2.0;
            cz = (box.minZ + box.maxZ) / 2.0;
            if (face != null) {
                double eps = 0.005;
                switch (face) {
                    case UP -> cy = box.maxY - eps;
                    case DOWN -> cy = box.minY + eps;
                    case EAST -> cx = box.maxX - eps;
                    case WEST -> cx = box.minX + eps;
                    case SOUTH -> cz = box.maxZ - eps;
                    case NORTH -> cz = box.minZ + eps;
                }
            }
        }
        return new Vec3(pos.getX() + cx, pos.getY() + cy, pos.getZ() + cz);
    }

    private static Direction parseFace(String name) {
        return switch (name) {
            case "up" -> Direction.UP;
            case "down" -> Direction.DOWN;
            case "north" -> Direction.NORTH;
            case "south" -> Direction.SOUTH;
            case "east" -> Direction.EAST;
            case "west" -> Direction.WEST;
            default -> null;
        };
    }

    private static JsonObject recipes(HttpExchange ex) throws Exception {
        JsonObject req = readJson(ex);
        String item = str(req, "item", null);
        if (item == null) {
            return error("missing item");
        }
        boolean includeSmelting = req.has("include_smelting") && req.get("include_smelting").getAsBoolean();
        boolean byIngredient = req.has("by_ingredient") && req.get("by_ingredient").getAsBoolean();
        return onServer(() -> recipesOnServer(item, includeSmelting, byIngredient));
    }

    private static JsonObject recipesOnServer(String item, boolean includeSmelting, boolean byIngredient) {
        MinecraftServer s = ObserverMod.server;
        if (s == null) {
            throw new IllegalStateException("server not running");
        }
        String wanted = normalize(item);
        RecipeManager manager = s.getRecipeManager();
        List<JsonObject> recipeList = new java.util.ArrayList<>();
        ItemStack probe = null;
        if (byIngredient) {
            ResourceLocation probeId = ResourceLocation.tryParse(wanted);
            if (probeId != null) {
                probe = new ItemStack(BuiltInRegistries.ITEM.get(probeId));
            }
        }
        for (Recipe<?> recipe : manager.getRecipes()) {
            ItemStack result = recipe.getResultItem(s.registryAccess());
            String recipeId = recipe.getId().toString();
            if (byIngredient) {
                if (probe == null) continue;
                if (recipe instanceof AbstractCookingRecipe cooking) {
                    if (!includeSmelting || !ingredientMatches(cooking, probe)) continue;
                    JsonObject cooked = cookingJson(recipeId, cooking, result);
                    if (cooked != null) recipeList.add(cooked);
                } else if (includeSmelting && ingredientMatchesAny(recipe, probe)) {
                    if (recipe instanceof ShapedRecipe shaped) {
                        recipeList.add(shapedJson(recipeId, shaped, result));
                    } else if (recipe instanceof ShapelessRecipe shapeless) {
                        recipeList.add(shapelessJson(recipeId, shapeless, result));
                    } else if (!result.isEmpty()) {
                        recipeList.add(genericRecipeJson(recipeId, recipe, result));
                    }
                }
                continue;
            }
            if (result.isEmpty() || !normalize(itemId(result)).equals(wanted)) continue;
            if (recipe instanceof ShapedRecipe shaped) {
                recipeList.add(shapedJson(recipeId, shaped, result));
            } else if (recipe instanceof ShapelessRecipe shapeless) {
                recipeList.add(shapelessJson(recipeId, shapeless, result));
            } else if (recipe instanceof AbstractCookingRecipe cooking) {
                if (includeSmelting) {
                    JsonObject cooked = cookingJson(recipeId, cooking, result);
                    if (cooked != null) recipeList.add(cooked);
                }
            } else {
                recipeList.add(genericRecipeJson(recipeId, recipe, result));
            }
        }
        recipeList.sort(java.util.Comparator.comparing(o -> o.get("id").getAsString()));
        JsonArray recipes = new JsonArray();
        for (JsonObject entry : recipeList) {
            recipes.add(entry);
        }
        JsonObject out = new JsonObject();
        out.addProperty("server_tick", ObserverMod.tick);
        out.add("recipes", recipes);
        out.add("fuel_ticks", fuelJson());
        return out;
    }

    private static JsonObject toolEval(HttpExchange ex) throws Exception {
        JsonObject req = readJson(ex);
        return onServer(() -> toolEvalOnServer(req));
    }

    private static JsonObject toolEvalOnServer(JsonObject req) {
        MinecraftServer s = ObserverMod.server;
        if (s == null) {
            throw new IllegalStateException("server not running");
        }
        if (!req.has("targets") || !req.get("targets").isJsonArray()) {
            return error("missing targets");
        }
        JsonArray reqTargets = req.getAsJsonArray("targets");
        if (reqTargets.isEmpty()) {
            return error("empty targets");
        }
        if (reqTargets.size() > MAX_TOOL_EVAL_TARGETS) {
            return error("too many targets: " + reqTargets.size() + " > " + MAX_TOOL_EVAL_TARGETS);
        }
        ServerPlayer player = resolvePlayer(s, req, Map.of());
        if (player == null) {
            return error("player not found");
        }
        ServerLevel level = player.serverLevel();
        String actualDim = level.dimension().location().toString();
        String reqDim = str(req, "dimension", null);
        if (reqDim == null || !reqDim.equals(actualDim)) {
            return error("dimension mismatch");
        }

        var inv = player.getInventory();
        List<Integer> candidateSlots = new java.util.ArrayList<>();
        for (int i = 0; i < inv.getContainerSize(); i++) {
            // Armor slots (36..39) are wearable slots, not hand/mining tool candidates.
            if (i >= 36 && i <= 39) continue;
            if (!inv.getItem(i).isEmpty()) {
                candidateSlots.add(i);
            }
        }
        JsonArray inventoryOut = inventoryJson(player);
        JsonArray targetsOut = new JsonArray();

        int surfaceRadius = Surface.RADIUS;
        for (JsonElement elem : reqTargets) {
            if (elem.isJsonObject() && elem.getAsJsonObject().has("pos")
                    && elem.getAsJsonObject().get("pos").isJsonArray()
                    && elem.getAsJsonObject().getAsJsonArray("pos").size() == 3) {
                JsonArray pArr = elem.getAsJsonObject().getAsJsonArray("pos");
                double dx = player.getX() - (pArr.get(0).getAsInt() + 0.5);
                double dz = player.getZ() - (pArr.get(2).getAsInt() + 0.5);
                if (dx * dx + dz * dz > (double) Surface.RADIUS * Surface.RADIUS) {
                    surfaceRadius = 48;
                    break;
                }
            }
        }
        Surface surface = Surface.of(player, surfaceRadius);
        for (JsonElement elem : reqTargets) {
            if (!elem.isJsonObject()) {
                return error("invalid target entry");
            }
            JsonObject target = elem.getAsJsonObject();
            if (!target.has("pos") || !target.get("pos").isJsonArray() || target.getAsJsonArray("pos").size() != 3) {
                return error("invalid target pos");
            }
            if (!target.has("expected") || !target.get("expected").isJsonObject()) {
                return error("missing target expected spec");
            }
            JsonArray pArr = target.getAsJsonArray("pos");
            int x = pArr.get(0).getAsInt();
            int y = pArr.get(1).getAsInt();
            int z = pArr.get(2).getAsInt();
            if (y < level.getMinBuildHeight() || y >= level.getMaxBuildHeight()) {
                return error("target out of world bounds");
            }
            double dx = player.getX() - (x + 0.5);
            double dz = player.getZ() - (z + 0.5);
            if (dx * dx + dz * dz > 48.0 * 48.0) {
                return error("target outside observer range");
            }
            int[] single = new int[] {x, y, z};
            if (!chunksLoaded(level, single, single)) {
                return error("target chunk not loaded");
            }
            BlockPos bpos = new BlockPos(x, y, z);
            if (!surface.isExposed(bpos)) {
                return error("target not exposed");
            }
            BlockState state = level.getBlockState(bpos);
            JsonObject actualSpec = JsonViews.spec(level, bpos, state, true);
            if (!matchesExpectedSpec(actualSpec, target.getAsJsonObject("expected"))) {
                return error("target state mismatch at " + x + "," + y + "," + z);
            }

            boolean reqTool = state.requiresCorrectToolForDrops();
            JsonArray tools = new JsonArray();
            for (Integer slot : candidateSlots) {
                ItemStack stack = inv.getItem(slot);
                JsonObject tool = new JsonObject();
                tool.addProperty("inv_slot", slot);
                tool.addProperty("correct_for_drops", !reqTool || stack.isCorrectToolForDrops(state));
                tool.addProperty("base_destroy_speed", stack.getDestroySpeed(state));
                tools.add(tool);
            }
            JsonObject handTool = new JsonObject();
            handTool.add("inv_slot", com.google.gson.JsonNull.INSTANCE);
            handTool.addProperty("correct_for_drops", !reqTool || ItemStack.EMPTY.isCorrectToolForDrops(state));
            handTool.addProperty("base_destroy_speed", ItemStack.EMPTY.getDestroySpeed(state));
            tools.add(handTool);

            JsonObject entry = new JsonObject();
            entry.add("pos", JsonViews.vec(x, y, z));
            entry.add("spec", actualSpec);
            entry.addProperty("requires_correct_tool_for_drops", reqTool);
            entry.add("tools", tools);
            targetsOut.add(entry);
        }

        JsonObject cursor = new JsonObject();
        cursor.addProperty("epoch", ObserverMod.events.epoch());
        cursor.addProperty("seq", ObserverMod.events.latestSeq());

        JsonObject out = new JsonObject();
        out.add("cursor", cursor);
        out.addProperty("dimension", actualDim);
        out.addProperty("server_tick", ObserverMod.tick);
        out.add("inventory", inventoryOut);
        out.add("targets", targetsOut);
        out.addProperty("caveat", "base_destroy_speed_only");
        return out;
    }

    private static JsonObject placeEval(HttpExchange ex) throws Exception {
        JsonObject req = readJson(ex);
        return onServer(() -> {
            MinecraftServer server = ObserverMod.server;
            ServerPlayer player = server == null ? null : resolvePlayer(server, req, Map.of());
            if (player == null) return error("player not found");
            var level = player.serverLevel();
            String dimension = level.dimension().location().toString();
            if (!dimension.equals(str(req, "dimension", null))) return error("dimension mismatch");
            if (!req.has("pos") || !req.get("pos").isJsonArray()
                    || !req.has("expected") || !req.get("expected").isJsonObject()
                    || !req.has("current") || !req.get("current").isJsonObject()) return error("invalid placement request");
            Vec3 pos = readVec3(req.getAsJsonArray("pos"), null);
            if (pos == null || !Double.isFinite(pos.lengthSqr())
                    || pos.x != Math.floor(pos.x) || pos.y != Math.floor(pos.y) || pos.z != Math.floor(pos.z)) {
                return error("invalid placement pos");
            }
            if (player.position().distanceToSqr(pos.add(0.5, 0, 0.5)) > 8 * 8) return error("target outside placement range");
            BlockPos target = BlockPos.containing(pos);
            if (level.isOutsideBuildHeight(target) || !level.getWorldBorder().isWithinBounds(target)) {
                return error("target out of world bounds");
            }
            if (!level.isLoaded(target)) return error("target chunk not loaded");
            Surface surface = Surface.of(player, Surface.RADIUS);
            if (!surface.isExposed(target)) return error("target not exposed");
            if (!matchesExpectedSpec(JsonViews.spec(level.getBlockState(target), true), req.getAsJsonObject("current"))) {
                return error("placement target state mismatch");
            }
            JsonObject result = PlacementEvaluator.evaluate(player, surface, target, req.getAsJsonObject("expected"),
                    req.has("clear_target") && req.get("clear_target").getAsBoolean(),
                    req.has("allow_move") && req.get("allow_move").getAsBoolean(),
                    !req.has("sneak") || req.get("sneak").getAsBoolean());
            result.addProperty("dimension", dimension);
            result.addProperty("server_tick", ObserverMod.tick);
            return result;
        });
    }

    static boolean matchesPlacementSpec(JsonObject actual, JsonObject expected) {
        return matchesExpectedSpec(actual, expected, false);
    }

    private static boolean matchesExpectedSpec(JsonObject actual, JsonObject expected) {
        return matchesExpectedSpec(actual, expected, true);
    }

    private static boolean matchesExpectedSpec(JsonObject actual, JsonObject expected, boolean exactFluid) {
        String expId = str(expected, "id", null);
        if (expId == null || !normalize(expId).equals(actual.get("id").getAsString())) {
            return false;
        }
        if (expected.has("props") && !expected.get("props").isJsonNull()) {
            if (!expected.get("props").isJsonObject()) return false;
            JsonObject expProps = expected.getAsJsonObject("props");
            JsonObject actProps = actual.has("props") && actual.get("props").isJsonObject()
                    ? actual.getAsJsonObject("props") : new JsonObject();
            for (Map.Entry<String, JsonElement> e : expProps.entrySet()) {
                JsonElement av = actProps.get(e.getKey());
                if (av == null || !av.getAsString().equals(e.getValue().getAsString())) {
                    return false;
                }
            }
        }
        boolean expHasFluid = expected.has("fluid") && !expected.get("fluid").isJsonNull();
        boolean actHasFluid = actual.has("fluid") && actual.get("fluid").isJsonObject();
        if ((exactFluid || expHasFluid) && expHasFluid != actHasFluid) {
            return false;
        }
        if (expHasFluid) {
            if (!expected.get("fluid").isJsonObject()) return false;
            JsonObject ef = expected.getAsJsonObject("fluid");
            JsonObject af = actual.getAsJsonObject("fluid");
            if (ef.has("kind") && !ef.get("kind").getAsString().equals(af.get("kind").getAsString())) return false;
            if (!ef.has("amount") || ef.get("amount").getAsInt() != af.get("amount").getAsInt()) return false;
            if (!ef.has("falling") || ef.get("falling").getAsBoolean() != af.get("falling").getAsBoolean()) return false;
            if (!ef.has("source") || ef.get("source").getAsBoolean() != af.get("source").getAsBoolean()) return false;
        }
        return true;
    }

    private static JsonObject shapedJson(String id, ShapedRecipe recipe, ItemStack result) {
        int width = recipe.getWidth();
        int height = recipe.getHeight();
        JsonArray ingredients = new JsonArray();
        List<Ingredient> list = recipe.getIngredients();
        for (int i = 0; i < list.size(); i++) {
            Ingredient ing = list.get(i);
            if (ing.isEmpty()) continue;
            JsonObject e = new JsonObject();
            e.addProperty("slot", i);
            e.add("items", itemsOf(ing));
            e.addProperty("count", 1);
            ingredients.add(e);
        }
        return recipeJson(id, "crafting_shaped", result, width > 2 || height > 2, ingredients, width, height, null);
    }

    private static JsonObject shapelessJson(String id, ShapelessRecipe recipe, ItemStack result) {
        JsonArray ingredients = new JsonArray();
        for (Ingredient ing : recipe.getIngredients()) {
            if (ing.isEmpty()) continue;
            JsonObject e = new JsonObject();
            e.add("items", itemsOf(ing));
            e.addProperty("count", 1);
            ingredients.add(e);
        }
        return recipeJson(id, "crafting_shapeless", result, recipe.getIngredients().size() > 4, ingredients, null, null, null);
    }

    private static boolean ingredientMatches(AbstractCookingRecipe recipe, ItemStack probe) {
        return ingredientMatchesAny(recipe, probe);
    }

    private static boolean ingredientMatchesAny(Recipe<?> recipe, ItemStack probe) {
        for (Ingredient ing : recipe.getIngredients()) {
            if (!ing.isEmpty() && ing.test(probe)) return true;
        }
        return false;
    }

    private static String recipeTypeId(Recipe<?> recipe) {
        ResourceLocation key = BuiltInRegistries.RECIPE_TYPE.getKey(recipe.getType());
        return key == null ? "unknown" : key.toString();
    }

    private static JsonObject genericRecipeJson(String id, Recipe<?> recipe, ItemStack result) {
        JsonArray ingredients = new JsonArray();
        for (Ingredient ing : recipe.getIngredients()) {
            if (ing.isEmpty()) continue;
            JsonObject e = new JsonObject();
            e.add("items", itemsOf(ing));
            e.addProperty("count", 1);
            ingredients.add(e);
        }
        String rType = recipeTypeId(recipe);
        JsonObject o = recipeJson(id, rType, result, false, ingredients, null, null, null);
        o.addProperty("recipe_type", rType);
        return o;
    }

    private static JsonObject cookingJson(String id, AbstractCookingRecipe recipe, ItemStack result) {
        JsonArray ingredients = new JsonArray();
        for (Ingredient ing : recipe.getIngredients()) {
            if (ing.isEmpty()) continue;
            JsonObject e = new JsonObject();
            e.add("items", itemsOf(ing));
            e.addProperty("count", 1);
            ingredients.add(e);
        }
        String rType = recipeTypeId(recipe);
        String kind = recipe.getType() == RecipeType.SMELTING ? "smelting"
                : recipe.getType() == RecipeType.BLASTING ? "blasting"
                : recipe.getType() == RecipeType.SMOKING ? "smoking" : rType;
        JsonObject o = recipeJson(id, kind, result, false, ingredients, null, null, recipe.getCookingTime());
        o.addProperty("recipe_type", rType);
        return o;
    }

    private static JsonObject recipeJson(String id, String kind, ItemStack result, boolean requiresTable,
                                         JsonArray ingredients, Integer width, Integer height, Integer cookingTicks) {
        JsonObject o = new JsonObject();
        o.addProperty("id", id);
        o.addProperty("kind", kind);
        JsonObject res = new JsonObject();
        res.addProperty("item", itemId(result));
        res.addProperty("count", result.getCount());
        o.add("result", res);
        o.addProperty("requires_table", requiresTable);
        if (width != null) o.addProperty("width", width);
        if (height != null) o.addProperty("height", height);
        o.add("ingredients", ingredients);
        if (cookingTicks != null) o.addProperty("cooking_ticks", cookingTicks);
        return o;
    }

    private static JsonArray itemsOf(Ingredient ingredient) {
        JsonArray arr = new JsonArray();
        for (ItemStack stack : ingredient.getItems()) {
            if (!stack.isEmpty()) {
                arr.add(itemId(stack));
            }
        }
        return arr;
    }

    private static JsonObject fuelJson() {
        JsonObject fuel = new JsonObject();
        for (Map.Entry<Item, Integer> e : net.minecraft.world.level.block.entity.AbstractFurnaceBlockEntity.getFuel().entrySet()) {
            ResourceLocation id = BuiltInRegistries.ITEM.getKey(e.getKey());
            if (id != null) {
                fuel.addProperty(id.toString(), e.getValue());
            }
        }
        return fuel;
    }

    private static void stream(HttpExchange ex) throws IOException {
        if (!authorized(ex)) {
            send(ex, 401, error("unauthorized"));
            return;
        }
        StreamHub h = hub;
        MinecraftServer s = ObserverMod.server;
        if (h == null || s == null) {
            send(ex, 503, error("stream not ready"));
            return;
        }
        Map<String, String> q = parseQuery(ex.getRequestURI().getRawQuery());
        String requested = q.get("player");
        String playerName;
        try {
            // getPlayerList is server-thread state; read it through the existing entry point,
            // then keep registration, headers and queue order unchanged.
            playerName = onServer(() -> {
                MinecraftServer current = ObserverMod.server;
                if (current == null) return null;
                ServerPlayer player = requested != null
                        ? current.getPlayerList().getPlayerByName(requested)
                        : (current.getPlayerList().getPlayers().isEmpty() ? null : current.getPlayerList().getPlayers().get(0));
                return player == null ? null : player.getName().getString();
            });
        } catch (Exception e) {
            send(ex, 503, error("stream player lookup failed"));
            return;
        }
        if (playerName == null) {
            send(ex, 503, error("no player for stream"));
            return;
        }
        // epoch/seq are the client's cursor. Absent epoch means "no cursor": stream live only.
        long epoch = parseLong(q.get("epoch"), -1L);
        long since = parseLong(q.get("seq"), -1L);
        // Register (and queue the authoritative boundary) BEFORE the headers reach the client:
        // otherwise a snapshot taken on the boundary could race a private frame published in
        // the window between headers and registration and lose it forever.
        StreamHub.Client client = h.register(playerName, () -> replayPlan(playerName, epoch, since));
        try {
            if (client.isDead()) {
                return;
            }
            ex.getResponseHeaders().add("Content-Type", "text/event-stream; charset=utf-8");
            ex.getResponseHeaders().add("Cache-Control", "no-cache");
            ex.getResponseHeaders().add("Connection", "keep-alive");
            ex.sendResponseHeaders(200, 0);
            client.attach(ex.getResponseBody());
            client.await();
        } finally {
            h.unregister(client);
        }
    }

    // ---- stream replay ----

    /**
     * Cursor decision plus gap replay, evaluated under the hub's fan-out lock. A stale
     * cursor asks for a full resync; a valid one replays the missed block frames, so
     * changes that happened while the client was away are not silently lost.
     */
    private static StreamHub.ReplayPlan replayPlan(String player, long requestedEpoch, long sinceSeq) {
        long epoch = ObserverMod.events.epoch();
        long latest = ObserverMod.events.latestSeq();
        String reset = ObserverMod.events.cursorResetReason(requestedEpoch, sinceSeq);
        if (reset != null) {
            return new StreamHub.ReplayPlan(epoch, latest, reset, List.of());
        }
        if (sinceSeq < 0) {
            // Fresh attach: the boundary is the snapshot point; there is no gap to replay.
            return new StreamHub.ReplayPlan(epoch, latest, "subscribed", List.of());
        }
        List<EventLog.BlockChange> missed = ObserverMod.events.since(sinceSeq, StreamHub.MAX_QUEUE);
        if (missed.size() >= StreamHub.MAX_QUEUE) {
            return new StreamHub.ReplayPlan(epoch, latest, "gap_too_large", List.of());
        }
        List<String> frames = new java.util.ArrayList<>(missed.size());
        for (EventLog.BlockChange change : missed) {
            if (change.audience().contains(player)) {
                frames.add(StreamHub.frame("block_changed", JsonViews.blockChange(change).toString()));
            }
        }
        // The boundary carries the resumed cursor, so replay frames (> sinceSeq) stay usable.
        return new StreamHub.ReplayPlan(epoch, sinceSeq, "subscribed", frames);
    }

    // ---- helpers ----

    private static JsonArray inventoryJson(ServerPlayer p) {
        JsonArray arr = new JsonArray();
        var inv = p.getInventory();
        for (int i = 0; i < inv.getContainerSize(); i++) {
            ItemStack st = inv.getItem(i);
            if (st.isEmpty()) {
                continue;
            }
            JsonObject it = JsonViews.item(st);
            if (it != null) {
                it.addProperty("inv_slot", i);
                arr.add(it);
            }
        }
        return arr;
    }

    private static String itemId(ItemStack stack) {
        ResourceLocation rl = BuiltInRegistries.ITEM.getKey(stack.getItem());
        return rl == null ? "unknown" : rl.toString();
    }

    private static String normalize(String id) {
        return id.contains(":") ? id : "minecraft:" + id;
    }

    /**
     * True when every chunk touching the box (plus the one-block exposure skirt) is loaded.
     * Reads use {@code level.isLoaded}, which never forces chunk generation.
     */
    private static boolean chunksLoaded(ServerLevel level, int[] min, int[] max) {
        int y = Math.max(level.getMinBuildHeight(), Math.min(level.getMaxBuildHeight() - 1, min[1]));
        int cx0 = (min[0] - 1) >> 4;
        int cx1 = (max[0] + 1) >> 4;
        int cz0 = (min[2] - 1) >> 4;
        int cz1 = (max[2] + 1) >> 4;
        BlockPos.MutableBlockPos probe = new BlockPos.MutableBlockPos();
        for (int cx = cx0; cx <= cx1; cx++) {
            for (int cz = cz0; cz <= cz1; cz++) {
                if (!level.isLoaded(probe.set(cx << 4, y, cz << 4))) {
                    return false;
                }
            }
        }
        return true;
    }

    private static ServerPlayer resolvePlayer(MinecraftServer s, JsonObject req, Map<String, String> q) {
        if (s == null) {
            return null;
        }
        String name = str(req, "player", q.get("player"));
        if (name == null && req.has("scope") && req.get("scope").isJsonObject()) {
            JsonObject sc = req.getAsJsonObject("scope");
            if (sc.has("player")) {
                name = sc.get("player").getAsString();
            }
        }
        if (name != null) {
            return s.getPlayerList().getPlayerByName(name);
        }
        List<ServerPlayer> players = s.getPlayerList().getPlayers();
        return players.isEmpty() ? null : players.get(0);
    }

    private static int[] resolveCenter(JsonObject scope, ServerPlayer player) {
        if (scope.has("center")) {
            int[] c = new int[3];
            readVec(scope.getAsJsonArray("center"), c);
            return c;
        }
        if (player != null) {
            return new int[] {(int) Math.floor(player.getX()), (int) Math.floor(player.getY()), (int) Math.floor(player.getZ())};
        }
        return new int[] {0, 64, 0};
    }

    private static Vec3 readVec3(JsonArray a, Vec3 fallback) {
        if (a == null || a.size() < 3) {
            return fallback;
        }
        return new Vec3(a.get(0).getAsDouble(), a.get(1).getAsDouble(), a.get(2).getAsDouble());
    }

    private static void readVec(JsonArray a, int[] out) {
        if (a == null) {
            return;
        }
        for (int i = 0; i < Math.min(3, a.size()); i++) {
            out[i] = a.get(i).getAsInt();
        }
    }

    private static Set<String> stringSet(JsonArray a) {
        Set<String> s = new HashSet<>();
        if (a != null) {
            for (JsonElement e : a) {
                s.add(e.getAsString());
            }
        }
        return s;
    }

    private static String str(JsonObject o, String key, String def) {
        return o.has(key) && !o.get(key).isJsonNull() ? o.get(key).getAsString() : def;
    }

    private static String readBody(HttpExchange ex) throws IOException {
        try (InputStream in = ex.getRequestBody()) {
            return new String(in.readAllBytes(), StandardCharsets.UTF_8);
        }
    }

    private static Map<String, String> parseQuery(String raw) {
        Map<String, String> m = new HashMap<>();
        if (raw == null || raw.isEmpty()) {
            return m;
        }
        for (String pair : raw.split("&")) {
            int i = pair.indexOf('=');
            if (i < 0) {
                m.put(dec(pair), "");
            } else {
                m.put(dec(pair.substring(0, i)), dec(pair.substring(i + 1)));
            }
        }
        return m;
    }

    private static String dec(String s) {
        return URLDecoder.decode(s, StandardCharsets.UTF_8);
    }

    private static long parseLong(String v, long def) {
        try {
            return Long.parseLong(v);
        } catch (RuntimeException e) {
            return def;
        }
    }
}
