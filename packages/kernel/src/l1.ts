// L1 primitives (spec §6.2). Every body-owning call goes through BodyLease;
// every result carries the HUD and the state delta, including evidence gaps.

import { AsyncLocalStorage } from 'node:async_hooks';
import type {
  ActionBudget,
  ActionResult,
  BodyPort,
  Box,
  Expr,
  Face,
  FailureReason,
  GuardSpec,
  Hand,
  HoldOpts,
  InspectTarget,
  LookParams,
  MaybeFact,
  MotionStreamRequest,
  Receipt,
  ResolvedActionBudget,
  ResolvedWalkProfile,
  TagSelector,
  Target,
  TrackAimOpts,
  Vec3,
  OrdinaryWatchSpec,
  WalkProfile,
  WatchSpec,
  WindowState,
  RecipeQuery,
} from '@mc-agent/schema';
import {
  DEFAULT_ACTION_BUDGET,
  deltaHasChange,
  FAILURE_REASONS,
  isUnknown,
  matchBlockSelector,
  normalizeExpr,
  normalizeGuardSpec,
  normalizeId,
  receiptCodeToReason,
  resolveActionBudget,
  resolveWalkProfile,
  resolveWalkSearch,
} from '@mc-agent/schema';
import { dist, isAirSpec, planRecipe, type ObservationProjector, type StateCheckpoint, type StateDiffEngine, type WorldStore, type WorldDiff } from '@mc-agent/world/v2';
import type { AlertMailbox } from './alerts.js';
import { evalTri } from './expr.js';
import type { GuardEngine, GuardTrip, SafetyCheck } from './guards.js';
import { LeaseBusyError, LeaseStepAbortedError, type BodyLease, type LeaseStep } from './lease.js';
import { MotionStream } from './motionStream.js';
import type { IdleReflex, ReflexTicket } from './reflex.js';
import { ProgressWatchdog, type WatchdogMode } from './watchdog.js';
import type { WatcherManager } from './watcher.js';
import type { SessionRuleEngine, SessionRuleDescription } from './session.js';

export interface L1Deps {
  store: WorldStore;
  body: BodyPort;
  lease: BodyLease;
  guards: GuardEngine;
  reflex: IdleReflex;
  watchers: WatcherManager;
  sessionRules: SessionRuleEngine;
  alerts: AlertMailbox;
  projector: ObservationProjector;
  diff: StateDiffEngine;
}

export interface L1Config {
  defaultTicks: number;
  settleMs: number;
  walkRange: number;
  mineReach: number;
  stallTicks: number;
  maxTicks: number;
  walk?: WalkProfile;
  walkMaxNodes?: number;
  walkThinkTimeoutMs?: number;
  actionBudget?: ActionBudget;
  actionBudgetHardLimit?: ActionBudget;
  bridgeBlocks?: TagSelector;
  smeltWatch?: false | { policy: 'notify' | 'preempt' };
  /** The authoritative server-side actor name for this body, when known. */
  selfName?: string;
}

export const DEFAULT_L1_CONFIG: L1Config = Object.freeze({
  defaultTicks: 100,
  settleMs: 80,
  walkRange: 1,
  mineReach: 4.5,
  stallTicks: DEFAULT_ACTION_BUDGET.stallTicks,
  maxTicks: DEFAULT_ACTION_BUDGET.maxTicks,
});

export class ActionBudgetExceededError extends Error {
  constructor(message = 'action budget exceeded') {
    super(message);
    this.name = 'ActionBudgetExceededError';
  }
}

export class ActionBudgetInvalidError extends Error {
  constructor(message = 'invalid action budget') {
    super(message);
    this.name = 'ActionBudgetInvalidError';
  }
}

type IntentContext = { checked: boolean; signal?: AbortSignal };
const TERRAIN_OR_MOTION_TOOLS = new Set([
  'body.hand.mine',
  'body.hand.use_block',
  'body.motion.walk',
  'body.motion.steer',
  'body.motion.track',
  'body.motion.stream',
]);
function isIntentExempt(tool: string): boolean {
  return tool.startsWith('obs.')
    || tool.startsWith('watch.')
    || tool === 'body.motion.stop'
    || tool.startsWith('body.session.');
}
function isLifecycleExempt(tool: string): boolean {
  return tool === 'body.motion.stop'
    || tool.startsWith('body.session.')
    || tool === 'body.window.close'
    || tool === 'body.window.return_cursor';
}
type EffectMode = 'generic' | 'mine' | 'window' | 'close';

class SafetyBlocked extends Error {
  constructor(readonly check: SafetyCheck) {
    super(check.detail ?? check.reason ?? 'safety check failed');
  }
}

export class L1Kernel {
  private lastReturnTicket: ReflexTicket;
  private readonly intentContext = new AsyncLocalStorage<IntentContext>();
  private readonly progressContext = new AsyncLocalStorage<() => void>();

  withProgress<T>(progress: () => void, fn: () => Promise<T>): Promise<T> {
    return this.progressContext.run(progress, fn);
  }
  private readonly budgetContext = new AsyncLocalStorage<{ startTick: number; stallTicks: number; maxTicks: number; explicitMaxTicks?: number }>();
  private readonly parentBudgetContext = new AsyncLocalStorage<{ startTick: number; maxTicks: number }>();
  private readonly cfg: L1Config;
  private readonly streaming: MotionStream;

  constructor(private readonly deps: L1Deps, cfg: Partial<L1Config> = {}) {
    this.cfg = { ...DEFAULT_L1_CONFIG, ...cfg };
    this.lastReturnTicket = deps.reflex.ticket();
    this.streaming = new MotionStream(
      (run) => this.bodyAction('body.motion.stream', 3, 'stream', true, null,
        (signal, step) => run(signal, () => { void step.cancel('cancelled', 'stream exited'); })),
      async (req, signal) => {
        const cp = deps.diff.checkpoint();
        const receipt = await deps.body.motion.stream?.(req, { signal }) ??
          { accepted: false, code: 'error', detail: 'backend does not support stream' } as const;
        return {
          receipt,
          report: () => ({
            ...this.effect('body.motion.stream', receipt, deps.diff.diff(cp), true, cp, 'generic', undefined, undefined, false),
            controlOnly: true,
            hud: this.hud(),
            data: { streamId: req.streamId, receipt, continues: true },
          }),
        };
      },
      () => deps.lease.finishMotion(),
      (receipt, streamId) => ({
        tool: 'body.motion.stream', effectStatus: receipt.accepted ? 'pass' : 'unobservable',
        controlStatus: receipt.code === 'cancelled' ? 'cancelled' : 'blocked', controlOnly: true,
        reason: receipt.code === 'cancelled' ? 'cancelled' : 'precondition_failed', reasonDetail: receipt.detail,
        hud: this.hud(), data: { streamId, receipt },
      }),
    );
  }

  stream(request: MotionStreamRequest): Promise<ActionResult> {
    return this.streaming.submit(request);
  }

  exitStream(): Promise<ActionResult | undefined> {
    return this.streaming.exit();
  }

  get selfName(): string | undefined { return this.cfg.selfName; }

  get defaults(): {
    walk?: WalkProfile;
    walkMaxNodes?: number;
    walkThinkTimeoutMs?: number;
    actionBudget?: ActionBudget;
    actionBudgetHardLimit?: ActionBudget;
    bridgeBlocks?: TagSelector;
    smeltWatch?: false | { policy: 'notify' | 'preempt' };
  } {
    return {
      ...(this.cfg.walk ? { walk: this.cfg.walk } : {}),
      ...(this.cfg.walkMaxNodes !== undefined ? { walkMaxNodes: this.cfg.walkMaxNodes } : {}),
      ...(this.cfg.walkThinkTimeoutMs !== undefined ? { walkThinkTimeoutMs: this.cfg.walkThinkTimeoutMs } : {}),
      ...(this.cfg.actionBudget ? { actionBudget: this.cfg.actionBudget } : {}),
      ...(this.cfg.actionBudgetHardLimit ? { actionBudgetHardLimit: this.cfg.actionBudgetHardLimit } : {}),
      ...(this.cfg.bridgeBlocks ? { bridgeBlocks: this.cfg.bridgeBlocks } : {}),
      ...(this.cfg.smeltWatch !== undefined ? { smeltWatch: this.cfg.smeltWatch } : {}),
    };
  }

