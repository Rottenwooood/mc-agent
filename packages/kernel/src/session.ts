// Session rules (spec §6.1-2). True means the rule condition triggered.
// Supports repeat ('once' | 'untilReset'), onTrigger ('record' | 'stop' | 'runFlow'),
// and ifBusy ('keepRunning' | 'queueAfter' | 'interruptNow').

import type {
  FlowBudget,
  ReflexRequest,
  SessionBusyMode,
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
  resetTrueSinceTick?: number;
}

interface Trigger {
  record: SessionRecord;
  ifBusy: SessionBusyMode;
  params: Record<string, unknown>;
}

interface QueuedFlowEntry {
  ruleId: string;
  description?: string;
  tick: number;
  request: ReflexRequest;
}

const MAX_QUEUED_FLOWS = 8;

export class SessionRuleEngine {
  private readonly records = new Map<string, SessionRecord>();
  private readonly queuedFlows: QueuedFlowEntry[] = [];
  private unsubscribe?: () => void;
  private unsubscribeIdle?: () => void;
  private evaluateQueue: Promise<void> = Promise.resolve();
  private drainingQueue = false;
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
    this.unsubscribeIdle = this.lease.onIdleChange((idle, completedNormally) => {
      if (!idle || this.stopped || this.drainingQueue) return;
      if (this.queuedFlows.length === 0) return;
      if (completedNormally === false) {
        this.clearQueue('interrupted');
        return;
      }
      void this.drainQueuedFlows();
    });
    this.evaluateNow();
  }

  stop(): void {
    this.stopped = true;
    this.queuedFlows.length = 0;
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    this.unsubscribeIdle?.();
    this.unsubscribeIdle = undefined;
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
      this.queuedFlows.length = 0;
      return ids;
    }
    return this.records.delete(id) ? [id] : [];
  }

  has(id: string): boolean {
    return this.records.has(id);
  }

  queuedCount(): number {
    return this.queuedFlows.length;
  }

  requiredFlows(): string[] {
    const flows = new Set<string>();
    for (const rec of this.records.values()) {
      if (rec.spec.onTrigger === 'runFlow' && rec.spec.flow) flows.add(rec.spec.flow);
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
    if (spec.cooldownTicks !== undefined &&
        (!Number.isSafeInteger(spec.cooldownTicks) || spec.cooldownTicks < 0)) {
      throw new Error(`session rule ${id} cooldownTicks must be a non-negative integer`);
    }
    if (spec.resetDwellTicks !== undefined &&
        (!Number.isSafeInteger(spec.resetDwellTicks) || spec.resetDwellTicks < 0)) {
      throw new Error(`session rule ${id} resetDwellTicks must be a non-negative integer`);
    }
    if (spec.onTrigger !== 'record' && spec.onTrigger !== 'stop' && spec.onTrigger !== 'runFlow') {
      throw new Error(`session rule ${id} has invalid onTrigger`);
    }
    const ifBusy = resolvedIfBusy(spec);
    if (ifBusy !== 'keepRunning' && ifBusy !== 'queueAfter' && ifBusy !== 'interruptNow') {
      throw new Error(`session rule ${id} has invalid ifBusy`);
    }
    if (spec.onTrigger === 'record' && ifBusy !== 'keepRunning') {
      throw new Error(`session rule ${id} record only allows ifBusy keepRunning`);
    }
    if (spec.onTrigger === 'stop' && ifBusy === 'queueAfter') {
      throw new Error(`session rule ${id} stop does not support ifBusy queueAfter`);
    }
    const repeat = spec.repeat ?? (spec.resetWhen !== undefined ? 'untilReset' : 'once');
    if (repeat !== 'once' && repeat !== 'untilReset') {
      throw new Error(`session rule ${id} has invalid repeat`);
    }
    if (repeat === 'untilReset' && spec.resetWhen === undefined) {
      throw new Error(`session rule ${id} untilReset requires resetWhen`);
    }
    if (spec.onTrigger === 'runFlow') {
      if (typeof spec.flow !== 'string' || spec.flow.trim() === '') {
        throw new Error(`session rule ${id} runFlow has no flow`);
      }
      if (this.validateReflex && !this.validateReflex(spec.flow)) {
        throw new Error(`reflex flow is not active or bounded: ${spec.flow}`);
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
        const cooldown = record.spec.cooldownTicks ?? 0;
        const inCooldown = elapsed >= 0 && elapsed < cooldown;
        if (inCooldown && (danger === true || record.spec.hardCooldown === true)) {
          record.resetTrueSinceTick = undefined;
          continue;
        }
        if (batch.selfAdvanced && record.spec.resetWhen !== undefined) {
          const resetOk = evalTri(record.spec.resetWhen, {
            store: this.rulesStore(),
            vars: new Map<string, unknown>([
              ['previous', batch.previous],
              ['current', batch.current],
            ]),
          }) === true;
          if (resetOk) {
            const dwell = record.spec.resetDwellTicks ?? 0;
            if (dwell <= 0) {
              record.latched = false;
              record.resetTrueSinceTick = undefined;
            } else {
              if (record.resetTrueSinceTick === undefined) record.resetTrueSinceTick = batch.tick;
              if (batch.tick - record.resetTrueSinceTick >= dwell) {
                record.latched = false;
                record.resetTrueSinceTick = undefined;
              } else {
                continue;
              }
            }
          } else {
            record.resetTrueSinceTick = undefined;
            continue;
          }
        } else {
          continue;
        }
      }
      if (danger !== true) continue;
      const repeat = record.spec.repeat ?? (record.spec.resetWhen !== undefined ? 'untilReset' : 'once');
      record.latched = true;
      record.lastTriggerTick = batch.tick;
      record.resetTrueSinceTick = undefined;
      if (repeat === 'once') {
        this.records.delete(record.id);
      }
      const params: Record<string, unknown> = {};
      if (record.spec.onTrigger === 'runFlow') {
        for (const [key, expr] of Object.entries(record.spec.params ?? {})) {
          params[key] = evalExpr(expr, {
            store: this.rulesStore(),
            vars: new Map<string, unknown>([
              ['previous', batch.previous],
              ['current', batch.current],
            ]),
          });
        }
      }
      triggered.push({ record, ifBusy: resolvedIfBusy(record.spec), params });
    }
    if (triggered.length === 0) return;

    const busy = this.lease.busy;
    const flowTrigger = triggered.find((t) =>
      t.record.spec.onTrigger === 'runFlow' && (!busy || t.ifBusy === 'interruptNow'));
    const hasInterrupt = triggered.some((t) => t.ifBusy === 'interruptNow');

    if (hasInterrupt) {
      this.clearQueue('urgent_interrupt');
    }

    for (const trigger of triggered) {
      if (trigger === flowTrigger) continue;
      if (busy && trigger.record.spec.onTrigger === 'runFlow' && trigger.ifBusy === 'queueAfter') {
        this.enqueueAfter(trigger, batch.tick);
        continue;
      }
      this.notify(trigger, batch.tick, busy);
    }

    if (flowTrigger && flowTrigger.record.spec.onTrigger === 'runFlow') {
      if (!this.reflex) {
        this.alerts.push({
          watchId: flowTrigger.record.id,
          tick: batch.tick,
          policy: 'notify',
          reason: 'reflex_unavailable',
          data: {
            ruleId: flowTrigger.record.id,
            ...(flowTrigger.record.spec.description ? { description: flowTrigger.record.spec.description } : {}),
          },
        });
        return;
      }
      const request: ReflexRequest = {
        flow: flowTrigger.record.spec.flow!,
        params: flowTrigger.params,
        budget: flowTrigger.record.spec.budget ?? ({} as FlowBudget),
      };
      const outcome: ReflexOutcome = await this.reflex.run(request, flowTrigger.record.id, batch.tick, {
        interruptBusy: flowTrigger.ifBusy === 'interruptNow',
        ...(flowTrigger.record.spec.description !== undefined ? { description: flowTrigger.record.spec.description } : {}),
      });
      if (outcome === 'busy') {
        if (flowTrigger.ifBusy === 'queueAfter') {
          this.enqueueAfter(flowTrigger, batch.tick);
        } else {
          this.notify(flowTrigger, batch.tick, true);
        }
      } else if (outcome === 'unavailable') {
        this.alerts.push({
          watchId: flowTrigger.record.id,
          tick: batch.tick,
          policy: 'notify',
          reason: 'reflex_unavailable',
          data: {
            ruleId: flowTrigger.record.id,
            ...(flowTrigger.record.spec.description ? { description: flowTrigger.record.spec.description } : {}),
          },
        });
      }
      return;
    }

    const stopTrigger = triggered.find((t) => t.ifBusy === 'interruptNow');
    if (stopTrigger) {
      const interruptedAction = this.lease.info?.label;
      this.reflex?.bumpIntervention();
      this.reflex?.notifyInterrupt({
        ruleId: stopTrigger.record.id,
        ...(stopTrigger.record.spec.description !== undefined ? { description: stopTrigger.record.spec.description } : {}),
        ...(interruptedAction !== undefined ? { interruptedAction } : {}),
        tick: batch.tick,
      });
      if (busy) {
        await this.lease.preempt(
          1,
          'guard_tripped',
          triggered.filter((t) => t.ifBusy === 'interruptNow').map((t) => t.record.id).join(','),
        ).catch(() => {});
      }
    }
  }

  private enqueueAfter(trigger: Trigger, tick: number): void {
    const id = trigger.record.id;
    if (this.queuedFlows.some((q) => q.ruleId === id)) return;
    if (this.queuedFlows.length >= MAX_QUEUED_FLOWS) {
      this.alerts.push({
        watchId: id,
        tick,
        policy: 'notify',
        reason: 'queue_full',
        data: { ruleId: id, flow: trigger.record.spec.flow },
      });
      return;
    }
    this.queuedFlows.push({
      ruleId: id,
      ...(trigger.record.spec.description !== undefined ? { description: trigger.record.spec.description } : {}),
      tick,
      request: {
        flow: trigger.record.spec.flow!,
        params: trigger.params,
        budget: trigger.record.spec.budget ?? ({} as FlowBudget),
      },
    });
    this.alerts.push({
      watchId: id,
      tick,
      policy: 'notify',
      reason: 'flow_queued_after',
      data: {
        ruleId: id,
        flow: trigger.record.spec.flow,
        ...(trigger.record.spec.description ? { description: trigger.record.spec.description } : {}),
      },
    });
  }

  private async drainQueuedFlows(): Promise<void> {
    if (this.drainingQueue || this.stopped || !this.reflex) return;
    this.drainingQueue = true;
    try {
      while (!this.stopped && this.queuedFlows.length > 0 && !this.lease.busy) {
        const next = this.queuedFlows.shift()!;
        const outcome = await this.reflex.run(next.request, next.ruleId, this.rules.store.serverTick, {
          interruptBusy: false,
          ...(next.description !== undefined ? { description: next.description } : {}),
        });
        if (outcome === 'busy') {
          this.queuedFlows.unshift(next);
          break;
        }
        if (outcome === 'cancelled') {
          this.clearQueue('cancelled');
          break;
        }
      }
    } finally {
      this.drainingQueue = false;
    }
  }

  private clearQueue(reason: string): void {
    if (this.queuedFlows.length === 0) return;
    const cleared = this.queuedFlows.splice(0).map((q) => ({ ruleId: q.ruleId, flow: q.request.flow }));
    this.alerts.push({
      watchId: cleared[0]!.ruleId,
      tick: this.rules.store.serverTick,
      policy: 'notify',
      reason: 'queued_flows_cleared',
      data: { reason, cleared },
    });
  }

  private notify(trigger: Trigger, tick: number, busy: boolean): void {
    const { record, ifBusy } = trigger;
    const preempt = ifBusy === 'interruptNow' && (busy || record.spec.onTrigger === 'stop');
    const reason = record.spec.onTrigger === 'record'
      ? 'session_rule'
      : preempt
        ? 'guard_tripped'
        : 'session_rule';
    this.alerts.push({
      watchId: record.id,
      tick,
      policy: preempt ? 'preempt' : 'notify',
      reason,
      data: {
        ruleId: record.id,
        ...(record.spec.description ? { description: record.spec.description } : {}),
      },
    });
  }

  private rulesStore() {
    return this.rules.store;
  }
}

function resolvedIfBusy(spec: SessionWatchSpec): SessionBusyMode {
  if (spec.ifBusy) return spec.ifBusy;
  return spec.onTrigger === 'record' ? 'keepRunning' : 'interruptNow';
}

function stableSpec(spec: SessionWatchSpec): string {
  return JSON.stringify(spec);
}
