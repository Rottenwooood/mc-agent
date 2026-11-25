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
    private final BlockingQueue<String> outbox = new LinkedBlockingQueue<>();
    private volatile BufferedWriter writer;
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
        outbox.clear();
        if (writerThread != null) writerThread.interrupt();
        writerThread = null;
    }

    private void writeLoop() {
        while (running.get()) {
            try {
                String line = outbox.poll(250, TimeUnit.MILLISECONDS);
                if (line == null) continue;
                BufferedWriter out = writer;
                if (out == null) continue;
                out.write(line);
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
        writer = out;
        try {
            String line;
            while (running.get() && (line = in.readLine()) != null) {
                if (line.isBlank()) continue;
                JsonObject frame;
                try {
                    frame = JsonParser.parseString(line).getAsJsonObject();
                } catch (RuntimeException e) {
                    send(error(0, "bad json"));
                    continue;
                }
                int id = frame.has("id") ? frame.get("id").getAsInt() : 0;
                String op = frame.has("op") ? frame.get("op").getAsString() : "";
                JsonObject args = frame.has("args") && frame.get("args").isJsonObject()
                        ? frame.getAsJsonObject("args") : new JsonObject();
                if (id == 0 && "motion.stop".equals(op)) {
                    mc.execute(() -> {
                        dispatcher.cancelActive();
                        actions.stopMotion();
                        JsonObject ack = new JsonObject();
                        ack.addProperty("id", 0);
                        JsonObject receipt = new JsonObject();
                        receipt.addProperty("accepted", true);
                        receipt.addProperty("code", "ok");
                        receipt.addProperty("detail", "motion stopped");
                        ack.add("receipt", receipt);
                        send(ack);
                    });
                    continue;
                }
                dispatch(id, op, args);
            }
        } finally {
            writer = null;
            mc.execute(() -> {
                dispatcher.cancelActive();
                actions.stopMotion();
            });
        }
    }

    private void dispatch(int id, String op, JsonObject args) {
        mc.execute(() -> {
            try {
                switch (op) {
                    case "motion.aim" -> inline(id, actions.bodyAim(args));
                    case "motion.steer" -> task(id, actions.steerTask(steerArgs(args)));
                    case "motion.walk" -> task(id, actions.gotoTask(walkArgs(args)));
                    case "motion.track" -> task(id, actions.bodyTrack(args));
                    case "motion.stop" -> inline(id, actions.stopMotion());
                    case "hand.select" -> inline(id, actions.bodySelect(args));
                    case "hand.mine" -> task(id, actions.bodyMine(args));
                    case "hand.useBlock" -> inline(id, actions.bodyUseBlock(args));
                    case "hand.useEntity" -> inline(id, actions.bodyUseEntity(args));
                    case "hand.attack" -> inline(id, actions.bodyAttack(args));
                    case "hand.hold" -> task(id, actions.bodyHold(args));
                    case "window.click" -> inline(id, actions.bodyWindowClick(args));
                    case "window.button" -> inline(id, actions.bodyWindowButton(args));
                    case "window.rename" -> inline(id, actions.bodyWindowRename(args));
                    case "window.trade" -> inline(id, actions.bodyWindowTrade(args));
                    case "window.close" -> inline(id, actions.closeContainer());
                    case "session.state" -> inline(id, actions.bodyState());
                    case "session.respawn" -> inline(id, actions.respawn());
                    case "session.chat" -> inline(id, actions.chat(args));
                    case "session.command" -> inline(id, actions.runCommand(args));
                    case "session.join", "session.leave" -> inline(id,
                            Wire.rejected("error: session not controllable"));
                    default -> inline(id, Wire.error("unknown op: " + op));
                }
            } catch (Throwable e) {
                inline(id, Wire.error(e.getClass().getSimpleName() + ": " + e.getMessage()));
            }
        });
    }

    private void task(int id, ControlTask task) {
        JsonObject busy = dispatcher.submit(task);
        if (busy != null) {
            send(receipt(id, busy));
            return;
        }
        task.future().thenAccept(r -> send(receipt(id, r)));
    }

    private void inline(int id, JsonObject response) {
        send(receipt(id, response));
    }

    private static JsonObject walkArgs(JsonObject args) {
        JsonObject out = args.deepCopy();
        if (args.has("thinkTimeoutMs")) {
            out.addProperty("timeoutMs", args.get("thinkTimeoutMs").getAsInt());
        }
        out.remove("allowModify"); // pure walking only; the v2 channel never tunnels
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
        receipt.addProperty("accepted", accepted);
        receipt.addProperty("code", accepted ? "ok" : code(note));
        if (!note.isEmpty()) receipt.addProperty("detail", note);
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

    private void send(JsonObject frame) {
        outbox.offer(GSON.toJson(frame));
    }
}
