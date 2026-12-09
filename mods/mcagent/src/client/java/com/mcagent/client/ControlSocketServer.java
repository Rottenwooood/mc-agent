package com.mcagent.client;

import com.google.gson.Gson;
import com.google.gson.JsonObject;
import com.google.gson.JsonParser;
import net.minecraft.client.Minecraft;

import java.io.BufferedReader;
import java.io.BufferedWriter;
import java.io.IOException;
import java.io.InputStreamReader;
import java.io.OutputStreamWriter;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.nio.charset.StandardCharsets;
import java.util.concurrent.BlockingQueue;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.LinkedBlockingQueue;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;

/** Local TCP JSON-Lines control channel for the v2 thin ClientMod BodyPort (spec §4.2). */
public final class ControlSocketServer {

    private static final Gson GSON = new Gson();

    private final Minecraft mc;
    private final ControlDispatcher dispatcher;
    private final PlayerActions actions;
    private final int port;
    private ServerSocket server;
    private Thread thread;
    private Thread writerThread;
    private record OutFrame(long connection, String line) {}
    private final BlockingQueue<OutFrame> outbox = new LinkedBlockingQueue<>();
    private volatile BufferedWriter writer;
    private volatile long connectionId = 0;
    private final AtomicBoolean running = new AtomicBoolean(false);

    public ControlSocketServer(int port, Minecraft mc, ControlDispatcher dispatcher, PlayerActions actions) {
        this.port = port;
        this.mc = mc;
        this.dispatcher = dispatcher;
        this.actions = actions;
    }

    public String address() {
        return "127.0.0.1:" + port;
    }

    public synchronized void start() {
        if (running.get()) return;
        try {
            server = new ServerSocket(port, 1, InetAddress.getByName("127.0.0.1"));
            running.set(true);
            thread = new Thread(this::acceptLoop, "mcagent-control-socket");
            thread.setDaemon(true);
            thread.start();
            writerThread = new Thread(this::writeLoop, "mcagent-control-writer");
            writerThread.setDaemon(true);
            writerThread.start();
            ClientControllerMod.LOGGER.info("[mcagent] control socket at {}", address());
        } catch (IOException e) {
            ClientControllerMod.LOGGER.error("[mcagent] failed to start control socket", e);
        }
    }

    public synchronized void stop() {
        running.set(false);
        try {
            if (server != null) server.close();
        } catch (IOException ignored) {
        }
        server = null;
        connectionId += 1;
        writer = null;
        outbox.clear();
        if (writerThread != null) writerThread.interrupt();
        writerThread = null;
    }

