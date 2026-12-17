// Thin ClientMod BodyPort over the local TCP JSON-Lines control socket (spec §4.2).
// Only channel methods go over the wire; no policy and no client-side reads.

import net from 'node:net';
import { JsonLinesDecoder, encodeJsonLine } from '@mc-agent/foundation';
import type {
  AbortOpts,
  BodyPort,
  BodyState,
  ConnectOptions,
  HoldOpts,
  Receipt,
  TrackAimOpts,
} from '@mc-agent/schema';
import { resolveWalkProfile, resolveWalkSearch } from '@mc-agent/schema';

export interface ClientModBodyOptions {
  host?: string;
  port?: number;
  timeoutMs?: number;
  stopTimeoutMs?: number;
}

interface Pending {
  finish: (frame: { receipt: Receipt; result?: unknown }) => void;
  timer: ReturnType<typeof setTimeout>;
  cleanup: () => void;
  socket: net.Socket;
}

interface StopFlight {
  readonly promise: Promise<boolean>;
  readonly resolve: (ok: boolean) => void;
  timer: ReturnType<typeof setTimeout> | null;
  socket: net.Socket | null;
  settled: boolean;
}

interface WireFrame {
  id?: number;
  event?: string;
  receipt?: Receipt;
  result?: unknown;
  error?: string;
}

const cancelled = (): Receipt => ({ accepted: true, code: 'cancelled' });
const error = (detail: string): Receipt => ({ accepted: false, code: 'error', detail });

/** Sends one op and waits for its terminal receipt. Progress frames are ignored. */
export class ClientModBodyAdapter implements BodyPort {
  private socket: net.Socket | null = null;
  private connecting: Promise<net.Socket> | null = null;
  private readonly pending = new Map<number, Pending>();
  private nextId = 1;
  private stopFlight: StopFlight | null = null;
  private readonly opts: ClientModBodyOptions;

  constructor(opts: ClientModBodyOptions = {}) {
    this.opts = {
      host: opts.host ?? process.env.MCAGENT_CONTROL_HOST ?? '127.0.0.1',
      port: opts.port ?? Number(process.env.MCAGENT_CONTROL_PORT ?? 8766),
      timeoutMs: opts.timeoutMs ?? Number(process.env.MCAGENT_CONTROL_TIMEOUT_MS ?? 120000),
      stopTimeoutMs: opts.stopTimeoutMs ?? Number(process.env.MCAGENT_CONTROL_STOP_TIMEOUT_MS ?? 3000),
    };
  }

  async markFrame(count = 1): Promise<void> {
    await this.call('vision.mark', { count });
  }

  async readFrame(args: Record<string, unknown>): Promise<unknown> {
    const result = await this.callRaw('vision.frame', args);
    return result.receipt?.accepted === true ? result.result : undefined;
  }

  readonly motion: BodyPort['motion'] = {
    aim: (target) => this.call('motion.aim', { target }),
    steer: (controls, maxTicks, opts) => this.call('motion.steer', { controls, maxTicks }, opts),
    stream: (request, opts) => this.call('motion.stream', { ...request }, opts),
    walk: (pos, opts) => {
      let profile;
      let search;
      try {
        profile = resolveWalkProfile(opts.profile);
        search = resolveWalkSearch(opts);
      } catch (e) {
        return Promise.resolve(error(String((e as Error)?.message ?? e)));
      }
      return this.call('motion.walk', {
        pos,
        range: opts.range,
        maxNodes: search.maxNodes,
        thinkTimeoutMs: search.thinkTimeoutMs,
        profile,
      }, opts);
    },
    track: (entityId, maxTicks, opts?: TrackAimOpts) => this.call('motion.track', {
      entityId,
      maxTicks,
      ...(opts?.aimMode ? { aimMode: opts.aimMode } : {}),
      ...(opts?.projectileSpeed !== undefined ? { projectileSpeed: opts.projectileSpeed } : {}),
      ...(opts?.gravity !== undefined ? { gravity: opts.gravity } : {}),
    }, opts),
    stop: async () => {
      // One physical stop per connection is shared by abort, timeout and the formal stop.
      // The formal stop waits for a valid ACK; callers that only abort settle locally.
      const flight = this.requestStop();
      for (const [, p] of this.pending) p.finish({ receipt: cancelled() });
      if (!(await flight)) throw new Error('motion.stop acknowledgement timeout');
    },
  };

