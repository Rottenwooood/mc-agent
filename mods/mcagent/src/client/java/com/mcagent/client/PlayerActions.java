package com.mcagent.client;

import com.google.gson.JsonArray;
import com.google.gson.JsonObject;
import net.minecraft.client.Minecraft;
import net.minecraft.client.multiplayer.ClientLevel;
import net.minecraft.client.player.LocalPlayer;
import net.minecraft.core.BlockPos;
import net.minecraft.core.Direction;
import net.minecraft.world.InteractionHand;
import net.minecraft.world.InteractionResult;
import net.minecraft.world.entity.Entity;
import net.minecraft.world.inventory.ClickType;
import net.minecraft.network.protocol.game.ServerboundMovePlayerPacket;
import net.minecraft.network.protocol.game.ServerboundPlayerCommandPacket;
import net.minecraft.network.protocol.game.ServerboundRenameItemPacket;
import net.minecraft.network.protocol.game.ServerboundSelectTradePacket;
import net.minecraft.world.phys.BlockHitResult;
import net.minecraft.world.phys.EntityHitResult;
import net.minecraft.world.phys.HitResult;
import net.minecraft.world.phys.Vec3;

import java.util.ArrayList;
import java.util.List;

import com.mcagent.client.mixin.PlayerAccessor;

/**
 * The player-legal primitive set implemented against the real client's own interaction manager,
 * inventory and menus. Everything here runs on the client thread; multi-tick primitives are
 * expressed as {@link ControlTask}s stepped by {@link ControlDispatcher}.
 */
public final class PlayerActions {
    private long streamTailUntil;
    private String streamHand = "none";
    private BlockPos streamDig;
    private boolean streamUseDone;

    private static final int DEFAULT_MAX_NODES = 20000;
    private static final int MAX_NODES_LIMIT = 60000;
    private static final long DEFAULT_THINK_TIMEOUT_MS = 300;
    private static final long MAX_THINK_TIMEOUT_MS = 5000;

    private final Minecraft mc;
    private final ControlledInput input;

    public PlayerActions(Minecraft mc, ControlledInput input) {
        this.mc = mc;
        this.input = input;
    }

    public ControlledInput input() {
        return input;
    }

    /** Install the controller input on the local player (idempotent). */
    public void ensureInput() {
        streamTailUntil = 0;
        LocalPlayer p = mc.player;
        if (p != null && p.input != input) {
            input.reset();
            p.input = input;
        }
    }

    /** Restore ordinary keyboard input when the controller is idle (so a human can still play). */
    public void releaseInput() {
        LocalPlayer p = mc.player;
        if (p != null && p.input == input) {
            input.reset();
            p.setSprinting(false);
            p.input = new net.minecraft.client.player.KeyboardInput(mc.options);
        }
    }

    /**
     * Propagate the controller's jump intent. {@code LivingEntity.aiStep} jumps off the
     * {@code jumping} field, which the local player sets from {@code input.jumping}; in
     * multiplayer that copy does not run, so we set it explicitly (a public API).
     */
    public void syncJump() {
        LocalPlayer p = mc.player;
        if (p != null && input.jumping) {
            p.setJumping(true);
        }
    }

    private Integer expectedWindow(JsonObject args) {
        return args.has("expectedWindowId") && !args.get("expectedWindowId").isJsonNull()
            ? args.get("expectedWindowId").getAsInt() : null;
    }

    private boolean windowMatches(LocalPlayer p, JsonObject args) {
        Integer expected = expectedWindow(args);
        return expected == null || p.containerMenu.containerId == expected;
    }

    private LocalPlayer p() {
        LocalPlayer p = mc.player;
        if (p == null || mc.level == null) {
            throw new IllegalStateException("no player in world");
        }
        return p;
    }

    // ---------------------------------------------------------------- helpers

    private Entity entityById(int id) {
        return mc.level == null ? null : mc.level.getEntity(id);
    }

    private static BlockPos readPos(JsonObject args) {
        JsonArray a = args.getAsJsonArray("pos");
        return new BlockPos(a.get(0).getAsInt(), a.get(1).getAsInt(), a.get(2).getAsInt());
    }

    private static Vec3 readVec3(JsonObject args, String key) {
        JsonArray a = args.getAsJsonArray(key);
        if (a == null || a.size() < 3) {
            return null;
        }
        return new Vec3(a.get(0).getAsDouble(), a.get(1).getAsDouble(), a.get(2).getAsDouble());
    }

