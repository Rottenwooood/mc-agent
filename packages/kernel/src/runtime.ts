// Instance-local kernel assembly (spec §1.1-7, §9.3). No module-level mutable state.

import type {
  BodyPort,
  FlowBudget,
  ObservationVersion,
  ProjectionConfig,
  ReflexExecutor,
  SurvivalRuleConfig,
} from '@mc-agent/schema';
import { ObservationProjector, StateDiffEngine, type WorldStore } from '@mc-agent/world/v2';
import { AlertMailbox } from './alerts.js';
import { DEFAULT_GUARD_CONFIG, GuardEngine, type GuardConfig, type GuardTrip } from './guards.js';
import { BodyLease } from './lease.js';
import { IdleReflex, type ReflexCompletionEvent, type ReflexInterruptEvent } from './reflex.js';
import { L1Kernel, type L1Config } from './l1.js';
import { RuleRuntime } from './rules.js';
import { SessionRuleEngine } from './session.js';
import { WatcherManager } from './watcher.js';

export interface KernelRuntimeOptions {
  store: WorldStore;
  body: BodyPort;
  guard?: Partial<GuardConfig>;
  reflexHardLimit?: Partial<FlowBudget>;
  l1?: Partial<L1Config>;
  selfName?: string;
  projection?: ProjectionConfig;
  projector?: ObservationProjector;
  onGuardTrip?: (trip: GuardTrip) => void;
  onReflexTrigger?: () => void;
  onInterruptStart?: (event: ReflexInterruptEvent) => void;
  onReflexComplete?: (event: ReflexCompletionEvent) => void;
}

export class KernelRuntime {
  readonly alerts = new AlertMailbox();
  readonly lease: BodyLease;
  readonly rules: RuleRuntime;
  readonly guards: GuardEngine;
  readonly sessionRules: SessionRuleEngine;
  readonly reflex: IdleReflex;
  readonly watchers: WatcherManager;
  readonly projector: ObservationProjector;
  readonly l1: L1Kernel;
  private readonly store: WorldStore;

  constructor(opts: KernelRuntimeOptions) {
    this.store = opts.store;
    this.lease = new BodyLease(opts.body);
    this.rules = new RuleRuntime(opts.store, this.lease);
    this.guards = new GuardEngine(opts.store, this.lease, { ...DEFAULT_GUARD_CONFIG, ...opts.guard }, opts.onGuardTrip, this.rules);
    this.watchers = new WatcherManager(opts.store, this.lease, this.alerts, this.rules);
    this.reflex = new IdleReflex(
      this.lease,
      this.alerts,
      opts.reflexHardLimit,
      opts.onReflexTrigger,
      opts.onInterruptStart,
      opts.onReflexComplete,
    );
    this.sessionRules = new SessionRuleEngine(this.rules, this.lease, this.alerts, this.reflex);
    this.projector = opts.projector ?? new ObservationProjector(opts.store, opts.projection);
    this.l1 = new L1Kernel(
      {
        store: opts.store,
        body: opts.body,
        lease: this.lease,
        guards: this.guards,
        reflex: this.reflex,
        watchers: this.watchers,
        sessionRules: this.sessionRules,
        alerts: this.alerts,
        projector: this.projector,
        diff: new StateDiffEngine(opts.store),
      },
      { ...opts.l1, ...(opts.selfName !== undefined ? { selfName: opts.selfName } : {}) },
    );
  }

  /** Inject the assembly-owned bounded Flow executor and its active/dependency check. */
  configureReflex(executor: ReflexExecutor, validateFlow?: (flow: string) => boolean): void {
    this.reflex.setExecutor(executor);
    this.sessionRules.setReflexValidator(validateFlow);
  }

  installSurvivalRules(configs: readonly SurvivalRuleConfig[]): void {
    this.sessionRules.install(configs);
  }

  async start(): Promise<void> {
    this.guards.start();
    this.watchers.start();
    this.sessionRules.start();
    this.reflex.start();
    this.rules.start();
    await this.sessionRules.flush();
  }

  async stop(): Promise<void> {
    this.sessionRules.stop();
    this.watchers.stop();
    this.guards.stop();
    this.reflex.stop();
    this.rules.stop();
    await this.lease.stop().catch(() => {});
  }

  observationVersion(): ObservationVersion {
    return {
      epoch: this.store.streamEpoch,
      seq: this.store.eventSeq,
      serverTick: this.store.serverTick,
      intervention: this.reflex.intervention,
    };
  }
}
