package com.mcagent.observer;

import net.minecraft.world.level.block.state.BlockState;

import java.util.ArrayDeque;
import java.util.ArrayList;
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
    private long seq = 0L;
    private long epoch = 0L;

    public EventLog(int capacity) {
        this.capacity = Math.max(1, capacity);
    }

    /** Starts a new epoch (server start): clears retained and pending events, resets seq. */
    public synchronized long bumpEpoch() {
        epoch += 1L;
        seq = 0L;
        buf.clear();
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

    /** Oldest committed seq still retained; if empty, one past the latest. */
    public synchronized long earliestSeq() {
        BlockChange first = buf.peekFirst();
        return first == null ? seq + 1L : first.seq();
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

    /** Commits every pending change in insertion order, assigning seq numbers. */
    public synchronized List<BlockChange> flush() {
        if (pending.isEmpty()) {
            return List.of();
        }
        List<BlockChange> out = new ArrayList<>(pending.size());
        for (Pending p : pending.values()) {
            long n = nextSeq();
            BlockChange e = new BlockChange(n, p.tick(), p.dimension(), p.x(), p.y(), p.z(),
                    p.before(), p.after(), p.actor());
            buf.addLast(e);
            while (buf.size() > capacity) {
                buf.removeFirst();
            }
            out.add(e);
        }
        pending.clear();
        return out;
    }

    /** True when a consumer at {@code sinceSeq} can no longer be served continuously. */
    public synchronized boolean requiresReset(long sinceSeq) {
        return !buf.isEmpty() && sinceSeq < earliestSeq() - 1L;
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
