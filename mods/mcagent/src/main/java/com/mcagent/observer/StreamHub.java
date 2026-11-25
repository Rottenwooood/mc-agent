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
import java.util.function.LongSupplier;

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
     * Authoritative stream high-water mark, read live from the event log. The tick cache is
     * updated only after the whole tick, so using it for an overflow boundary could move a
     * client's cursor backwards and force a replay of frames it already acknowledged.
     */
    private static final class Cursor {
        private final LongSupplier epoch;
        private final LongSupplier seq;

        private Cursor(LongSupplier epoch, LongSupplier seq) {
            this.epoch = epoch;
            this.seq = seq;
        }

        long epoch() {
            return epoch.getAsLong();
        }

        long seq() {
            return seq.getAsLong();
        }
    }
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

    /**
     * What a newly registered connection receives before live frames: exactly one recovery
     * boundary (its reason is always set), then the block frames missed since the cursor.
     */
    public record ReplayPlan(long epoch, long seq, String resetReason, List<String> frames) {}

    @FunctionalInterface
    public interface ReplaySource {
        /** Invoked under the fan-out lock so no tick frame can slip between gap and live. */
        ReplayPlan plan();
    }

    public static final class Client {
        /**
         * The HTTP response body is only available after the headers are sent, but frames
         * may already arrive between registration and that point. They queue here and the
         * writer starts on {@link #attach}, so no private frame can precede the boundary.
         */
        private OutputStream out;
        /** Bound player name; private frames only go to the matching client. */
        private final String player;
        private final ArrayDeque<String> queue = new ArrayDeque<>();
        private final CountDownLatch closed = new CountDownLatch(1);
        private final Thread writer;
        private final Cursor cursor;
        private final AtomicBoolean outClosed = new AtomicBoolean();
        private boolean dead;
        private long lastWrite = System.currentTimeMillis();

        private Client(String player, Cursor cursor) {
            this.player = player;
            this.cursor = cursor;
            this.writer = new Thread(this::loop, "mcagent-sse-client");
            this.writer.setDaemon(true);
        }

        /** Binds the response body and starts draining the queue (which begins with the boundary). */
        public void attach(OutputStream body) {
            synchronized (this) {
                this.out = body;
                if (!dead) {
                    writer.start();
                    return;
                }
            }
            closeOutputAsync();
        }

        public synchronized boolean isDead() {
            return dead;
        }

        /** Queues a frame; on overflow keeps only a reset at the authoritative high water. */
        private synchronized void enqueue(String frame) {
            if (dead) return;
            if (queue.size() >= MAX_QUEUE) {
                queue.clear();
                queue.addLast(resetFrame(cursor.epoch(), cursor.seq(), "slow_consumer"));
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
            OutputStream target;
            synchronized (this) {
                target = out;
            }
            if (target == null || !outClosed.compareAndSet(false, true)) return;
            CLOSER.execute(() -> {
                try {
                    target.close();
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
    private final Cursor cursor;

    public StreamHub(LongSupplier epoch, LongSupplier seq) {
        this.cursor = new Cursor(epoch, seq);
    }

    public Client register(String player, ReplaySource source) {
        synchronized (gate) {
            Client client = new Client(player, cursor);
            clients.add(client);
            try {
                ReplayPlan plan = source.plan();
                // The boundary is authoritative and always first: a consumer that snapshots on
                // it cannot miss a private frame emitted between registration and headers.
                client.enqueueRaw(resetFrame(plan.epoch(), plan.seq(), plan.resetReason()));
                for (String frame : plan.frames()) {
                    client.enqueue(frame);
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

    /** World frames (block changes) go to every subscriber; built once by the tick loop. */
    public void broadcastRaw(String frame) {
        synchronized (gate) {
            for (Client client : clients) {
                client.enqueue(frame);
            }
        }
    }

    /** Player-private frames (self/inventory/window/entities) go only to that player's clients. */
    public void sendToPlayer(String player, String event, String data) {
        String frame = frame(event, data);
        synchronized (gate) {
            for (Client client : clients) {
                if (player.equals(client.player)) {
                    client.enqueue(frame);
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
