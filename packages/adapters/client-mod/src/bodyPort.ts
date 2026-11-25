// Thin ClientMod BodyPort over the local TCP JSON-Lines control socket (spec §4.2).
// Only channel methods go over the wire; no policy and no client-side reads.

import net from 'node:net';
import { JsonLinesDecoder, encodeJsonLine } from '@mc-agent/foundation';
import type {
  AbortOpts,
  BodyPort,
  BodyState,
  ClickMode,
  ConnectOptions,
  ControlFlags,
  Face,
  Hand,
  Receipt,
  Vec3,
} from '@mc-agent/schema';

export interface ClientModBodyOptions {
  host?: string;
  port?: number;
  timeoutMs?: number;
}

interface Pending {
  finish: (frame: { receipt: Receipt; result?: unknown }) => void;
  timer: ReturnType<typeof setTimeout>;
  cleanup: () => void;
}

interface WireFrame {
  id?: number;
  event?: string;
  receipt?: Receipt;
  result?: unknown;
  error?: string;
}

const ok = (detail?: string): Receipt => ({ accepted: true, code: 'ok', ...(detail ? { detail } : {}) });
const cancelled = (): Receipt => ({ accepted: true, code: 'cancelled' });
const error = (detail: string): Receipt => ({ accepted: false, code: 'error', detail });

/** Sends one op and waits for its terminal receipt. Progress frames are ignored. */
export class ClientModBodyAdapter implements BodyPort {
  private socket: net.Socket | null = null;
  private connecting: Promise<net.Socket> | null = null;
  private readonly decoder = new JsonLinesDecoder();
  private readonly pending = new Map<number, Pending>();
  private nextId = 1;
  private readonly stopWaiters: Array<(ok: boolean) => void> = [];
  private readonly opts: ClientModBodyOptions;

  constructor(opts: ClientModBodyOptions = {}) {
    this.opts = {
      host: opts.host ?? process.env.MCAGENT_CONTROL_HOST ?? '127.0.0.1',
      port: opts.port ?? Number(process.env.MCAGENT_CONTROL_PORT ?? 8766),
      timeoutMs: opts.timeoutMs ?? Number(process.env.MCAGENT_CONTROL_TIMEOUT_MS ?? 120000),
    };
  }

  readonly motion: BodyPort['motion'] = {
    aim: (target) => this.call('motion.aim', { target }),
    steer: (controls, maxTicks, opts) => this.call('motion.steer', { controls, maxTicks }, opts),
    walk: (pos, opts) => this.call('motion.walk', {
      pos,
      ...(opts.range !== undefined ? { range: opts.range } : {}),
      ...(opts.maxNodes !== undefined ? { maxNodes: opts.maxNodes } : {}),
      ...(opts.thinkTimeoutMs !== undefined ? { thinkTimeoutMs: opts.thinkTimeoutMs } : {}),
    }, opts),
    track: (entityId, maxTicks, opts) => this.call('motion.track', { entityId, maxTicks }, opts),
    stop: async () => {
      // A formal stop must cross the same bounded connect/write path as every other op;
      // a dropped control socket must not turn stop into a silent no-op.
      const socket = await this.socketOrConnect();
      const ack = new Promise<boolean>((resolve) => {
        let settled = false;
        const wake = (ok: boolean): void => {
          if (settled) return;
          settled = true;
          resolve(ok);
        };
        this.stopWaiters.push(wake);
        setTimeout(() => {
          wake(false);
          const idx = this.stopWaiters.indexOf(wake);
          if (idx >= 0) this.stopWaiters.splice(idx, 1);
        }, 2000);
      });
      try {
        socket.write(encodeJsonLine({ id: 0, op: 'motion.stop' }));
      } catch (e) {
        for (const wake of this.stopWaiters.splice(0)) wake(false);
        throw e;
      }
      // Locally end pending body calls, but do not claim the physical stop until Java's
      // id=0 acknowledgement arrives.
      for (const [, p] of this.pending) p.finish({ receipt: cancelled() });
      if (!(await ack)) throw new Error('motion.stop acknowledgement timeout');
    },
  };

  readonly hand: BodyPort['hand'] = {
    select: (slot) => this.call('hand.select', { slot }),
    mine: (pos, face, opts) => this.call('hand.mine', { pos, face }, opts),
    useBlock: (pos, face, opts) => this.call('hand.useBlock', { pos, face, ...opts }),
    useEntity: (entityId, opts) => this.call('hand.useEntity', { entityId, ...opts }),
    attack: (entityId) => this.call('hand.attack', { entityId }),
    hold: (hand, maxTicks, opts) => this.call('hand.hold', { hand, maxTicks }, opts),
  };

  readonly window: BodyPort['window'] = {
    click: (menuSlot, mode, hotbar) => this.call('window.click', { menuSlot, mode, ...(hotbar !== undefined ? { hotbar } : {}) }),
    button: (buttonId) => this.call('window.button', { buttonId }),
    rename: (text) => this.call('window.rename', { text }),
    trade: (index) => this.call('window.trade', { index }),
    close: () => this.call('window.close', {}),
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
          this.sendBare('motion.stop');
          finish({ receipt: cancelled() });
        };
        signal?.addEventListener('abort', abort, { once: true });
        const timer = setTimeout(() => {
          this.sendBare('motion.stop');
          finish({ receipt: error(`timeout after ${this.opts.timeoutMs}ms`) });
        }, this.opts.timeoutMs);
        const cleanup = (): void => signal?.removeEventListener('abort', abort);
        this.pending.set(id, { finish, timer, cleanup });
        try {
          socket.write(encodeJsonLine({ id, op, args }));
        } catch (e) {
          finish({ receipt: error(String((e as Error)?.message ?? e)) });
        }
      }, (e: unknown) => resolve({ receipt: error(String((e as Error)?.message ?? e)) }));
    });
  }

  private sendBare(op: string): void {
    try {
      this.socket?.write(encodeJsonLine({ id: 0, op }));
    } catch {
      /* stop is best-effort; the body lease still aborts locally */
    }
  }

  private async socketOrConnect(): Promise<net.Socket> {
    if (this.socket && !this.socket.destroyed) return this.socket;
    if (this.connecting) return this.connecting;
    this.connecting = new Promise<net.Socket>((resolve, reject) => {
      const socket = net.createConnection({ host: this.opts.host!, port: this.opts.port! }, () => {
        this.socket = socket;
        this.connecting = null;
        resolve(socket);
      });
      socket.setNoDelay(true);
      socket.setEncoding('utf8');
      socket.on('data', (chunk: string) => this.onData(chunk));
      socket.on('error', (e) => {
        this.connecting = null;
        reject(e);
      });
      socket.on('close', () => {
        this.socket = null;
        for (const [, p] of this.pending) {
          p.finish({ receipt: error('socket closed') });
        }
        this.pending.clear();
      });
    });
    return this.connecting;
  }

  private onData(chunk: string): void {
    const batch = this.decoder.push(chunk);
    for (const value of batch.values) {
      const frame = value as WireFrame;
      if (typeof frame.id !== 'number') continue;
      if (frame.id === 0) {
        if (frame.receipt) for (const wake of this.stopWaiters.splice(0)) wake(true);
        continue;
      }
      if (frame.event === 'progress' && !frame.receipt) continue;
      const p = this.pending.get(frame.id);
      if (!p) continue;
      if (frame.error) {
        p.finish({ receipt: error(frame.error) });
        continue;
      }
      if (frame.receipt) p.finish({ receipt: frame.receipt, ...(frame.result !== undefined ? { result: frame.result } : {}) });
    }
  }
}
