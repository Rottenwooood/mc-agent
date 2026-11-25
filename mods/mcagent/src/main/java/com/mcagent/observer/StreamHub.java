package com.mcagent.observer;

import java.io.IOException;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.util.ArrayDeque;
import java.util.List;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicBoolean;

/**
 * SSE fan-out with one bounded queue and one writer thread per connection.
 *
 * <p>The server tick never blocks on a socket, and a subscriber that stops reading only
 * loses its own frames (it gets a {@code stream_reset} instead): other subscribers keep
 * receiving frames. Registration and gap replay run under the same lock as live fan-out,
 * so a reconnecting client sees the missed frames before any newer one.
 *
 * <p>Frames are pre-encoded strings: this class owns delivery only, never wire formatting.
 */
public final class StreamHub {

    public static final int MAX_QUEUE = 512;
    private static final long PING_MS = 15_000L;
    /**
     * Closing a chunked response may still write and flush. A player-disconnect callback
     * runs on the server thread, so socket teardown must never happen there: it is handed
     * to daemon threads that may block for as long as the peer's receive window allows.
     */
    private static final ExecutorService CLOSER = Executors.newCachedThreadPool(task -> {
        Thread thread = new Thread(task, "mcagent-sse-closer");
        thread.setDaemon(true);
        return thread;
    });

    /** What a newly registered connection should receive before live frames. */
    public record ReplayPlan(long epoch, long seq, String resetReason, List<String> frames) {}

    @FunctionalInterface
    public interface ReplaySource {
        /** Invoked under the fan-out lock so no tick frame can slip between gap and live. */
        ReplayPlan plan();
    }

    public static final class Client {
        private final OutputStream out;
        /** Bound player name; private frames only go to the matching client. */
        private final String player;
        private final ArrayDeque<String> queue = new ArrayDeque<>();
        private final CountDownLatch closed = new CountDownLatch(1);
        private final Thread writer;
        private final AtomicBoolean outClosed = new AtomicBoolean();
        private boolean dead;
        private long lastWrite = System.currentTimeMillis();

        private Client(OutputStream out, String player) {
            this.out = out;
            this.player = player;
            this.writer = new Thread(this::loop, "mcagent-sse-client");
            this.writer.setDaemon(true);
            this.writer.start();
        }

        /** Queues a frame; on overflow keeps only a reset frame. */
        private synchronized void enqueue(String frame, long epoch, long seq) {
            if (dead) return;
            if (queue.size() >= MAX_QUEUE) {
                queue.clear();
                queue.addLast(resetFrame(epoch, seq, "slow_consumer"));
            } else {
                queue.addLast(frame);
            }
            notifyAll();
        }

        private synchronized void enqueueRaw(String frame) {
            if (dead) return;
            if (queue.size() >= MAX_QUEUE) queue.clear();
            queue.addLast(frame);
            notifyAll();
        }

        private synchronized String poll(long waitMs) throws InterruptedException {
            long deadline = System.currentTimeMillis() + waitMs;
            while (!dead && queue.isEmpty()) {
                long left = deadline - System.currentTimeMillis();
                if (left <= 0) return null;
                wait(left);
            }
            return dead ? null : queue.pollFirst();
        }

        private synchronized boolean isDead() {
            return dead;
        }

        private void loop() {
            try {
                while (!isDead()) {
                    String next = poll(500L);
                    if (next != null) {
                        if (!write(next)) return;
                        lastWrite = System.currentTimeMillis();
                    } else if (System.currentTimeMillis() - lastWrite >= PING_MS) {
                        lastWrite = System.currentTimeMillis();
                        if (!write(": ping\n\n")) return;
                    }
                }
            } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
            } finally {
                markDead();
            }
        }

        private boolean write(String frame) {
            try {
                out.write(frame.getBytes(StandardCharsets.UTF_8));
                out.flush();
                return true;
            } catch (IOException e) {
                markDead();
                return false;
            }
        }

        private void markDead() {
            synchronized (this) {
                if (dead) return;
                dead = true;
                queue.clear();
                notifyAll();
            }
            closed.countDown();
            closeOutputAsync();
        }

        /** Idempotent, non-blocking: the actual close may stall on a stopped peer. */
        private void closeOutputAsync() {
            if (!outClosed.compareAndSet(false, true)) return;
            CLOSER.execute(() -> {
                try {
                    out.close();
                } catch (IOException ignored) {
                    // peer already gone
                }
            });
        }

        private void close() {
            markDead();
        }

        /** Blocks the HTTP handler thread until the peer goes away. */
        public void await() {
            try {
                closed.await();
            } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
            }
        }
    }

    private final Set<Client> clients = ConcurrentHashMap.newKeySet();
    /** Serialises registration/replay with live fan-out so a reconnect sees the gap first. */
    private final Object gate = new Object();
    private volatile long epoch;
    private volatile long seq;

    public Client register(OutputStream out, String player, ReplaySource source) {
        synchronized (gate) {
            Client client = new Client(out, player);
            clients.add(client);
            try {
                ReplayPlan plan = source.plan();
                if (plan.resetReason() != null) {
                    client.enqueueRaw(resetFrame(plan.epoch(), plan.seq(), plan.resetReason()));
                } else {
                    for (String frame : plan.frames()) {
                        client.enqueue(frame, plan.epoch(), plan.seq());
                    }
                }
                return client;
            } catch (RuntimeException e) {
                clients.remove(client);
                client.close();
                throw e;
            }
        }
    }

    public void closeFor(String player) {
        for (Client client : clients) {
            if (player.equals(client.player)) {
                clients.remove(client);
                client.close();
            }
        }
    }

    public void unregister(Client client) {
        clients.remove(client);
        client.close();
    }

    public void cursor(long epoch, long seq) {
        this.epoch = epoch;
        this.seq = seq;
    }

    /** World frames (block changes) go to every subscriber; built once by the tick loop. */
    public void broadcastRaw(String frame) {
        synchronized (gate) {
            for (Client client : clients) {
                client.enqueue(frame, epoch, seq);
            }
        }
    }

    /** Player-private frames (self/inventory/window/entities) go only to that player's clients. */
    public void sendToPlayer(String player, String event, String data) {
        String frame = frame(event, data);
        synchronized (gate) {
            for (Client client : clients) {
                if (player.equals(client.player)) {
                    client.enqueue(frame, epoch, seq);
                }
            }
        }
    }

    public void close() {
        for (Client client : clients) {
            client.close();
        }
        clients.clear();
    }

    static String resetFrame(long epoch, long seq, String reason) {
        return frame("stream_reset",
                "{\"epoch\":" + epoch + ",\"seq\":" + seq + ",\"reason\":\"" + reason + "\"}");
    }

    static String frame(String event, String data) {
        return "event: " + event + "\ndata: " + data + "\n\n";
    }
}