    private static int optInt(JsonObject o, String k, int def) {
        return o.has(k) && !o.get(k).isJsonNull() ? o.get(k).getAsInt() : def;
    }

    private static long optLong(JsonObject o, String k, long def) {
        return o.has(k) && !o.get(k).isJsonNull() ? o.get(k).getAsLong() : def;
    }

    private static String optStr(JsonObject o, String k, String def) {
        return o.has(k) && !o.get(k).isJsonNull() ? o.get(k).getAsString() : def;
    }

    // ---------------------------------------------------------------- movement (inline)

    public JsonObject respawn() {
        LocalPlayer p = mc.player;
        if (p != null && p.isDeadOrDying()) {
            p.respawn();
            mc.setScreen(null);
            return Wire.accepted("respawned");
        }
        return Wire.accepted("not dead");
    }

    public JsonObject stopMotion() {
        streamTailUntil = 0;
        streamHand = "none";
        streamDig = null;
        streamUseDone = false;
        input.reset();
        LocalPlayer p = mc.player;
        if (p != null) {
            p.setSprinting(false);
            try {
                mc.gameMode.stopDestroyBlock();
            } catch (Throwable ignored) {
                // no-op
            }
            try {
                if (p.isUsingItem()) mc.gameMode.releaseUsingItem(p);
            } catch (Throwable ignored) {
                // no-op
            }
        }
        return Wire.accepted("motion stopped");
    }

    public boolean streamHolding() {
        if (streamTailUntil == 0) return false;
        if (mc.player != null && streamScreenAllowed() && System.nanoTime() < streamTailUntil) return true;
        stopMotion();
        return false;
    }

    private void dismissInventoryScreen() {
        if (mc.screen instanceof net.minecraft.client.gui.screens.inventory.InventoryScreen) {
            mc.setScreen(null);
        }
    }

    public ControlTask streamTask(JsonObject args) {
        dismissInventoryScreen();
        JsonArray chunks = args.getAsJsonArray("chunks");
        if (chunks == null || chunks.isEmpty() || chunks.size() > 80) throw new IllegalArgumentException("invalid motion chunks");
        int total = 0;
        for (var raw : chunks) {
            int n = raw.getAsJsonObject().get("ticks").getAsInt();
            if (n < 1 || n > 40 || (total += n) > 80) throw new IllegalArgumentException("invalid motion ticks");
        }
        boolean hold = args.has("holdTail") && args.get("holdTail").getAsBoolean();
        return new ControlTask("stream", 2000) {
            int index;
            int elapsed;

            @Override
            public boolean step() {
                streamTailUntil = 0;
                LocalPlayer p = mc.player;
                if (p == null || p.isDeadOrDying() || mc.gameMode == null || !streamScreenAllowed()) {
                    stopMotion();
                    complete(Wire.rejected("body not ready for motion stream"));
                    return true;
                }
                if (index == chunks.size()) {
                    if (hold) streamTailUntil = System.nanoTime() + 600_000_000L;
                    else stopMotion();
                    complete(Wire.accepted("stream batch complete"));
                    return true;
                }
                JsonObject chunk = chunks.get(index).getAsJsonObject();
                JsonObject keys = chunk.getAsJsonObject("keys");
                int ticks = chunk.get("ticks").getAsInt();
                input.move((down(keys, "forward") ? 1 : 0) - (down(keys, "back") ? 1 : 0),
                        (down(keys, "left") ? 1 : 0) - (down(keys, "right") ? 1 : 0));
                input.jumping = down(keys, "jump");
                input.shiftKeyDown = down(keys, "sneak");
                p.setSprinting(down(keys, "sprint"));
                if (chunk.has("slot")) p.getInventory().selected = chunk.get("slot").getAsInt();
                if (chunk.has("aim")) {
                    JsonObject aim = chunk.getAsJsonObject("aim");
                    if (aim.has("entityId")) {
                        Entity target = entityById(aim.get("entityId").getAsInt());
                        if (target == null || !target.isAlive()) {
                            stopMotion();
                            complete(Wire.rejected("out_of_reach", "stream target unavailable"));
                            return true;
                        }
                        aimAtEntity(p, target, false, 0, 0);
                    } else {
                        Vec3 target = readVec3(aim, "pos");
                        Aim.look(p, target.x, target.y, target.z);
                    }
                }
                if (chunk.has("yawDelta")) p.setYRot(p.getYRot() + chunk.get("yawDelta").getAsFloat() / ticks);
                if (chunk.has("pitchDelta")) p.setXRot(net.minecraft.util.Mth.clamp(
                        p.getXRot() + chunk.get("pitchDelta").getAsFloat() / ticks, -90, 90));
                boolean press = down(chunk, "press");
                String hand = press && elapsed > 0 ? "none" : optStr(chunk, "hand", "none");
                if (press && elapsed == 0) streamHand(p, "none");
                if ("use".equals(hand)) {
                    p.connection.send(new ServerboundMovePlayerPacket.Rot(p.getYRot(), p.getXRot(), p.onGround()));
                }
                streamHand(p, hand);
                markProgress();
                if (++elapsed == ticks) {
                    elapsed = 0;
                    index++;
                    if (index == chunks.size()) {
                        if (hold) streamTailUntil = System.nanoTime() + 600_000_000L;
                        else stopMotion();
                        complete(Wire.accepted("stream batch complete"));
                        return true;
                    }
                }
                return false;
            }

            @Override
            protected void onCancel() { stopMotion(); }
        };
    }

