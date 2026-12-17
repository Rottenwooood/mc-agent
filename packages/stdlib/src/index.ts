// @mc-agent/stdlib — L2 white-box standard library (spec §7). L2 talks only to L1 and WorldStore.

import type { ActionBudget, ActionResult, AmbientHud, CompoundActionResult, GuardSpec } from '@mc-agent/schema';
import { deltaHasChange, resolveActionBudget, validateOpArgs } from '@mc-agent/schema';
import { StateDiffEngine, type StateCheckpoint, type WorldStore } from '@mc-agent/world/v2';
import { ActionBudgetExceededError, ActionBudgetInvalidError, LeaseBusyError, LeaseStepAbortedError, type BodyLease } from '@mc-agent/kernel';
import { GlassBoxRunner, executeL2 } from './runner.js';
import type { L2Context, L2Defaults, RawExecutionResult, StdlibKernel } from './types.js';
import {
  distribute, equip, goto, mineBlock, placeBlock, useBlockAction, fluidBlock,
  craft, smeltLoad, smeltTake, collect, consume, drop,
  farmTill, farmPlant, farmHarvest, transfer, enchant, anvil, trade, stripLog, station,
  combat, interactEntity,
} from './actions.js';

export { formatReport, GlassBoxRunner, executeL2 } from './runner.js';
export { pickNextTravelWaypoint } from './nav.js';
export { stripLog } from './actions.js';
export { PhaseFailure } from './types.js';
export type { L2ActionOptions, L2Context, L2Defaults, PhaseResult, RawExecutionResult, StdlibKernel } from './types.js';

export type L2Handler = (ctx: L2Context, args: Record<string, unknown>) => Promise<RawExecutionResult>;

const HANDLERS: Record<string, L2Handler> = {
  'act.nav.goto': (ctx, a) => goto(ctx, a as never),
  'act.inv.equip': (ctx, a) => equip(ctx, a as never),
  'act.inv.distribute': (ctx, a) => distribute(ctx, a as never),
  'act.inv.collect': (ctx, a) => collect(ctx, a as never),
  'act.inv.transfer': (ctx, a) => transfer(ctx, a as never),
  'act.inv.consume': (ctx, a) => consume(ctx, a as never),
  'act.inv.drop': (ctx, a) => drop(ctx, a as never),
  'act.block.mine': (ctx, a) => mineBlock(ctx, a as never),
  'act.block.place': (ctx, a) => placeBlock(ctx, a as never),
  'act.block.use': (ctx, a) => useBlockAction(ctx, a as never),
  'act.block.fluid': (ctx, a) => fluidBlock(ctx, a as never),
  'act.work.craft': (ctx, a) => craft(ctx, a as never),
  'act.work.smelt_load': (ctx, a) => smeltLoad(ctx, a as never),
  'act.work.smelt_take': (ctx, a) => smeltTake(ctx, a as never),
  'act.work.enchant': (ctx, a) => enchant(ctx, a as never),
  'act.work.anvil': (ctx, a) => anvil(ctx, a as never),
  'act.work.trade': (ctx, a) => trade(ctx, a as never),
  'act.work.strip': (ctx, a) => stripLog(ctx, a as never),
  'act.work.station': (ctx, a) => station(ctx, a as never),
  'act.farm.till': (ctx, a) => farmTill(ctx, a as never),
  'act.farm.plant': (ctx, a) => farmPlant(ctx, a as never),
  'act.farm.harvest': (ctx, a) => farmHarvest(ctx, a as never),
  'act.entity.combat': (ctx, a) => combat(ctx, a as never),
  'act.entity.interact': (ctx, a) => interactEntity(ctx, a as never),
};

export const L2_ACTIONS = Object.freeze(Object.keys(HANDLERS));

export class StdlibActions {
  private readonly diff: StateDiffEngine;
  private readonly defaults: L2Defaults | undefined;

