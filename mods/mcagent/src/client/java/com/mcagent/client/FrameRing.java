package com.mcagent.client;

import com.google.gson.JsonObject;
import com.mojang.blaze3d.platform.NativeImage;
import net.minecraft.client.Camera;
import net.minecraft.client.Minecraft;
import net.minecraft.client.Screenshot;
import net.minecraft.client.renderer.GameRenderer;
import net.minecraft.util.Mth;
import net.minecraft.world.phys.Vec3;

import java.awt.Graphics2D;
import java.awt.RenderingHints;
import java.awt.image.BufferedImage;
import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.util.Base64;
import java.util.LinkedHashMap;
import java.util.UUID;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

import javax.imageio.ImageIO;

public final class FrameRing {
    private record Frame(JsonObject metadata, byte[] png) {}
    private static final ExecutorService ENCODER = Executors.newSingleThreadExecutor(r -> {
        Thread t = new Thread(r, "mcagent-frame-encoder");
        t.setDaemon(true);
        return t;
    });
    private static final LinkedHashMap<String, Frame> FRAMES = new LinkedHashMap<>();
    private static final int CAPACITY = 64;
    private static final long BYTE_CAPACITY = 64L * 1024 * 1024;
    private static boolean autoCaptureEnabled;
    private static long bytes;
    private static CompletableFuture<Frame> pendingCapture;
    private static int requested;
    private static boolean inFlight;
    private static Vec3 previousPos;
    private static float previousYaw;
    private static float previousPitch;
    private static Object level;

    private FrameRing() {}

    static synchronized void mark(int count) {
        autoCaptureEnabled = true;
        requested = Math.max(requested, Math.max(1, Math.min(count, 3)));
        if (pendingCapture == null) pendingCapture = new CompletableFuture<>();
    }

    public static synchronized void rendered(GameRenderer renderer, float tickDelta, double fov) {
        Minecraft mc = Minecraft.getInstance();
        if (mc.level != level) {
            level = mc.level;
            FRAMES.clear();
            bytes = 0;
            previousPos = null;
            if (pendingCapture != null) pendingCapture.complete(null);
            pendingCapture = null;
            requested = 0;
        }
        Camera camera = renderer.getMainCamera();
        if (mc.level == null || mc.player == null || !camera.isInitialized() || camera.isDetached()
                || camera.getEntity() != mc.player || !Double.isFinite(fov) || fov <= 0 || fov >= 180) return;
        Vec3 pos = camera.getPosition();
        float yaw = camera.getYRot(), pitch = camera.getXRot();
        boolean threshold = autoCaptureEnabled && previousPos != null && (pos.distanceToSqr(previousPos) > 64
                || Math.abs(Mth.wrapDegrees(yaw - previousYaw)) > 60 || Math.abs(pitch - previousPitch) > 60);
        if (inFlight || (!threshold && requested == 0)) return;
        // Only requests registered before this readback may share this frame.
        CompletableFuture<Frame> target = pendingCapture == null ? new CompletableFuture<>() : pendingCapture;
        pendingCapture = null;
        if (requested > 0) requested--;
        inFlight = true;
        Object world = level;
        previousPos = pos;
        previousYaw = yaw;
        previousPitch = pitch;
        NativeImage image;
        try {
            image = Screenshot.takeScreenshot(mc.getMainRenderTarget());
        } catch (RuntimeException error) {
            inFlight = false;
            target.completeExceptionally(error);
            return;
        }
        JsonObject meta = new JsonObject();
        meta.addProperty("frameId", UUID.randomUUID().toString());
        meta.addProperty("tick", mc.level.getGameTime());
        meta.addProperty("capturedAt", System.currentTimeMillis());
        meta.addProperty("dim", mc.level.dimension().location().toString());
        double eyeHeight = mc.player.getEyeHeight();
        meta.add("pos", Wire.vec(pos.x, pos.y - eyeHeight, pos.z));
        meta.addProperty("eyeHeight", eyeHeight);
        meta.addProperty("yaw", yaw);
        meta.addProperty("pitch", pitch);
        meta.addProperty("fov", fov);
        meta.addProperty("width", image.getWidth());
        meta.addProperty("height", image.getHeight());
        ENCODER.execute(() -> {
            try (image) {
                Frame frame = new Frame(meta, image.asByteArray());
                synchronized (FrameRing.class) {
                    if (world != level) {
                        target.complete(null);
                        return;
                    }
                    FRAMES.put(meta.get("frameId").getAsString(), frame);
                    bytes += frame.png.length;
                    while (FRAMES.size() > CAPACITY || bytes > BYTE_CAPACITY) {
                        String first = FRAMES.keySet().iterator().next();
                        bytes -= FRAMES.remove(first).png.length;
                    }
                    target.complete(frame);
                }
            } catch (Exception e) {
                target.completeExceptionally(e);
            } finally {
                synchronized (FrameRing.class) { inFlight = false; }
            }
        });
    }