    private boolean streamScreenAllowed() {
        return mc.screen == null || (!mc.hasSingleplayerServer() && mc.screen instanceof net.minecraft.client.gui.screens.PauseScreen);
    }

    private static boolean down(JsonObject keys, String name) {
        return keys.has(name) && keys.get(name).getAsBoolean();
    }

    private void streamHand(LocalPlayer p, String next) {
        if (!next.equals(streamHand)) {
            if ("use".equals(streamHand) && p.isUsingItem()) mc.gameMode.releaseUsingItem(p);
            if ("attack".equals(streamHand)) mc.gameMode.stopDestroyBlock();
            streamDig = null;
            streamUseDone = false;
        }
        if ("use".equals(next) && !streamUseDone) {
            mc.gameRenderer.pick(1.0F);
            boolean handled = false;
            if (mc.hitResult instanceof BlockHitResult hit && hit.getType() == HitResult.Type.BLOCK) {
                InteractionResult res = mc.gameMode.useItemOn(p, InteractionHand.MAIN_HAND, hit);
                if (res.consumesAction()) {
                    if (res.shouldSwing()) p.swing(InteractionHand.MAIN_HAND);
                    handled = true;
                    streamUseDone = true;
                }
            }
            if (!handled) {
                InteractionResult itemRes = mc.gameMode.useItem(p, InteractionHand.MAIN_HAND);
                if (itemRes.consumesAction() || p.isUsingItem()) {
                    if (itemRes.shouldSwing()) p.swing(InteractionHand.MAIN_HAND);
                    streamUseDone = true;
                }
            }
        }
        if ("attack".equals(next)) {
            mc.gameRenderer.pick(1.0F);
            if (mc.hitResult instanceof BlockHitResult hit && hit.getType() == HitResult.Type.BLOCK) {
                if (hit.getBlockPos().equals(streamDig)) mc.gameMode.continueDestroyBlock(streamDig, hit.getDirection());
                else {
                    if (streamDig != null) mc.gameMode.stopDestroyBlock();
                    streamDig = hit.getBlockPos();
                    mc.gameMode.startDestroyBlock(streamDig, hit.getDirection());
                }
            } else {
                if (streamDig != null) mc.gameMode.stopDestroyBlock();
                streamDig = null;
                if (mc.hitResult instanceof EntityHitResult hit) mc.gameMode.attack(p, hit.getEntity());
            }
            p.swing(InteractionHand.MAIN_HAND);
        }
        streamHand = next;
    }

    // ---------------------------------------------------------------- inventory (inline)

    public JsonObject closeContainer(JsonObject args) {
        LocalPlayer p = mc.player;
        if (p == null) {
            return Wire.accepted("no player");
        }
        if (args != null && !windowMatches(p, args)) return Wire.rejected("invalid_window: window changed");
        if (p.containerMenu.containerId != 0) {
            ((PlayerAccessor) p).mcagent$closeContainer();
        }
        mc.setScreen(null);
        return Wire.accepted("closed");
    }

