import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import net from 'node:net';
import type { AddressInfo } from 'node:net';
import { ClientModBodyAdapter } from '@mc-agent/adapters-client-mod';
import { BodyLease } from '@mc-agent/kernel';

interface Frame { id: number; op: string; args: Record<string, unknown> }

describe('ClientModBodyAdapter', () => {
  let server: net.Server;
  let port: number;
  let frames: Frame[];
  let sockets: net.Socket[] = [];
  let connected = true;
  let stopAckDelay = 0;
  let walkBlocker: unknown = null;

  beforeEach(async () => {
    frames = [];
    sockets = [];
    connected = true;
    stopAckDelay = 0;
    walkBlocker = null;
    server = net.createServer((socket) => {
      sockets.push(socket);
      let buf = '';
      socket.setEncoding('utf8');
      socket.on('data', (chunk: string) => {
        buf += chunk;
        for (;;) {
          const nl = buf.indexOf('\n');
          if (nl < 0) break;
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (!line) continue;
          const frame = JSON.parse(line) as Frame;
          frames.push(frame);
          if (frame.id === 0) {
            setTimeout(() => {
              socket.write(JSON.stringify({ id: 0, receipt: { accepted: true, code: 'ok', detail: 'motion stopped' } }) + '\n');
            }, stopAckDelay);
            continue;
          }
          const respond = (): void => {
            if (frame.op === 'session.state') {
              socket.write(JSON.stringify({
                id: frame.id,
                receipt: { accepted: true, code: 'ok' },
                result: { connected, sessionControllable: false, backend: 'client-mod' },
              }) + '\n');
            } else {
              const receipt: Record<string, unknown> = { accepted: true, code: 'ok' };
              if (frame.op === 'motion.walk' && walkBlocker) receipt.blocker = walkBlocker;
              socket.write(JSON.stringify({ id: frame.id, receipt }) + '\n');
            }
          };
          if (frame.op === 'motion.steer' || frame.op === 'motion.walk') setTimeout(respond, 200);
          else respond();
        }
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = (server.address() as AddressInfo).port;
  });

  afterEach(async () => {
    for (const s of sockets) s.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('maps channel methods to JSON-Lines ops and parses receipts', async () => {
    const body = new ClientModBodyAdapter({ port, timeoutMs: 2000 });
    expect((await body.motion.walk([3, 64, 4], { range: 1, maxNodes: 123, thinkTimeoutMs: 50 })).accepted).toBe(true);
    expect((await body.hand.useBlock([1, 64, 2], 'north', { hitUv: [0.5, 0.8] })).accepted).toBe(true);
    expect((await body.window.click(3, 'swap_hotbar', 2)).accepted).toBe(true);
    const state = await body.session.state();
    expect(state.backend).toBe('client-mod');
    expect(frames.map((f) => f.op)).toEqual(['motion.walk', 'hand.useBlock', 'window.click', 'session.state']);
    expect(frames[0]!.args).toMatchObject({ pos: [3, 64, 4], range: 1, maxNodes: 123, thinkTimeoutMs: 50 });
    expect(frames[1]!.args).toMatchObject({ pos: [1, 64, 2], face: 'north', hitUv: [0.5, 0.8] });
    expect(frames[2]!.args).toMatchObject({ menuSlot: 3, mode: 'swap_hotbar', hotbar: 2 });
    await body.close();
  });


  it('forwards floating and angle aim inputs without local conversion', async () => {
    const body = new ClientModBodyAdapter({ port, timeoutMs: 2000 });
    await body.motion.aim({ pos: [1.25, 64.75, 2.5] });
    await body.motion.aim({ yaw: 1.25, pitch: -0.4 });
    expect(frames[0]!.args).toEqual({ target: { pos: [1.25, 64.75, 2.5] } });
    expect(frames[1]!.args).toEqual({ target: { yaw: 1.25, pitch: -0.4 } });
    await body.close();
  });

  it('waits for the Java stop ack before claiming stop, and settles the old call once', async () => {
    stopAckDelay = 150;
    const body = new ClientModBodyAdapter({ port, timeoutMs: 2000 });
    let walkSettled = false;
    let stopSettled = false;
    const walk = body.motion.walk([1, 64, 1], { range: 0 }).then((r) => { walkSettled = true; return r; });
    await new Promise((r) => setTimeout(r, 40));
    const stop = body.motion.stop().then(() => { stopSettled = true; });
    await new Promise((r) => setTimeout(r, 60));
    expect(walkSettled).toBe(true);
    expect(stopSettled).toBe(false);
    await stop;
    expect(stopSettled).toBe(true);
    expect((await walk).code).toBe('cancelled');
    await body.close();
  });

  it('coalesces an abort stop with the formal stop and never reuses an extra ACK', async () => {
    stopAckDelay = 120;
    const body = new ClientModBodyAdapter({ port, timeoutMs: 2000 });
    const ctrl = new AbortController();
    const pending = body.motion.steer({ forward: true }, 100, { signal: ctrl.signal });
    await new Promise((r) => setTimeout(r, 40));
    ctrl.abort();
    const stopped = body.motion.stop();
    expect((await pending).code).toBe('cancelled');
    await new Promise((r) => setTimeout(r, 30));
    expect(frames.filter((f) => f.id === 0 && f.op === 'motion.stop')).toHaveLength(1);
    await stopped;

    const started = Date.now();
    await body.motion.stop();
    expect(Date.now() - started).toBeGreaterThan(80);
    expect(frames.filter((f) => f.id === 0 && f.op === 'motion.stop')).toHaveLength(2);
    await body.close();
  });

  it('drops the socket on stop timeout so a late ACK cannot confirm the next stop', async () => {
    stopAckDelay = 1000;
    const body = new ClientModBodyAdapter({ port, timeoutMs: 5000, stopTimeoutMs: 100 });
    await expect(body.motion.stop()).rejects.toThrow(/timeout/);
    stopAckDelay = 0;
    await body.motion.stop();
    expect(frames.filter((f) => f.id === 0 && f.op === 'motion.stop')).toHaveLength(2);
    await body.close();
  });

  it('preserves a driver blocker on the terminal receipt', async () => {
    walkBlocker = { pos: [4, 64, 4], block: 'minecraft:stone' };
    const body = new ClientModBodyAdapter({ port, timeoutMs: 2000 });
    const receipt = await body.motion.walk([4, 64, 4], { range: 1 });
    expect(receipt.blocker).toEqual(walkBlocker);
    await body.close();
  });

  it('uses the frame result for session state instead of receipt acceptance', async () => {
    const body = new ClientModBodyAdapter({ port, timeoutMs: 2000 });
    connected = false;
    const state = await body.session.state();
    expect(state.connected).toBe(false);
    expect(state.backend).toBe('client-mod');
    await body.close();
  });


  it('reconnects the formal stop after a dropped socket and unlocks the next lease', async () => {
    const body = new ClientModBodyAdapter({ port, timeoutMs: 2000 });
    const lease = new BodyLease(body);
    await body.session.state();
    const first = sockets[0];
    first.write('{"id":0,"receipt":');
    await new Promise((r) => setTimeout(r, 10));
    first.destroy();
    await new Promise((r) => setTimeout(r, 40));
    await lease.stop();
    expect(frames.filter((f) => f.id === 0 && f.op === 'motion.stop')).toHaveLength(1);
    expect(sockets.length).toBe(2);
    const selected = await lease.acquire(3, 'select', async () => body.hand.select(0));
    expect(selected.accepted).toBe(true);
    await body.close();
  });

  it('sends an out-of-band stop on abort and never waits for it', async () => {
    const body = new ClientModBodyAdapter({ port, timeoutMs: 5000 });
    const ctrl = new AbortController();
    const pending = body.motion.steer({ forward: true }, 100, { signal: ctrl.signal });
    await new Promise((r) => setTimeout(r, 50));
    ctrl.abort();
    const receipt = await pending;
    expect(receipt.code).toBe('cancelled');
    await new Promise((r) => setTimeout(r, 30));
    expect(frames.some((f) => f.id === 0 && f.op === 'motion.stop')).toBe(true);
    await body.motion.stop();
    await new Promise((r) => setTimeout(r, 30));
    expect(frames.filter((f) => f.id === 0 && f.op === 'motion.stop')).toHaveLength(2);
    await body.close();
  });
});