  constructor(
    private readonly kernel: StdlibKernel,
    private readonly store: WorldStore,
    private readonly lease?: BodyLease,
    private readonly selfName?: string,
    defaults?: L2Defaults,
    private readonly resolveGuards?: (inputs: readonly unknown[]) => GuardSpec[],
  ) {
    this.diff = new StateDiffEngine(store);
    this.defaults = defaults ?? kernel.defaults;
  }

  has(name: string): boolean {
    return name in HANDLERS;
  }

  async invoke(
    name: string,
    args: Record<string, unknown> = {},
    opts: { report?: 'detail' | 'compact'; signal?: AbortSignal } = {},
  ): Promise<CompoundActionResult> {
    const handler = HANDLERS[name];
    if (!handler) {
      return {
        tool: name,
        effectStatus: 'unobservable',
        controlStatus: 'blocked',
        reason: 'precondition_failed',
        reasonDetail: `unknown L2 action ${name}`,
        reportMode: opts.report ?? 'detail',
        hud: await this.fallbackHud(),
      };
    }
    const mode = opts.report ?? 'detail';
    const validation = validateOpArgs(name, args);
    if (!validation.ok) {
      return {
        tool: name,
        effectStatus: 'unobservable',
        controlStatus: 'blocked',
        reason: 'precondition_failed',
        reasonDetail: validation.signature ? `${validation.error}\nsignature: ${validation.signature}` : validation.error,
        reportMode: mode,
        ...(validation.signature ? { data: { op: name, signature: validation.signature } } : {}),
        hud: await this.fallbackHud(),
      };
    }
    const explicitBudget = args.budget as ActionBudget | undefined;
    let resolvedBudget: { stallTicks: number; maxTicks: number };
    try {
      resolvedBudget = resolveActionBudget(explicitBudget, this.defaults?.actionBudget, this.defaults?.actionBudgetHardLimit);
    } catch (e) {
      return {
        tool: name,
        effectStatus: 'unobservable',
        controlStatus: 'blocked',
        reason: 'precondition_failed',
        reasonDetail: String((e as Error)?.message ?? e),
        reportMode: mode,
        hud: await this.fallbackHud(),
      };
    }
    const run = async (signal: AbortSignal): Promise<CompoundActionResult> => {
      const hud = await this.hud();
      const checkpoint = this.checkpoint();
      let runner!: GlassBoxRunner;
      const wrapped = new Proxy(this.kernel, {
        get: (target, prop, receiver) => {
          const value = Reflect.get(target, prop, receiver);
          if (typeof value !== 'function') return value;
          return (...callArgs: unknown[]) => {
            const result = value.apply(target, callArgs);
            if (result && typeof (result as Promise<unknown>).then === 'function') {
              return (result as Promise<ActionResult>).then((r) => { runner.absorb(r); return r; });
            }
            runner.absorb(result as ActionResult);
            return result;
          };
        },
      });
      runner = new GlassBoxRunner(wrapped, this.store, signal, hud, this.selfName, this.diff);
      return executeL2(name, mode, runner, (ctx) => handler({
        ...ctx,
        lease: this.lease,
        ...(this.defaults !== undefined ? { defaults: this.defaults } : {}),
        ...(this.resolveGuards !== undefined ? { resolveGuards: this.resolveGuards } : {}),
      }, args), (raw) => this.decorateRaw(raw, checkpoint)) as Promise<CompoundActionResult>;
    };
    const execute = (): Promise<CompoundActionResult> => {
      if (this.lease) {
        const lease = this.lease;
        const ownsScope = !lease.busy;
        return lease.runScoped(3, `l2:${name}`, async (signal) => {
          if (!ownsScope) return run(signal);
          const startTick = this.store.serverTick;
          const wallMs = Math.max(5000, resolvedBudget.maxTicks * 50 + 5000);
          const wallTimer = setTimeout(() => {
            void lease.preempt(3, 'budget_exceeded', `${name} wall budget`).catch(() => {});
          }, wallMs);
          const unsubTicks = this.store.eventBus?.on('self_tick', (frame) => {
            const elapsed = frame.tick - startTick;
            if (elapsed > resolvedBudget.maxTicks + 2) {
              void lease.preempt(3, 'budget_exceeded', `${elapsed} > ${resolvedBudget.maxTicks}`).catch(() => {});
            }
          });
          const onCallerAbort = (): void => {
            void lease.preempt(3, 'cancelled', `${name} caller aborted`).catch(() => {});
          };
          if (opts.signal?.aborted) onCallerAbort();
          else opts.signal?.addEventListener('abort', onCallerAbort, { once: true });
          try {
            return await run(signal);
          } finally {
            clearTimeout(wallTimer);
            unsubTicks?.();
            opts.signal?.removeEventListener('abort', onCallerAbort);
          }
        }).catch((e) => this.leaseFailure(name, e, mode));
      }
      return run(opts.signal ?? new AbortController().signal);
    };
    if (this.kernel.withBudgetScope) {
      try {
        return await this.kernel.withBudgetScope(explicitBudget, execute);
      } catch (e) {
        if (e instanceof ActionBudgetInvalidError) {
          return {
            tool: name,
            effectStatus: 'unobservable',
            controlStatus: 'blocked',
            reason: 'precondition_failed',
            reasonDetail: e.message,
            reportMode: mode,
            hud: await this.fallbackHud(),
          };
        }
        if (e instanceof ActionBudgetExceededError) {
          return {
            tool: name,
            effectStatus: 'unobservable',
            controlStatus: 'interrupted',
            reason: 'budget_exceeded',
            reasonDetail: e.message,
            reportMode: mode,
            hud: await this.fallbackHud(),
          };
        }
        throw e;
      }
    }
    return execute();
  }

