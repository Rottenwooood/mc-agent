// Typed in-process event bus (spec §5.1-1). It is the only consumer of WorldPort.stream:
// every layer above sees camelCase domain events, never wire frames or HTTP.

import type { EventCursor, StreamFrame, WorldPort } from '@mc-agent/schema';

export type WorldFrameMap = {
  [K in StreamFrame['kind']]: Extract<StreamFrame, { kind: K }>;
};

export type WorldFrameKind = keyof WorldFrameMap;

export interface EventBusOptions {
  /** Called for listener exceptions and unexpected stream ends; never throws into the stream. */
  onError?: (error: unknown) => void;
  /** Delay before restarting a stream that ended without an abort. */
  retryMs?: number;
}

type Listener<K extends WorldFrameKind> = (frame: WorldFrameMap[K]) => void;

export class EventBus {
  private readonly listeners = new Map<WorldFrameKind, Set<(frame: never) => void>>();
  private abort: AbortController | undefined;
  private readonly retryMs: number;
  private cursor: EventCursor | undefined;
  private loop: Promise<void> | undefined;
  private running = false;

  constructor(
    private readonly port: WorldPort,
    private readonly opts: EventBusOptions = {},
  ) {
    this.retryMs = opts.retryMs ?? 500;
  }

  /** Last acknowledged stream position; the reconnect cursor. */
  get streamCursor(): EventCursor | undefined {
    return this.cursor;
  }

  on<K extends WorldFrameKind>(kind: K, listener: Listener<K>): () => void {
    let set = this.listeners.get(kind);
    if (!set) {
      set = new Set();
      this.listeners.set(kind, set);
    }
    set.add(listener as (frame: never) => void);
    return () => {
      set?.delete(listener as (frame: never) => void);
    };
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.abort = new AbortController();
    this.loop = this.run(this.abort.signal);
  }

  async stop(): Promise<void> {
    if (!this.running) return;
    this.running = false;
    this.abort?.abort();
    await this.loop?.catch(() => {});
    this.loop = undefined;
    this.abort = undefined;
  }

  private async run(signal: AbortSignal): Promise<void> {
    while (!signal.aborted) {
      try {
        for await (const frame of this.port.stream(this.cursor, signal)) {
          this.advance(frame);
          this.dispatch(frame);
        }
      } catch (e) {
        if (signal.aborted) return;
        this.opts.onError?.(e);
      }
      if (signal.aborted) return;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(done, this.retryMs);
        function done(): void {
          clearTimeout(timer);
          signal.removeEventListener('abort', done);
          resolve();
        }
        signal.addEventListener('abort', done, { once: true });
      });
    }
  }

  private advance(frame: StreamFrame): void {
    if (frame.kind === 'stream_reset') {
      this.cursor = { epoch: frame.epoch, seq: frame.seq };
      return;
    }
    if (frame.kind === 'self_tick') return;
    const epoch = this.cursor?.epoch ?? 0;
    this.cursor = { epoch, seq: Math.max(this.cursor?.seq ?? 0, frame.seq) };
  }

  private dispatch(frame: StreamFrame): void {
    const set = this.listeners.get(frame.kind);
    if (!set) return;
    for (const listener of [...set]) {
      try {
        (listener as (f: StreamFrame) => void)(frame);
      } catch (e) {
        this.opts.onError?.(e);
      }
    }
  }
}