    // ---------------------------------------------------------------- meta (inline)

    public JsonObject chat(JsonObject args) {
        p().connection.sendChat(optStr(args, "message", ""));
        return Wire.accepted("chat sent");
    }

    public JsonObject runCommand(JsonObject args) {
        String cmd = optStr(args, "command", "");
        if (!cmd.startsWith("/")) {
            cmd = "/" + cmd;
        }
        p().connection.sendCommand(cmd.substring(1));
        return Wire.accepted("command sent");
    }

    // ---------------------------------------------------------------- menu click

    private void click(int containerId, int slot, int button, ClickType type) {
        mc.gameMode.handleInventoryMouseClick(containerId, slot, button, type, p());
    }

    private static Direction faceTowards(LocalPlayer p, BlockPos pos) {
        Vec3 c = new Vec3(pos.getX() + 0.5, pos.getY() + 0.5, pos.getZ() + 0.5);
        Vec3 eye = p.getEyePosition();
        double dx = c.x - eye.x;
        double dy = c.y - eye.y;
        double dz = c.z - eye.z;
        return Direction.getNearest(dx, dy, dz);
    }

    private static Vec3 faceCenter(BlockPos pos, Direction dir) {
        return new Vec3(pos.getX() + 0.5 + dir.getStepX() * 0.5,
                pos.getY() + 0.5 + dir.getStepY() * 0.5,
                pos.getZ() + 0.5 + dir.getStepZ() * 0.5);
    }

    // ================================================================ tasks

    public ControlTask gotoTask(JsonObject args) {
        dismissInventoryScreen();
        BlockPos goal = readPos(args);
        double range = args.has("range") && !args.get("range").isJsonNull() ? args.get("range").getAsDouble() : 1.0;
        int maxNodes = Math.min(MAX_NODES_LIMIT,
                Math.max(1, optInt(args, "maxNodes", DEFAULT_MAX_NODES)));
        long thinkTimeoutMs = Math.min(MAX_THINK_TIMEOUT_MS,
                Math.max(10, optLong(args, "thinkTimeoutMs", DEFAULT_THINK_TIMEOUT_MS)));
        boolean allowSprint = true;
        int maxDrop = 3;
        boolean allowWater = false;
        boolean allowSwim = false;
        if (args.has("profile") && args.get("profile").isJsonObject()) {
            JsonObject prof = args.getAsJsonObject("profile");
            if (prof.has("allowSprint") && !prof.get("allowSprint").isJsonNull()) {
                allowSprint = prof.get("allowSprint").getAsBoolean();
            }
            if (prof.has("maxDrop") && !prof.get("maxDrop").isJsonNull()) {
                maxDrop = Math.max(0, Math.min(4, prof.get("maxDrop").getAsInt()));
            }
            if (prof.has("allowWater") && !prof.get("allowWater").isJsonNull()) {
                allowWater = prof.get("allowWater").getAsBoolean();
            }
            if (prof.has("allowSwim") && !prof.get("allowSwim").isJsonNull()) {
                allowSwim = prof.get("allowSwim").getAsBoolean();
            }
        }
        long timeout = optLong(args, "timeoutMs", 15000);
        return new WalkTask(mc, input, "goto", timeout + 2000,
                (pl, lv) -> goal, range, maxNodes, thinkTimeoutMs,
                allowSprint, maxDrop, allowWater, allowSwim);
    }

public ControlTask steerTask(JsonObject args) {
        dismissInventoryScreen();
        List<String> controls = new ArrayList<>();
        JsonArray arr = args.getAsJsonArray("controls");
        if (arr != null) {
            for (int i = 0; i < arr.size(); i++) {
                controls.add(arr.get(i).getAsString());
            }
        }
        long duration = optLong(args, "durationMs", 500);
        return new ControlTask("steer", duration + 2000) {
            long end = System.currentTimeMillis() + duration;

            @Override
            public boolean step() {
                LocalPlayer p = mc.player;
                input.move(controls.contains("forward") ? 1 : controls.contains("back") ? -1 : 0,
                        controls.contains("left") ? 1 : controls.contains("right") ? -1 : 0);
                input.jumping = controls.contains("jump");
                input.shiftKeyDown = controls.contains("sneak");
                if (p != null) p.setSprinting(controls.contains("sprint"));
                if (System.currentTimeMillis() >= end) {
                    input.reset();
                    if (p != null) p.setSprinting(false);
                    complete(Wire.accepted("steered"));
                    return true;
                }
                return false;
            }

            @Override
            protected void onCancel() {
                input.reset();
                LocalPlayer p = mc.player;
                if (p != null) p.setSprinting(false);
            }
        };
    }

