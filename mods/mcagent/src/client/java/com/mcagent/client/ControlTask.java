package com.mcagent.client;

import com.google.gson.JsonObject;
import net.minecraft.core.BlockPos;

import java.util.concurrent.CompletableFuture;

/**
 * A control primitive that spans multiple client ticks (walk / mine / steer / track / hold / stream).
 *
 * <p>The client thread owns all world state, so the task is stepped once per tick by
 * {@link ControlDispatcher}. The TCP socket thread waits on {@link #future()}.
 */
public abstract class ControlTask {

    private final CompletableFuture<JsonObject> future = new CompletableFuture<>();
    private final String label;
    private final long stallMs;
    private final long absoluteMs;
    private final long startedMs;
    private long lastProgressMs;
    private volatile boolean cancelled;

    protected ControlTask(String label, long stallMs) {
        this.label = label;
        this.stallMs = Math.max(2000L, stallMs);
        this.absoluteMs = 300000L;
        this.startedMs = System.currentTimeMillis();
        this.lastProgressMs = this.startedMs;
    }

    public final String label() {
        return label;
    }

    public final CompletableFuture<JsonObject> future() {
        return future;
    }

    /** Milliseconds since the last progress. */
    public final long sinceProgressMs() {
        return System.currentTimeMillis() - lastProgressMs;
    }

    public final boolean stalled() {
        return sinceProgressMs() > stallMs || System.currentTimeMillis() - startedMs > absoluteMs;
    }

    protected final boolean cancelled() {
        return cancelled;
    }

    // ---- progress accounting ----

    /** Reset the stall timer. Call whenever the task actually advances. */
    protected final void markProgress() {
        lastProgressMs = System.currentTimeMillis();
    }

    /** Public hook for the dispatcher. */
    public final void touch() {
        markProgress();
    }

    /**
     * Whether an ordinary tick counts as progress. Menu/wait tasks advance by ticking, so this
     * defaults to true; dig/walk override it to false so a no-progress spin still times out.
     */
    public boolean autoProgress() {
        return true;
    }

    protected final void noteBroken(BlockPos pos) {
        markProgress();
    }

    protected final void noteMoved() {
        markProgress();
    }

    /** Called once per client tick; return {@code true} when the task is finished. */
    public abstract boolean step();

    public final void requestCancel() {
        cancelled = true;
    }

    public final void cancel() {
        if (future.isDone()) {
            return;
        }
        cancelled = true;
        try {
            onCancel();
        } catch (Throwable ignored) {
            // cancellation must never throw
        }
        complete(Wire.cancelled("cancelled"));
    }

    protected void onCancel() {}

    public final void complete(JsonObject receipt) {
        future.complete(receipt);
    }
}
