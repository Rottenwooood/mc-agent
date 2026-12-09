// Session survival rules (spec §6.1-2). True means dangerous. Unlike Scoped guards,
// each rule latches after its first fresh danger edge and is cleared only by an explicit
// rearm predicate or remove/add. The engine interprets data; it has no action-name cases.

import type {
  FlowBudget,
  ReflexRequest,
  SessionResponse,
  SessionWatchSpec,
  SurvivalRuleConfig,
} from '@mc-agent/schema';
import { evalExpr, evalTri } from './expr.js';
import type { AlertMailbox } from './alerts.js';
import type { BodyLease } from './lease.js';
import type { IdleReflex, ReflexOutcome } from './reflex.js';
import type { RuleBatch, RuleRuntime } from './rules.js';

export interface SessionRuleDescription {
  id: string;
  kind: 'session';
  enabled: boolean;
  latched: boolean;
  spec: SessionWatchSpec;
}

interface SessionRecord {
  id: string;
  spec: SessionWatchSpec;
  enabled: boolean;
  latched: boolean;
  lastTriggerTick?: number;
}

interface Trigger {
  record: SessionRecord;
  response: SessionResponse;
  params: Record<string, unknown>;
}

export class SessionRuleEngine {
  private readonly records = new Map<string, SessionRecord>();
  private unsubscribe?: () => void;
  private evaluateQueue: Promise<void> = Promise.resolve();
  private started = false;
  private stopped = false;

  private reflex?: IdleReflex;
  private validateReflex?: (flow: string) => boolean;

  constructor(
    private readonly rules: RuleRuntime,
    private readonly lease: BodyLease,
    private readonly alerts: AlertMailbox,
    reflex?: IdleReflex,
    validateReflex?: (flow: string) => boolean,
  ) {
    this.reflex = reflex;
    this.validateReflex = validateReflex;
  }

  start(): void {
    if (this.started || this.stopped) return;
    this.started = true;
    this.unsubscribe = this.rules.onBatch((batch) => {
      this.enqueue(batch);
    });
    this.evaluateNow();
  }

  stop(): void {
    this.stopped = true;
    this.unsubscribe?.();
    this.unsubscribe = undefined;
  }

  setReflex(reflex: IdleReflex | undefined): void {
    this.reflex = reflex;
  }

  setReflexValidator(validate: ((flow: string) => boolean) | undefined): void {
    this.validateReflex = validate;
  }

  install(configs: readonly SurvivalRuleConfig[]): void {
    this.reload(configs);
  }

  reload(configs: readonly SurvivalRuleConfig[]): void {
    const next = new Map<string, SurvivalRuleConfig>();
    for (const cfg of configs) {
      if (next.has(cfg.id)) throw new Error(`duplicate survival rule: ${cfg.id}`);
      if (cfg.enabled === false) continue;
      this.validate(cfg.id, cfg.spec);
      next.set(cfg.id, cfg);
    }
    for (const [id, rec] of [...this.records]) {
      if (!next.has(id)) this.records.delete(id);
      else {
        const cfg = next.get(id)!;
        if (stableSpec(rec.spec) !== stableSpec(cfg.spec)) rec.latched = false;
        rec.spec = cfg.spec;
        rec.enabled = cfg.enabled !== false;
      }
    }
    for (const [id, cfg] of next) {
      if (this.records.has(id)) continue;
      this.records.set(id, { id, spec: cfg.spec, enabled: true, latched: false });
    }
    if (this.started) this.evaluateNow();
  }

  add(id: string, spec: SessionWatchSpec): SessionRuleDescription {
    if (this.records.has(id)) throw new Error(`watch already exists: ${id}`);
    this.validate(id, spec);
    this.records.set(id, { id, spec, enabled: true, latched: false });
    if (this.started) this.evaluateNow();
    return this.describe(this.records.get(id)!);
  }

  remove(id?: string): string[] {
    if (id === undefined) {
      const ids = [...this.records.keys()];
      this.records.clear();
      return ids;
    }
    return this.records.delete(id) ? [id] : [];
  }

  has(id: string): boolean {
    return this.records.has(id);
  }

  requiredFlows(): string[] {
    const flows = new Set<string>();
    for (const rec of this.records.values()) {
      if (rec.spec.response.kind === 'reflex') flows.add(rec.spec.response.flow);
    }
    return [...flows];
  }

  evaluateNow(): void {
    const sample = this.rules.sample;
    if (!sample || this.stopped) return;
    this.enqueue({ current: sample, selfAdvanced: true, tick: sample.serverTick });
  }

  /** Wait for the current rule queue, including the initial dangerous-frame response. */
  async flush(): Promise<void> {
    await this.evaluateQueue.catch(() => {});
  }

  private enqueue(batch: RuleBatch): void {
    this.evaluateQueue = this.evaluateQueue
      .then(() => this.evaluate(batch))
      .catch(() => {});
  }

  list(): SessionRuleDescription[] {
    return [...this.records.values()].map((rec) => this.describe(rec));
  }

  private describe(rec: SessionRecord): SessionRuleDescription {
    return { id: rec.id, kind: 'session', enabled: rec.enabled, latched: rec.latched, spec: rec.spec };
  }