    public ControlTask digTask(JsonObject args, Direction preferredFace) {
        dismissInventoryScreen();
        BlockPos pos = readPos(args);
        return new ControlTask("dig", 20000) {
            final Digger digger = new Digger(mc);
            boolean started;

            @Override
            public boolean autoProgress() {
                return false;
            }

            @Override
            public boolean step() {
                LocalPlayer p = mc.player;
                ClientLevel level = mc.level;
                if (p == null || level == null) {
                    complete(Wire.rejected("no player"));
                    return true;
                }
                if (level.getBlockState(pos).isAir()) {
                    complete(started ? Wire.accepted("dig completed") : Wire.rejected("blocked_by", "blocked_by: no_hit"));
                    return true;
                }
                started = true;
                digger.setOnBreak(this::noteBroken);
                digger.goal(pos, preferredFace);
                if (digger.tick(p)) {
                    if (level.getBlockState(pos).isAir()) {
                        complete(Wire.accepted("dig completed"));
                    } else {
                        String reason = digger.reason();
                        String code = digger.code();
                        if ("no reachable face".equals(reason)) {
                            reason = "blocked_by: no reachable face";
                            code = "blocked_by";
                        }
                        JsonObject receipt = Wire.rejected(code, reason != null ? reason : "dig failed");
                        if (digger.blockerPos() != null) {
                            JsonObject blocker = new JsonObject();
                            blocker.add("pos", Wire.vec(digger.blockerPos().getX(), digger.blockerPos().getY(), digger.blockerPos().getZ()));
                            if (digger.blockerId() != null) blocker.addProperty("id", digger.blockerId());
                            receipt.add("blocker", blocker);
                        }
                        complete(receipt);
                    }
                    return true;
                }
                return false;
            }

            @Override
            protected void onCancel() {
                digger.stop();
            }
        };
    }

// ---------------------------------------------------------------- v2 BodyPort ops

    public JsonObject bodyAim(JsonObject args) {
        LocalPlayer p = p();
        JsonObject target = args.has("target") && args.get("target").isJsonObject()
                ? args.getAsJsonObject("target") : args;
        if (target.has("yaw") && target.has("pitch")) {
            p.setYRot(target.get("yaw").getAsFloat());
            p.setXRot(target.get("pitch").getAsFloat());
            return Wire.accepted("aimed");
        }
        // L1 resolves a Target to its cell center before dispatch. An explicit float Vec3
        // must stay exact; constructing a BlockPos here would round it.
        Vec3 pos = readVec3(target, "pos");
        if (pos == null) {
            return Wire.rejected("aim target has no pos");
        }
        Aim.look(p, pos.x, pos.y, pos.z);
        return Wire.accepted("aimed");
    }

    public JsonObject bodySelect(JsonObject args) {
        int slot = optInt(args, "slot", 0);
        if (slot < 0 || slot > 8) {
            return Wire.rejected("invalid hotbar slot");
        }
        p().getInventory().selected = slot;
        return Wire.accepted("selected");
    }

    public ControlTask bodyMine(JsonObject args) {
        return digTask(args, readFace(args));
    }

    private static Direction readFace(JsonObject args) {
        if (!args.has("face") || args.get("face").isJsonNull()) {
            return null;
        }
        if (args.get("face").isJsonPrimitive()) {
            return Direction.byName(args.get("face").getAsString());
        }
        if (args.get("face").isJsonArray()) {
            JsonArray f = args.getAsJsonArray("face");
            if (f.size() == 3) {
                return Direction.fromDelta(f.get(0).getAsInt(), f.get(1).getAsInt(), f.get(2).getAsInt());
            }
        }
        return null;
    }

    private static void setSneaking(LocalPlayer p, boolean sneak) {
        if (p.isShiftKeyDown() == sneak) {
            return;
        }
        // LocalPlayer reads the input flag, not the shared entity flag.
        p.input.shiftKeyDown = sneak;
        p.setShiftKeyDown(sneak);
        p.connection.send(new ServerboundPlayerCommandPacket(
                p, sneak ? ServerboundPlayerCommandPacket.Action.PRESS_SHIFT_KEY
                        : ServerboundPlayerCommandPacket.Action.RELEASE_SHIFT_KEY));
    }

