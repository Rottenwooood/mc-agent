package com.mcagent.observer;

import net.minecraft.world.level.block.state.BlockState;

import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.function.Function;

/**
 * Bounded, read-only ring of committed world events, with per-tick coalescing.
 *
 * <p>A change recorded twice for the same (dimension, position) inside one tick keeps the
 * first {@code before} and the last {@code after}; if those are equal the change is dropped.
 * Attribution prefers a named actor over the generic "world".
 */
public final class EventLog {

    public record BlockChange(long seq, long tick, String dimension, int x, int y, int z,
                              BlockState before, BlockState after, String actor, Set<String> audience) {}

    public record BlockMutation(long seq, String dimension, int x, int y, int z) {}

    private record Pending(long tick, String dimension, int x, int y, int z,
                           BlockState before, BlockState after, String actor) {}

    private static final int MUTATION_RING_CAPACITY = 512;

    private final int capacity;
    private final ArrayDeque<BlockChange> buf = new ArrayDeque<>();
    private final ArrayDeque<BlockMutation> mutations = new ArrayDeque<>(MUTATION_RING_CAPACITY);
    private final Map<String, Pending> pending = new LinkedHashMap<>();
    private long seq = 0L;
    /**
     * Wall-clock seeded so a fresh JVM never reuses an epoch a client is still holding:
     * after a restart the cursor must be rejected, not silently trusted.
     */
    private long epoch = System.currentTimeMillis();
    /** Highest seq evicted from the ring; 0 means nothing was ever dropped. */
    private long droppedThroughSeq = 0L;
    /** Last seq assigned to a block change (the global seq also advances on other frames). */
    private long latestBlockSeq = 0L;
    /** Monotonic counter bumped on every recorded block mutation (even before endTick flush). */
    private long blockMutationSeq = 0L;
    /** Highest mutation seq evicted from the mutation ring; 0 means none evicted. */
    private long droppedThroughMutationSeq = 0L;

    public EventLog(int capacity) {
        this.capacity = Math.max(1, capacity);
    }

    /** Starts a new epoch (server start): clears retained and pending events, resets seq. */
    public synchronized long bumpEpoch() {
        epoch = Math.max(epoch + 1L, System.currentTimeMillis());
        seq = 0L;
        droppedThroughSeq = 0L;
        latestBlockSeq = 0L;
        blockMutationSeq = 0L;
        droppedThroughMutationSeq = 0L;
        buf.clear();
        mutations.clear();
        pending.clear();
        return epoch;
    }

    public synchronized long epoch() {
        return epoch;
    }

    public synchronized long latestSeq() {
        return seq;
    }

    /**
     * Allocates the next number of the single global stream sequence. Every emitted frame
     * (block change, inventory, window, entity delta) takes its number from here, so a
     * consumer cursor is valid for both /events and /stream.
     */
    public synchronized long nextSeq() {
        seq += 1L;
        return seq;
    }

    /** Last seq assigned to a block change; non-block frames can hold higher numbers. */
    public synchronized long latestBlockSeq() {
        return latestBlockSeq;
    }

    /** Monotonic counter incremented on every recorded block state mutation. */
    public synchronized long latestBlockMutationSeq() {
        return blockMutationSeq;
    }

    /**
     * Returns all block mutations in {@code dimension} strictly after {@code sinceSeq},
     * or {@code null} if the ring evicted entries past {@code sinceSeq} (caller must rebuild).
     */
    public synchronized List<BlockMutation> mutationsSince(long sinceSeq, String dimension) {
        if (sinceSeq < droppedThroughMutationSeq) {
            return null;
        }
        if (sinceSeq >= blockMutationSeq) {
            return List.of();
        }
        List<BlockMutation> out = new ArrayList<>();
        for (BlockMutation m : mutations) {
            if (m.seq() > sinceSeq && m.dimension().equals(dimension)) {
                out.add(m);
            }
        }
        return out;
    }

    public synchronized void record(long tick, String dimension, int x, int y, int z,
                                    BlockState before, BlockState after, String actor) {
        if (before == null || after == null || before.equals(after)) {
            return;
        }
        long mutSeq = ++blockMutationSeq;
        mutations.addLast(new BlockMutation(mutSeq, dimension, x, y, z));
        while (mutations.size() > MUTATION_RING_CAPACITY) {
            droppedThroughMutationSeq = mutations.removeFirst().seq();
        }
        String key = dimension + '|' + x + ',' + y + ',' + z;
        Pending prev = pending.get(key);
        if (prev == null || prev.tick() != tick) {
            pending.put(key, new Pending(tick, dimension, x, y, z, before, after, actor));
            return;
        }
        String mergedActor = "world".equals(prev.actor()) && !"world".equals(actor) ? actor : prev.actor();
        if (prev.before().equals(after)) {
            pending.remove(key);
            return;
        }
        pending.put(key, new Pending(tick, dimension, x, y, z, prev.before(), after, mergedActor));
    }

    /**
     * Commits every pending change in insertion order, assigning seq numbers only to the
     * changes with an audience. Observability is judged on the final state of the tick,
     * so a transiently exposed cell in a multi-block fill never reaches the history.
     */
    public synchronized List<BlockChange> flush(Function<BlockChange, Set<String>> observers) {
        if (pending.isEmpty()) {
            return List.of();
        }
        // Snapshot and clear before invoking observers: Surface.of() can touch neighboring chunks
        // and re-entrantly trigger record() on the server thread.
        List<Pending> drained = new ArrayList<>(pending.values());
        pending.clear();
        List<BlockChange> out = new ArrayList<>(drained.size());
        for (Pending p : drained) {
            BlockChange candidate = new BlockChange(0L, p.tick(), p.dimension(), p.x(), p.y(), p.z(),
                    p.before(), p.after(), p.actor(), Set.of());
            Set<String> audience = observers.apply(candidate);
            if (audience.isEmpty()) {
                continue;
            }
            long n = nextSeq();
            latestBlockSeq = n;
            BlockChange e = new BlockChange(n, p.tick(), p.dimension(), p.x(), p.y(), p.z(),
                    p.before(), p.after(), p.actor(), Set.copyOf(audience));
            buf.addLast(e);
            while (buf.size() > capacity) {
                droppedThroughSeq = buf.removeFirst().seq();
            }
            out.add(e);
        }
        return out;
    }

    /**
     * True only when the ring actually evicted records past {@code sinceSeq}. Comparing
     * against the oldest retained block seq would misfire now that non-block frames also
     * consume numbers: gaps are normal, dropped history is not.
     */
    public synchronized boolean requiresReset(long sinceSeq) {
        return sinceSeq < droppedThroughSeq;
    }

    /**
     * The single cursor verdict shared by /events and /stream. Returns null when the cursor
     * can be resumed, otherwise the reset reason. A future sequence number is as stale as an
     * evicted one: the client cannot be trusted to compare against this process's stream.
     */
    public synchronized String cursorResetReason(long requestedEpoch, long sinceSeq) {
        if (requestedEpoch >= 0 && requestedEpoch != epoch) {
            return "epoch_changed";
        }
        if (sinceSeq > seq) {
            return "cursor_expired";
        }
        if (sinceSeq >= 0 && requiresReset(sinceSeq)) {
            return "cursor_expired";
        }
        return null;
    }

    public synchronized List<BlockChange> since(long sinceSeq, int max) {
        List<BlockChange> out = new ArrayList<>();
        for (BlockChange e : buf) {
            if (e.seq() > sinceSeq) {
                out.add(e);
                if (out.size() >= max) {
                    break;
                }
            }
        }
        return out;
    }
}
