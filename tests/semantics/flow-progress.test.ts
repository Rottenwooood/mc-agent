import net from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { ResidentClient } from '../../apps/agent/src/bridge.js';
import { startResident } from '../../apps/agent/src/resident.js';
import { ResidentRuntime } from '../../apps/agent/src/runtime.js';
import { FakeBodyPort } from '../helpers/fakeBody.js';
import { kernelWorld } from '../helpers/fakeWorld.js';
import { selfState } from '../helpers/fakePort.js';

describe('Flow progress transport', () => {
  it('refreshes only the pending flow ID and does not replay calls after losing the socket', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mc-progress-'));
    const path = join(dir, 'sock');
    const sockets = new Set<net.Socket>();
    const received: Array<{ id: number; name: string; args: { label: string }; socket: net.Socket }> = [];
    const server = net.createServer((socket) => {
      sockets.add(socket);
      socket.on('close', () => sockets.delete(socket));
      socket.setEncoding('utf8');
      let buffer = '';
      socket.on('data', (chunk) => {
        buffer += chunk;
        for (let line = buffer.indexOf('\n'); line >= 0; line = buffer.indexOf('\n')) {
          received.push({ ...JSON.parse(buffer.slice(0, line)), socket });
          buffer = buffer.slice(line + 1);
        }
      });
    });
    await new Promise<void>((resolve) => server.listen(path, resolve));
    const bridge = new ResidentClient(path);
    try {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const active = bridge.request('call', 'flow__run', { label: 'active' });
      const idle = bridge.request('call', 'flow__run', { label: 'idle' }).catch((err: Error) => err);
      await vi.waitFor(() => expect(received).toHaveLength(2));
      const a = received.find((entry) => entry.args.label === 'active')!;
      await vi.advanceTimersByTimeAsync(120_000);
      a.socket.write(`${JSON.stringify({ op: 'progress', id: a.id })}\n`);
      // Wait for the progress frame to be consumed before advancing the timer.
      const observed = vi.fn();
      bridge.onToolsChanged = observed;
      a.socket.write('{"op":"tools_changed"}\n');
      await vi.waitFor(() => expect(observed).toHaveBeenCalled());
      await vi.advanceTimersByTimeAsync(11_000);
      expect(await idle).toMatchObject({ message: 'resident transport idle timeout: call' });
      a.socket.write(`${JSON.stringify({ id: a.id, ok: true, result: 'done' })}\n`);
      expect(await active).toMatchObject({ result: 'done' });
      const lost = bridge.request('call', 'flow__run', { label: 'lost' }).catch((err: Error) => err);
      await vi.waitFor(() => expect(received).toHaveLength(3));
      a.socket.destroy();
      expect(await lost).toMatchObject({ message: 'resident disconnected' });
      expect(received).toHaveLength(3);
    } finally {
      vi.useRealTimers();
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('returns prior trace after Resident stops a stalled flow and permits a later request', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mc-flow-idle-'));
    const world = kernelWorld();
    const body = new FakeBodyPort();
    const steer = body.motion.steer;
    body.motion.steer = async (...args) => {
      body.holdOpen = true;
      try { return await steer(...args); } finally { body.holdOpen = false; }
    };
    const runtime = new ResidentRuntime(world.port, body, {
      username: 'ProgressBot', actionsPath: join(dir, 'actions.json'), skillsPath: join(dir, 'skills.json'), freshnessMs: 5000,
    });
    await runtime.start();
    const resident = await startResident({ runtime, sockPath: join(dir, 'sock'), startRuntime: false });
    const bridge = new ResidentClient(resident.sockPath);
    try {
      const response = await bridge.request('call', 'flow__run', {
        idleTimeoutMs: 200,
        program: { steps: [
          { op: 'call', action: 'obs.inventory' },
          { op: 'call', action: 'body.motion.steer', args: { controls: { forward: true }, ticks: 100 } },
          { op: 'call', action: 'body.hand.select', args: { slot: 1 } },
        ] },
      });
      expect(response).toMatchObject({ ok: true, result: {
        controlStatus: 'interrupted', reason: 'stalled', reasonDetail: expect.stringContaining('200 ms'),
        trace: [{ action: 'obs.inventory' }, { action: 'body.motion.steer' }],
      } });
      expect(body.stopCalls).toBe(1);
      expect(body.calls).not.toContain('select');
      expect(await bridge.request('call', 'flow__run', {
        program: { steps: [{ op: 'call', action: 'obs.inventory' }] },
      })).toMatchObject({ ok: true, result: { controlStatus: 'completed' } });

      let tick = 100;
      const stream = setInterval(() => {
        world.port.frames.push({ kind: 'self_tick', tick: ++tick, dimension: 'minecraft:overworld', self: selfState() });
      }, 50);
      try {
        expect(await bridge.request('call', 'flow__run', {
          idleTimeoutMs: 200,
          program: { steps: [{ op: 'call', action: 'watch.await', args: {
            until: { op: '>=', args: [{ query: { kind: 'self', field: 'tick' } }, 108] },
            maxTicks: 20,
          } }] },
        })).toMatchObject({ ok: true, result: { controlStatus: 'completed' } });
        expect(tick).toBeGreaterThanOrEqual(108);
      } finally {
        clearInterval(stream);
      }
    } finally {
      world.port.frames.end();
      await resident.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