  private sessionBudgetDefaults(): ActionBudget {
    return {
      stallTicks: this.cfg.actionBudget?.stallTicks ?? this.cfg.stallTicks,
      maxTicks: this.cfg.actionBudget?.maxTicks ?? this.cfg.maxTicks,
    };
  }

  /** Bind an outer Flow tick ceiling without overriding L1/L2 ActionBudget defaults. */
  async withParentBudget<T>(budget: { maxTicks: number }, fn: () => Promise<T>): Promise<T> {
    const nowTick = this.deps.store.serverTick;
    const outer = this.parentBudgetContext.getStore();
    let maxTicks = Math.max(1, budget.maxTicks);
    if (outer) {
      const elapsed = Math.max(0, nowTick - outer.startTick);
      const remaining = outer.maxTicks - elapsed;
      if (remaining <= 0) {
        throw new ActionBudgetExceededError(`${elapsed} ticks >= parent limit ${outer.maxTicks}`);
      }
      maxTicks = Math.min(maxTicks, remaining);
    }
    return this.parentBudgetContext.run({ startTick: nowTick, maxTicks }, fn);
  }

  /** Run an L2 ActionBudget scope with cumulative maxTicks cap (never extends parent or Flow budget). */
  async withBudgetScope<T>(explicitBudget: ActionBudget | undefined, fn: () => Promise<T>): Promise<T> {
    const parent = this.budgetContext.getStore();
    const outerFlow = this.parentBudgetContext.getStore();
    let resolved: ResolvedActionBudget;
    try {
      resolved = resolveActionBudget(explicitBudget, this.sessionBudgetDefaults(), this.cfg.actionBudgetHardLimit);
    } catch (e) {
      throw new ActionBudgetInvalidError(String((e as Error)?.message ?? e));
    }
    const nowTick = this.deps.store.serverTick;
    let maxTicks = resolved.maxTicks;
    for (const active of [parent, outerFlow]) {
      if (!active) continue;
      const elapsed = Math.max(0, nowTick - active.startTick);
      const remaining = active.maxTicks - elapsed;
      if (remaining <= 0) {
        throw new ActionBudgetExceededError(`${elapsed} ticks >= parent limit ${active.maxTicks}`);
      }
      maxTicks = Math.min(maxTicks, remaining);
    }
    const explicitMaxTicks = explicitBudget?.maxTicks !== undefined
      ? Math.min(resolved.maxTicks, maxTicks)
      : parent?.explicitMaxTicks;
    return this.budgetContext.run({
      startTick: nowTick,
      stallTicks: resolved.stallTicks,
      maxTicks,
      ...(explicitMaxTicks !== undefined ? { explicitMaxTicks } : {}),
    }, fn);
  }

  private effectiveBudget(explicit?: ActionBudget): ResolvedActionBudget | { error: ActionResult['reason']; detail: string } {
    const scope = this.budgetContext.getStore();
    const outerFlow = this.parentBudgetContext.getStore();
    const defaults = this.sessionBudgetDefaults();
    // Inherit stallTicks and explicit L2 maxTicks from an active L2 scope, while keeping
    // unbudgeted sub-steps inside Flow anchored to session defaults and capped by remaining headroom.
    const fallback: ActionBudget = {
      stallTicks: scope?.stallTicks ?? defaults.stallTicks,
      maxTicks: scope?.explicitMaxTicks ?? defaults.maxTicks,
    };
    let resolved: ResolvedActionBudget;
    try {
      resolved = resolveActionBudget(explicit, fallback, this.cfg.actionBudgetHardLimit);
    } catch (e) {
      return { error: 'precondition_failed', detail: String((e as Error)?.message ?? e) };
    }
    for (const active of [scope, outerFlow]) {
      if (!active) continue;
      const elapsed = Math.max(0, this.deps.store.serverTick - active.startTick);
      const remaining = active.maxTicks - elapsed;
      if (remaining <= 0) {
        return { error: 'budget_exceeded', detail: `${elapsed} ticks >= budget limit ${active.maxTicks}` };
      }
      resolved = { stallTicks: resolved.stallTicks, maxTicks: Math.min(resolved.maxTicks, remaining) };
    }
    return resolved;
  }

  /** One external call may enter the intent gate once; internal Flow/L2 steps inherit it. */
  async runExternal<T>(fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    return this.intentContext.run({ checked: false, ...(signal ? { signal } : {}) }, fn);
  }

  /** Reflex/cleanup internals are already authorized by their P0 safety scope. */
  async runInternal<T>(fn: () => Promise<T>): Promise<T> {
    return this.intentContext.run({ checked: true }, fn);
  }

  /** Mark a delivered runtime/self result as having seen the current intervention. */
  noteDelivery(): void {
    this.lastReturnTicket = this.deps.reflex.ticket();
  }

  /** Reject a body-intent action if a safety intervention happened since the last delivered HUD. */
  checkStaleIntent(tool: string): ActionResult | null {
    if (isIntentExempt(tool)) return null;
    if (this.deps.reflex.current.active) {
      return this.fail(tool, 'precondition_failed', 'body busy: reflex in progress');
    }
    if (!this.deps.reflex.staleSince(this.lastReturnTicket)) return null;
    const hud = this.hud();
    this.noteDelivery();
    return {
      tool,
      effectStatus: 'unobservable',
      controlStatus: 'blocked',
      reason: 'stale_intent',
      reasonDetail: 'a safety intervention occurred after the last delivered HUD',
      hud,
    };
  }

  get bodyLease(): BodyLease {
    return this.deps.lease;
  }

  // ---- observation ----

  async look(params: LookParams = {}): Promise<ActionResult> {
    const f = await this.deps.projector.projectLook(params);
    return this.read('obs.look', f);
  }

  inventory(detail: 'summary' | 'slots' = 'summary'): ActionResult {
    const f = this.deps.projector.projectInventory(detail);
    return this.read('obs.inventory', f);
  }

  inspect(target: InspectTarget): ActionResult {
    const self = this.deps.store.self?.value;
    if (!self) return this.fail('obs.inspect', 'precondition_failed', 'self not observed');
    if (target.kind === 'self') {
      return this.ok('obs.inspect', { kind: 'self', self }, true);
    }
    if (target.kind === 'open_window') {
      const win = this.deps.store.window?.value;
      return win
        ? this.ok('obs.inspect', { kind: 'window', window: win }, true)
        : this.fail('obs.inspect', 'precondition_failed', 'no open window');
    }
    if (target.kind === 'entity') {
      const entity = target.id !== undefined
        ? this.deps.store.entities.get(target.id)
        : this.deps.store.entityList().find((e) => (!target.type || e.type === normalizeId(target.type)) && dist(e.pos, self.pos) <= (target.radius ?? 16));
      return entity ? this.ok('obs.inspect', { kind: 'entity', entity }, true) : this.fail('obs.inspect', 'precondition_failed', 'entity not observed');
    }
    const pos = resolveTarget(this.deps.store, target);
    if (!pos) return this.fail('obs.inspect', 'precondition_failed', 'target not resolved');
    const block = this.deps.store.blockAt(pos);
    if (isUnknown(block)) return this.fail('obs.inspect', 'insufficient_evidence', block.reason);
    return this.ok('obs.inspect', { kind: 'block', pos, block: block.value }, true);
  }

  async raycast(opts: { maxDistance?: number } = {}): Promise<ActionResult> {
    const f = await this.deps.store.raycast(opts);
    return this.read('obs.raycast', f);
  }

