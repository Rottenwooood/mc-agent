// The single body lock and preemption arbiter (spec §6.1-1).
// P0 reflex/stop > P1 guard > P2 watch.preempt > P3 normal action.
// Guards/reflex/watchers never call body.motion.stop() themselves; they call preempt().

import { AsyncLocalStorage } from 'node:async_hooks';
import type { BodyPort, FailureReason } from '@mc-agent/schema';

export type LeasePriority = 0 | 1 | 2 | 3;

export interface LeaseInfo {
  id: string;
  priority: LeasePriority;
  label: string;
}

export class LeaseBusyError extends Error {
  constructor(readonly priority: LeasePriority, readonly label: string, readonly holder: LeaseInfo) {
    super(`body busy: ${holder.label} (P${holder.priority})`);
    this.name = 'LeaseBusyError';
  }
}

export interface PreemptRecord {
  priority: LeasePriority;
  reason: FailureReason;
  detail?: string;
  held: LeaseInfo | null;
}

interface LeaseEntry extends LeaseInfo {
  controller: AbortController;
  done: Promise<void>;
  resolveDone: () => void;
  wasPreempted?: boolean;
}

export class LeaseStepAbortedError extends Error {
  constructor(readonly reason: FailureReason, readonly detail?: string) {
    super(`step aborted before dispatch: ${reason}`);
    this.name = 'LeaseStepAbortedError';
  }
}

export interface LeaseStep {
  readonly signal: AbortSignal;
  readonly controller: AbortController;
  /**
   * Abort one step and start/reuse the single physical stop barrier. The returned promise
   * settles after the stop attempt; a failed stop is surfaced by runStep when the step unwinds.
   */
  cancel(reason: FailureReason, detail?: string): Promise<void>;
}

function abortFromSignal(signal: AbortSignal): LeaseStepAbortedError {
  const reason = signal.reason && typeof signal.reason === 'object'
    ? (signal.reason as { reason?: unknown }).reason
    : undefined;
  const detail = signal.reason && typeof signal.reason === 'object'
    ? (signal.reason as { detail?: unknown }).detail
    : undefined;
  return new LeaseStepAbortedError(
    typeof reason === 'string' ? reason as FailureReason : 'cancelled',
    typeof detail === 'string' ? detail : undefined,
  );
}

export class BodyLease {
  private current: LeaseEntry | null = null;
  private activeStep: LeaseStep | null = null;
  private nextId = 1;
  private transition: Promise<unknown> = Promise.resolve();
  private readonly idleListeners = new Set<(idle: boolean, completedNormally?: boolean) => void>();
  private lastPreempted: PreemptRecord | null = null;
  /** A new claim must cross the same physical stop barrier as the preempted action. */
  private barrier: Promise<void> | null = null;
  private stopAck: { promise: Promise<boolean>; error?: unknown; settled?: boolean } | null = null;
  private stopFailure: Error | null = null;
  private stopGenerationValue = 0;
  private readonly scopeContext = new AsyncLocalStorage<true>();

  constructor(private readonly body: BodyPort) {}

  get busy(): boolean {
    return this.current !== null;
  }

  get idle(): boolean {
    return this.current === null;
  }

  get info(): LeaseInfo | null {
    return this.current ? { id: this.current.id, priority: this.current.priority, label: this.current.label } : null;
  }

  get lastPreempt(): PreemptRecord | null {
    return this.lastPreempted;
  }

  onIdleChange(listener: (idle: boolean, completedNormally?: boolean) => void): () => void {
    this.idleListeners.add(listener);
    return () => this.idleListeners.delete(listener);
  }

  async acquire<T>(
    priority: LeasePriority,
    label: string,
    fn: (signal: AbortSignal, controller: AbortController) => Promise<T>,
  ): Promise<T> {
    if (this.current && this.scopeContext.getStore() === true) {
      return fn(this.current.controller.signal, this.current.controller);
    }
    const entry = await this.claim(priority, label);
    try {
      return await fn(entry.controller.signal, entry.controller);
    } finally {
      this.release(entry);
    }
  }