    public JsonObject bodyUseBlock(JsonObject args) {
        dismissInventoryScreen();
        LocalPlayer p = p();
        BlockPos pos = readPos(args);
        Direction dir = faceTowards(p, pos);
        if (args.has("face") && args.get("face").isJsonPrimitive()) {
            Direction named = Direction.byName(args.get("face").getAsString());
            if (named != null) {
                dir = named;
            }
        } else if (args.has("face") && args.get("face").isJsonArray()) {
            JsonArray f = args.getAsJsonArray("face");
            Direction d = Direction.fromDelta(f.get(0).getAsInt(), f.get(1).getAsInt(), f.get(2).getAsInt());
            if (d != null) {
                dir = d;
            }
        }
        float u = 0.5F;
        float v = 0.5F;
        if (args.has("hitUv") && args.get("hitUv").isJsonArray()) {
            JsonArray uv = args.getAsJsonArray("hitUv");
            u = uv.get(0).getAsFloat();
            v = uv.get(1).getAsFloat();
        }
        InteractionHand hand = "off".equals(optStr(args, "hand", "main")) ? InteractionHand.OFF_HAND : InteractionHand.MAIN_HAND;
        boolean sneak = args.has("sneak") && args.get("sneak").getAsBoolean();
        Vec3 hit = faceCenter(pos, dir);
        // hitUv is a face-local cursor: x/z vary on top, y varies on sides.
        if (dir == Direction.UP || dir == Direction.DOWN) {
            hit = new Vec3(pos.getX() + u, pos.getY() + (dir == Direction.UP ? 1.0 : 0.0), pos.getZ() + v);
        } else if (dir == Direction.NORTH || dir == Direction.SOUTH) {
            hit = new Vec3(pos.getX() + u, pos.getY() + v, pos.getZ() + (dir == Direction.SOUTH ? 1.0 : 0.0));
        } else {
            hit = new Vec3(pos.getX() + (dir == Direction.EAST ? 1.0 : 0.0), pos.getY() + v, pos.getZ() + u);
        }
        boolean oldSneak = p.isShiftKeyDown();
        if (sneak) {
            setSneaking(p, true);
        }
        try {
            Aim.look(p, hit.x, hit.y, hit.z);
            // Placement orientation is evaluated with the server's player rotation; send it
            // before the use packet so stairs/slabs use the same yaw the client just selected.
            p.connection.send(new ServerboundMovePlayerPacket.Rot(p.getYRot(), p.getXRot(), p.onGround()));
            mc.gameMode.useItemOn(p, hand, new BlockHitResult(hit, dir, pos, false));
            p.swing(hand);
            return Wire.accepted("used block");
        } finally {
            if (sneak) {
                setSneaking(p, oldSneak);
            }
        }
    }

    public JsonObject bodyUseEntity(JsonObject args) {
        dismissInventoryScreen();
        LocalPlayer p = p();
        Entity e = entityById(args.get("entityId").getAsInt());
        if (e == null) {
            return Wire.rejected("entity not found");
        }
        InteractionHand hand = "off".equals(optStr(args, "hand", "main")) ? InteractionHand.OFF_HAND : InteractionHand.MAIN_HAND;
        boolean sneak = args.has("sneak") && args.get("sneak").getAsBoolean();
        boolean oldSneak = p.isShiftKeyDown();
        if (sneak) {
            setSneaking(p, true);
        }
        try {
            Aim.look(p, e.getX(), e.getY() + e.getBbHeight() * 0.5, e.getZ());
            mc.gameMode.interact(p, e, hand);
            p.swing(hand);
            return Wire.accepted("used entity");
        } finally {
            if (sneak) {
                setSneaking(p, oldSneak);
            }
        }
    }