    static CompletableFuture<JsonObject> query(JsonObject args) {
        String id = args.has("frameId") ? args.get("frameId").getAsString() : "latest";
        CompletableFuture<Frame> source;
        synchronized (FrameRing.class) {
            if (args.has("capture") && args.get("capture").getAsBoolean()) {
                mark(1);
                source = pendingCapture;
            } else if ("latest".equals(id)) {
                Frame last = null;
                for (Frame frame : FRAMES.values()) last = frame;
                source = CompletableFuture.completedFuture(last);
            } else source = CompletableFuture.completedFuture(FRAMES.get(id));
        }
        return source.copy().orTimeout(1200, java.util.concurrent.TimeUnit.MILLISECONDS)
                .thenApplyAsync(frame -> {
                    if (frame == null) return Wire.rejected("frame not available");
                    try {
                        JsonObject result = frame.metadata.deepCopy();
                        if (!args.has("metadataOnly") || !args.get("metadataOnly").getAsBoolean()) {
                            result.addProperty("image", Base64.getEncoder().encodeToString(image(frame, args)));
                        }
                        JsonObject out = Wire.accepted("frame");
                        out.add("result", result);
                        return out;
                    } catch (Exception e) {
                        return Wire.rejected(e.getMessage());
                    }
                }, ENCODER).exceptionally(e -> Wire.rejected("frame unavailable: " + e.getMessage()));
    }

    private static byte[] image(Frame frame, JsonObject args) throws IOException {
        if (!args.has("region") && !args.has("low")) return frame.png;
        BufferedImage image = ImageIO.read(new ByteArrayInputStream(frame.png));
        if (args.has("region")) {
            var r = args.getAsJsonObject("region");
            int x = r.get("x").getAsInt(), y = r.get("y").getAsInt();
            int w = r.get("w").getAsInt(), h = r.get("h").getAsInt();
            if (x < 0 || y < 0 || w <= 0 || h <= 0 || w > image.getWidth() - x || h > image.getHeight() - y) {
                throw new IllegalArgumentException("crop outside frame");
            }
            image = image.getSubimage(x, y, w, h);
        }
        if (args.has("low") && args.get("low").getAsBoolean()) {
            double factor = Math.min(1.0, 352.0 / Math.max(image.getWidth(), image.getHeight()));
            var small = new BufferedImage(Math.max(1, (int) (image.getWidth() * factor)),
                    Math.max(1, (int) (image.getHeight() * factor)), BufferedImage.TYPE_INT_RGB);
            Graphics2D g = small.createGraphics();
            try {
                g.setRenderingHint(RenderingHints.KEY_INTERPOLATION, RenderingHints.VALUE_INTERPOLATION_BILINEAR);
                g.drawImage(image, 0, 0, small.getWidth(), small.getHeight(), null);
            } finally { g.dispose(); }
            image = small;
        }
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        ImageIO.write(image, "png", out);
        return out.toByteArray();
    }
}