    private void writeLoop() {
        while (running.get()) {
            try {
                OutFrame frame = outbox.poll(250, TimeUnit.MILLISECONDS);
                if (frame == null) continue;
                if (frame.connection() != connectionId) continue;
                BufferedWriter out = writer;
                if (out == null) continue;
                out.write(frame.line());
                out.write('\n');
                out.flush();
            } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
                return;
            } catch (IOException ignored) {
                // A slow/dead peer must never block the Minecraft thread; the next write may recover.
            }
        }
    }

    private void acceptLoop() {
        while (running.get()) {
            try (Socket socket = server.accept()) {
                socket.setTcpNoDelay(true);
                handle(socket);
            } catch (IOException e) {
                if (running.get()) {
                    ClientControllerMod.LOGGER.warn("[mcagent] control socket accept/read failed", e);
                }
            }
        }
    }

    private void handle(Socket socket) throws IOException {
        BufferedReader in = new BufferedReader(new InputStreamReader(socket.getInputStream(), StandardCharsets.UTF_8));
        BufferedWriter out = new BufferedWriter(new OutputStreamWriter(socket.getOutputStream(), StandardCharsets.UTF_8));
        long conn = ++connectionId;
        outbox.clear();
        writer = out;
        try {
            String line;
            while (running.get() && (line = in.readLine()) != null) {
                if (line.isBlank()) continue;
                JsonObject frame;
                try {
                    frame = JsonParser.parseString(line).getAsJsonObject();
                } catch (RuntimeException e) {
                    send(error(0, "bad json"), conn);
                    continue;
                }
                int id = frame.has("id") ? frame.get("id").getAsInt() : 0;
                String op = frame.has("op") ? frame.get("op").getAsString() : "";
                JsonObject args = frame.has("args") && frame.get("args").isJsonObject()
                        ? frame.getAsJsonObject("args") : new JsonObject();
                if ("motion.stop".equals(op)) {
                    if (id != 0) {
                        send(error(id, "motion.stop requires id=0"), conn);
                        continue;
                    }
                    // A stop is a barrier: do not read/dispatch the next request until the
                    // client thread has cancelled the active task and enqueued this ACK.
                    dispatcher.requestStop();
                    CountDownLatch acked = new CountDownLatch(1);
                    mc.execute(() -> {
                        try {
                            dispatcher.cancelActive();
                            actions.stopMotion();
                            JsonObject ack = new JsonObject();
                            ack.addProperty("id", 0);
                            JsonObject receipt = new JsonObject();
                            receipt.addProperty("accepted", true);
                            receipt.addProperty("code", "ok");
                            receipt.addProperty("detail", "motion stopped");
                            ack.add("receipt", receipt);
                            send(ack, conn);
                        } finally {
                            acked.countDown();
                        }
                    });
                    boolean confirmed;
                    try {
                        confirmed = acked.await(2000, TimeUnit.MILLISECONDS);
                    } catch (InterruptedException e) {
                        Thread.currentThread().interrupt();
                        confirmed = false;
                    }
                    if (!confirmed) {
                        // The ACK may be produced later; close this connection so a stale ACK
                        // can never be mistaken for the next stop's confirmation.
                        try {
                            socket.close();
                        } catch (IOException ignored) {
                        }
                        return;
                    }
                    continue;
                }
                dispatch(id, op, args, conn);
            }
        } finally {
            if (writer == out) writer = null;
            dispatcher.requestStop();
            mc.execute(() -> {
                dispatcher.cancelActive();
                actions.stopMotion();
            });
        }
    }

    private void dispatch(int id, String op, JsonObject args, long conn) {
        mc.execute(() -> {
            try {
                switch (op) {
                    case "vision.mark" -> {
                        FrameRing.mark(args.has("count") ? args.get("count").getAsInt() : 1);
                        inline(id, Wire.accepted("capture requested"), conn);
                    }
                    case "vision.frame" -> FrameRing.query(args).thenAccept(r -> inline(id, r, conn));
                    case "motion.aim" -> inline(id, actions.bodyAim(args), conn);
                    case "motion.steer" -> task(id, actions.steerTask(steerArgs(args)), conn);
                    case "motion.stream" -> task(id, actions.streamTask(args), conn);
                    case "motion.walk" -> task(id, actions.gotoTask(walkArgs(args)), conn);
                    case "motion.track" -> task(id, actions.bodyTrack(args), conn);
                    case "hand.select" -> inline(id, actions.bodySelect(args), conn);
                    case "hand.mine" -> task(id, actions.bodyMine(args), conn);
                    case "hand.useBlock" -> inline(id, actions.bodyUseBlock(args), conn);
                    case "hand.useEntity" -> inline(id, actions.bodyUseEntity(args), conn);
                    case "hand.attack" -> inline(id, actions.bodyAttack(args), conn);
                    case "hand.hold" -> task(id, actions.bodyHold(args), conn);
                    case "window.click" -> inline(id, actions.bodyWindowClick(args), conn);
                    case "window.button" -> inline(id, actions.bodyWindowButton(args), conn);
                    case "window.rename" -> inline(id, actions.bodyWindowRename(args), conn);
                    case "window.trade" -> inline(id, actions.bodyWindowTrade(args), conn);
                    case "window.close" -> inline(id, actions.closeContainer(args), conn);
                    case "session.state" -> inline(id, actions.bodyState(), conn);
                    case "session.respawn" -> inline(id, actions.respawn(), conn);
                    case "session.chat" -> inline(id, actions.chat(args), conn);
                    case "session.command" -> inline(id, actions.runCommand(args), conn);
                    case "session.join", "session.leave" -> inline(id,
                            Wire.rejected("error: session not controllable"), conn);
                    default -> inline(id, Wire.error("unknown op: " + op), conn);
                }
            } catch (Throwable e) {
                inline(id, Wire.error(e.getClass().getSimpleName() + ": " + e.getMessage()), conn);
            }
        });
    }

    private void task(int id, ControlTask task, long conn) {
        JsonObject busy = dispatcher.submit(task);
        if (busy != null) {
            send(receipt(id, busy), conn);
            return;
        }
        task.future().thenAccept(r -> send(receipt(id, r), conn));
    }

    private void inline(int id, JsonObject response, long conn) {
        send(receipt(id, response), conn);
    }

    private static JsonObject walkArgs(JsonObject args) {
        JsonObject out = args.deepCopy();
        if (out.has("range") && !out.get("range").isJsonPrimitive()) {
            out.addProperty("range", 1);
        }
        return out;
    }

    private static JsonObject steerArgs(JsonObject args) {
        JsonObject out = new JsonObject();
        com.google.gson.JsonArray controls = new com.google.gson.JsonArray();
        if (args.has("controls") && args.get("controls").isJsonObject()) {
            JsonObject flags = args.getAsJsonObject("controls");
            for (String name : new String[] {"forward", "back", "left", "right", "jump", "sprint", "sneak"}) {
                if (flags.has(name) && flags.get(name).getAsBoolean()) controls.add(name);
            }
        } else if (args.has("controls") && args.get("controls").isJsonArray()) {
            controls = args.getAsJsonArray("controls");
        }
        out.add("controls", controls);
        int ticks = args.has("maxTicks") ? args.get("maxTicks").getAsInt() : args.has("ticks") ? args.get("ticks").getAsInt() : 100;
        out.addProperty("durationMs", Math.max(50, ticks * 50));
        return out;
    }

    private static JsonObject receipt(int id, JsonObject raw) {
        JsonObject frame = new JsonObject();
        frame.addProperty("id", id);
        if (raw.has("error") && !raw.get("error").getAsString().isEmpty()) {
            JsonObject r = new JsonObject();
            r.addProperty("accepted", false);
            r.addProperty("code", "error");
            r.addProperty("detail", raw.get("error").getAsString());
            frame.add("receipt", r);
            return frame;
        }
        JsonObject receipt = new JsonObject();
        boolean accepted = !raw.has("accepted") || raw.get("accepted").getAsBoolean();
        String note = raw.has("note") ? raw.get("note").getAsString() : "";
        String explicitCode = raw.has("code") && raw.get("code").isJsonPrimitive() ? raw.get("code").getAsString() : null;
        receipt.addProperty("accepted", accepted);
        receipt.addProperty("code", explicitCode != null && !explicitCode.isEmpty() ? explicitCode : (accepted ? "ok" : code(note)));
        if (!note.isEmpty()) receipt.addProperty("detail", note);
        if (raw.has("blocker") && raw.get("blocker").isJsonObject()) {
            receipt.add("blocker", raw.getAsJsonObject("blocker"));
        }
        if (raw.has("result")) frame.add("result", raw.get("result"));
        frame.add("receipt", receipt);
        return frame;
    }

    private static JsonObject error(int id, String message) {
        JsonObject frame = new JsonObject();
        frame.addProperty("id", id);
        frame.addProperty("error", message);
        return frame;
    }

    private static String code(String note) {
        String lower = note.toLowerCase();
        for (String c : new String[] {"blocked_by", "out_of_reach", "no_path", "stalled", "invalid_window", "busy", "cancelled", "error"}) {
            if (lower.startsWith(c) || lower.contains(" " + c)) return c;
        }
        if (lower.contains("no path")) return "no_path";
        if (lower.contains("blocked by") || lower.contains("blocked_by")) return "blocked_by";
        if (lower.contains("out of reach") || lower.contains("out_of_reach")) return "out_of_reach";
        return "error";
    }

    private void send(JsonObject frame, long conn) {
        outbox.offer(new OutFrame(conn, GSON.toJson(frame)));
    }
}
