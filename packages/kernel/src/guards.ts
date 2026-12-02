// Scoped safety constraints (spec §6.1-3). Scoped guards use true = safe and are
// evaluated on the one shared RuleRuntime batch. They can only tighten a Flow scope;
// there is no global action-name safety floor here.

import type { FailureReason, GuardSpec } from '@mc-agent/schema';
import type { WorldStore } from '@mc-agent/world/v2';
import { evalTri } from './expr.js';
import type { BodyLease, LeasePriority } from './lease.js';
import { RuleRuntime } from './rules.js';

export interface GuardConfig {
  unknownTicks: number;
}

export const DEFAULT_GUARD_CONFIG: GuardConfig = Object.freeze({ unknownTicks: 3 });

export interface GuardScope {
  id: string;
  guards: GuardSpec[];
  /** Lexical Flow variables in scope when the guard was pushed. */
  vars?: ReadonlyMap<string, unknown>;
}

export interface GuardTrip {
  guardId: string;
  key: string;
  scopeId: string;
  mode: 'trip' | 'halt';
  detail: string;
}

export interface SafetyCheck {
  ready: boolean;
  safe: boolean;
  reason?: FailureReason;
  detail?: string;
}

export class GuardEngine {
  private readonly scopes: GuardScope[] = [];
  private readonly unknown = new Map<string, number>();
  private readonly unknownTick = new Map<string, number>();
  private readonly tripped = new Map<string, GuardTrip>();
  private readonly tripSubscribers = new Set<(trip: GuardTrip) => void>();
  private readonly rules: RuleRuntime;
  private readonly ownsRules: boolean;
  private unsubscribe?: () => void;
  private started = false;
  private stopped = false;

  constructor(
    private readonly store: WorldStore,
    private readonly lease: BodyLease,
    private readonly cfg: GuardConfig = DEFAULT_GUARD_CONFIG,
    private readonly onTrip?: (trip: GuardTrip) => void,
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
    if (this.ownsRules) this.rules.stop();
  }

  /** Observe a guard trip without acquiring the body lease (used by watch.await). */
  onGuardTrip(listener: (trip: GuardTrip) => void): () => void {
    this.tripSubscribers.add(listener);
    return () => this.tripSubscribers.delete(listener);
  }

  /** Push a Flow guard scope; the returned function removes the same scope id. */
  pushScope(scope: GuardScope): () => void {
    this.scopes.push(scope);
    this.evaluate();
    return () => {
      const idx = this.scopes.findIndex((s) => s.id === scope.id);
      if (idx >= 0) this.scopes.splice(idx, 1);
      for (const g of scope.guards) {
        this.unknown.delete(`${scope.id}:${g.id}`);
        this.unknownTick.delete(`${scope.id}:${g.id}`);
        this.tripped.delete(`${scope.id}:${g.id}`);
      }
      this.evaluate();
    };
  }

  get activeScopes(): readonly GuardScope[] {
    return this.scopes;
  }

  get config(): GuardConfig {
    return this.cfg;
  }

  /** First active tripped guard within `scopeId`, if any. */
  tripForScope(scopeId: string): GuardTrip | undefined {
    for (const trip of this.tripped.values()) {
      if (trip.scopeId === scopeId) return trip;
    }
    return undefined;
  }

  /**
   * The one readiness + Scoped safety gate used by L1. Session danger is deliberately
   * not consulted here: a latched survival event must not become a permanent body block.
   */
  safetyCheck(): SafetyCheck {
    if (!this.store.isFresh()) {
      return { ready: false, safe: false, reason: 'insufficient_evidence', detail: 'observation stale' };
    }
    const self = this.store.self?.value;
    if (!self) {
      return { ready: false, safe: false, reason: 'insufficient_evidence', detail: 'self not observed' };
    }
    if (this.tripped.size > 0) {
      const first = this.tripped.values().next().value as GuardTrip | undefined;
      return { ready: true, safe: false, reason: 'guard_tripped', detail: first?.detail ?? first?.key };
    }
    for (const scope of this.scopes) {
      for (const guard of scope.guards) {
        if (this.guardTri(scope, guard) === false) {
          return { ready: true, safe: false, reason: 'guard_tripped', detail: `${scope.id}/${guard.id}` };
        }
      }
    }
    return { ready: true, safe: true };
  }

  private evaluate(): void {
    if (this.stopped) return;
    for (const scope of [...this.scopes]) {
      for (const guard of scope.guards) {
        this.observe(
          scope.id,
          guard.id,
          guard.mode ?? 'trip',
          this.guardTri(scope, guard),
          guard.onUnknown === 'ignore' ? 'ignore' : 'trip',
          1,
          `${scope.id}/${guard.id}`,
        );
      }
    }
  }

  /** The one Scoped-guard expression evaluation shared by latching and admission. */
  private guardTri(scope: GuardScope, guard: GuardSpec): true | false | undefined {
    return evalTri(guard.when, { store: this.store, ...(scope.vars ? { vars: scope.vars } : {}) });
  }

  private observe(
    scopeId: string,
    guardId: string,
    mode: 'trip' | 'halt',
    tri: true | false | undefined,
    unknownPolicy: 'trip' | 'ignore',
    priority: LeasePriority,
    detail: string,
  ): void {
    const key = `${scopeId}:${guardId}`;
    if (tri === true) {
      this.unknown.delete(key);
      this.unknownTick.delete(key);
      this.tripped.delete(key);
      return;
    }
    if (tri === false) {
      this.trip(scopeId, guardId, mode, `${detail}: false`, priority);
      return;
    }
    if (unknownPolicy === 'ignore') return;
    const tick = this.store.serverTick;
    if (this.unknownTick.get(key) === tick) return;
    this.unknownTick.set(key, tick);
    const count = (this.unknown.get(key) ?? 0) + 1;
    this.unknown.set(key, count);
    if (count >= this.cfg.unknownTicks) this.trip(scopeId, guardId, mode, `${detail}: unknown for ${count} ticks`, priority);
  }

  private trip(scopeId: string, guardId: string, mode: 'trip' | 'halt', detail: string, priority: LeasePriority): void {
    // The physical stop is retried on every batch while the scope stays unsafe: a holder that
    // claims the body after the first trip must still be preempted. Only the latch and the
    // callbacks are deduplicated.
    if (mode === 'halt') {
      void this.lease.haltActiveStep('guard_tripped', detail).catch(() => {});
    } else {
      void this.lease.preempt(priority, 'guard_tripped', detail).catch(() => {});
    }
    const key = `${scopeId}:${guardId}`;
    if (this.tripped.has(key)) return;
    const trip: GuardTrip = { guardId, key, scopeId, mode, detail };
    this.tripped.set(key, trip);
    try {
      this.onTrip?.(trip);
    } catch {
      /* callbacks must not break the guard loop */
    }
    for (const listener of [...this.tripSubscribers]) {
      try {
        listener(trip);
      } catch {
        /* callbacks must not break the guard loop */
      }
    }
  }
}