    public JsonObject bodyAttack(JsonObject args) {
        dismissInventoryScreen();
        LocalPlayer p = p();
        Entity e = entityById(args.get("entityId").getAsInt());
        if (e == null) {
            return Wire.rejected("entity not found");
        }
        Entity target = e;
        if (e instanceof net.minecraft.world.entity.boss.enderdragon.EnderDragon dragon) {
            net.minecraft.world.entity.boss.EnderDragonPart best = null;
            double bestDist = Double.MAX_VALUE;
            for (var part : dragon.getSubEntities()) {
                double d = part.distanceToSqr(p);
                if (d < bestDist) {
                    bestDist = d;
                    best = part;
                }
            }
            if (best != null) target = best;
        }
        Aim.look(p, target.getX(), target.getY() + target.getBbHeight() * 0.5, target.getZ());
        mc.gameMode.attack(p, target);
        p.swing(InteractionHand.MAIN_HAND);
        return Wire.accepted("attacked");
    }

    public ControlTask bodyTrack(JsonObject args) {
        int id = args.get("entityId").getAsInt();
        int maxTicks = Math.max(1, optInt(args, "maxTicks", 100));
        boolean lead = "lead".equals(optStr(args, "aimMode", "center"));
        double speed = args.has("projectileSpeed") && !args.get("projectileSpeed").isJsonNull()
                ? args.get("projectileSpeed").getAsDouble() : 3.0;
        double gravity = args.has("gravity") && !args.get("gravity").isJsonNull()
                ? args.get("gravity").getAsDouble() : 0.05;
        return new ControlTask("track", maxTicks * 50L + 2000) {
            int n;

            @Override
            public boolean step() {
                LocalPlayer p = mc.player;
                if (p == null) {
                    complete(Wire.rejected("no player"));
                    return true;
                }
                Entity e = entityById(id);
                if (e == null) {
                    complete(Wire.rejected("out_of_reach", "track target unavailable"));
                    return true;
                }
                aimAtEntity(p, e, lead, speed, gravity);
                if (++n >= maxTicks) {
                    complete(Wire.accepted("tracked"));
                    return true;
                }
                return false;
            }
        };
    }

    public ControlTask bodyHold(JsonObject args) {
        dismissInventoryScreen();
        int maxTicks = Math.max(1, optInt(args, "maxTicks", 100));
        boolean off = "off".equals(optStr(args, "hand", "main"));
        JsonObject aim = args.has("aim") && args.get("aim").isJsonObject()
                ? args.getAsJsonObject("aim") : null;
        final Integer aimEntityId = aim != null && aim.has("entityId") && !aim.get("entityId").isJsonNull()
                ? aim.get("entityId").getAsInt() : null;
        final boolean aimLead = aim != null && "lead".equals(optStr(aim, "aimMode", "center"));
        final double aimSpeed = aim != null && aim.has("projectileSpeed") && !aim.get("projectileSpeed").isJsonNull()
                ? aim.get("projectileSpeed").getAsDouble() : 3.0;
        final double aimGravity = aim != null && aim.has("gravity") && !aim.get("gravity").isJsonNull()
                ? aim.get("gravity").getAsDouble() : 0.05;
        final double[] aimPos = aim != null && aim.has("pos") && aim.get("pos").isJsonArray()
                ? readVec3Array(aim.getAsJsonArray("pos")) : null;
        return new ControlTask("hold", maxTicks * 50L + 2000) {
            int n;
            boolean started;

            @Override
            public boolean step() {
                LocalPlayer p = mc.player;
                if (p == null) {
                    releaseUse(null);
                    complete(Wire.rejected("no player"));
                    return true;
                }
                if (aimEntityId != null) {
                    Entity e = entityById(aimEntityId);
                    if (e != null) {
                        aimAtEntity(p, e, aimLead, aimSpeed, aimGravity);
                        p.connection.send(new ServerboundMovePlayerPacket.Rot(p.getYRot(), p.getXRot(), p.onGround()));
                    }
                } else if (aimPos != null) {
                    Aim.look(p, aimPos[0], aimPos[1], aimPos[2]);
                    p.connection.send(new ServerboundMovePlayerPacket.Rot(p.getYRot(), p.getXRot(), p.onGround()));
                }
                if (!started) {
                    mc.gameMode.useItem(p, off ? InteractionHand.OFF_HAND : InteractionHand.MAIN_HAND);
                    started = true;
                }
                // Vanilla releases the active item each tick unless use remains held.
                mc.options.keyUse.setDown(p.isUsingItem());
                if (++n >= maxTicks) {
                    releaseUse(p);
                    complete(Wire.accepted("held"));
                    return true;
                }
                return false;
            }

            @Override
            protected void onCancel() {
                if (started) releaseUse(mc.player);
            }
        };
    }

