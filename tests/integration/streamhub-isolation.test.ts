// StreamHub fan-out isolation (spec §2.2): a subscriber that stops reading must not
// delay frames for another subscriber. The class under test is pure JDK, so the test
// compiles it with javac and drives a blocking OutputStream against a live one.

import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

const HUB = path.resolve(import.meta.dirname, '../../mods/mcagent/src/main/java/com/mcagent/observer/StreamHub.java');

function findTool(name: 'javac' | 'java'): string | null {
  const candidates = [
    process.env.JAVA_HOME ? path.join(process.env.JAVA_HOME, 'bin', name) : undefined,
    path.join(os.homedir(), '.local/share/jdk/25/bin', name),
    path.join(os.homedir(), '.local/share/jdk/17/bin', name),
    name,
  ].filter((p): p is string => p !== undefined);
  for (const candidate of candidates) {
    try {
      execFileSync(candidate, ['-version'], { stdio: 'ignore', timeout: 10_000 });
      return candidate;
    } catch {
      // try the next one
    }
  }
  return null;
}

const javac = findTool('javac');
const java = findTool('java');
const hasJdk = javac !== null && java !== null;

const HARNESS = `
import com.mcagent.observer.StreamHub;

import java.io.IOException;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicLong;

public final class StreamHubIsolation {
    static final class BlockingStream extends OutputStream {
        volatile boolean blocked = true;

        private void waitForever() throws IOException {
            while (blocked) {
                try {
                    Thread.sleep(1000L);
                } catch (InterruptedException e) {
                    Thread.currentThread().interrupt();
                    throw new IOException(e);
                }
            }
        }

        @Override public void write(int b) throws IOException { waitForever(); }
        @Override public void write(byte[] b, int off, int len) throws IOException { waitForever(); }
        /** A stopped peer makes even close() block while the response flushes. */
        @Override public void close() {
            try {
                Thread.sleep(120_000L);
            } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
            }
            blocked = false;
        }
    }

    static final class CountingStream extends OutputStream {
        final AtomicInteger writes = new AtomicInteger();
        volatile boolean closed = false;

        @Override public void write(int b) { writes.incrementAndGet(); }
        @Override public void write(byte[] b, int off, int len) { writes.incrementAndGet(); }
        @Override public void close() { closed = true; }
    }

    static final class CollectingStream extends OutputStream {
        final List<String> frames = Collections.synchronizedList(new ArrayList<>());

        @Override public void write(int b) {}
        @Override public void write(byte[] b, int off, int len) {
            frames.add(new String(b, off, len, StandardCharsets.UTF_8));
        }
    }

    private static void awaitWrites(AtomicInteger counter, int target, long timeoutMs) throws Exception {
        long deadline = System.currentTimeMillis() + timeoutMs;
        while (counter.get() < target && System.currentTimeMillis() < deadline) {
            Thread.sleep(5L);
        }
    }

    private static void awaitFrames(CollectingStream stream, int target, long timeoutMs) throws Exception {
        long deadline = System.currentTimeMillis() + timeoutMs;
        while (stream.frames.size() < target && System.currentTimeMillis() < deadline) {
            Thread.sleep(5L);
        }
    }

    public static void main(String[] args) throws Exception {
        slowPeerDoesNotBlockOthers();
        preAttachFramesQueueBehindTheBoundary();
        overflowUsesAuthoritativeHighWater();
        System.out.println("PASS isolation");
    }

    private static void slowPeerDoesNotBlockOthers() throws Exception {
        StreamHub hub = new StreamHub(() -> 1L, () -> 0L);
        BlockingStream blocked = new BlockingStream();
        StreamHub.Client slow = hub.register("slow", () -> new StreamHub.ReplayPlan(1L, 0L, "subscribed", List.of()));
        slow.attach(blocked);
        CountingStream fast = new CountingStream();
        StreamHub.Client healthy = hub.register("healthy", () -> new StreamHub.ReplayPlan(1L, 0L, "subscribed", List.of()));
        healthy.attach(fast);

        // Put the slow writer inside a blocking socket write before the disconnect callback runs.
        hub.sendToPlayer("slow", "block_changed", "{\\"seq\\":0}");
        hub.sendToPlayer("healthy", "block_changed", "{\\"seq\\":0}");
        Thread.sleep(200L);

        long closeStart = System.nanoTime();
        hub.closeFor("slow");
        long closeMs = (System.nanoTime() - closeStart) / 1_000_000L;
        if (closeMs > 200L) {
            System.out.println("FAIL closeFor_blocked_ms=" + closeMs);
            System.exit(1);
        }

        long start = System.nanoTime();
        for (int i = 1; i <= 40; i++) {
            hub.sendToPlayer("slow", "block_changed", "{\\"seq\\":" + i + "}");
            hub.sendToPlayer("healthy", "block_changed", "{\\"seq\\":" + i + "}");
        }
        awaitWrites(fast.writes, 42, 3000L); // boundary + first frame + 40
        long elapsedMs = (System.nanoTime() - start) / 1_000_000L;
        hub.unregister(healthy);
        hub.close();
        blocked.blocked = false;

        if (fast.writes.get() < 42) {
            System.out.println("FAIL healthy_received=" + fast.writes.get() + " while_peer_blocked");
            System.exit(1);
        }
        if (elapsedMs > 2000L) {
            System.out.println("FAIL healthy_delivery_ms=" + elapsedMs);
            System.exit(1);
        }
        System.out.println("PASS slow_peer healthy_received=" + fast.writes.get()
                + " closeFor_ms=" + closeMs + " elapsed_ms=" + elapsedMs);
    }

    /**
     * Frames can be produced between registration and the moment the response body exists.
     * They must queue behind the authoritative boundary and be delivered after attach.
     */
    private static void preAttachFramesQueueBehindTheBoundary() throws Exception {
        StreamHub hub = new StreamHub(() -> 1L, () -> 4L);
        CollectingStream collected = new CollectingStream();
        StreamHub.Client client = hub.register("bot", () -> new StreamHub.ReplayPlan(1L, 5L, "subscribed", List.of()));
        hub.sendToPlayer("bot", "inventory_changed", "{\\"seq\\":6,\\"tick\\":10,\\"slot_diffs\\":[]}");
        client.attach(collected);
        awaitFrames(collected, 2, 2000L);
        hub.unregister(client);
        hub.close();

        if (collected.frames.size() < 2) {
            System.out.println("FAIL preattach_frames=" + collected.frames.size());
            System.exit(1);
        }
        String first = collected.frames.get(0);
        String second = collected.frames.get(1);
        if (!first.contains("event: stream_reset") || !first.contains("subscribed") || !first.contains("\\"seq\\":5")) {
            System.out.println("FAIL first_frame=" + first.replace("\\n", " | "));
            System.exit(1);
        }
        if (!second.contains("event: inventory_changed")) {
            System.out.println("FAIL second_frame=" + second.replace("\\n", " | "));
            System.exit(1);
        }
        System.out.println("PASS preattach_ordering boundary_then_inventory");
    }

    /**
     * The overflow reset must carry the event log's high water, not the tick cache that is
     * only updated after the broadcast round. A stale seq would move a client's cursor back.
     */
    private static void overflowUsesAuthoritativeHighWater() throws Exception {
        AtomicLong epoch = new AtomicLong(1L);
        AtomicLong seq = new AtomicLong(100L);
        StreamHub hub = new StreamHub(epoch::get, seq::get);
        List<String> replay = new ArrayList<>();
        for (int i = 0; i < 510; i++) {
            replay.add("event: block_changed\\ndata: {\\"seq\\":" + (200 + i) + "}\\n\\n");
        }
        StreamHub.Client client = hub.register("bot", () -> new StreamHub.ReplayPlan(1L, 200L, "subscribed", replay));
        seq.set(210L);
        hub.sendToPlayer("bot", "inventory_changed", "{\\"seq\\":210,\\"tick\\":20,\\"slot_diffs\\":[]}");
        hub.sendToPlayer("bot", "inventory_changed", "{\\"seq\\":211,\\"tick\\":20,\\"slot_diffs\\":[]}");
        CollectingStream collected = new CollectingStream();
        client.attach(collected);
        awaitFrames(collected, 1, 2000L);
        hub.unregister(client);
        hub.close();
        String first = collected.frames.isEmpty() ? "" : collected.frames.get(0);
        if (!first.contains("stream_reset") || !first.contains("\\"seq\\":210") || first.contains("\\"seq\\":100")) {
            System.out.println("FAIL overflow_frame=" + first.replace("\\n", " | "));
            System.exit(1);
        }
        System.out.println("PASS overflow_high_water seq=210");
    }
}
`;

