package com.mcagent.observer;

import net.minecraft.world.level.block.state.BlockState;

import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/**
 * Bounded, read-only ring of committed world events, with per-tick coalescing.
 *
 * <p>A change recorded twice for the same (dimension, position) inside one tick keeps the
 * first {@code before} and the last {@code after}; if those are equal the change is dropped.
 * Attribution prefers a named actor over the generic "world".
 */
public final class EventLog {

    public record BlockChange(long seq, long tick, String dimension, int x, int y, int z,
                              BlockState before, BlockState after, String actor) {}

    private record Pending(long tick, String dimension, int x, int y, int z,
                           BlockState before, BlockState after, String actor) {}

    private final int capacity;
    private final ArrayDeque<BlockChange> buf = new ArrayDeque<>();
    private final Map<String, Pending> pending = new LinkedHashMap<>();
    /**
     * Start-of-tick state for every changed cell (near a player or not). A same-tick batch
     * (explosion, fill, multi-block break) must be classified against the world before the
     * batch; otherwise a neighbour that already turned to air would make a buried cell look
     * surface and leak its old spec.
     */
    private final Map<String, BlockState> startStates = new HashMap<>();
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

    public EventLog(int capacity) {
        this.capacity = Math.max(1, capacity);
    }

    @FunctionalInterface
    public interface BlockStateLookup {
        /** null means "unknown / not loaded"; never forces a chunk load. */
        BlockState get(String dimension, int x, int y, int z);
    }

    @FunctionalInterface
    public interface ChangeFilter {
        boolean keep(BlockChange change, BlockStateLookup startOfTick);
    }

    /** Starts a new epoch (server start): clears retained and pending events, resets seq. */
    public synchronized long bumpEpoch() {
        epoch = Math.max(epoch + 1L, System.currentTimeMillis());
        seq = 0L;
        droppedThroughSeq = 0L;
        latestBlockSeq = 0L;
        buf.clear();
        pending.clear();
        startStates.clear();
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

    public synchronized void record(long tick, String dimension, int x, int y, int z,
                                    BlockState before, BlockState after, String actor) {
        if (before == null || after == null || before.equals(after)) {
            return;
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

    /** Records the pre-change state of a cell for the current tick (first write wins). */
    public synchronized void noteStart(String dimension, int x, int y, int z, BlockState before) {
        startStates.putIfAbsent(dimension + '|' + x + ',' + y + ',' + z, before);
    }

    /**
     * Commits every pending change in insertion order, assigning seq numbers only to the
     * changes {@code keep} accepts. The filter sees a start-of-tick neighbour lookup, so
     * visibility is judged before and after a same-tick batch, never on the post-batch
     * neighbourhood of a cell that was buried when it changed.
     */
    public synchronized List<BlockChange> flush(BlockStateLookup current, ChangeFilter keep) {
        if (pending.isEmpty()) {
            startStates.clear();
            return List.of();
        }
        List<BlockChange> out = new ArrayList<>(pending.size());
        for (Pending p : pending.values()) {
            BlockChange candidate = new BlockChange(0L, p.tick(), p.dimension(), p.x(), p.y(), p.z(),
                    p.before(), p.after(), p.actor());
            BlockStateLookup start = (dimension, x, y, z) -> {
                String key = dimension + '|' + x + ',' + y + ',' + z;
                Pending q = pending.get(key);
                if (q != null) {
                    return q.before();
                }
                BlockState noted = startStates.get(key);
                return noted != null ? noted : current.get(dimension, x, y, z);
            };
            if (!keep.keep(candidate, start)) {
                continue;
            }
            long n = nextSeq();
            latestBlockSeq = n;
            BlockChange e = new BlockChange(n, p.tick(), p.dimension(), p.x(), p.y(), p.z(),
                    p.before(), p.after(), p.actor());
            buf.addLast(e);
            while (buf.size() > capacity) {
                droppedThroughSeq = buf.removeFirst().seq();
            }
            out.add(e);
        }
        pending.clear();
        startStates.clear();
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
