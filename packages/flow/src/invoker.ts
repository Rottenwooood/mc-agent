import type { ActionBudget, ActionResult, CompoundActionResult, Expr, GuardSpec, Target, Vec3, WalkProfile, WatchSpec } from '@mc-agent/schema';
import { formatOpSignature, OP_CATALOG, validateOpArgs } from '@mc-agent/schema';
import { L1Kernel } from '@mc-agent/kernel';
import type { WorldStore } from '@mc-agent/world/v2';
import { L2_ACTIONS, StdlibActions } from '@mc-agent/stdlib';

export type FlowActionResult = ActionResult | CompoundActionResult;

export interface FlowActionInvoker {
  readonly names: readonly string[];
  readonly lease?: import('@mc-agent/kernel').BodyLease;
  has(name: string): boolean;
  invoke(name: string, args: Record<string, unknown>, opts?: { report?: 'detail' | 'compact'; signal?: AbortSignal }): Promise<FlowActionResult>;
  withParentBudget?<T>(budget: { maxTicks: number }, fn: () => Promise<T>): Promise<T>;
  withBudgetScope?<T>(budget: ActionBudget | undefined, fn: () => Promise<T>): Promise<T>;
  withProgress?<T>(progress: () => void, fn: () => Promise<T>): Promise<T>;
}

/** The only bridge from Flow to L1/L2; it never reaches BodyPort or WorldPort. */
export class KernelActionInvoker implements FlowActionInvoker {
  private readonly l2: StdlibActions;

  constructor(
    private readonly kernel: L1Kernel,
    private readonly world: WorldStore,
    resolveGuards?: (inputs: readonly unknown[]) => GuardSpec[],
  ) {
    this.l2 = new StdlibActions(kernel, world, kernel.bodyLease, kernel.selfName, kernel.defaults, resolveGuards);
  }

  withParentBudget<T>(budget: { maxTicks: number }, fn: () => Promise<T>): Promise<T> {
    return this.kernel.withParentBudget(budget, fn);
  }

  withProgress<T>(progress: () => void, fn: () => Promise<T>): Promise<T> {
    return this.kernel.withProgress(progress, fn);
  }

  withBudgetScope<T>(budget: ActionBudget | undefined, fn: () => Promise<T>): Promise<T> {
    return this.kernel.withBudgetScope(budget, fn);
  }

  readonly names = [...L1_NAMES, ...L2_ACTIONS];

  get lease(): import('@mc-agent/kernel').BodyLease {
    return this.kernel.bodyLease;
  }

  has(name: string): boolean {
    return name.startsWith('act.') ? this.l2.has(name) : L1_NAMES.has(name);
  }