  private async leaseFailure(
    name: string,
    error: unknown,
    mode: 'detail' | 'compact',
  ): Promise<CompoundActionResult> {
    if (error instanceof LeaseBusyError) {
      return {
        tool: name,
        effectStatus: 'unobservable',
        controlStatus: 'blocked',
        reason: 'precondition_failed',
        reasonDetail: error.message,
        reportMode: mode,
        hud: await this.fallbackHud(),
      };
    }
    if (error instanceof LeaseStepAbortedError) {
      return {
        tool: name,
        effectStatus: 'unobservable',
        controlStatus: error.reason === 'cancelled' ? 'cancelled' : 'interrupted',
        reason: error.reason,
        reasonDetail: error.detail ?? 'action aborted before dispatch',
        reportMode: mode,
        hud: await this.fallbackHud(),
      };
    }
    throw error;
  }

  private checkpoint(): StateCheckpoint | undefined {
    try {
      return this.diff.checkpoint();
    } catch {
      // Test doubles may not expose the full WorldStore surface.
      return undefined;
    }
  }

  private decorateRaw<T>(raw: RawExecutionResult<T>, checkpoint: StateCheckpoint | undefined): RawExecutionResult<T> {
    if (raw.effectStatus !== 'pass' || raw.controlStatus !== 'completed') return raw;
    let delta = raw.delta;
    if (checkpoint) {
      try {
        // The action may have handed back an early L1 delta before its final
        // authoritative wait completed. The L2 checkpoint is the completion boundary;
        // prefer that final diff and use the action delta only as a fallback.
        delta = this.diff.diff(checkpoint);
      } catch {
        // Keep the action delta if the checkpoint cannot be finalized.
      }
    }
    if (!delta) return raw;
    if (!deltaHasChange(delta)) return { ...raw, delta };
    return {
      ...raw,
      delta,
      evidence: [...(raw.evidence ?? []), { claim: 'state_changed', source: 'authoritative', value: true }],
    };
  }

  private async hud(): Promise<AmbientHud> {
    if (this.kernel.hud) return this.kernel.hud();
    const look = await this.kernel.look({ detail: 'brief' });
    return look.hud;
  }

  private async fallbackHud(): Promise<AmbientHud> {
    try {
      if (this.kernel.hud) return this.kernel.hud();
      return await this.hud();
    } catch {
      throw new Error('hud unavailable');
    }
  }
}
