// The single event-subscription and fresh-sample runtime shared by Session rules,
// Scoped guards and ordinary watches (spec §5.1/§6.1). It owns no safety polarity and
// imports no flow code; interpreters register a batch listener and decide meaning.

import type { RuleSample, StreamFrame } from '@mc-agent/schema';
import type { WorldStore } from '@mc-agent/world/v2';
import type { BodyLease } from './lease.js';

export interface RuleBatch {
  current: RuleSample;
  previous?: RuleSample;
  /** True only for a fresh self_tick sample that advanced the server tick. */
  selfAdvanced: boolean;
  tick: number;
}

type BatchListener = (batch: RuleBatch) => void;

export class RuleRuntime {
  private readonly unsubs: Array<() => void> = [];
  private readonly listeners = new Set<BatchListener>();
  private current?: RuleSample;
  private previous?: RuleSample;
  private lastEpoch = -1;
  private lastDimension: string | undefined;
  private scheduled = false;
  private pendingSelf = false;
  private started = false;
  private stopped = false;

  constructor(
    readonly store: WorldStore,
    private readonly lease: BodyLease,
  ) {}

  get sample(): RuleSample | undefined {
    return this.current;
  }

  get previousSample(): RuleSample | undefined {
    return this.previous;
  }

  onBatch(listener: BatchListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  start(): void {
    if (this.started || this.stopped) return;
    this.started = true;
    for (const kind of ['self_tick', 'block_changed', 'entity_delta', 'inventory_changed', 'window_changed'] as const) {
      this.unsubs.push(this.store.eventBus.on(kind, (frame) => this.onFrame(frame)));
    }
    this.unsubs.push(this.store.eventBus.on('stream_reset', () => {
      this.previous = undefined;
      this.current = undefined;
      this.lastEpoch = -1;
      this.lastDimension = undefined;
      this.pendingSelf = false;
    }));
    this.unsubs.push(this.store.onStaleChange((stale) => {
      if (!stale) {
        this.previous = undefined;
        this.current = undefined;
        this.lastEpoch = -1;
        this.lastDimension = undefined;
        this.prime();
        if (this.current) this.emit(true);
        return;
      }
      // A silent stream cannot deliver a self_tick for the unknown-tick grace. The
      // one central stale deadline stops every body scope, including a P0 reflex.
      this.previous = undefined;
      this.current = undefined;
      this.pendingSelf = false;
      void this.lease.preempt(0, 'insufficient_evidence', 'observation stale').catch(() => {});
    }));
    this.prime();
    if (this.current) this.emit(true);
  }

  stop(): void {
    this.stopped = true;
    for (const unsub of this.unsubs.splice(0)) unsub();
    this.listeners.clear();
  }

  private prime(): void {
    const self = this.store.self?.value;
    if (!self || !this.store.isFresh()) return;
    this.current = { self, serverTick: this.store.serverTick };
    this.previous = undefined;
    this.lastEpoch = this.store.streamEpoch;
    this.lastDimension = self.dimension;
  }

  private onFrame(frame: StreamFrame): void {
    if (this.stopped) return;
    let selfAdvanced = false;
    if (frame.kind === 'self_tick' && this.store.isFresh()) {
      const epoch = this.store.streamEpoch;
      if (epoch !== this.lastEpoch || frame.dimension !== this.lastDimension) {
        this.previous = undefined;
        this.current = undefined;
        this.lastEpoch = epoch;
        this.lastDimension = frame.dimension;
      }
      if (!this.current || frame.tick > this.current.serverTick) {
        this.previous = this.current;
        this.current = { self: frame.self, serverTick: frame.tick };
        selfAdvanced = true;
      } else if (frame.tick === this.current.serverTick) {
        // Same tick refresh: update the current fact for when-only rules, but never
        // consume hp/previous again for rearm.
        this.current = { self: frame.self, serverTick: frame.tick };
      }
    }
    if (selfAdvanced) this.pendingSelf = true;
    this.schedule();
  }

  private schedule(): void {
    if (this.scheduled || this.stopped) return;
    this.scheduled = true;
    queueMicrotask(() => {
      this.scheduled = false;
      const advanced = this.pendingSelf;
      this.pendingSelf = false;
      this.emit(advanced);
    });
  }

  private emit(selfAdvanced: boolean): void {
    if (this.stopped || !this.current) return;
    const batch: RuleBatch = {
      current: this.current,
      ...(this.previous ? { previous: this.previous } : {}),
      selfAdvanced,
      tick: this.current.serverTick,
    };
    for (const listener of [...this.listeners]) {
      try {
        listener(batch);
      } catch {
        // Rule callbacks cannot break the shared event loop.
      }
    }
  }
}