  /**
   * The only interruption entry. It aborts the holder and performs the 1-tick hard stop.
   * Same-priority P3 is accepted so a ProgressWatchdog can end its own lease.
   */
  async preempt(priority: LeasePriority, reason: FailureReason, detail?: string): Promise<void> {
    const cur = this.current;
    if (!cur) return;
    const can = priority === 0 || priority < cur.priority || (priority === 3 && cur.priority === 3);
    if (!can) return;
    if (cur.controller.signal.aborted) {
      cur.wasPreempted = true;
      // A step-level stop may already be in flight; reuse that same physical stop and
      // still wait for the scope to unwind before returning.
      await this.hardStop(cur);
      return;
    }
    cur.wasPreempted = true;
    this.lastPreempted = { priority, reason, ...(detail !== undefined ? { detail } : {}), held: this.info };
    // The signal reason is the single source of truth for L1; do not invent a second
    // arbitration path or rewrite a cancellation into a generic "cancelled".
    cur.controller.abort({ reason, ...(detail !== undefined ? { detail } : {}) });
    await this.hardStop(cur);
  }

  /**
   * Abort only the active step and run the 1-tick physical stop barrier without preempting
   * the enclosing Flow/L2 lease scope (used by `mode: 'halt'` guards).
   */
  async haltActiveStep(reason: FailureReason, detail?: string): Promise<void> {
    if (this.activeStep) {
      await this.activeStep.cancel(reason, detail);
      return;
    }
    if (this.current) {
      await this.beginStop();
    }
  }

  /**
   * One L1 body step inside the currently held scope. The step gets its own abort signal so
   * until/watchdog can stop only this step; outer guard/stop/budget abort still relays down.
   * A standalone call claims the lease exactly like acquire().
   */
  async runStep<T>(
    priority: LeasePriority,
    label: string,
    fn: (signal: AbortSignal, step: LeaseStep) => Promise<T>,
  ): Promise<T> {
    const outer = this.current;
    if (!outer || this.scopeContext.getStore() !== true) {
      return this.acquire(priority, label, async () => {
        // A standalone step still owns a lease entry; use that entry as the parent of the
        // step signal and the physical stop barrier.
        return this.withStep(this.current!, fn);
      });
    }
    await this.crossBarrier();
    return this.withStep(outer, fn);
  }

  private async withStep<T>(owner: LeaseEntry, fn: (signal: AbortSignal, step: LeaseStep) => Promise<T>): Promise<T> {
    const controller = new AbortController();
    const relay = (): void => controller.abort(owner.controller.signal.reason);
    if (owner.controller.signal.aborted) relay();
    else owner.controller.signal.addEventListener('abort', relay, { once: true });
    // The barrier only proves an older stop succeeded; it cannot authorize a step whose
    // parent scope was revoked while crossing it.
    if (owner.controller.signal.aborted) {
      owner.controller.signal.removeEventListener('abort', relay);
      throw abortFromSignal(owner.controller.signal);
    }
    let stopRequested: Promise<void> | undefined;
    let stopError: unknown;
    const step: LeaseStep = {
      signal: controller.signal,
      controller,
      cancel: (reason, detail) => {
        if (controller.signal.aborted) return stopRequested ?? Promise.resolve();
        controller.abort({ reason, ...(detail !== undefined ? { detail } : {}) });
        const barrier = this.beginStop();
        // The caller (watchdog/until) does not await this; preserve the error for runStep's
        // unwind so a rejected stop still stops the enclosing Flow.
        stopRequested = barrier.catch((error: unknown) => { stopError = error; });
        return stopRequested;
      },
    };
    this.activeStep = step;
    try {
      return await fn(controller.signal, step);
    } finally {
      if (this.activeStep === step) this.activeStep = null;
      owner.controller.signal.removeEventListener('abort', relay);
      if (stopRequested) await stopRequested;
      if (stopError) throw stopError;
    }
  }

  /** Run a composite L2/L3 action under one body ownership; nested L1 calls share it. */
  async runScoped<T>(
    priority: LeasePriority,
    label: string,
    fn: (signal: AbortSignal, controller: AbortController) => Promise<T>,
  ): Promise<T> {
    if (this.current && this.scopeContext.getStore() === true) {
      return fn(this.current.controller.signal, this.current.controller);
    }
    const entry = await this.claim(priority, label);
    try {
      return await this.scopeContext.run(true, () => fn(entry.controller.signal, entry.controller));
    } finally {
      const normal = !entry.wasPreempted && !entry.controller.signal.aborted;
      try { entry.resolveDone(); } finally { if (this.current === entry) { this.current = null; this.notifyIdle(true, normal); } }
    }
  }

