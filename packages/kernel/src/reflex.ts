// Controlled emergency reflex execution (spec §6.1-4). This class no longer owns
// danger detection: Session rules decide when to call it, and the assembly layer injects
// the bounded Flow executor. It only owns the P0 scope, intervention counter, ticket,
// pre-execution interrupt signal, and post-execution structured completion receipt.

import type { ActionResult, FlowBudget, ReflexExecutor, ReflexRequest } from '@mc-agent/schema';
import type { AlertMailbox } from './alerts.js';
import { LeaseBusyError, type BodyLease } from './lease.js';

export interface ReflexState {
  epoch: number;
  intervention: number;
  active: boolean;
  lastRule?: string;
}

export interface ReflexTicket {
  intervention: number;
}

export interface ReflexInterruptEvent {
  ruleId: string;
  description?: string;
  flow?: string;
  interruptedAction?: string;
  tick: number;
}

export interface ReflexCompletionEvent {
  ruleId: string;
  description?: string;
  flow: string;
  effectStatus: ActionResult['effectStatus'];
  controlStatus: ActionResult['controlStatus'];
  reason?: ActionResult['reason'];
  reasonDetail?: string;
  interruptedAction?: string;
  hud: ActionResult['hud'];
  tick: number;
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
    private readonly onInterruptStart?: (event: ReflexInterruptEvent) => void,
    private readonly onReflexComplete?: (event: ReflexCompletionEvent) => void,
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

  /** Forcibly preempt an active P0 reflex so the agent can take over the body immediately. */
  async cancelActive(detail = 'overridden by agent'): Promise<boolean> {
    if (!this.state.active) return false;
    this.revoke();
    await this.lease.preempt(0, 'cancelled', detail);
    return true;
  }

  bumpIntervention(): void {
    this.interventionCount += 1;
    this.state = { ...this.state, intervention: this.interventionCount };
  }

  notifyInterrupt(event: ReflexInterruptEvent): void {
    this.onInterruptStart?.(event);
  }

  async run(
    request: ReflexRequest,
    ruleId: string,
    tick = 0,
    opts: { interruptBusy?: boolean; description?: string } = {},
  ): Promise<ReflexOutcome> {
    if (this.stopped || !this.executor) return 'unavailable';
    const executor = this.executor;
    const generation = this.revoked;
    const stopGeneration = this.lease.stopGeneration;
    if (generation !== this.revoked || stopGeneration !== this.lease.stopGeneration) return 'cancelled';

    const interruptedAction = this.lease.info?.label;
    const executeScoped = async (signal: AbortSignal): Promise<ReflexOutcome> => {
      if (signal.aborted || generation !== this.revoked || stopGeneration !== this.lease.stopGeneration) {
        return 'cancelled';
      }
      const rules = this.hardLimit;
      const budget: FlowBudget = {
        maxSteps: request.budget.maxSteps ?? rules.maxSteps ?? DEFAULT_REFLEX_LIMIT.maxSteps,
        maxTicks: request.budget.maxTicks ?? rules.maxTicks ?? DEFAULT_REFLEX_LIMIT.maxTicks,
        maxWallMs: request.budget.maxWallMs ?? rules.maxWallMs ?? DEFAULT_REFLEX_LIMIT.maxWallMs,
      };
      this.state = {
        epoch: this.state.epoch + 1,
        intervention: this.interventionCount,
        active: true,
        lastRule: ruleId,
      };
      this.bumpIntervention();
      this.onTrigger?.(this.state, ruleId);
      this.onInterruptStart?.({
        ruleId,
        ...(opts.description !== undefined ? { description: opts.description } : {}),
        flow: request.flow,
        ...(interruptedAction !== undefined ? { interruptedAction } : {}),
        tick,
      });

      let result: ActionResult | undefined;
      try {
        result = await executor({ ...request, budget }, signal);
        // L1/Flow subcalls may have drained the mailbox into their result HUD. Put
        // those alerts back so the next external response is the single consumer.
        for (const alert of result.hud?.alerts ?? []) this.alerts.push(alert);
        return result.controlStatus === 'cancelled' ? 'cancelled' : 'reflex';
      } finally {
        this.bumpIntervention();
        this.state = { ...this.state, active: false, intervention: this.interventionCount };
        const receiptData = {
          ruleId,
          ...(opts.description !== undefined ? { description: opts.description } : {}),
          flow: request.flow,
          effectStatus: result?.effectStatus ?? ('unobservable' as const),
          controlStatus: result?.controlStatus ?? ('blocked' as const),
          ...(result?.reason !== undefined ? { reason: result.reason } : {}),
          ...(result?.reasonDetail !== undefined ? { reasonDetail: result.reasonDetail } : {}),
          ...(interruptedAction !== undefined ? { interruptedAction } : {}),
        };
        this.alerts.push({
          watchId: ruleId,
          tick,
          policy: 'preempt',
          reason: 'reflex_completed',
          data: receiptData,
        });
        if (result) {
          this.onReflexComplete?.({
            ...receiptData,
            hud: result.hud,
            tick,
          });
        }
      }
    };

    if (opts.interruptBusy) {
      try {
        return await this.lease.preemptAndRunScoped(
          0,
          `reflex:${ruleId}`,
          'reflex_triggered',
          opts.description ?? ruleId,
          (signal) => executeScoped(signal),
        );
      } catch (e) {
        if (e instanceof LeaseBusyError) return 'busy';
        throw e;
      }
    }

    const outcome = await this.lease.tryRunScoped(0, `reflex:${ruleId}`, (signal) => executeScoped(signal));
    return outcome ?? 'busy';
  }
}