  private validate(id: string, spec: SessionWatchSpec): void {
    if (!spec || spec.kind !== 'session') throw new Error(`rule ${id} is not a session rule`);
    if (spec.minRetriggerTicks !== undefined &&
        (!Number.isSafeInteger(spec.minRetriggerTicks) || spec.minRetriggerTicks < 0)) {
      throw new Error(`session rule ${id} minRetriggerTicks must be a non-negative integer`);
    }
    const response = spec.response;
    if (!response || (response.kind !== 'notify' && response.kind !== 'preempt' && response.kind !== 'reflex')) {
      throw new Error(`session rule ${id} has an invalid response`);
    }
    if (response.kind === 'reflex') {
      if (typeof response.flow !== 'string' || response.flow.trim() === '') {
        throw new Error(`session rule ${id} reflex has no flow`);
      }
      if (response.whenBusy !== 'notify' && response.whenBusy !== 'preempt') {
        throw new Error(`session rule ${id} reflex has invalid whenBusy`);
      }
      if (this.validateReflex && !this.validateReflex(response.flow)) {
        throw new Error(`reflex flow is not active or bounded: ${response.flow}`);
      }
    }
  }

  private async evaluate(batch: RuleBatch): Promise<void> {
    if (this.stopped) return;
    const triggered: Trigger[] = [];
    for (const record of [...this.records.values()]) {
      if (!record.enabled) continue;
      const danger = evalTri(record.spec.when, { store: this.rulesStore() });
      if (record.latched) {
        if (danger === undefined) continue;
        const elapsed = batch.tick - (record.lastTriggerTick ?? batch.tick);
        if (danger === true && elapsed >= 0 && elapsed < (record.spec.minRetriggerTicks ?? 0)) continue;
        // previous/current are meaningful only on a fresh, advanced self tick.
        if (batch.selfAdvanced && evalTri(record.spec.rearm, {
          store: this.rulesStore(),
          vars: new Map<string, unknown>([
            ['previous', batch.previous],
            ['current', batch.current],
          ]),
        }) === true) {
          record.latched = false;
        } else {
          continue;
        }
      }
      if (danger !== true) continue;
      record.latched = true;
      record.lastTriggerTick = batch.tick;
      const response = record.spec.response;
      const params: Record<string, unknown> = {};
      if (response.kind === 'reflex') {
        for (const [key, expr] of Object.entries(response.params ?? {})) {
          const value = evalExpr(expr, {
            store: this.rulesStore(),
            vars: new Map<string, unknown>([
              ['previous', batch.previous],
              ['current', batch.current],
            ]),
          });
          params[key] = value;
        }
      }
      triggered.push({ record, response, params });
    }
    if (triggered.length === 0) return;

    const busy = this.lease.busy;
    const reflexTrigger = busy ? undefined : triggered.find((t) => t.response.kind === 'reflex');
    for (const trigger of triggered) {
      // The selected idle reflex emits its own intervention alert at P0 start; all
      // other hit rules still leave their reason in the same merged alert set.
      if (trigger === reflexTrigger) continue;
      this.notify(trigger, batch.tick, busy);
    }
    if (busy) {
      const shouldPreempt = triggered.some((t) =>
        t.response.kind === 'preempt' ||
        (t.response.kind === 'reflex' && t.response.whenBusy === 'preempt'));
      if (shouldPreempt) {
        this.reflex?.bumpIntervention();
        await this.lease.preempt(1, 'guard_tripped', triggered.map((t) => t.record.id).join(',')).catch(() => {});
      }
      return;
    }

    if (!reflexTrigger || reflexTrigger.response.kind !== 'reflex') return;
    if (!this.reflex) {
      this.alerts.push({
        watchId: reflexTrigger.record.id,
        tick: batch.tick,
        policy: 'notify',
        reason: 'reflex_unavailable',
        data: { ruleId: reflexTrigger.record.id },
      });
      return;
    }
    const request: ReflexRequest = {
      flow: reflexTrigger.response.flow,
      params: reflexTrigger.params,
      budget: {} as FlowBudget,
    };
    const outcome: ReflexOutcome = await this.reflex.run(request, reflexTrigger.record.id, batch.tick);
    if (outcome === 'busy') {
      // The idle check raced a normal P3 owner: no P0 was taken and no reflex alert
      // was emitted, so the selected rule still needs its own delivery record.
      this.notify(reflexTrigger, batch.tick, true);
      if (reflexTrigger.response.whenBusy === 'preempt') {
        this.reflex.bumpIntervention();
        await this.lease.preempt(1, 'guard_tripped', reflexTrigger.record.id).catch(() => {});
      }
    } else if (outcome === 'unavailable') {
      this.alerts.push({
        watchId: reflexTrigger.record.id,
        tick: batch.tick,
        policy: 'notify',
        reason: 'reflex_unavailable',
        data: { ruleId: reflexTrigger.record.id },
      });
    }
  }

  private notify(trigger: Trigger, tick: number, busy: boolean): void {
    const { record, response } = trigger;
    const preempt = response.kind === 'preempt'
      ? busy
      : response.kind === 'reflex' && busy && response.whenBusy === 'preempt';
    const reason = response.kind === 'notify'
      ? 'session_rule'
      : response.kind === 'preempt' || (response.kind === 'reflex' && busy && response.whenBusy === 'preempt')
        ? 'guard_tripped'
        : 'reflex_triggered';
    this.alerts.push({
      watchId: record.id,
      tick,
      policy: preempt ? 'preempt' : 'notify',
      reason,
      data: { ruleId: record.id },
    });
  }

  private rulesStore() {
    return this.rules.store;
  }
}

function stableSpec(spec: SessionWatchSpec): string {
  return JSON.stringify(spec);
}