  async recipes(
    item: string,
    opts: RecipeQuery & { recipeIndex?: number; preferIngredients?: readonly string[] } = {},
  ): Promise<ActionResult> {
    const f = await this.deps.store.recipes(item, {
      ...(opts.includeSmelting !== undefined ? { includeSmelting: opts.includeSmelting } : {}),
      ...(opts.byIngredient !== undefined ? { byIngredient: opts.byIngredient } : {}),
    });
    if (isUnknown(f)) return this.read('obs.recipes', f);
    if (!this.deps.store.isFresh() || !this.deps.store.inventory) {
      return this.fail('obs.recipes', 'insufficient_evidence', 'inventory not observed');
    }
    const inventory = this.deps.store.inventory.value;
    const plan = planRecipe(f.value, inventory, item, 1, {
      ...(opts.recipeIndex !== undefined ? { recipeIndex: opts.recipeIndex } : {}),
      ...(opts.preferIngredients !== undefined ? { preferIngredients: opts.preferIngredients } : {}),
    });
    if (opts.recipeIndex !== undefined && !plan) {
      return this.fail('obs.recipes', 'precondition_failed', `invalid or non-matching recipeIndex ${opts.recipeIndex}`);
    }
    return this.ok('obs.recipes', { ...f.value, plan }, true, f);
  }

  memory(q: { query?: string; kind?: 'resource' | 'structure' | 'waypoint' | 'terrain'; radius?: number; includeStale?: boolean } = {}): ActionResult {
    const self = this.deps.store.self?.value;
    if (!self) return this.fail('obs.memory', 'precondition_failed', 'self not observed');
    const graph = this.deps.store.discoveryFor(self.dimension);
    const entries = graph.query({
      ...(q.kind ? { kind: q.kind } : {}),
      around: self.pos,
      ...(q.radius !== undefined ? { radius: q.radius } : {}),
      includeStale: q.includeStale ?? false,
    });
    return this.ok('obs.memory', entries, true);
  }

  // ---- motion ----

  async aim(target: { yaw: number; pitch: number } | Vec3 | { pos: Vec3 } | Target): Promise<ActionResult> {
    return this.bodyAction('body.motion.aim', 3, 'aim', true, null, async (signal) => {
      if (isVec3Value(target)) return this.deps.body.motion.aim({ pos: target });
      if ('yaw' in target) return this.deps.body.motion.aim({ yaw: target.yaw, pitch: target.pitch });
      if (!('kind' in target) && 'pos' in target) return this.deps.body.motion.aim({ pos: target.pos });
      const pos = resolveTarget(this.deps.store, target);
      if (!pos) return { accepted: false, code: 'error', detail: 'target not resolved' } as Receipt;
      // A Target resolves to an integer cell; both drivers receive that cell's center.
      // A bare Vec3 or explicit { pos: Vec3 } keeps its float coordinates unchanged.
      return this.deps.body.motion.aim({ pos: [pos[0] + 0.5, pos[1] + 0.5, pos[2] + 0.5] });
    });
  }

  async steer(controls: Parameters<BodyPort['motion']['steer']>[0], ticks = this.cfg.defaultTicks, mode: WatchdogMode = 'generic', until?: Expr, budget?: ActionBudget): Promise<ActionResult> {
    return this.bodyAction('body.motion.steer', 3, 'steer', false, mode, async (signal) =>
      this.deps.body.motion.steer(controls, Math.max(1, ticks), { signal }),
    undefined, until, 'generic', budget);
  }

  async walk(
    target: Target,
    range = this.cfg.walkRange,
    opts?: { profile?: WalkProfile; maxNodes?: number; thinkTimeoutMs?: number; budget?: ActionBudget; until?: Expr },
  ): Promise<ActionResult> {
    const pos = resolveTarget(this.deps.store, target);
    if (!pos) return this.fail('body.motion.walk', 'precondition_failed', 'target not resolved');
    let profile: ResolvedWalkProfile;
    let search: { maxNodes: number; thinkTimeoutMs: number };
    try {
      profile = resolveWalkProfile(opts?.profile, this.cfg.walk);
      search = resolveWalkSearch(opts, {
        ...(this.cfg.walkMaxNodes !== undefined ? { maxNodes: this.cfg.walkMaxNodes } : {}),
        ...(this.cfg.walkThinkTimeoutMs !== undefined ? { thinkTimeoutMs: this.cfg.walkThinkTimeoutMs } : {}),
      });
    } catch (e) {
      return this.fail('body.motion.walk', 'precondition_failed', String((e as Error)?.message ?? e));
    }
    return this.bodyAction('body.motion.walk', 3, 'walk', false, 'motion', async (signal) =>
      this.deps.body.motion.walk(pos, { range: Math.max(0, range), ...search, profile, signal }),
    undefined, opts?.until, 'generic', opts?.budget);
  }

  async track(
    entityId: number,
    ticks = this.cfg.defaultTicks,
    until?: Expr,
    budget?: ActionBudget,
    aimOpts?: Omit<TrackAimOpts, 'signal'>,
  ): Promise<ActionResult> {
    return this.bodyAction('body.motion.track', 3, 'track', true, null, async (signal) =>
      this.deps.body.motion.track(entityId, Math.max(1, ticks), { ...aimOpts, signal }),
    undefined, until, 'generic', budget);
  }

  async stop(): Promise<ActionResult> {
    try {
      this.deps.reflex.revoke();
      // Start P0 first, then close the stream even if it has not acquired the lease yet.
      const [, exit] = await Promise.all([this.deps.lease.stop(), this.exitStream()]);
      const result = this.ok('body.motion.stop', { stopped: true }, true);
      return exit?.delta ? { ...result, delta: exit.delta } : result;
    } catch (e) {
      return this.fail('body.motion.stop', 'backend_error', String((e as Error)?.message ?? e));
    }
  }

  // ---- hand ----

  async select(slot: number): Promise<ActionResult> {
    return this.bodyAction('body.hand.select', 3, 'select', true, null, async () => this.deps.body.hand.select(slot));
  }

  async mine(pos: Vec3, face?: Face, budget?: ActionBudget, allowWrongTool = false): Promise<ActionResult> {
    if (!allowWrongTool) {
      const targetFact = this.deps.store.blockAt(pos);
      if (!isUnknown(targetFact) && !isAirSpec(targetFact.value)) {
        const capFact = await this.deps.store.toolCapability([{ pos, expected: targetFact.value }]);
        if (!isUnknown(capFact)) {
          const cap = capFact.value.targets[0];
          if (cap?.requiresCorrectToolForDrops) {
            const self = this.deps.store.self?.value;
            const heldItem = self?.mainHand;
            let heldCandidate = cap.tools.find((t) => t.invSlot === null);
            if (heldItem) {
              const selectedSlot = self?.selectedSlot;
              const matchedSlot = selectedSlot !== undefined
                ? capFact.value.inventory.find((s) => s.invSlot === selectedSlot && normalizeId(s.item) === normalizeId(heldItem.item))?.invSlot
                : capFact.value.inventory.find((s) => s.invSlot < 9 && normalizeId(s.item) === normalizeId(heldItem.item))?.invSlot;
              if (matchedSlot !== undefined) {
                heldCandidate = cap.tools.find((t) => t.invSlot === matchedSlot) ?? heldCandidate;
              }
            }
            if (heldCandidate && !heldCandidate.correctForDrops) {
              const heldDesc = heldItem ? normalizeId(heldItem.item) : 'empty hand';
              return this.fail(
                'body.hand.mine',
                'precondition_failed',
                `held ${heldDesc} cannot harvest ${normalizeId(targetFact.value.id)} (requires correct tool; equip proper tool or pass allowWrongTool:true)`,
                [{ claim: 'tool_correct_for_drops', source: 'authoritative', value: { held: heldDesc, block: normalizeId(targetFact.value.id), correctForDrops: false } }],
              );
            }
          }
        }
      }
    }
    const ray = await this.deps.store.raycast({
      targetPos: pos,
      ...(face ? { face } : {}),
      maxDistance: this.cfg.mineReach,
    });
    if (isUnknown(ray)) return this.fail('body.hand.mine', 'insufficient_evidence', ray.reason);
    if (!ray.value.block) return this.fail('body.hand.mine', 'out_of_reach', 'target not in raycast');
    if (ray.value.block.pos[0] !== pos[0] || ray.value.block.pos[1] !== pos[1] || ray.value.block.pos[2] !== pos[2]) {
      return this.fail('body.hand.mine', 'blocked_by_obstacle', `raycast hit ${normalizeId(ray.value.block.block.id)} at ${ray.value.block.pos.join(',')} instead of ${pos.join(',')}`, [
        { claim: 'raycast_block', source: 'authoritative', value: ray.value.block },
      ]);
    }
    if (ray.value.clearToTarget === false) {
      return this.fail('body.hand.mine', 'blocked_by_obstacle', 'authoritative raycast is not clear to target', [
        { claim: 'raycast_clear', source: 'authoritative', value: false },
      ]);
    }
    if (face && ray.value.block.face !== face) {
      return this.fail('body.hand.mine', 'blocked_by_obstacle', `raycast face ${ray.value.block.face} is not ${face}`, [
        { claim: 'raycast_block', source: 'authoritative', value: ray.value.block },
      ]);
    }
    const resolvedFace = face ?? ray.value.block.face;
    return this.bodyAction('body.hand.mine', 3, 'mine', false, 'mine', async (signal) =>
      this.deps.body.hand.mine(pos, resolvedFace, { signal }),
    pos, undefined, 'mine', budget);
  }