  /**
   * Atomically preempt any busy lower-priority holder (confirming the physical stop
   * barrier) and immediately enter a scoped execution at the target priority.
   */
  async preemptAndRunScoped<T>(
    priority: LeasePriority,
    label: string,
    reason: FailureReason,
    detail: string | undefined,
    fn: (signal: AbortSignal, controller: AbortController) => Promise<T>,
  ): Promise<T> {
    if (this.current && this.scopeContext.getStore() === true) {
      return fn(this.current.controller.signal, this.current.controller);
    }
    const entry = await this.claim(priority, label, reason, detail);
    try {
      return await this.scopeContext.run(true, () => fn(entry.controller.signal, entry.controller));
    } finally {
      const normal = !entry.wasPreempted && !entry.controller.signal.aborted;
      try { entry.resolveDone(); } finally { if (this.current === entry) { this.current = null; this.notifyIdle(true, normal); } }
    }
  }

  /**
   * Short cleanup scope after a preemption. The original lease is aborted, so cleanup gets
   * one fresh controller on the same single BodyLease and restores the original owner.
   */
  async runCleanup<T>(
    priority: LeasePriority,
    label: string,
    fn: (signal: AbortSignal, controller: AbortController) => Promise<T>,
  ): Promise<T> {
    const original = this.current;
    if (!original || !original.controller.signal.aborted) return this.runScoped(priority, label, fn);
    // A preemption's barrier also waits for the outer flow scope, so cleanup may only
    // wait for the physical stop acknowledgement here. A failed stop must remain failed:
    // no cleanup with body side effects may run without that acknowledgement.
    if (this.stopAck) {
      const ok = await withTimeout(this.stopAck.promise, 2000, 'body stop timed out');
      if (!ok) throw new Error('body stop was not acknowledged');
    }
    const controller = new AbortController();
    let resolveDone!: () => void;
    const done = new Promise<void>((resolve) => { resolveDone = resolve; });
    const entry: LeaseEntry = {
      id: `cleanup-${this.nextId++}`,
      priority,
      label,
      controller,
      done,
      resolveDone,
    };
    this.current = entry;
    try {
      return await this.scopeContext.run(true, () => fn(controller.signal, controller));
    } finally {
      if (this.current === entry) this.current = original;
      resolveDone();
    }
  }

  /** Most recent unconfirmed physical stop; cleared only by a later successful stop. */
  get lastStopFailure(): Error | null {
    return this.stopFailure;
  }

  /** Increments on every explicit user stop; queued reflexes use it to cancel before side effects. */
  get stopGeneration(): number {
    return this.stopGenerationValue;
  }

  /**
   * Claim only when the body is idle, atomically with respect to other claimants. A busy
   * body returns undefined; it never preempts a normal action just to run an idle reflex.
   */
  async tryRunScoped<T>(
    priority: LeasePriority,
    label: string,
    fn: (signal: AbortSignal, controller: AbortController) => Promise<T>,
  ): Promise<T | undefined> {
    if (this.current && this.scopeContext.getStore() === true) return fn(this.current.controller.signal, this.current.controller);
    const entry = await this.withTransition(async () => {
      if (this.current) return undefined;
      await this.crossBarrier();
      let resolveDone!: () => void;
      const done = new Promise<void>((resolve) => { resolveDone = resolve; });
      const next: LeaseEntry = {
        id: `lease-${this.nextId++}`,
        priority,
        label,
        controller: new AbortController(),
        done,
        resolveDone,
      };
      this.current = next;
      this.notifyIdle(false);
      return next;
    });
    if (!entry) return undefined;
    try {
      return await this.scopeContext.run(true, () => fn(entry.controller.signal, entry.controller));
    } finally {
      const normal = !entry.wasPreempted && !entry.controller.signal.aborted;
      try { entry.resolveDone(); } finally { if (this.current === entry) { this.current = null; this.notifyIdle(true, normal); } }
    }
  }

  get scoped(): boolean {
    return this.scopeContext.getStore() === true && this.current !== null;
  }

  get scopedSignal(): AbortSignal | undefined {
    return this.scoped ? this.current!.controller.signal : undefined;
  }

