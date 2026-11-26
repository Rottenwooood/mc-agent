// Kernel safety baseline plus nested Flow guard scopes (spec §6.1-2).
// Evaluation is driven only by EventBus frames; unknown trips after three server ticks.
// The baseline is P0; Flow scopes are P1 and can only tighten the baseline.

import type { FailureReason, GuardSpec, SelfState, StreamFrame } from '@mc-agent/schema';
import type { WorldStore } from '@mc-agent/world/v2';
import { evalTri } from './expr.js';
import type { BodyLease, LeasePriority } from './lease.js';

type GuardFrame = Extract<StreamFrame, { kind: 'self_tick' | 'block_changed' | 'entity_delta' }>;

export interface GuardConfig {
  /** Base safety floor; Flow guards can only tighten these. */
  minHp: number;
  minAirPct: number;
  forbidLava: boolean;
  unknownTicks: number;
}

export const DEFAULT_GUARD_CONFIG: GuardConfig = Object.freeze({
  minHp: 4,
  minAirPct: 20,
  forbidLava: true,
  unknownTicks: 3,
});

export interface GuardScope {
  id: string;
  guards: GuardSpec[];
  /** Lexical Flow variables in scope when the guard was pushed. */
  vars?: ReadonlyMap<string, unknown>;
}

export interface GuardTrip {
  guardId: string;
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
  private readonly tripped = new Set<string>();
  private readonly tripSubscribers = new Set<(trip: GuardTrip) => void>();
  private readonly unsubs: Array<() => void> = [];
  private scheduled = false;
  private started = false;
  private stopped = false;

  constructor(
    private readonly store: WorldStore,
    private readonly lease: BodyLease,
    private readonly cfg: GuardConfig = DEFAULT_GUARD_CONFIG,
    private readonly onTrip?: (trip: GuardTrip) => void,
  ) {}

  start(): void {
    if (this.started || this.stopped) return;
    this.started = true;
    this.unsubs.push(this.store.eventBus.on('self_tick', (f) => this.schedule(f)));
    this.unsubs.push(this.store.eventBus.on('block_changed', (f) => this.schedule(f)));
    this.unsubs.push(this.store.eventBus.on('entity_delta', (f) => this.schedule(f)));
    this.unsubs.push(this.store.onStaleChange((stale) => {
      if (!stale) return;
      // A silent/lost observation stream cannot deliver a self_tick for the normal
      // unknown-tick grace; one central stale deadline stops the body instead.
      void this.lease.preempt(1, 'insufficient_evidence', 'observation stale').catch(() => {});
    }));
    this.evaluate();
  }

  stop(): void {
    this.stopped = true;
    for (const unsub of this.unsubs.splice(0)) unsub();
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

  /**
   * The one readiness + safety gate used by L1 before a normal body action.
   * `ready:false` means the observation cannot support a body decision at all.
   */
  safetyCheck(): SafetyCheck {
    if (!this.store.isFresh()) {
      return { ready: false, safe: false, reason: 'insufficient_evidence', detail: 'observation stale' };
    }
    const self = this.store.self?.value;
    if (!self) {
      return { ready: false, safe: false, reason: 'insufficient_evidence', detail: 'self not observed' };
    }
    if (baseSafe(self, this.cfg) === false) {
      return { ready: true, safe: false, reason: 'guard_tripped', detail: 'kernel safety baseline' };
    }
    // A guard latched by the three-unknown-tick policy must also gate a new holder and
    // wake a watch.await that never acquired a body lease. A later true sample clears it.
    if (this.tripped.size > 0) {
      return { ready: true, safe: false, reason: 'guard_tripped', detail: [...this.tripped][0] };
    }
    for (const scope of this.scopes) {
      for (const guard of scope.guards) {
        if (evalTri(guard.when, { store: this.store, ...(scope.vars ? { vars: scope.vars } : {}) }) === false) {
          return { ready: true, safe: false, reason: 'guard_tripped', detail: `${scope.id}/${guard.id}` };
        }
      }
    }
    return { ready: true, safe: true };
  }

  private schedule(_frame: GuardFrame): void {
    if (this.scheduled || this.stopped) return;
    this.scheduled = true;
    queueMicrotask(() => {
      this.scheduled = false;
      this.evaluate();
    });
  }

  private evaluate(): void {
    if (this.stopped) return;
    const self = this.store.self?.value;
    this.observe('kernel.base', self ? baseSafe(self, this.cfg) : undefined, 'trip', 0, 'kernel safety baseline');
    for (const scope of [...this.scopes]) {
      for (const guard of scope.guards) {
        this.observe(
          `${scope.id}:${guard.id}`,
          evalTri(guard.when, { store: this.store, ...(scope.vars ? { vars: scope.vars } : {}) }),
          guard.onUnknown === 'ignore' ? 'ignore' : 'trip',
          1,
          `${scope.id}/${guard.id}`,
        );
      }
    }
  }

  private observe(
    id: string,
    tri: true | false | undefined,
    unknownPolicy: 'trip' | 'ignore',
    priority: LeasePriority,
    detail: string,
  ): void {
    if (tri === true) {
      this.unknown.delete(id);
      this.unknownTick.delete(id);
      this.tripped.delete(id);
      return;
    }
    if (tri === false) {
      this.trip(id, `${detail}: false`, priority);
      return;
    }
    if (unknownPolicy === 'ignore') return;
    const tick = this.store.serverTick;
    if (this.unknownTick.get(id) === tick) return;
    this.unknownTick.set(id, tick);
    const count = (this.unknown.get(id) ?? 0) + 1;
    this.unknown.set(id, count);
    if (count >= this.cfg.unknownTicks) this.trip(id, `${detail}: unknown for ${count} ticks`, priority);
  }

  private trip(id: string, detail: string, priority: LeasePriority): void {
    // A persistent unsafe state must also stop a *new* holder on the next frame; the
    // latch only suppresses duplicate callbacks/alerts, never the preemption.
    void this.lease.preempt(priority, 'guard_tripped', detail).catch(() => {});
    if (this.tripped.has(id)) return;
    this.tripped.add(id);
    const trip = { guardId: id, detail };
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

export function baseSafe(self: SelfState, cfg: GuardConfig): true | false | undefined {
  if (self.inLava && cfg.forbidLava) return false;
  if (self.hp <= cfg.minHp) return false;
  if (self.airPct <= cfg.minAirPct) return false;
  return true;
}
