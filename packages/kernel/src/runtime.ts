// Instance-local kernel assembly (spec §1.1-7). No module-level mutable state.

import type { BodyPort } from '@mc-agent/schema';
import { ObservationProjector, StateDiffEngine, type WorldStore } from '@mc-agent/world/v2';
import { AlertMailbox } from './alerts.js';
import { DEFAULT_GUARD_CONFIG, GuardEngine, type GuardConfig, type GuardTrip } from './guards.js';
import { BodyLease } from './lease.js';
import { DEFAULT_REFLEX_CONFIG, IdleReflex, type ReflexConfig } from './reflex.js';
import { L1Kernel, type L1Config } from './l1.js';
import { WatcherManager } from './watcher.js';

export interface KernelRuntimeOptions {
  store: WorldStore;
  body: BodyPort;
  guard?: Partial<GuardConfig>;
  reflex?: Partial<ReflexConfig>;
  l1?: Partial<L1Config>;
  selfName?: string;
  onGuardTrip?: (trip: GuardTrip) => void;
}

export class KernelRuntime {
  readonly alerts = new AlertMailbox();
  readonly lease: BodyLease;
  readonly guards: GuardEngine;
  readonly reflex: IdleReflex;
  readonly watchers: WatcherManager;
  readonly l1: L1Kernel;
  private readonly store: WorldStore;

  constructor(opts: KernelRuntimeOptions) {
    this.store = opts.store;
    this.lease = new BodyLease(opts.body);
    this.guards = new GuardEngine(opts.store, this.lease, { ...DEFAULT_GUARD_CONFIG, ...opts.guard }, opts.onGuardTrip);
    this.reflex = new IdleReflex(opts.store, this.lease, opts.body, this.alerts, { ...DEFAULT_REFLEX_CONFIG, ...opts.reflex });
    this.watchers = new WatcherManager(opts.store, this.lease, this.alerts);
    this.l1 = new L1Kernel(
      {
        store: opts.store,
        body: opts.body,
        lease: this.lease,
        guards: this.guards,
        reflex: this.reflex,
        watchers: this.watchers,
        alerts: this.alerts,
        projector: new ObservationProjector(opts.store),
        diff: new StateDiffEngine(opts.store),
      },
      { ...opts.l1, ...(opts.selfName !== undefined ? { selfName: opts.selfName } : {}) },
    );
  }

  start(): void {
    this.guards.start();
    this.reflex.start();
    this.watchers.start();
  }

  stop(): void {
    this.guards.stop();
    this.reflex.stop();
    this.watchers.stop();
  }
}
