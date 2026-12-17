import type {
  Expr,
  ActionBudget,
  ActionResult,
  AmbientHud,
  BlockSpec,
  ControlFlags,
  ControlStatus,
  EffectStatus,
  Face,
  GuardSpec,
  Hand,
  HoldOpts,
  LookParams,
  RecipeQuery,
  TagSelector,
  Target,
  TrackAimOpts,
  Vec3,
  WalkProfile,
  WatchSpec,
} from '@mc-agent/schema';
import type { PlanRecipeOptions, StateDiffEngine, WorldStore } from '@mc-agent/world/v2';
import type { BodyLease, GuardTrip } from '@mc-agent/kernel';

export interface L2Defaults {
  walk?: WalkProfile;
  walkMaxNodes?: number;
  walkThinkTimeoutMs?: number;
  actionBudget?: ActionBudget;
  actionBudgetHardLimit?: ActionBudget;
  bridgeBlocks?: TagSelector;
  smeltWatch?: false | { policy: 'notify' | 'preempt' };
}

/** The subset of L1 that L2 may call; L2 never sees BodyPort or WorldPort. */
export interface StdlibKernel {
  hud?(): AmbientHud;
  look(params?: LookParams): Promise<ActionResult>;
  inventory(detail?: 'summary' | 'slots'): ActionResult;
  inspect(target: unknown): ActionResult;
  raycast(opts?: { maxDistance?: number }): Promise<ActionResult>;
  recipes(item: string, opts?: RecipeQuery & PlanRecipeOptions): Promise<ActionResult>;
  walk(target: Target, range?: number, opts?: { profile?: WalkProfile; maxNodes?: number; thinkTimeoutMs?: number; budget?: ActionBudget; until?: Expr }): Promise<ActionResult>;
  aim(target: { yaw: number; pitch: number } | Vec3 | { pos: Vec3 } | Target): Promise<ActionResult>;
  steer?(controls: ControlFlags, ticks?: number, mode?: 'motion' | 'mine' | 'generic', until?: Expr, budget?: ActionBudget): Promise<ActionResult>;
  track?(entityId: number, ticks?: number, until?: Expr, budget?: ActionBudget, aimOpts?: Omit<TrackAimOpts, 'signal'>): Promise<ActionResult>;
  mine(pos: Vec3, face?: Face, budget?: ActionBudget, allowWrongTool?: boolean): Promise<ActionResult>;
  useBlock(pos: Vec3, face?: Face, opts?: { hitUv?: [number, number]; hand?: Hand; sneak?: boolean }): Promise<ActionResult>;
  useEntity(entityId: number, opts?: { hand?: Hand; sneak?: boolean }): Promise<ActionResult>;
  attack?(entityId: number): Promise<ActionResult>;
  hold?(hand?: Hand, ticks?: number, until?: Expr, budget?: ActionBudget, holdOpts?: Omit<HoldOpts, 'signal'>): Promise<ActionResult>;
  select(slot: number): Promise<ActionResult>;
  click(menuSlot: number, mode: 'left' | 'right' | 'shift_left' | 'shift_right' | 'swap_hotbar' | 'drop_one' | 'drop_stack', hotbar?: number, expectedWindowId?: number): Promise<ActionResult>;
  /** Bounded L1 cursor return used only by cleanup scopes. */
  returnCursor?(menuSlot?: number, expectedWindowId?: number): Promise<ActionResult>;
  button(buttonId: number, expectedWindowId?: number): Promise<ActionResult>;
  rename(text: string, expectedWindowId?: number): Promise<ActionResult>;
  trade(index: number, expectedWindowId?: number): Promise<ActionResult>;
  close(onCursorFull?: 'abort' | 'drop', expectedWindowId?: number): Promise<ActionResult>;
  stop(): Promise<ActionResult>;
  addWatch(id: string, spec: WatchSpec, policy?: 'notify' | 'preempt', once?: boolean, trigger?: 'edge' | 'level'): ActionResult;
  pushGuardScope?(id: string, guards: GuardSpec[], vars?: ReadonlyMap<string, unknown>): { pop: () => void; trip: () => GuardTrip | undefined };
  awaitWatch(opts: { ids?: string[]; until?: unknown; maxTicks: number; guards?: GuardSpec[] }): Promise<ActionResult>;
  withBudgetScope?<T>(budget: ActionBudget | undefined, fn: () => Promise<T>): Promise<T>;
  readonly defaults?: L2Defaults;
}

export interface PhaseResult<T = unknown> {
  ok: boolean;
  value?: T;
  detail?: string;
  effectStatus?: EffectStatus;
  controlStatus?: ControlStatus;
  reason?: ActionResult['reason'];
  evidence?: ActionResult['evidence'];
}

export interface L2Context {
  kernel: StdlibKernel;
  store: WorldStore;
  signal: AbortSignal;
  /** The active body lease, when L2 is called through StdlibActions. */
  lease?: BodyLease;
  /** The configured self actor for event attribution, when known. */
  selfName?: string;
  /** Existing completion-boundary diff engine, when running through StdlibActions. */
  diff?: StateDiffEngine;
  /** Session defaults inherited from ResidentConfig / KernelRuntime. */
  defaults?: L2Defaults;
  /** Optional resolver converting GuardInput (inline GuardSpec or `{ ref, params }` GuardRef) to GuardSpec[]. */
  resolveGuards?: (inputs: readonly unknown[]) => GuardSpec[];
  /** Record a timed, named phase; a failed phase sets failedPhase and throws PhaseFailure. */
  phase<T>(name: string, fn: () => Promise<PhaseResult<T>>): Promise<T>;
  hud(): AmbientHud;
}

export class PhaseFailure<T = unknown> extends Error {
  constructor(readonly phase: string, readonly result: PhaseResult<T>) {
    super(result.detail ?? `phase ${phase} failed`);
    this.name = 'PhaseFailure';
  }
}

export interface RawExecutionResult<T = unknown> extends ActionResult<T> {
  failedPhase?: string;
  trace?: import('@mc-agent/schema').StepTraceEntry[];
}

export interface L2ActionOptions {
  report?: 'detail' | 'compact';
}