  async useBlock(pos: Vec3, face?: Face, opts: { hitUv?: [number, number]; hand?: Hand; sneak?: boolean } = {}): Promise<ActionResult> {
    // A block interaction can be a button, door, trade or placement; generic world deltas
    // cannot attribute its effect, so the control receipt is the only claim.
    return this.bodyAction('body.hand.use_block', 3, 'use_block', true, 'generic', async (signal) =>
      this.deps.body.hand.useBlock(pos, face ?? 'up', { ...opts, signal }),
    );
  }

  async useEntity(entityId: number, opts: { hand?: Hand; sneak?: boolean } = {}): Promise<ActionResult> {
    return this.bodyAction('body.hand.use_entity', 3, 'use_entity', false, 'generic', async (signal) =>
      this.deps.body.hand.useEntity(entityId, { ...opts, signal }),
    );
  }

  async attack(entityId: number): Promise<ActionResult> {
    return this.bodyAction('body.hand.attack', 3, 'attack', false, 'generic', async () =>
      this.deps.body.hand.attack(entityId),
    );
  }

  async hold(
    hand: Hand = 'main',
    ticks = this.cfg.defaultTicks,
    until?: Expr,
    budget?: ActionBudget,
    holdOpts?: Omit<HoldOpts, 'signal'>,
  ): Promise<ActionResult> {
    return this.bodyAction('body.hand.hold', 3, 'hold', false, 'generic', async (signal) =>
      this.deps.body.hand.hold(hand, Math.max(1, ticks), { ...holdOpts, signal }),
    undefined, until, 'generic', budget);
  }

  // ---- window ----

  async click(menuSlot: number, mode: Parameters<BodyPort['window']['click']>[1], hotbar?: number, expectedWindowId?: number): Promise<ActionResult> {
    expectedWindowId ??= this.deps.store.window?.value?.windowId;
    const mismatch = this.windowMismatch('body.window.click', expectedWindowId);
    if (mismatch) return mismatch;
    return this.bodyAction('body.window.click', 3, 'window.click', false, 'window', async (signal) => {
      if (signal.aborted) return { accepted: false, code: 'cancelled' };
      const current = this.deps.store.window?.value;
      if (expectedWindowId !== undefined && current?.windowId !== expectedWindowId) {
        return { accepted: false, code: 'invalid_window', detail: 'window changed before click' };
      }
      return this.deps.body.window.click(menuSlot, mode, hotbar, { expectedWindowId, signal });
    },
    undefined, undefined, 'window');
  }

  async button(buttonId: number, expectedWindowId?: number): Promise<ActionResult> {
    expectedWindowId ??= this.deps.store.window?.value?.windowId;
    const mismatch = this.windowMismatch('body.window.button', expectedWindowId);
    if (mismatch) return mismatch;
    return this.bodyAction('body.window.button', 3, 'window.button', false, 'window', async (signal) => {
      if (signal.aborted) return { accepted: false, code: 'cancelled' };
      const current = this.deps.store.window?.value;
      if (expectedWindowId !== undefined && current?.windowId !== expectedWindowId) {
        return { accepted: false, code: 'invalid_window', detail: 'window changed before button' };
      }
      return this.deps.body.window.button(buttonId, { expectedWindowId, signal });
    },
    undefined, undefined, 'window');
  }

  async rename(text: string, expectedWindowId?: number): Promise<ActionResult> {
    expectedWindowId ??= this.deps.store.window?.value?.windowId;
    const mismatch = this.windowMismatch('body.window.rename', expectedWindowId);
    if (mismatch) return mismatch;
    return this.bodyAction('body.window.rename', 3, 'window.rename', false, 'window', async (signal) => {
      if (signal.aborted) return { accepted: false, code: 'cancelled' };
      const current = this.deps.store.window?.value;
      if (expectedWindowId !== undefined && current?.windowId !== expectedWindowId) {
        return { accepted: false, code: 'invalid_window', detail: 'window changed before rename' };
      }
      return this.deps.body.window.rename(text, { expectedWindowId, signal });
    },
    undefined, undefined, 'window');
  }

  async trade(index: number, expectedWindowId?: number): Promise<ActionResult> {
    expectedWindowId ??= this.deps.store.window?.value?.windowId;
    const mismatch = this.windowMismatch('body.window.trade', expectedWindowId);
    if (mismatch) return mismatch;
    return this.bodyAction('body.window.trade', 3, 'window.trade', false, 'window', async (signal) => {
      if (signal.aborted) return { accepted: false, code: 'cancelled' };
      const current = this.deps.store.window?.value;
      if (expectedWindowId !== undefined && current?.windowId !== expectedWindowId) {
        return { accepted: false, code: 'invalid_window', detail: 'window changed before trade' };
      }
      return this.deps.body.window.trade(index, { expectedWindowId, signal });
    },
    undefined, undefined, 'window');
  }

  private windowMismatch(tool: string, expectedWindowId?: number): ActionResult | null {
    if (expectedWindowId === undefined) return null;
    const win = this.deps.store.window?.value;
    if (!win) return this.fail(tool, 'insufficient_evidence', 'window not observed');
    if (win.windowId !== expectedWindowId) return this.fail(tool, 'precondition_failed', 'window changed before dispatch');
    return null;
  }

  /** Return only the currently held cursor stack to its bounded player-inventory slot. */
  async returnCursor(menuSlot?: number, expectedWindowId?: number): Promise<ActionResult> {
    const win = this.deps.store.window?.value;
    if (!win || !this.deps.store.isFresh()) {
      return this.fail('body.window.return_cursor', 'insufficient_evidence', 'window not observed');
    }
    if (!win.carried) return this.ok('body.window.return_cursor', { windowId: win.windowId, carried: null }, true);
    const target = menuSlot ?? emptyPlayerSlot(win);
    if (target === undefined) {
      return this.fail('body.window.return_cursor', 'precondition_failed', 'cursor full and no empty player slot');
    }
    const slot = win.slots.find((s) => s.menuSlot === target);
    if (!slot || (slot.section !== 'main' && slot.section !== 'hotbar')) {
      return this.fail('body.window.return_cursor', 'precondition_failed', 'cursor target is not a player inventory slot');
    }
    if (slot.stack !== null) {
      return this.fail('body.window.return_cursor', 'precondition_failed', 'cursor target is not empty');
    }
    const windowId = expectedWindowId ?? win.windowId;
    if (win.windowId !== windowId) {
      return this.fail('body.window.return_cursor', 'precondition_failed', 'window changed before cursor return');
    }
    return this.bodyAction('body.window.return_cursor', 3, 'window.return_cursor', true, null, async (signal) => {
      // Re-read after the lease/stop gate: a delayed preemption may have swapped menus.
      if (signal.aborted) return { accepted: false, code: 'cancelled', detail: 'cursor return cancelled' };
      const current = this.deps.store.window?.value;
      if (!current) return { accepted: false, code: 'invalid_window', detail: 'window not observed' };
      if (current.windowId !== windowId) return { accepted: false, code: 'invalid_window', detail: 'window changed before cursor return' };
      if (current.carried === null) return { accepted: true, code: 'ok' };
      const currentSlot = current.slots.find((s) => s.menuSlot === target);
      if (!currentSlot || (currentSlot.section !== 'main' && currentSlot.section !== 'hotbar')) {
        return { accepted: false, code: 'invalid_window', detail: 'cursor target is not a player inventory slot' };
      }
      if (currentSlot.stack !== null) return { accepted: false, code: 'invalid_window', detail: 'cursor target is not empty' };
      return this.deps.body.window.click(target, 'left', undefined, { expectedWindowId: windowId, signal });
    });
  }