describe('StreamHub slow-subscriber isolation', () => {
  let dir: string | undefined;

  afterAll(() => {
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  });

  it.skipIf(!hasJdk)('delivers frames to a healthy subscriber while another never reads', () => {
    dir = fs.mkdtempSync(path.join('/tmp/opencode', 'streamhub-'));
    const classes = path.join(dir, 'classes');
    fs.mkdirSync(classes);
    const harness = path.join(dir, 'StreamHubIsolation.java');
    fs.writeFileSync(harness, HARNESS);

    const compile = spawnSync(javac as string, ['-d', classes, HUB, harness], { encoding: 'utf8', timeout: 60_000 });
    expect(compile.status, compile.stderr).toBe(0);

    const run = spawnSync(java as string, ['-cp', classes, 'StreamHubIsolation'], { encoding: 'utf8', timeout: 20_000 });
    expect(run.status, run.stderr).toBe(0);
    expect(run.stdout).toContain('PASS isolation');
    expect(run.stdout).toContain('PASS slow_peer');
    expect(run.stdout).toContain('PASS preattach_ordering boundary_then_inventory');
    expect(run.stdout).toContain('PASS overflow_high_water seq=210');
    expect(run.stdout).toMatch(/closeFor_ms=[0-9]{1,3}/);
  });
});