  readonly hand: BodyPort['hand'] = {
    select: (slot) => this.call('hand.select', { slot }),
    mine: (pos, face, opts) => this.call('hand.mine', { pos, face }, opts),
    useBlock: (pos, face, opts) => {
      const { signal, ...wireOpts } = opts ?? {};
      return this.call('hand.useBlock', { pos, face, ...wireOpts }, signal ? { signal } : undefined);
    },
    useEntity: (entityId, opts) => {
      const { signal, ...wireOpts } = opts ?? {};
      return this.call('hand.useEntity', { entityId, ...wireOpts }, signal ? { signal } : undefined);
    },
    attack: (entityId) => this.call('hand.attack', { entityId }),
    hold: (hand, maxTicks, opts?: HoldOpts) => this.call('hand.hold', {
      hand,
      maxTicks,
      ...(opts?.aim ? { aim: opts.aim } : {}),
    }, opts),
  };

  readonly window: BodyPort['window'] = {
    click: (menuSlot, mode, hotbar, opts) => this.call('window.click', {
      menuSlot, mode,
      ...(hotbar !== undefined ? { hotbar } : {}),
      ...(opts?.expectedWindowId !== undefined ? { expectedWindowId: opts.expectedWindowId } : {}),
    }, opts),
    button: (buttonId, opts) => this.call('window.button', {
      buttonId,
      ...(opts?.expectedWindowId !== undefined ? { expectedWindowId: opts.expectedWindowId } : {}),
    }, opts),
    rename: (text, opts) => this.call('window.rename', {
      text,
      ...(opts?.expectedWindowId !== undefined ? { expectedWindowId: opts.expectedWindowId } : {}),
    }, opts),
    trade: (index, opts) => this.call('window.trade', {
      index,
      ...(opts?.expectedWindowId !== undefined ? { expectedWindowId: opts.expectedWindowId } : {}),
    }, opts),
    close: (opts) => this.call('window.close', {
      ...(opts?.expectedWindowId !== undefined ? { expectedWindowId: opts.expectedWindowId } : {}),
    }, opts),
  };

  readonly session: BodyPort['session'] = {
    state: async () => {
      const r = await this.callRaw('session.state', {});
      const result = r.result;
      if (result && typeof result === 'object' && 'connected' in result) return result as BodyState;
      return { connected: false, sessionControllable: false, backend: 'client-mod' };
    },
    join: async (_opts?: ConnectOptions) => error('session not controllable'),
    leave: async () => error('session not controllable'),
    respawn: () => this.call('session.respawn', {}),
    chat: (message) => this.call('session.chat', { message }),
    command: (cmd) => this.call('session.command', { command: cmd }),
  };

  async close(): Promise<void> {
    const flight = this.stopFlight;
    if (flight) this.finishStop(flight, false, false);
    for (const [, p] of this.pending) {
      p.finish({ receipt: error('socket closed') });
    }
    this.pending.clear();
    this.socket?.destroy();
    this.socket = null;
    this.connecting = null;
  }

  private async call(op: string, args: Record<string, unknown>, opts?: AbortOpts): Promise<Receipt> {
    if (opts?.signal?.aborted) return cancelled();
    return this.callRaw(op, args, opts?.signal).then((r) => r.receipt ?? error('missing receipt'));
  }