  async close(onCursorFull: 'abort' | 'drop' = 'abort', expectedWindowId?: number): Promise<ActionResult> {
    const win = this.deps.store.window?.value;
    if (!win || !this.deps.store.isFresh()) {
      return this.fail('body.window.close', 'insufficient_evidence', 'window not observed');
    }
    if (expectedWindowId !== undefined && win.windowId !== expectedWindowId) {
      return this.fail('body.window.close', 'precondition_failed', 'window changed before close');
    }
    const carried = win.carried;
    const empty = carried ? emptyPlayerSlot(win) : undefined;
    if (carried && empty === undefined && onCursorFull === 'abort') {
      return this.fail('body.window.close', 'precondition_failed', 'cursor full and no empty player slot');
    }
    return this.bodyAction('body.window.close', 3, 'window.close', false, 'window', async (signal) => {
      const assertIdentity = (): Receipt | undefined => {
        if (signal.aborted) return { accepted: false, code: 'cancelled', detail: 'window close cancelled' };
        const current = this.deps.store.window?.value;
        if (!current) return { accepted: false, code: 'invalid_window', detail: 'window not observed' };
        if (current.windowId !== win.windowId) {
          return current.windowId === 0
            ? { accepted: true, code: 'ok' }
            : { accepted: false, code: 'invalid_window', detail: 'window changed before close' };
        }
        return undefined;
      };
      const cancelled = assertIdentity();
      if (cancelled) return cancelled;
      const current = this.deps.store.window?.value!;
      const currentCarried = current.carried;
      const currentEmpty = currentCarried ? emptyPlayerSlot(current) : undefined;
      if (currentCarried && currentEmpty === undefined && onCursorFull === 'abort') {
        return { accepted: false, code: 'invalid_window', detail: 'cursor full and no empty player slot' };
      }
      if (currentCarried) {
        if (currentEmpty !== undefined) {
          const clicked = await this.deps.body.window.click(currentEmpty, 'left', undefined, { expectedWindowId: win.windowId, signal });
          if (!clicked.accepted) return clicked;
          const cleared = await this.waitForWindow((w) => w?.windowId === current.windowId && w.carried === null, 500, signal);
          if (!cleared) {
            if (signal.aborted) return { accepted: false, code: 'cancelled', detail: 'window close cancelled' };
            return { accepted: false, code: 'invalid_window', detail: 'cursor did not clear' };
          }
          const afterClear = assertIdentity();
          if (afterClear) return afterClear;
        } else if (onCursorFull === 'drop') {
          const dropped = await this.deps.body.window.click(-999, 'left', undefined, { expectedWindowId: win.windowId, signal });
          if (!dropped.accepted) return dropped;
          const cleared = await this.waitForWindow((w) => w?.windowId === current.windowId && w.carried === null, 500, signal);
          if (!cleared) {
            if (signal.aborted) return { accepted: false, code: 'cancelled', detail: 'window close cancelled' };
            return { accepted: false, code: 'invalid_window', detail: 'cursor did not drop' };
          }
          const afterDrop = assertIdentity();
          if (afterDrop) return afterDrop;
        }
      }
      const beforePacket = assertIdentity();
      if (beforePacket) return beforePacket;
      const receipt = await this.deps.body.window.close({ expectedWindowId: win.windowId, signal });
      if (!receipt.accepted || win.windowId === 0) return receipt;
      if (signal.aborted) return { accepted: false, code: 'cancelled', detail: 'window close cancelled' };
      // A close receipt is not proof that the server returned us to the player menu.
      // Keep the lease until the authoritative window actually reaches id 0; a new
      // container opening during this window must not be counted as a successful close.
      const confirmed = await this.waitForWindow((w) => w?.windowId === 0, 1500, signal);
      return confirmed
        ? receipt
        : { accepted: false, code: signal.aborted ? 'cancelled' : 'invalid_window', detail: signal.aborted ? 'window close cancelled' : 'window close not confirmed' };
    }, undefined, undefined, 'close');
  }

  // ---- session ----

  async sessionState(): Promise<ActionResult> {
    try {
      const state = await this.deps.body.session.state();
      return this.ok('body.session.state', state, true);
    } catch (e) {
      return this.fail('body.session.state', 'backend_error', String((e as Error)?.message ?? e));
    }
  }

  async chat(message: string): Promise<ActionResult> {
    return this.bodyAction('body.session.chat', 3, 'chat', true, null, async () => this.deps.body.session.chat(message));
  }

  async command(command: string): Promise<ActionResult> {
    return this.bodyAction('body.session.command', 3, 'command', true, null, async () => this.deps.body.session.command(command));
  }

  async respawn(): Promise<ActionResult> {
    return this.bodyAction('body.session.respawn', 3, 'respawn', false, null, async () => this.deps.body.session.respawn());
  }

  async join(opts: Parameters<BodyPort['session']['join']>[0] = {}): Promise<ActionResult> {
    return this.bodyAction('body.session.join', 3, 'join', false, null, async () => this.deps.body.session.join(opts));
  }

  async leave(): Promise<ActionResult> {
    return this.bodyAction('body.session.leave', 3, 'leave', false, null, async () => this.deps.body.session.leave());
  }

  // ---- watches ----

  addWatch(id: string, spec: WatchSpec, policy?: 'notify' | 'preempt', once?: boolean, trigger?: 'edge' | 'level'): ActionResult {
    if (!this.deps.store.isFresh()) return this.fail('watch.add', 'insufficient_evidence', 'observation stale');
    if (spec.kind === 'session') {
      if (policy !== undefined || once !== undefined || trigger !== undefined) {
        return this.fail('watch.add', 'precondition_failed', 'session rules do not accept policy/once/trigger');
      }
      if (this.deps.watchers.has(id)) return this.fail('watch.add', 'precondition_failed', `watch already exists: ${id}`);
      try {
        return this.ok('watch.add', this.deps.sessionRules.add(id, spec), true);
      } catch (e) {
        return this.fail('watch.add', 'precondition_failed', String((e as Error)?.message ?? e));
      }
    }
    if (this.deps.sessionRules.has(id)) return this.fail('watch.add', 'precondition_failed', `watch already exists: ${id}`);
    try {
      const record = this.deps.watchers.add(id, spec, policy ?? 'notify', once ?? true, trigger ?? 'edge');
      return this.ok('watch.add', record, true);
    } catch (e) {
      return this.fail('watch.add', 'precondition_failed', String((e as Error)?.message ?? e));
    }
  }

  /** Push a scoped guard set onto GuardEngine; returns handle to inspect trip and pop scope. */
  pushGuardScope(
    id: string,
    guards: GuardSpec[],
    vars?: ReadonlyMap<string, unknown>,
  ): { pop: () => void; trip: () => GuardTrip | undefined } {
    const pop = this.deps.guards.pushScope({ id, guards, ...(vars ? { vars } : {}) });
    return {
      pop,
      trip: () => this.deps.guards.tripForScope(id),
    };
  }

  removeWatch(id?: string): ActionResult {
    const removed = [...this.deps.watchers.remove(id), ...this.deps.sessionRules.remove(id)];
    return this.ok('watch.remove', { removed }, true);
  }

  listWatches(): ActionResult {
    const ordinary = this.deps.watchers.list();
    const sessions: SessionRuleDescription[] = this.deps.sessionRules.list();
    return this.ok('watch.list', [...ordinary, ...sessions], true);
  }

