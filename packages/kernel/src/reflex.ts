// Controlled emergency reflex execution (spec §6.1-4). This class no longer owns
// danger detection: Session rules decide when to call it, and the assembly layer injects
// the bounded Flow executor. It only owns the P0 scope, intervention counter and ticket.

import type { ActionResult, FlowBudget, ReflexExecutor, ReflexRequest } from '@mc-agent/schema';
import type { AlertMailbox } from './alerts.js';
import type { BodyLease } from './lease.js';

export interface ReflexState {
  epoch: number;
  intervention: number;
  active: boolean;
  lastRule?: string;
}

export interface ReflexTicket {
  intervention: number;
}

export type ReflexOutcome = 'reflex' | 'busy' | 'unavailable' | 'cancelled';

export const DEFAULT_REFLEX_LIMIT: Required<FlowBudget> = Object.freeze({
  maxSteps: 8,
  maxTicks: 20,
  maxWallMs: 1500,
});

export class IdleReflex {
  private executor?: ReflexExecutor;
  private stopped = false;
  private interventionCount = 0;
  private revoked = 0;
  private state: ReflexState = { epoch: 0, intervention: 0, active: false };

  constructor(
    private readonly lease: BodyLease,
    private readonly alerts: AlertMailbox,
    private readonly hardLimit: Partial<FlowBudget> = {},
    private readonly onTrigger?: (state: ReflexState, ruleId: string) => void,
  ) {}

  setExecutor(executor: ReflexExecutor | undefined): void {
    this.executor = executor;
  }

  start(): void {
    this.stopped = false;
  }

  stop(): void {
    this.stopped = true;
    this.state = { ...this.state, active: false };
  }

  get current(): ReflexState {
    return this.state;
  }

  get intervention(): number {
    return this.interventionCount;
  }

  ticket(): ReflexTicket {
    return { intervention: this.interventionCount };
  }

  staleSince(ticket: ReflexTicket): boolean {
    return this.interventionCount > ticket.intervention;
  }

  /** Revoke a queued/in-flight reflex before the next side effect. */
  revoke(): void {
    this.revoked += 1;
  }

  bumpIntervention(): void {
    this.interventionCount += 1;
    this.state = { ...this.state, intervention: this.interventionCount };
  }

  async run(request: ReflexRequest, ruleId: string, tick = 0): Promise<ReflexOutcome> {
    if (this.stopped || !this.executor) return 'unavailable';
    const executor = this.executor;
    const generation = this.revoked;
    const stopGeneration = this.lease.stopGeneration;
    if (generation !== this.revoked || stopGeneration !== this.lease.stopGeneration) return 'cancelled';
    const outcome = await this.lease.tryRunScoped(0, `reflex:${ruleId}`, async (signal) => {
      if (signal.aborted || generation !== this.revoked || stopGeneration !== this.lease.stopGeneration) {
        return 'cancelled' as const;
      }
      const rules = this.hardLimit;
      const budget: FlowBudget = {
        maxSteps: rules.maxSteps ?? DEFAULT_REFLEX_LIMIT.maxSteps,
        maxTicks: rules.maxTicks ?? DEFAULT_REFLEX_LIMIT.maxTicks,
        maxWallMs: rules.maxWallMs ?? DEFAULT_REFLEX_LIMIT.maxWallMs,
      };
      this.state = {
        epoch: this.state.epoch + 1,
        intervention: this.interventionCount,
        active: true,
        lastRule: ruleId,
      };
      this.bumpIntervention();
      this.alerts.push({
        watchId: ruleId,
        tick,
        policy: 'preempt',
        reason: 'reflex_triggered',
        data: { ruleId, flow: request.flow },
      });
      this.onTrigger?.(this.state, ruleId);
      try {
        const result: ActionResult = await executor({ ...request, budget }, signal);
        // L1/Flow subcalls may have drained the mailbox into their result HUD. Put
        // those alerts back so the next external response is the single consumer.
        for (const alert of result.hud?.alerts ?? []) this.alerts.push(alert);
        return result.controlStatus === 'cancelled' ? 'cancelled' as const : 'reflex' as const;
      } finally {
        this.bumpIntervention();
        this.state = { ...this.state, active: false, intervention: this.interventionCount };
      }
    });
    return outcome ?? 'busy';
  }
}
