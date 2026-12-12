// Background watcher manager (spec §6.1-5): predicate/timer/at_tick/any_of,
// notify mailbox or P2 preemption. Predicate unknown never fires.

import { normalizeExpr, type Expr, type OrdinaryWatchSpec } from '@mc-agent/schema';
import type { WorldStore } from '@mc-agent/world/v2';
import type { AlertMailbox } from './alerts.js';
import { evalExpr, evalTri } from './expr.js';
import type { BodyLease } from './lease.js';
import { RuleRuntime } from './rules.js';

export type WatchPolicy = 'notify' | 'preempt';
export type WatchTrigger = 'edge' | 'level';

export interface WatchRegistration {
  id: string;
  spec: OrdinaryWatchSpec;
  policy: WatchPolicy;
  once: boolean;
  trigger?: WatchTrigger;
}

export interface WatchDescription extends WatchRegistration {
  createdAtTick: number;
  fired: boolean;
  lastValue?: true | false | undefined;
  /** Per-branch levels for composite any_of watches. */
  lastBranches?: Array<true | false | undefined>;
}


function flattenLeaves(spec: OrdinaryWatchSpec): OrdinaryWatchSpec[] {
  if (spec.kind !== 'any_of') return [spec];
  return spec.branches.flatMap((branch) => flattenLeaves(branch));
}

function normalizeWatchSpec(spec: OrdinaryWatchSpec, path = 'spec'): OrdinaryWatchSpec {
  switch (spec.kind) {
    case 'predicate':
      return { ...spec, predicate: normalizeExpr(spec.predicate, `${path}.predicate`) };
    case 'timer':
      return typeof spec.afterTicks === 'number'
        ? spec
        : { ...spec, afterTicks: normalizeExpr(spec.afterTicks, `${path}.afterTicks`) };
    case 'at_tick':
      return typeof spec.serverTick === 'number'
        ? spec
        : { ...spec, serverTick: normalizeExpr(spec.serverTick, `${path}.serverTick`) };
    case 'any_of':
      return {
        ...spec,
        branches: spec.branches.map((branch, i) => normalizeWatchSpec(branch, `${path}.branches[${i}]`)),
      };
  }
}

export interface AwaitResult {
  matched: boolean;
  ticks: number;
  reason: 'matched' | 'budget_exceeded' | 'cancelled' | 'guard_tripped' | 'insufficient_evidence' | 'precondition_failed';
  detail?: string;
}

export interface AwaitOptions {
  signal?: AbortSignal;
  /** Central guard/readiness check evaluated on the same self_tick stream. */
  interrupted?: () => 'cancelled' | 'guard_tripped' | 'insufficient_evidence' | undefined;
}

export class WatcherManager {
  private readonly watches = new Map<string, WatchDescription>();
  private readonly rules: RuleRuntime;
  private readonly ownsRules: boolean;
  private unsubscribe?: () => void;
  private readonly pendingAwaits = new Set<(result: AwaitResult) => void>();
  private started = false;
  private stopped = false;

  constructor(
    private readonly store: WorldStore,
    private readonly lease: BodyLease,
    private readonly alerts: AlertMailbox,
    rules?: RuleRuntime,
  ) {
    this.rules = rules ?? new RuleRuntime(store, lease);
    this.ownsRules = rules === undefined;
  }

  start(): void {
    if (this.started || this.stopped) return;
    this.started = true;
    this.unsubscribe = this.rules.onBatch(() => this.evaluate());
    if (this.ownsRules) this.rules.start();
    this.evaluate();
  }

  stop(): void {
    this.stopped = true;
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    const pending = [...this.pendingAwaits];
    this.pendingAwaits.clear();
    for (const done of pending) done({ matched: false, ticks: 0, reason: 'cancelled' });
    if (this.ownsRules) this.rules.stop();
  }

  has(id: string): boolean {
    return this.watches.has(id);
  }