  async awaitWatch(opts: { ids?: string[]; until?: Expr; maxTicks: number; guards?: GuardSpec[] }, signal?: AbortSignal): Promise<ActionResult> {
    if (signal?.aborted) return this.fail('watch.await', 'cancelled', 'watch.await cancelled');
    if (!this.deps.store.isFresh()) return this.fail('watch.await', 'insufficient_evidence', 'observation stale');
    let until: Expr | undefined;
    let guards: GuardSpec[] | undefined;
    try {
      until = opts.until !== undefined ? normalizeExpr(opts.until, 'until') : undefined;
      guards = opts.guards?.length ? opts.guards.map((g, i) => normalizeGuardSpec(g, `guards[${i}]`)) : undefined;
    } catch (e) {
      return this.fail('watch.await', 'precondition_failed', String((e as Error)?.message ?? e));
    }
    const scopeId = `watch.await:${Date.now()}:${Math.random().toString(36).slice(2)}`;
    const pop = guards?.length
      ? this.deps.guards.pushScope({ id: scopeId, guards })
      : undefined;
    const waitAbort = new AbortController();
    const abortReason = (): 'cancelled' | 'guard_tripped' | 'insufficient_evidence' => {
      const reason = waitAbort.signal.reason && typeof waitAbort.signal.reason === 'object'
        ? (waitAbort.signal.reason as { reason?: unknown }).reason
        : undefined;
      return reason === 'guard_tripped' || reason === 'insufficient_evidence' ? reason : 'cancelled';
    };
    const onParentAbort = (): void => waitAbort.abort({ reason: 'cancelled' });
    if (signal?.aborted) onParentAbort();
    else signal?.addEventListener('abort', onParentAbort, { once: true });
    // No body lease is held here; the guard engine's trip event is the only wake-up path
    // for an unknown-tick trip, and the store stale event covers a silent stream.
    const unsubTrip = this.deps.guards.onGuardTrip((trip) => {
      waitAbort.abort({ reason: 'guard_tripped', detail: trip.detail });
    });
    const progress = this.progressContext.getStore();
    let lastTick = this.deps.store.serverTick;
    const unsubProgress = progress ? this.deps.store.eventBus.on('self_tick', ({ tick }) => {
      if (!waitAbort.signal.aborted && this.deps.store.isFresh() && tick > lastTick) {
        lastTick = tick;
        progress();
      }
    }) : undefined;
    try {
      const result = await this.deps.watchers.await(until, Math.max(1, opts.maxTicks), opts.ids, {
        signal: waitAbort.signal,
        interrupted: () => {
          if (waitAbort.signal.aborted) return abortReason();
          const check = this.deps.guards.safetyCheck();
          if (!check.safe) {
            return check.reason === 'insufficient_evidence' ? 'insufficient_evidence' : 'guard_tripped';
          }
          return undefined;
        },
      });
      if (result.reason === 'precondition_failed') return this.fail('watch.await', 'precondition_failed', result.detail ?? 'invalid watch.await expression');
      if (result.reason === 'guard_tripped') return this.fail('watch.await', 'guard_tripped', 'guard tripped while waiting');
      if (result.reason === 'cancelled') return this.fail('watch.await', 'cancelled', 'watch.await cancelled');
      if (result.reason === 'insufficient_evidence') return this.fail('watch.await', 'insufficient_evidence', 'observation stale while waiting');
      if (!result.matched) return this.fail('watch.await', 'budget_exceeded', `${result.ticks} ticks`);
      return this.ok('watch.await', result, true);
    } finally {
      unsubProgress?.();
      unsubTrip();
      signal?.removeEventListener('abort', onParentAbort);
      pop?.();
    }
  }

  // ---- result plumbing ----

  hud(): ActionResult['hud'] {
    return this.deps.projector.buildHud(this.deps.alerts.drain(), this.deps.reflex.intervention);
  }

  private read(tool: string, fact: MaybeFact<unknown>): ActionResult {
    const hud = this.hud();
    this.markReturn();
    if (isUnknown(fact)) {
      return { tool, effectStatus: 'unobservable', controlStatus: 'blocked', reason: 'insufficient_evidence', reasonDetail: fact.reason, hud };
    }
    return { tool, effectStatus: 'pass', controlStatus: 'completed', data: fact.value, hud };
  }

  private ok(tool: string, data: unknown, controlOnly: boolean, fact?: MaybeFact<unknown>): ActionResult {
    this.markReturn();
    return {
      tool,
      effectStatus: 'pass',
      controlStatus: 'completed',
      ...(controlOnly ? { controlOnly: true } : {}),
      data,
      hud: this.hud(),
      ...(fact && !isUnknown(fact) ? { evidence: [{ claim: 'fact_source', source: fact.source, value: fact.observedTick }] } : {}),
    };
  }

  private fail(tool: string, reason: FailureReason, detail: string, evidence?: ActionResult['evidence']): ActionResult {
    this.markReturn();
    return {
      tool,
      effectStatus: 'unobservable',
      controlStatus: 'blocked',
      reason,
      reasonDetail: detail,
      ...(evidence ? { evidence } : {}),
      hud: this.hud(),
    };
  }

  private aborted(tool: string, reason: FailureReason, detail: string): ActionResult {
    this.markReturn();
    return {
      tool,
      effectStatus: 'unobservable',
      controlStatus: reason === 'cancelled' ? 'cancelled' : 'interrupted',
      reason,
      reasonDetail: detail,
      hud: this.hud(),
    };
  }

  private markReturn(): void {
    // Nested observations and reflex steps do not deliver a HUD to the caller.
    if (!this.intentContext.getStore()) this.noteDelivery();
  }

  private staleCheck(tool: string): ActionResult | null {
    if (isIntentExempt(tool)) return null;
    const context = this.intentContext.getStore();
    if (context?.checked) return null;
    if (this.deps.reflex.current.active) {
      if (context) context.checked = true;
      return this.fail(tool, 'precondition_failed', 'body busy: reflex in progress');
    }
    if (context) context.checked = true;
    if (!this.deps.reflex.staleSince(this.lastReturnTicket)) return null;
    const hud = this.hud();
    this.markReturn();
    return {
      tool,
      effectStatus: 'unobservable',
      controlStatus: 'blocked',
      reason: 'stale_intent',
      reasonDetail: 'a safety intervention occurred after the last delivered HUD',
      hud,
    };
  }

  private preflight(tool: string): ActionResult | null {
    if (isLifecycleExempt(tool)) return null;
    const check = this.bodySafetyCheck();
    if (!check.ready) {
      return this.fail(tool, check.reason ?? 'insufficient_evidence', check.detail ?? 'observation not ready');
    }
    if (!check.safe) {
      return this.fail(tool, check.reason ?? 'guard_tripped', check.detail ?? 'safety baseline failed');
    }
    return null;
  }

  private bodySafetyCheck(): SafetyCheck {
    const check = this.deps.guards.safetyCheck();
    const self = this.deps.store.self?.value;
    return check.ready && self && self.hp <= 0
      ? { ready: true, safe: false, reason: 'precondition_failed', detail: 'player is dead; respawn before controlling the body' }
      : check;
  }