  async invoke(name: string, args: Record<string, unknown>, opts: { report?: 'detail' | 'compact'; signal?: AbortSignal } = {}): Promise<FlowActionResult> {
    if (name.startsWith('act.')) return this.l2.invoke(name, args, opts);
    if (!L1_NAMES.has(name)) return this.blocked(name, 'precondition_failed', `unknown action ${name}`);
    const validation = validateOpArgs(name, args);
    if (!validation.ok) return this.blocked(name, 'precondition_failed', validation.error);
    const a = args as never;
    const k = this.kernel;
    switch (name) {
      case 'obs.look': return k.look(args);
      case 'obs.inventory': return k.inventory((args.detail as 'summary' | 'slots') ?? 'summary');
      case 'obs.inspect': return k.inspect(args.target as never);
      case 'obs.raycast': return k.raycast(args);
      case 'obs.recipes': return k.recipes(String(args.item), args as never);
      case 'obs.memory': return k.memory(args);
      case 'body.motion.stream': return k.stream(args as never);
      case 'body.motion.aim': return k.aim(args.target as never);
      case 'body.motion.steer': return k.steer(args.controls as never, Number(args.ticks ?? 100), 'generic', args.until as Expr | undefined, args.budget as ActionBudget | undefined);
      case 'body.motion.walk': return k.walk(
        args.target as Target,
        args.range !== undefined ? Number(args.range) : undefined,
        {
          ...(args.profile !== undefined ? { profile: args.profile as WalkProfile } : {}),
          ...(args.maxNodes !== undefined ? { maxNodes: Number(args.maxNodes) } : {}),
          ...(args.thinkTimeoutMs !== undefined ? { thinkTimeoutMs: Number(args.thinkTimeoutMs) } : {}),
          ...(args.budget !== undefined ? { budget: args.budget as ActionBudget } : {}),
        },
      );
      case 'body.motion.track': return k.track(
        Number(args.entityId),
        Number(args.ticks ?? 100),
        args.until as Expr | undefined,
        args.budget as ActionBudget | undefined,
        {
          ...(args.aimMode !== undefined ? { aimMode: args.aimMode as 'center' | 'lead' } : {}),
          ...(args.projectileSpeed !== undefined ? { projectileSpeed: Number(args.projectileSpeed) } : {}),
          ...(args.gravity !== undefined ? { gravity: Number(args.gravity) } : {}),
        },
      );
      case 'body.motion.stop': return k.stop();
      case 'body.hand.select': return k.select(Number(args.slot));
      case 'body.hand.mine': {
        if (!isVec3(args.pos)) return this.blocked('body.hand.mine', 'precondition_failed');
        return k.mine(args.pos, args.face as never, args.budget as ActionBudget | undefined, args.allowWrongTool === true);
      }
      case 'body.hand.use_block': {
        if (!isVec3(args.pos)) return this.blocked('body.hand.use_block', 'precondition_failed');
        return k.useBlock(args.pos, args.face as never, args as never);
      }
      case 'body.hand.use_entity': return k.useEntity(Number(args.entityId), args as never);
      case 'body.hand.attack': return k.attack(Number(args.entityId));
      case 'body.hand.hold': return k.hold(
        (args.hand as 'main' | 'off') ?? 'main',
        Number(args.ticks ?? 100),
        args.until as Expr | undefined,
        args.budget as ActionBudget | undefined,
        args.aim !== undefined ? { aim: args.aim as never } : undefined,
      );
      case 'body.window.click': return k.click(Number(args.menuSlot), args.mode as never, args.hotbar as number | undefined);
      case 'body.window.button': return k.button(Number(args.buttonId));
      case 'body.window.rename': return k.rename(String(args.text));
      case 'body.window.trade': return k.trade(Number(args.index));
      case 'body.window.close': return k.close((args.onCursorFull as 'abort' | 'drop') ?? 'abort');
      case 'body.session.state': return k.sessionState();
      case 'body.session.chat': return k.chat(String(args.message));
      case 'body.session.command': return k.command(String(args.command));
      case 'body.session.respawn': return k.respawn();
      case 'body.session.join': return k.join(a);
      case 'body.session.leave': return k.leave();
      case 'watch.add': return k.addWatch(String(args.id), args.spec as WatchSpec, args.policy as never, args.once as boolean | undefined, args.trigger as 'edge' | 'level' | undefined);
      case 'watch.remove': return k.removeWatch(args.id as string | undefined);
      case 'watch.list': return k.listWatches();
      case 'watch.await': return k.awaitWatch(args as never, opts.signal);
      default: return this.blocked(name, 'precondition_failed');
    }
  }

  private async blocked(tool: string, reason: ActionResult['reason'] & string, detail?: string): Promise<ActionResult> {
    const hud = this.kernel.hud();
    const signature = formatOpSignature(tool);
    const reasonDetail = detail
      ? (signature ? `${detail}\nsignature: ${signature}` : detail)
      : 'target did not resolve';
    return {
      tool,
      effectStatus: 'unobservable',
      controlStatus: 'blocked',
      reason,
      reasonDetail,
      ...(signature ? { data: { op: tool, signature } } : {}),
      hud,
    };
  }
}

function isVec3(value: unknown): value is Vec3 {
  return Array.isArray(value) && value.length === 3 && value.every((n) => typeof n === 'number' && Number.isFinite(n));
}

const L1_NAMES = new Set(
  OP_CATALOG
    .filter((c) => c.name.startsWith('obs.') || c.name.startsWith('body.') || c.name.startsWith('watch.'))
    .map((c) => c.name),
);