  add(
    id: string,
    spec: OrdinaryWatchSpec,
    policy: WatchPolicy = 'notify',
    once = true,
    trigger: WatchTrigger = 'edge',
  ): WatchDescription {
    if (this.watches.has(id)) throw new Error(`watch already exists: ${id}`);
    const normalizedSpec = normalizeWatchSpec(spec);
    const record: WatchDescription = { id, spec: normalizedSpec, policy, once, trigger, createdAtTick: this.store.serverTick, fired: false };
    // Arm edge watchers at their current level so an already-true condition waits for a
    // rising transition. Level watchers and timer/at_tick stay unarmed and fire immediately
    // if already satisfied.
    const arm = trigger !== 'level';
    record.lastValue = !arm || normalizedSpec.kind === 'timer' || normalizedSpec.kind === 'at_tick'
      ? undefined
      : this.evaluateSpec(normalizedSpec, record, this.store.serverTick);
    if (normalizedSpec.kind === 'any_of') {
      record.lastBranches = flattenLeaves(normalizedSpec).map((branch) =>
        !arm || branch.kind === 'timer' || branch.kind === 'at_tick'
          ? undefined
          : this.evaluateSpec(branch, record, this.store.serverTick));
    }
    this.watches.set(id, record);
    this.evaluate();
    return record;
  }

  remove(id?: string): string[] {
    if (id === undefined) {
      const ids = [...this.watches.keys()];
      this.watches.clear();
      return ids;
    }
    return this.watches.delete(id) ? [id] : [];
  }

  list(): WatchDescription[] {
    return [...this.watches.values()];
  }

  /** Active wait: event-driven until expression or tick budget. Guards are owned by the caller. */
  await(until: Expr | undefined, maxTicks: number, ids?: string[], opts: AwaitOptions = {}): Promise<AwaitResult> {
    const start = this.store.serverTick;
    const watched = ids ? new Set(ids) : undefined;
    const known = watched ? new Set([...watched].filter((id) => this.watches.has(id))) : undefined;
    if (!this.store.isFresh()) return Promise.resolve({ matched: false, ticks: 0, reason: 'insufficient_evidence' });
    const interrupted = (ticks: number): AwaitResult | undefined => {
      const reason = opts.interrupted?.();
      if (reason) return { matched: false, ticks, reason };
      if (opts.signal?.aborted) return { matched: false, ticks, reason: 'cancelled' };
      return undefined;
    };
    const initial = interrupted(0);
    if (initial) return Promise.resolve(initial);
    if (until === undefined && !watched) return Promise.resolve({ matched: true, ticks: 0, reason: 'matched' });
    return new Promise<AwaitResult>((resolve) => {
      let unsub: () => void = () => {};
      let unsubStale: () => void = () => {};
      let settled = false;
      const onAbort = (): void => {
        const reason = opts.signal?.reason && typeof opts.signal.reason === 'object'
          ? (opts.signal.reason as { reason?: unknown }).reason
          : undefined;
        done({
          matched: false,
          ticks: this.store.serverTick - start,
          reason: reason === 'guard_tripped' || reason === 'insufficient_evidence' ? reason : 'cancelled',
        });
      };
      const done = (result: AwaitResult): void => {
        if (settled) return;
        settled = true;
        this.pendingAwaits.delete(done);
        unsub();
        unsubStale();
        opts.signal?.removeEventListener('abort', onAbort);
        resolve(result);
      };
      this.pendingAwaits.add(done);
      opts.signal?.addEventListener('abort', onAbort, { once: true });
      unsubStale = this.store.onStaleChange((stale) => {
        if (stale) done({ matched: false, ticks: this.store.serverTick - start, reason: 'insufficient_evidence' });
      });
      unsub = this.store.eventBus.on('self_tick', (f) => {
        const ticks = f.tick - start;
        const stop = interrupted(ticks);
        if (stop) {
          done(stop);
          return;
        }
        if (until !== undefined) {
          let matched = false;
          try {
            matched = evalTri(until, { store: this.store }) === true;
          } catch (e) {
            done({ matched: false, ticks, reason: 'precondition_failed', detail: String((e as Error)?.message ?? e) });
            return;
          }
          if (matched) {
            done({ matched: true, ticks, reason: 'matched' });
            return;
          }
        }
        if (watched && known) {
          for (const id of watched) {
            const rec = this.watches.get(id);
            if (rec?.fired === true || (known.has(id) && !rec)) {
              done({ matched: true, ticks, reason: 'matched' });
              return;
            }
          }
        }
        if (ticks >= maxTicks) done({ matched: false, ticks, reason: 'budget_exceeded' });
      });
      if (this.stopped) done({ matched: false, ticks: 0, reason: 'budget_exceeded' });
    });
  }

