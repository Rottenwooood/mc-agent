// Kernel safety baseline plus nested Flow guard scopes (spec §6.1-2).
// Evaluation is driven only by EventBus frames; unknown trips after three consecutive ticks.

import type { GuardSpec, SelfState, StreamFrame } from '@mc-agent/schema';
import type { WorldStore } from '@mc-agent/world/v2';
import { evalTri } from './expr.js';
import type { BodyLease } from './lease.js';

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
}

export interface GuardTrip {
  guardId: string;
  detail: string;
}

export class GuardEngine {
  private readonly scopes: GuardScope[] = [];
  private readonly unknown = new Map<string, number>();
  private readonly tripped = new Set<string>();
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
    this.evaluate();
  }

  stop(): void {
    this.stopped = true;
    for (const unsub of this.unsubs.splice(0)) unsub();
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
    this.observe('kernel.base', self ? baseSafe(self, this.cfg) : undefined, 'trip', 'kernel safety baseline');
    for (const scope of [...this.scopes]) {
      for (const guard of scope.guards) {
        this.observe(
          `${scope.id}:${guard.id}`,
          evalTri(guard.when, { store: this.store }),
          guard.onUnknown === 'ignore' ? 'ignore' : 'trip',
          `${scope.id}/${guard.id}`,
        );
      }
    }
  }

  private observe(id: string, tri: true | false | undefined, unknownPolicy: 'trip' | 'ignore', detail: string): void {
    if (tri === true) {
      this.unknown.delete(id);
      this.tripped.delete(id);
      return;
    }
    if (tri === false) {
      this.trip(id, `${detail}: false`);
      return;
    }
    if (unknownPolicy === 'ignore') return;
    const count = (this.unknown.get(id) ?? 0) + 1;
    this.unknown.set(id, count);
    if (count >= this.cfg.unknownTicks) this.trip(id, `${detail}: unknown for ${count} ticks`);
  }

  private trip(id: string, detail: string): void {
    if (this.tripped.has(id)) return;
    this.tripped.add(id);
    void this.lease.preempt(1, 'guard_tripped', detail).catch(() => {});
    try {
      this.onTrip?.({ guardId: id, detail });
    } catch {
      /* callbacks must not break the guard loop */
    }
  }
}

export function baseSafe(self: SelfState, cfg: GuardConfig): true | false | undefined {
  if (self.inLava && cfg.forbidLava) return false;
  if (self.hp <= cfg.minHp) return false;
  if (self.airPct <= cfg.minAirPct) return false;
  return true;
}