  private async bodyAction(
    tool: string,
    priority: 0 | 1 | 2 | 3,
    label: string,
    controlOnly: boolean,
    mode: WatchdogMode | null,
    fn: (signal: AbortSignal, step: LeaseStep) => Promise<Receipt>,
    target?: Vec3,
    until?: Expr,
    effectMode: EffectMode = 'generic',
    budget?: ActionBudget,
  ): Promise<ActionResult> {
    const stale = this.staleCheck(tool);
    if (stale) return stale;
    const blocked = this.preflight(tool);
    if (blocked) return blocked;
    const eff = this.effectiveBudget(budget);
    if ('error' in eff) {
      if (eff.error === 'budget_exceeded') {
        return {
          tool,
          effectStatus: 'unobservable',
          controlStatus: 'interrupted',
          reason: 'budget_exceeded',
          reasonDetail: eff.detail,
          hud: this.hud(),
        };
      }
      return this.fail(tool, eff.error ?? 'precondition_failed', eff.detail);
    }
    const callerSignal = this.intentContext.getStore()?.signal;
    if (callerSignal?.aborted) {
      return {
        tool,
        effectStatus: 'unobservable',
        controlStatus: 'cancelled',
        reason: 'cancelled',
        reasonDetail: 'caller disconnected',
        hud: this.hud(),
      };
    }
    const cp = this.deps.diff.checkpoint();
    let untilHit = false;
    let abortReason: unknown;
    try {
      const receipt = await this.deps.lease.runStep(priority, label, async (signal, step) => {
        // A P0 stop can race the barrier crossing. Do not enter the driver (select/click/
        // use_block do not consume the signal) and keep the original abort reason.
        if (step.signal.aborted) {
          abortReason = step.signal.reason;
          const detail = abortInfo(step.signal.reason)?.detail;
          return { accepted: false, code: 'cancelled' as const, ...(detail ? { detail } : {}) };
        }
        const check = this.bodySafetyCheck();
        if (!isLifecycleExempt(tool) && (!check.ready || !check.safe)) throw new SafetyBlocked(check);
        const onCallerAbort = (): void => { void step.cancel('cancelled', 'caller disconnected'); };
        if (callerSignal) {
          if (callerSignal.aborted) {
            onCallerAbort();
          } else {
            callerSignal.addEventListener('abort', onCallerAbort, { once: true });
          }
        }
        const detach = mode
          ? new ProgressWatchdog(this.deps.store, {
              stallTicks: eff.stallTicks,
              maxTicks: eff.maxTicks,
              mode,
              ...(target ? { target } : {}),
              expire: (reason, detail) => { void step.cancel(reason, detail); },
              onProgress: this.progressContext.getStore(),
            }).attach(step.controller)
          : null;
        const detachUntil = until ? this.untilMonitor(step.controller, until, () => { untilHit = true; }, () => { void step.cancel('cancelled', 'until satisfied'); }) : null;
        try {
          return await fn(signal, step);
        } finally {
          abortReason = step.signal.reason;
          callerSignal?.removeEventListener('abort', onCallerAbort);
          detach?.();
          detachUntil?.();
        }
      });
      const fastEvent = tool.startsWith('body.window.') ? 'window_changed' as const : undefined;
      await this.settle(
        tool === 'body.hand.use_block' || tool === 'body.hand.use_entity' ? 2 : 1,
        TERRAIN_OR_MOTION_TOOLS.has(tool),
        fastEvent,
      );
      const delta = this.deps.diff.diff(cp);
      const effect = this.effect(tool, receipt, delta, controlOnly, cp, effectMode, target, abortReason, untilHit);
      const hud = this.hud();
      const collision = this.deps.store.self?.value.collision;
      if (effect.reason === 'stalled' && collision) hud.stuckHint = collision;
      return { ...effect, data: receipt, hud };
    } catch (e) {
      if (e instanceof SafetyBlocked) {
        return this.fail(tool, e.check.reason ?? 'guard_tripped', e.check.detail ?? 'safety check failed');
      }
      if (e instanceof LeaseBusyError) {
        return this.fail(tool, 'precondition_failed', e.message);
      }
      if (e instanceof LeaseStepAbortedError) {
        return this.aborted(tool, e.reason, e.detail ?? 'step aborted before dispatch');
      }
      return this.fail(tool, 'backend_error', String((e as Error)?.message ?? e));
    } finally {
      this.markReturn();
    }
  }

  private effect(
    tool: string,
    receipt: Receipt,
    delta: WorldDiff,
    controlOnly: boolean,
    cp: StateCheckpoint,
    mode: EffectMode,
    target: Vec3 | undefined,
    abortReason: unknown,
    untilHit: boolean,
  ): Pick<ActionResult, 'tool' | 'effectStatus' | 'controlStatus' | 'controlOnly' | 'attribution' | 'reason' | 'reasonDetail' | 'evidence' | 'delta'> {
    const info = abortInfo(abortReason);
    const r = receiptCodeToReason(receipt.code ?? 'ok');
    if (!receipt.accepted && !info.reason) {
      const resolvedReason = r ?? 'precondition_failed';
      return {
        tool,
        effectStatus: 'fail',
        controlStatus: r === 'cancelled' ? 'cancelled' : 'blocked',
        ...(controlOnly ? { controlOnly: true } : {}),
        attribution: 'unknown',
        reason: resolvedReason,
        reasonDetail: receipt.detail ?? `driver rejected action (${receipt.code ?? resolvedReason})`,
        ...(receipt.blocker ? { evidence: [{ claim: 'driver_blocker', source: 'authoritative', value: receipt.blocker }] } : {}),
        delta,
      };
    }
    if (info.reason) {
      if (untilHit && info.reason === 'cancelled') {
        if (!cp.fresh || delta.incomplete) {
          return {
            tool,
            effectStatus: 'unobservable',
            controlStatus: 'completed',
            attribution: 'unknown',
            reason: 'insufficient_evidence',
            reasonDetail: delta.incomplete ?? 'stale checkpoint',
            evidence: [{ claim: 'delta_complete', source: 'authoritative', value: false }],
            delta,
          };
        }
        const changed = controlOnly
          || deltaHasChange(delta)
          || delta.self.hpDelta !== 0
          || delta.self.foodDelta !== 0
          || delta.self.airTicksDelta !== 0;
        return {
          tool,
          effectStatus: changed ? 'pass' : 'no_op',
          controlStatus: 'completed',
          ...(controlOnly ? { controlOnly: true } : {}),
          attribution: changed ? 'self_temporal' : 'unknown',
          reasonDetail: 'until satisfied',
          delta,
        };
      }
      const stopFailure = this.deps.lease.lastStopFailure;
      const baseDetail = info.detail ?? receipt.detail ?? (info.reason === 'cancelled' ? 'action cancelled' : `action interrupted (${info.reason})`);
      return {
        tool,
        effectStatus: 'unobservable',
        controlStatus: info.reason === 'cancelled' ? 'cancelled' : 'interrupted',
        ...(controlOnly ? { controlOnly: true } : {}),
        attribution: 'unknown',
        reason: info.reason,
        reasonDetail: `${baseDetail}${stopFailure ? `; stop failed: ${stopFailure.message}` : ''}`,
        ...(stopFailure ? { evidence: [{ claim: 'stop_barrier_confirmed', source: 'authoritative' as const, value: false }] } : {}),
        delta,
      };
    }
    if (receipt.code === 'cancelled') {
      return {
        tool,
        effectStatus: 'unobservable',
        controlStatus: untilHit ? 'completed' : 'cancelled',
        ...(controlOnly ? { controlOnly: true } : {}),
        attribution: 'unknown',
        ...(untilHit ? {} : { reason: 'cancelled' as const }),
        reasonDetail: receipt.detail ?? (untilHit ? 'until satisfied' : 'action cancelled by driver'),
        delta,
      };
    }
    if (!cp.fresh || delta.incomplete) {
      return {
        tool,
        effectStatus: 'unobservable',
        controlStatus: 'completed',
        ...(controlOnly ? { controlOnly: true } : {}),
        attribution: 'unknown',
        reason: 'insufficient_evidence',
        reasonDetail: delta.incomplete ?? 'stale checkpoint',
        evidence: [{ claim: 'delta_complete', source: 'authoritative', value: false }],
        delta,
      };
    }
    if (controlOnly) {
      return { tool, effectStatus: 'pass', controlStatus: 'completed', controlOnly: true, attribution: 'self_temporal', delta };
    }
    if (mode === 'mine') {
      if (!target) return { tool, effectStatus: 'unobservable', controlStatus: 'completed', attribution: 'unknown', reason: 'insufficient_evidence', reasonDetail: 'mine target missing', delta };
      const change = delta.blocks.changes.find((c) => sameCell(c.pos, target));
      let finalSpec = change?.after;
      if (!finalSpec) {
        const observed = this.deps.store.blockAt(target);
        if (isUnknown(observed)) {
          return { tool, effectStatus: 'unobservable', controlStatus: 'completed', attribution: 'unknown', reason: 'insufficient_evidence', reasonDetail: observed.reason, delta };
        }
        finalSpec = observed.value;
      }
      const removed = isAirSpec(finalSpec) || finalSpec.fluid !== undefined;
      if (!removed) {
        return {
          tool,
          effectStatus: 'fail',
          controlStatus: 'completed',
          attribution: 'unknown',
          reason: 'effect_not_observed',
          reasonDetail: 'target still present',
          evidence: [{ claim: 'mine_target_final', source: 'authoritative', value: finalSpec }],
          delta,
        };
      }
      const actor = change?.actor;
      if (!actor || !this.cfg.selfName) {
        return {
          tool,
          effectStatus: 'unobservable',
          controlStatus: 'completed',
          attribution: 'unattributed',
          reason: 'attribution_uncertain',
          reasonDetail: 'no actor evidence for the target change',
          evidence: [{ claim: 'mine_actor', source: 'authoritative', value: actor ?? null }],
          delta,
        };
      }
      if (actor !== this.cfg.selfName) {
        return {
          tool,
          effectStatus: 'fail',
          controlStatus: 'completed',
          attribution: 'foreign',
          reason: 'attribution_uncertain',
          reasonDetail: `target changed by ${actor}`,
          evidence: [{ claim: 'mine_actor', source: 'authoritative', value: actor }],
          delta,
        };
      }
      return { tool, effectStatus: 'pass', controlStatus: 'completed', attribution: 'self_confirmed', delta };
    }
    if (mode === 'window') {
      const w = delta.window;
      if (w && cp.window && w.windowId === cp.window.windowId && w.slotDiffs.length > 0) {
        return { tool, effectStatus: 'pass', controlStatus: 'completed', attribution: 'self_temporal', delta };
      }
      return { tool, effectStatus: 'no_op', controlStatus: 'completed', attribution: 'unknown', delta };
    }
    if (mode === 'close') {
      const after = this.deps.store.window?.value;
      if (!after || !cp.window) {
        return { tool, effectStatus: 'unobservable', controlStatus: 'completed', attribution: 'unknown', reason: 'insufficient_evidence', reasonDetail: 'window state lost after close', delta };
      }
      if (after.windowId !== cp.window.windowId) {
        if (after.windowId === 0) return { tool, effectStatus: 'pass', controlStatus: 'completed', attribution: 'self_temporal', delta };
        return { tool, effectStatus: 'fail', controlStatus: 'completed', attribution: 'unknown', reason: 'effect_not_observed', reasonDetail: 'window changed to a new container', delta };
      }
      if (cp.window.windowId === 0 && after.windowId === 0) {
        // Player inventory is already the terminal menu. Cursor cleanup may have
        // returned a held stack, which is a real change; an empty cursor is a no_op.
        const moved = delta.inventory.slotDiffs.length > 0
          || delta.drops.spawned.length > 0
          || (cp.window.carried !== null && after.carried === null);
        return moved
          ? { tool, effectStatus: 'pass', controlStatus: 'completed', attribution: 'self_temporal', delta }
          : { tool, effectStatus: 'no_op', controlStatus: 'completed', attribution: 'unknown', delta };
      }
      return { tool, effectStatus: 'fail', controlStatus: 'completed', attribution: 'unknown', reason: 'effect_not_observed', reasonDetail: 'window still open', delta };
    }
    const changed = delta.inventory.slotDiffs.length > 0
      || delta.drops.spawned.length > 0
      || delta.entities.damaged.length > 0
      || delta.entities.killed.length > 0
      || delta.self.movedFrom !== undefined
      || delta.self.heldChanged !== undefined;
    return changed
      ? { tool, effectStatus: 'pass', controlStatus: 'completed', attribution: 'self_temporal', delta }
      : { tool, effectStatus: 'no_op', controlStatus: 'completed', attribution: 'unknown', delta };
  }

