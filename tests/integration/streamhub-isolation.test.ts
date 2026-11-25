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
import java.util.List;
import java.util.concurrent.atomic.AtomicInteger;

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

    public static void main(String[] args) throws Exception {
        StreamHub hub = new StreamHub();
        hub.cursor(1L, 0L);
        BlockingStream blocked = new BlockingStream();
        StreamHub.Client slow = hub.register(blocked, "slow", () -> new StreamHub.ReplayPlan(1L, 0L, null, List.of()));
        CountingStream fast = new CountingStream();
        StreamHub.Client healthy = hub.register(fast, "healthy", () -> new StreamHub.ReplayPlan(1L, 0L, null, List.of()));

        // Put the slow writer inside a blocking socket write before the disconnect callback runs.
        hub.broadcastRaw("event: block_changed\\ndata: {\\"seq\\":0}\\n\\n");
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
            hub.broadcastRaw("event: block_changed\\ndata: {\\"seq\\":" + i + "}\\n\\n");
        }
        while (fast.writes.get() < 41 && (System.nanoTime() - start) / 1_000_000L < 3000L) {
            Thread.sleep(5L);
        }
        long elapsedMs = (System.nanoTime() - start) / 1_000_000L;
        hub.unregister(healthy);
        hub.close();
        blocked.blocked = false;

        if (fast.writes.get() < 41) {
            System.out.println("FAIL healthy_received=" + fast.writes.get() + " while_peer_blocked");
            System.exit(1);
        }
        if (elapsedMs > 2000L) {
            System.out.println("FAIL healthy_delivery_ms=" + elapsedMs);
            System.exit(1);
        }
        System.out.println("PASS healthy_received=" + fast.writes.get() + " closeFor_ms=" + closeMs + " elapsed_ms=" + elapsedMs);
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
    expect(run.stdout).toContain('PASS healthy_received=41');
    expect(run.stdout).toMatch(/closeFor_ms=[0-9]{1,3}/);
  });
});