    private static void aimAtEntity(LocalPlayer p, Entity e, boolean lead, double speed, double gravity) {
        if (lead) {
            Vec3 pred = Aim.predictIntercept(p, e, speed, gravity);
            Aim.look(p, pred.x, pred.y, pred.z);
        } else {
            Aim.look(p, e.getX(), e.getY() + e.getBbHeight() * 0.5, e.getZ());
        }
    }

    private static double[] readVec3Array(JsonArray arr) {
        if (arr == null || arr.size() != 3) return null;
        return new double[] { arr.get(0).getAsDouble(), arr.get(1).getAsDouble(), arr.get(2).getAsDouble() };
    }

    private void releaseUse(LocalPlayer p) {
        mc.options.keyUse.setDown(false);
        if (p != null && p.isUsingItem()) {
            mc.gameMode.releaseUsingItem(p);
        }
    }

    public JsonObject bodyWindowClick(JsonObject args) {
        LocalPlayer p = p();
        if (!windowMatches(p, args)) return Wire.rejected("invalid_window: window changed");
        // Player inventory edits (slot moves, distribute, 2x2 craft) open the client InventoryScreen
        // so the interaction is visually observable and matches vanilla client behavior.
        if (p.containerMenu.containerId == 0 && mc.screen == null) {
            mc.setScreen(new net.minecraft.client.gui.screens.inventory.InventoryScreen(p));
        }
        int slot = optInt(args, "menuSlot", -1);
        String mode = optStr(args, "mode", "left");
        int button = 0;
        ClickType type = ClickType.PICKUP;
        switch (mode) {
            case "left" -> { button = 0; type = ClickType.PICKUP; }
            case "right" -> { button = 1; type = ClickType.PICKUP; }
            case "shift_left" -> { button = 0; type = ClickType.QUICK_MOVE; }
            case "shift_right" -> { button = 1; type = ClickType.QUICK_MOVE; }
            case "swap_hotbar" -> { button = Math.max(0, Math.min(8, optInt(args, "hotbar", 0))); type = ClickType.SWAP; }
            case "drop_one" -> { button = 0; type = ClickType.THROW; }
            case "drop_stack" -> { button = 1; type = ClickType.THROW; }
            default -> { return Wire.rejected("invalid click mode"); }
        }
        click(p.containerMenu.containerId, slot, button, type);
        return Wire.accepted("clicked");
    }

    public JsonObject bodyWindowButton(JsonObject args) {
        LocalPlayer p = p();
        if (!windowMatches(p, args)) return Wire.rejected("invalid_window", "invalid_window: window changed");
        if (p.containerMenu.containerId == 0) {
            return Wire.rejected("invalid_window", "invalid_window: no open window");
        }
        mc.gameMode.handleInventoryButtonClick(p.containerMenu.containerId, optInt(args, "buttonId", 0));
        return Wire.accepted("button clicked");
    }

    public JsonObject bodyWindowRename(JsonObject args) {
        LocalPlayer p = p();
        if (!windowMatches(p, args)) return Wire.rejected("invalid_window", "invalid_window: window changed");
        if (p.containerMenu.containerId == 0) {
            return Wire.rejected("invalid_window", "invalid_window: no open window");
        }
        p.connection.send(new ServerboundRenameItemPacket(optStr(args, "text", "")));
        return Wire.accepted("renamed");
    }

    public JsonObject bodyWindowTrade(JsonObject args) {
        LocalPlayer p = p();
        if (!windowMatches(p, args)) return Wire.rejected("invalid_window", "invalid_window: window changed");
        if (p.containerMenu.containerId == 0) {
            return Wire.rejected("invalid_window", "invalid_window: no open window");
        }
        p.connection.send(new ServerboundSelectTradePacket(optInt(args, "index", 0)));
        return Wire.accepted("trade selected");
    }

    public JsonObject bodyState() {
        LocalPlayer p = mc.player;
        JsonObject o = new JsonObject();
        o.addProperty("connected", p != null && mc.level != null);
        o.addProperty("sessionControllable", false);
        o.addProperty("backend", "client-mod");
        o.addProperty("server", "client-mod");
        if (p != null) {
            o.addProperty("username", p.getGameProfile().getName());
        }
        return Wire.result(o);
    }
}
