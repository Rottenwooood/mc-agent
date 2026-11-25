package com.mcagent.observer;

import java.io.IOException;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.util.ArrayDeque;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;

/**
 * SSE fan-out. One writer thread drains per-connection bounded queues so the server tick
 * never blocks on a socket: frames are queued under the client lock, written outside it.
 * A slow consumer loses frames and receives a reset frame.
 */
public final class StreamHub {

    private static final int MAX_QUEUE = 256;
    private static final long IDLE_MS = 5L;
    private static final long PING_MS = 15_000L;

    public static final class Client {
        private final OutputStream out;
        /** Bound player name; private frames only go to the matching client. */
        private final String player;
        private final ArrayDeque<String> queue = new ArrayDeque<>();
        private final CountDownLatch closed = new CountDownLatch(1);
        private boolean dead;

        private Client(OutputStream out, String player) {
            this.out = out;
            this.player = player;
        }

        private synchronized void enqueue(String frame, long epoch, long seq) {
            if (dead) return;
            if (queue.size() >= MAX_QUEUE) {
                queue.clear();
                queue.addLast(frame("stream_reset",
                        "{\"epoch\":" + epoch + ",\"seq\":" + seq + ",\"reason\":\"slow_consumer\"}"));
                return;
            }
            queue.addLast(frame);
        }

        private synchronized void enqueueRaw(String frame) {
            if (dead) return;
            if (queue.size() >= MAX_QUEUE) {
                queue.clear();
            }
            queue.addLast(frame);
        }

        private synchronized String poll() {
            return dead ? null : queue.pollFirst();
        }

        private synchronized boolean isDead() {
            return dead;
        }

        private void markDead() {
            synchronized (this) {
                dead = true;
                queue.clear();
            }
            closed.countDown();
        }

        private void drain() {
            if (isDead()) return;
            for (;;) {
                String next = poll();
                if (next == null) return;
                try {
                    out.write(next.getBytes(StandardCharsets.UTF_8));
                    out.flush();
                } catch (IOException e) {
                    markDead();
                    return;
                }
            }
        }

        private void close() {
            synchronized (this) {
                dead = true;
                queue.clear();
            }
            try {
                out.close();
            } catch (IOException ignored) {
                // peer already gone
            }
            closed.countDown();
        }

        /** Blocks the HTTP handler thread until the peer goes away. */
        public void await() {
            try {
                closed.await(1, TimeUnit.DAYS);
            } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
            }
        }
    }

    private final Set<Client> clients = ConcurrentHashMap.newKeySet();
    private final Thread writer;
    private volatile boolean running = true;
    private volatile long epoch;
    private volatile long seq;
    private long lastPing;

    public StreamHub() {
        writer = new Thread(this::loop, "mcagent-sse-writer");
        writer.setDaemon(true);
        writer.start();
    }

    public Client register(OutputStream out, String player) {
        Client client = new Client(out, player);
        clients.add(client);
        return client;
    }

    /** Queues a reset frame for one client (stale cursor or slow consumer). */
    public void reset(Client client, String reason) {
        client.enqueueRaw(frame("stream_reset",
                "{\"epoch\":" + epoch + ",\"seq\":" + seq + ",\"reason\":\"" + reason + "\"}"));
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

    /** World frames (block changes, stream resets) go to every subscriber. */
    public void broadcast(String event, String data) {
        String frame = frame(event, data);
        for (Client client : clients) {
            client.enqueue(frame, epoch, seq);
        }
    }

    /** Player-private frames (self/inventory/window/entities) go only to that player's clients. */
    public void sendToPlayer(String player, String event, String data) {
        String frame = frame(event, data);
        for (Client client : clients) {
            if (player.equals(client.player)) {
                client.enqueue(frame, epoch, seq);
            }
        }
    }

    private void loop() {
        while (running) {
            for (Client client : clients) {
                client.drain();
            }
            long now = System.currentTimeMillis();
            if (now - lastPing >= PING_MS) {
                lastPing = now;
                for (Client client : clients) {
                    client.enqueueRaw(": ping\n\n");
                }
            }
            try {
                Thread.sleep(IDLE_MS);
            } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
                return;
            }
        }
        for (Client client : clients) {
            client.close();
        }
        clients.clear();
    }

    public void close() {
        running = false;
    }

    private static String frame(String event, String data) {
        return "event: " + event + "\ndata: " + data + "\n\n";
    }
}