  private callRaw(op: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<{ receipt?: Receipt; result?: unknown }> {
    return new Promise((resolve) => {
      void this.socketOrConnect().then((socket) => {
        if (signal?.aborted) {
          resolve({ receipt: cancelled() });
          return;
        }
        const id = this.nextId++;
        let settled = false;
        const finish = (frame: { receipt: Receipt; result?: unknown }): void => {
          if (settled) return;
          settled = true;
          const p = this.pending.get(id);
          if (p) {
            this.pending.delete(id);
            clearTimeout(p.timer);
            p.cleanup();
          }
          resolve(frame);
        };
        const abort = (): void => {
          void this.requestStop();
          finish({ receipt: cancelled() });
        };
        signal?.addEventListener('abort', abort, { once: true });
        const timer = setTimeout(() => {
          void this.requestStop();
          finish({ receipt: error(`timeout after ${this.opts.timeoutMs}ms`) });
        }, this.opts.timeoutMs);
        const cleanup = (): void => signal?.removeEventListener('abort', abort);
        this.pending.set(id, { finish, timer, cleanup, socket });
        try {
          socket.write(encodeJsonLine({ id, op, args }));
        } catch (e) {
          finish({ receipt: error(String((e as Error)?.message ?? e)) });
        }
      }, (e: unknown) => resolve({ receipt: error(String((e as Error)?.message ?? e)) }));
    });
  }

  /** A physical stop already in flight is reused; a completed/failed one is not. */
  private requestStop(): Promise<boolean> {
    if (this.stopFlight) return this.stopFlight.promise;
    let resolve!: (ok: boolean) => void;
    const promise = new Promise<boolean>((r) => { resolve = r; });
    const flight: StopFlight = { promise, resolve, timer: null, socket: null, settled: false };
    this.stopFlight = flight;
    void this.socketOrConnect().then((socket) => {
      if (this.stopFlight !== flight) return;
      flight.socket = socket;
      try {
        socket.write(encodeJsonLine({ id: 0, op: 'motion.stop' }));
      } catch {
        this.finishStop(flight, false, true);
        return;
      }
      flight.timer = setTimeout(() => {
        // A late ACK is indistinguishable from a fresh one on this connection. Drop the
        // connection on timeout so it can never satisfy a later stop.
        if (this.stopFlight === flight) this.finishStop(flight, false, true);
      }, this.opts.stopTimeoutMs!);
    }, () => this.finishStop(flight, false, false));
    return promise;
  }

  private finishStop(flight: StopFlight, ok: boolean, destroySocket: boolean): void {
    if (flight.settled) return;
    flight.settled = true;
    if (flight.timer) clearTimeout(flight.timer);
    if (this.stopFlight === flight) this.stopFlight = null;
    if (destroySocket && flight.socket) {
      if (this.socket === flight.socket) this.socket = null;
      flight.socket.destroy();
    }
    flight.resolve(ok);
  }

  private async socketOrConnect(): Promise<net.Socket> {
    if (this.socket && !this.socket.destroyed) return this.socket;
    if (this.connecting) return this.connecting;
    const connecting = new Promise<net.Socket>((resolve, reject) => {
      const socket = net.createConnection({ host: this.opts.host!, port: this.opts.port! }, () => {
        if (this.connecting === connecting) this.connecting = null;
        this.socket = socket;
        resolve(socket);
      });
      const decoder = new JsonLinesDecoder();
      socket.setNoDelay(true);
      socket.setEncoding('utf8');
      socket.on('data', (chunk: string) => this.onData(socket, decoder, chunk));
      socket.on('error', (e) => {
        if (this.connecting === connecting) this.connecting = null;
        reject(e);
      });
      socket.on('close', () => {
        if (this.socket === socket) this.socket = null;
        const flight = this.stopFlight;
        if (flight && flight.socket === socket) this.finishStop(flight, false, false);
        for (const [, p] of [...this.pending]) {
          if (p.socket === socket) p.finish({ receipt: error('socket closed') });
        }
      });
    });
    this.connecting = connecting;
    return connecting;
  }

  private onData(socket: net.Socket, decoder: JsonLinesDecoder, chunk: string): void {
    const batch = decoder.push(chunk);
    for (const value of batch.values) {
      if (this.socket !== socket) return;
      const frame = value as WireFrame;
      if (typeof frame.id !== 'number') continue;
      if (frame.id === 0) {
        const flight = this.stopFlight;
        if (!flight || flight.socket !== socket) continue;
        if (frame.receipt?.accepted === true) this.finishStop(flight, true, false);
        else this.finishStop(flight, false, true);
        continue;
      }
      if (frame.event === 'progress' && !frame.receipt) continue;
      const p = this.pending.get(frame.id);
      if (!p || p.socket !== socket) continue;
      if (frame.error) {
        p.finish({ receipt: error(frame.error) });
        continue;
      }
      if (frame.receipt) p.finish({ receipt: frame.receipt, ...(frame.result !== undefined ? { result: frame.result } : {}) });
    }
  }
}