  private waitForWindow(pred: (w: WindowState | undefined) => boolean, ms: number, signal?: AbortSignal): Promise<boolean> {
    return new Promise((resolve) => {
      let done = false;
      const finish = (value: boolean): void => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        unsub();
        signal?.removeEventListener('abort', onAbort);
        resolve(value);
      };
      const onAbort = (): void => finish(false);
      const check = (): void => {
        if (signal?.aborted) { finish(false); return; }
        if (pred(this.deps.store.window?.value)) finish(true);
      };
      const unsub = this.deps.store.eventBus.on('window_changed', check);
      const timer = setTimeout(() => finish(false), ms);
      signal?.addEventListener('abort', onAbort, { once: true });
      check();
    });
  }

  private untilMonitor(controller: AbortController, until: Expr, onHit: () => void, abort: () => void): () => void {
    return this.deps.store.eventBus.on('self_tick', () => {
      if (controller.signal.aborted) return;
      if (evalTri(until, { store: this.deps.store }) === true) {
        onHit();
        abort();
      }
    });
  }
  private async settle(ticks: number, waitShell: boolean, fastEvent?: 'window_changed' | 'inventory_changed'): Promise<void> {
    await new Promise<void>((resolve) => {
      let done = false;
      const unsubs: Array<() => void> = [];
      const finish = (): void => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        for (const u of unsubs) u();
        resolve();
      };
      const timer = setTimeout(finish, this.cfg.settleMs + (ticks - 1) * 50);
      unsubs.push(this.deps.store.eventBus.on('self_tick', () => {
        if (--ticks === 0) finish();
      }));
      if (fastEvent) {
        unsubs.push(this.deps.store.eventBus.on(fastEvent, () => finish()));
      }
    });
    if (waitShell) {
      await this.deps.store.activeShell?.whenIdle?.();
    }
  }
}

function emptyPlayerSlot(win: WindowState): number | undefined {
  for (const slot of win.slots) {
    if (slot.stack !== null) continue;
    if (slot.section === 'main' || slot.section === 'hotbar') return slot.menuSlot;
  }
  return undefined;
}

function isVec3Value(value: unknown): value is Vec3 {
  return Array.isArray(value) && value.length === 3 && value.every((n) => typeof n === 'number' && Number.isFinite(n));
}

function sameCell(a: Vec3, b: Vec3): boolean {
  return a[0] === b[0] && a[1] === b[1] && a[2] === b[2];
}

function abortInfo(reason: unknown): { reason?: FailureReason; detail?: string } {
  if (!reason || typeof reason !== 'object') return {};
  const r = reason as { reason?: unknown; detail?: unknown; until?: unknown };
  if (typeof r.reason !== 'string') return {};
  if (!(FAILURE_REASONS as readonly string[]).includes(r.reason)) return {};
  return { reason: r.reason as FailureReason, ...(typeof r.detail === 'string' ? { detail: r.detail } : {}) };
}

export function resolveTarget(store: WorldStore, target: Target): Vec3 | undefined {
  const self = store.self?.value;
  switch (target.kind) {
    case 'self':
      return self?.feetCell;
    case 'cell':
      return [Math.floor(target.pos[0]), Math.floor(target.pos[1]), Math.floor(target.pos[2])];
    case 'object': {
      if (!self) return undefined;
      return store.resolveObject(target.handle)?.anchor;
    }
    case 'relative': {
      if (!self) return undefined;
      const base = target.from && target.from !== 'self'
        ? store.resolveObject(target.from)?.anchor
        : self.pos;
      if (!base) return undefined;
      const step = target.steps ?? 1;
      const d = directionDelta(target.dir);
      return [Math.floor(base[0]) + d[0] * step, Math.floor(base[1]) + d[1] * step, Math.floor(base[2]) + d[2] * step];
    }
    case 'block': {
      if (!self) return undefined;
      const shell = store.activeShell;
      if (!shell?.ready) return undefined;
      const radius = target.radius ?? 16;
      const cells = shell.all();
      for (const cell of cells) {
        if (dist(cell.pos, self.pos) > radius) continue;
        if (matchesSelector(store, target.match, cell.spec.id)) return cell.pos;
      }
      return undefined;
    }
    case 'entity': {
      const selfPos = self?.pos;
      const found = target.id !== undefined
        ? store.entities.get(target.id)
        : store.entityList().find((e) =>
            (!target.type || e.type === normalizeId(target.type)) &&
            (!selfPos || dist(e.pos, selfPos) <= (target.radius ?? 16)));
      return found ? [Math.floor(found.pos[0]), Math.floor(found.pos[1]), Math.floor(found.pos[2])] : undefined;
    }
  }
}

function matchesSelector(store: WorldStore, selector: TagSelector, id: string): boolean {
  return matchBlockSelector(id, selector, store.tags?.value.blocks) === true;
}

function directionDelta(dir: string): Vec3 {
  switch (dir) {
    case 'north': return [0, 0, -1];
    case 'south': return [0, 0, 1];
    case 'east': return [1, 0, 0];
    case 'west': return [-1, 0, 0];
    case 'up': return [0, 1, 0];
    case 'down': return [0, -1, 0];
    case 'north-east': return [1, 0, -1];
    case 'north-west': return [-1, 0, -1];
    case 'south-east': return [1, 0, 1];
    case 'south-west': return [-1, 0, 1];
    default: return [0, 0, 0];
  }
}

export type { GuardTrip };