  /** User body.motion.stop path: always P0 and always hard-stops the driver. */
  async stop(): Promise<void> {
    this.stopGenerationValue += 1;
    if (this.current) {
      await this.preempt(0, 'cancelled');
      return;
    }
    if (this.stopAck?.settled) this.barrier = null;
    await this.beginStop();
  }

  /** Normal completion of an owned step uses the same acknowledged physical barrier. */
  finishMotion(): Promise<void> {
    return this.beginStop();
  }

  /** Start or reuse the single in-flight physical stop, and expose its barrier. */
  private beginStop(): Promise<void> {
    if (this.barrier) return this.barrier;
    const ack: NonNullable<BodyLease['stopAck']> = { promise: Promise.resolve(false) };
    ack.promise = this.body.motion.stop().then(
      () => true,
      (error: unknown) => {
        ack.error = error;
        return false;
      },
    );
    this.stopAck = ack;
    const barrier = withTimeout(ack.promise, 2000, 'body stop timed out').then((ok) => {
      if (!ok) throw ack.error instanceof Error ? ack.error : new Error('body stop was not acknowledged');
      this.stopFailure = null;
    }).catch((error: Error) => {
      this.stopFailure = error;
      throw error;
    }).finally(() => {
      ack.settled = true;
    });
    this.barrier = barrier;
    return barrier;
  }

  private async hardStop(entry: LeaseEntry): Promise<void> {
    await this.beginStop();
    await withTimeout(entry.done, 2000, 'body stop timed out');
  }

  private async stopOnly(): Promise<void> {
    await withTimeout(this.body.motion.stop(), 2000, 'body stop timed out');
    this.stopFailure = null;
  }

  private async crossBarrier(): Promise<void> {
    const prior = this.barrier;
    if (!prior) return;
    try {
      await prior;
    } catch {
      // A failed/timed-out stop is not confirmation. Retry the physical stop; only a
      // successful stop (or a later explicit stop) clears the barrier for a new holder.
      await this.stopOnly();
    }
    if (this.barrier === prior) this.barrier = null;
  }

  private async claim(priority: LeasePriority, label: string, reason?: FailureReason, detail?: string): Promise<LeaseEntry> {
    return this.withTransition(async () => {
      for (;;) {
        const cur = this.current;
        if (!cur) break;
        if (priority < cur.priority) {
          if (cur.controller.signal.aborted) {
            throw new LeaseBusyError(priority, label, { id: cur.id, priority: cur.priority, label: cur.label });
          }
          await this.preempt(priority, reason ?? preemptReason(priority), detail);
          continue;
        }
        throw new LeaseBusyError(priority, label, { id: cur.id, priority: cur.priority, label: cur.label });
      }
      await this.crossBarrier();
      let resolveDone!: () => void;
      const done = new Promise<void>((resolve) => {
        resolveDone = resolve;
      });
      const entry: LeaseEntry = {
        id: `lease-${this.nextId++}`,
        priority,
        label,
        controller: new AbortController(),
        done,
        resolveDone,
      };
      this.current = entry;
      this.notifyIdle(false);
      return entry;
    });
  }

  /** Serializes only the lock transition; the held action never holds this mutex. */
  private async withTransition<T>(fn: () => Promise<T>): Promise<T> {
    const prev = this.transition;
    let release!: () => void;
    this.transition = new Promise<void>((resolve) => {
      release = resolve;
    });
    await prev.catch(() => {});
    try {
      return await fn();
    } finally {
      release();
    }
  }

  private release(entry: LeaseEntry): void {
    const normal = !entry.wasPreempted && !entry.controller.signal.aborted;
    entry.resolveDone();
    if (this.current === entry) {
      this.current = null;
      this.notifyIdle(true, normal);
    }
  }

  private notifyIdle(idle: boolean, completedNormally?: boolean): void {
    for (const listener of [...this.idleListeners]) {
      try {
        listener(idle, completedNormally);
      } catch {
        /* listeners must never break the lock */
      }
    }
  }
}

function preemptReason(priority: LeasePriority): FailureReason {
  if (priority === 0) return 'reflex_triggered';
  if (priority === 1) return 'guard_tripped';
  if (priority === 2) return 'watch_preempted';
  return 'stalled';
}

function withTimeout<T>(p: Promise<T>, ms: number, message: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), ms);
    p.then(
      (value) => { clearTimeout(timer); resolve(value); },
      (err) => { clearTimeout(timer); reject(err); },
    );
  });
}