  private evaluate(): void {
    if (this.stopped) return;
    const tick = this.store.serverTick;
    for (const record of [...this.watches.values()]) {
      const value = this.evaluateSpec(record.spec, record, tick);
      if (record.once) {
        if (record.fired) continue;
        if (record.spec.kind === 'any_of') {
          const leaves = flattenLeaves(record.spec);
          const levels = leaves.map((branch) => this.evaluateSpec(branch, record, tick));
          // One baseline rule for every branch kind and trigger: a determined `true` fires
          // unless the branch was already `true` in the last determined sample. An unknown
          // sample is never stored, so it can neither arm nor mask a rise; a branch whose
          // first determined value is `true` fires exactly like a plain predicate does.
          const rising = levels.some((level, i) => level === true && record.lastBranches?.[i] !== true);
          // Keep the last determined level across an Unknown sample. A lit→unknown→dark
          // sequence must still see the previous lit=false predicate level and fire.
          const next = (record.lastBranches ?? []).slice();
          levels.forEach((level, i) => {
            if (level !== undefined) next[i] = level;
          });
          record.lastBranches = next;
          if (!rising) continue;
        } else {
          if (value !== true) {
            if (value === false) record.lastValue = false;
            continue;
          }
          if (record.lastValue === true) continue;
        }
        record.fired = true;
        this.fire(record, tick);
        this.watches.delete(record.id);
        continue;
      }
      if (record.spec.kind === 'any_of') {
        const leaves = flattenLeaves(record.spec);
        const levels = leaves.map((branch) => this.evaluateSpec(branch, record, tick));
        const rising = levels.some((level, i) => level === true && record.lastBranches?.[i] !== true);
        const next = (record.lastBranches ?? []).slice();
        levels.forEach((level, i) => {
          if (level !== undefined) next[i] = level;
        });
        record.lastBranches = next;
        if (levels.every((level) => level === false)) record.fired = false;
        if (rising) {
          record.fired = true;
          this.fire(record, tick);
        }
        continue;
      }
      const rising = value === true && record.lastValue !== true;
      // Preserve last determined state across Unknown samples (spec §6.1-6).
      if (value !== undefined) record.lastValue = value;
      if (value === false) record.fired = false;
      if (rising) {
        record.fired = true;
        this.fire(record, tick);
      }
    }
  }

  private evaluateSpec(spec: OrdinaryWatchSpec, record: WatchDescription, tick: number): true | false | undefined {
    switch (spec.kind) {
      case 'predicate':
        return evalTri(spec.predicate, { store: this.store });
      case 'timer': {
        const raw = typeof spec.afterTicks === 'number' ? spec.afterTicks : evalExpr(spec.afterTicks, { store: this.store });
        const after = typeof raw === 'number' && Number.isFinite(raw) ? Math.max(0, raw) : undefined;
        return after === undefined ? undefined : tick >= record.createdAtTick + after;
      }
      case 'at_tick': {
        const raw = typeof spec.serverTick === 'number' ? spec.serverTick : evalExpr(spec.serverTick, { store: this.store });
        return typeof raw === 'number' && Number.isFinite(raw) ? tick >= raw : undefined;
      }
      case 'any_of': {
        let unknown = false;
        for (const branch of spec.branches) {
          const v = this.evaluateSpec(branch, record, tick);
          if (v === true) return true;
          if (v === undefined) unknown = true;
        }
        return unknown ? undefined : false;
      }
    }
  }

  private fire(record: WatchDescription, tick: number): void {
    this.alerts.push({
      watchId: record.id,
      tick,
      policy: record.policy,
      reason: record.policy === 'preempt' ? 'watch_preempted' : 'watch_matched',
      data: { spec: record.spec },
    });
    if (record.policy === 'preempt') {
      void this.lease.preempt(2, 'watch_preempted', record.id).catch(() => {});
    }
  }
}
