// @mc-agent/stdlib — L2 white-box standard library (spec §7). L2 talks only to L1 and WorldStore.

import type { ActionResult, AmbientHud, CompoundActionResult } from '@mc-agent/schema';
import type { WorldStore } from '@mc-agent/world/v2';
import { GlassBoxRunner, executeL2 } from './runner.js';
import type { L2Context, RawExecutionResult, StdlibKernel } from './types.js';
import { distribute, equip, goto, mineBlock, placeBlock, craft, smeltLoad, smeltTake, collect, farmTill, farmPlant, farmHarvest } from './actions.js';

export { formatReport, GlassBoxRunner, executeL2 } from './runner.js';
export { PhaseFailure } from './types.js';
export type { L2ActionOptions, L2Context, PhaseResult, RawExecutionResult, StdlibKernel } from './types.js';

export type L2Handler = (ctx: L2Context, args: Record<string, unknown>) => Promise<RawExecutionResult>;

const HANDLERS: Record<string, L2Handler> = {
  'act.nav.goto': (ctx, a) => goto(ctx, a as never),
  'act.inv.equip': (ctx, a) => equip(ctx, a as never),
  'act.inv.distribute': (ctx, a) => distribute(ctx, a as never),
  'act.block.mine': (ctx, a) => mineBlock(ctx, a as never),
  'act.block.place': (ctx, a) => placeBlock(ctx, a as never),
  'act.work.craft': (ctx, a) => craft(ctx, a as never),
  'act.work.smelt_load': (ctx, a) => smeltLoad(ctx, a as never),
  'act.work.smelt_take': (ctx, a) => smeltTake(ctx, a as never),
  'act.inv.collect': (ctx, a) => collect(ctx, a as never),
  'act.farm.till': (ctx, a) => farmTill(ctx, a as never),
  'act.farm.plant': (ctx, a) => farmPlant(ctx, a as never),
  'act.farm.harvest': (ctx, a) => farmHarvest(ctx, a as never),
};

export const L2_ACTIONS = Object.freeze(Object.keys(HANDLERS));

export class StdlibActions {
  constructor(
    private readonly kernel: StdlibKernel,
    private readonly store: WorldStore,
  ) {}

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
    const hud = await this.hud();
    const runner = new GlassBoxRunner(this.kernel, this.store, opts.signal ?? new AbortController().signal, hud);
    const report = opts.report ?? (args.report === 'compact' || args.report === 'detail' ? args.report : 'detail');
    return executeL2(name, report, runner, (ctx) => handler(ctx, args)) as Promise<CompoundActionResult>;
  }

  private async hud(): Promise<AmbientHud> {
    const look = await this.kernel.look({ detail: 'brief' });
    return look.hud;
  }

  private async fallbackHud(): Promise<AmbientHud> {
    try {
      return await this.hud();
    } catch {
      throw new Error('hud unavailable');
    }
  }
}
