import type {
  ActionResult,
  AmbientHud,
  CompoundActionResult,
  Expr,
  FlowBudget,
  FlowProgram,
  FailureReason,
  GuardSpec,
  GuardTemplate,
  ParamSchema,
  ReportMode,
  Stmt,
  StepTraceEntry,
} from '@mc-agent/schema';
import { bindExprVars, DEFAULT_FLOW_IDLE_TIMEOUT_MS, DELAYED_ACTION_ARGS, deltaHasChange, normalizeGuardSpec, OP_CATALOG, validateFlowParams } from '@mc-agent/schema';
import { ActionBudgetExceededError, evalExpr, evalTri, type BodyLease, type GuardEngine, type GuardTrip, type LeasePriority } from '@mc-agent/kernel';
import { StateDiffEngine, type StateCheckpoint, type WorldStore } from '@mc-agent/world/v2';
import { formatReport } from '@mc-agent/stdlib';
import type { RawExecutionResult } from '@mc-agent/stdlib';
import type { FlowActionInvoker, FlowActionResult } from './invoker.js';
import { StaticValidator, FlowValidationError } from './validator.js';

type EffectiveBudget = FlowBudget & { maxSteps: number };
export const DEFAULT_FLOW_BUDGET: Readonly<EffectiveBudget> = Object.freeze({ maxSteps: 1000 });

export const DEFAULT_FLOW_HARD_LIMIT: Required<FlowBudget> = Object.freeze({
  maxSteps: 10000,
  maxTicks: 24000,
  maxWallMs: 600000,
});

interface ExecOutcome {
  result?: FlowActionResult;
  failed?: boolean;
  halted?: boolean;
  reason?: string;
}

export interface FlowExecution {
  idleTimeoutMs: number;
  onProgress?: () => void;
  signal?: AbortSignal;
}

export interface FlowEvaluatorOptions {
  store: WorldStore;
  actions: FlowActionInvoker;
  guards?: GuardEngine;
  lease?: BodyLease;
  hud: AmbientHud;
  budget?: FlowBudget;
  /** Resident-wide upper bound; a caller or program cannot exceed it. */
  hardLimit?: Partial<FlowBudget>;
  /** Shared state-diff engine; defaults to one owned by this evaluator. */
  diff?: StateDiffEngine;
  /** Internal cleanup/onTrip authorization supplied by the assembly layer. */
  internalScope?: <T>(fn: () => Promise<T>) => Promise<T>;
  /** Resolve GuardInput (inline GuardSpec or `{ ref, params }`) into GuardSpec[]. */
  resolveGuards?: (inputs: readonly unknown[]) => GuardSpec[];
  /** Look up an active GuardTemplate by name during static validation. */
  resolveGuardTemplate?: (name: string) => GuardTemplate | undefined;
}

function expandDelayTiming(node: unknown, ctx: { store: WorldStore; vars: ReadonlyMap<string, unknown> }): unknown {
  if (Array.isArray(node)) return node.map((item) => expandDelayTiming(item, ctx));
  if (!node || typeof node !== 'object') return node;
  const record = node as Record<string, unknown>;
  if (record.kind === 'timer' && typeof record.afterTicks !== 'number') {
    return { ...record, afterTicks: evalExpr(record.afterTicks as Expr, ctx) };
  }
  if (record.kind === 'at_tick' && typeof record.serverTick !== 'number') {
    return { ...record, serverTick: evalExpr(record.serverTick as Expr, ctx) };
  }
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(record)) out[key] = expandDelayTiming(item, ctx);
  return out;
}

function bindLexical(value: unknown, ctx: { store: WorldStore; vars: ReadonlyMap<string, unknown> }, bound = new Set<string>()): unknown {
  return expandDelayTiming(bindExprVars(value, (name) => evalExpr({ var: name }, ctx), bound), ctx);
}

export class FlowEvaluator {
  private readonly flows = new Map<string, FlowProgram>();
  private readonly validator: StaticValidator;
  private readonly baseActions: Set<string>;
  private knownActions: Set<string>;
  private budget: EffectiveBudget = DEFAULT_FLOW_BUDGET;
  private readonly hardLimit: Required<FlowBudget>;
  private readonly diff: StateDiffEngine;
  private steps = 0;
  private startTick = 0;
  private startWall = 0;
  private readonly trace: StepTraceEntry[] = [];
  private hud: AmbientHud;
  private positive = false;
  private mergedHuds = new WeakSet<object>();
  private activeSignal: AbortSignal = new AbortController().signal;
  private activeLease?: BodyLease;
  private budgetOverride?: Partial<FlowBudget>;
  private guardsOverride?: unknown[];
  private noteProgress?: () => void;
  private readonly haltChecks: Array<() => boolean> = [];
  private runQueue: Promise<void> = Promise.resolve();

  constructor(private readonly opts: FlowEvaluatorOptions) {
    this.baseActions = new Set([...L1_ACTION_NAMES, ...opts.actions.names]);
    this.knownActions = new Set(this.baseActions);
    this.validator = new StaticValidator(this.knownActions, (name) => this.flows.get(name), opts.resolveGuardTemplate);
    this.hardLimit = { ...DEFAULT_FLOW_HARD_LIMIT, ...(opts.hardLimit ?? {}) };
    this.diff = opts.diff ?? new StateDiffEngine(opts.store);
    this.hud = opts.hud;
  }

  define(program: FlowProgram): void {
    const normalized = this.validator.validate(program);
    if (normalized.name) {
      this.knownActions.add(normalized.name);
      this.flows.set(normalized.name, normalized);
    }
  }

  /** Validate a candidate active set atomically, without mutating the current flows. */
  validateFlows(programs: FlowProgram[]): FlowProgram[] {
    const candidate = new Map<string, FlowProgram>();
    for (const program of programs) {
      if (program.name) candidate.set(program.name, program);
    }
    const validator = new StaticValidator(this.baseActions, (name) => candidate.get(name), this.opts.resolveGuardTemplate);
    return programs.map((program) => validator.validate(program));
  }

  /** Replace the active flow set atomically; a failed validation leaves it untouched. */
  replaceFlows(programs: FlowProgram[]): void {
    const normalized = this.validateFlows(programs);
    this.flows.clear();
    for (const program of normalized) {
      if (program.name) this.flows.set(program.name, program);
    }
    this.knownActions.clear();
    for (const action of this.baseActions) this.knownActions.add(action);
    for (const name of this.flows.keys()) this.knownActions.add(name);
  }

  list(): string[] {
    return [...this.flows.keys()];
  }

  get(name: string): FlowProgram | undefined {
    return this.flows.get(name);
  }

  remove(name: string): boolean {
    const removed = this.flows.delete(name);
    if (removed && !this.baseActions.has(name)) this.knownActions.delete(name);
    return removed;
  }

  async run(
    program: FlowProgram | string,
    params: Record<string, unknown> = {},
    report: ReportMode = 'detail',
    budget?: Partial<FlowBudget>,
    initialHud?: AmbientHud,
    priority: LeasePriority = 3,
    guards?: unknown[],
    execution?: FlowExecution,
  ): Promise<CompoundActionResult> {
    const prev = this.runQueue;
    let release!: () => void;
    this.runQueue = new Promise<void>((resolve) => { release = resolve; });
    await prev.catch(() => {});
    try {
      this.budgetOverride = budget;
      this.guardsOverride = guards;
      if (initialHud) this.hud = initialHud;
      return await this.runNow(program, params, report, priority, execution);
    } finally {
      this.budgetOverride = undefined;
      this.guardsOverride = undefined;
      release();
    }
  }

  private async runNow(program: FlowProgram | string, params: Record<string, unknown>, report: ReportMode, priority: LeasePriority, execution?: FlowExecution): Promise<CompoundActionResult> {
    const lease = this.opts.lease ?? this.opts.actions.lease;
    const name = typeof program === 'string' ? program : program.name ?? 'flow.run';
    if (execution?.signal?.aborted) {
      return formatReport({ tool: name, effectStatus: 'unobservable', controlStatus: 'cancelled', reason: 'cancelled', reasonDetail: 'flow cancelled before start', hud: this.hud }, report) as CompoundActionResult;
    }
    if (lease) {
      this.activeLease = lease;
      let stopping: Promise<void> | undefined;
      let stopFailure: unknown;
      try {
        const result = await lease.runScoped(priority, `flow:${name}`, async (signal) => {
          this.activeSignal = signal;
          this.trace.length = 0;
          try {
            return await this.withLimits(program, params, report, execution, (reason, detail) => {
              stopping ??= lease.preempt(priority, reason, detail).catch((err: unknown) => { stopFailure = err; });
            });
          } catch (err) {
            if (err instanceof ActionBudgetExceededError) {
              return this.finish(
                name,
                this.raw(name, 'unobservable', 'interrupted', undefined, 'budget_exceeded'),
                report,
                'budget_exceeded',
              );
            }
            throw err;
          }
        });
        await stopping;
        if (stopFailure && !result.reasonDetail?.includes('stop failed:')) {
          const detail = stopFailure instanceof Error ? stopFailure.message : String(stopFailure);
          result.reasonDetail = `${result.reasonDetail ? `${result.reasonDetail}; ` : ''}stop failed: ${detail}`;
        }
        return result;
      } finally {
        this.activeLease = undefined;
      }
    }
    const controller = new AbortController();
    this.activeSignal = controller.signal;
    return this.withLimits(program, params, report, execution, (reason, detail) => controller.abort({ reason, detail }));
  }

  private async withLimits(
    program: FlowProgram | string, params: Record<string, unknown>, report: ReportMode,
    execution: FlowExecution | undefined, stop: (reason: FailureReason, detail: string) => void,
  ): Promise<CompoundActionResult> {
    const budget = this.budget = this.budgetFor(program);
    const signal = this.activeSignal;
    const startTick = this.opts.store.serverTick;
    const expire = (detail: string) => { if (!signal.aborted) stop('budget_exceeded', detail); };
    const { maxWallMs, maxTicks } = budget;
    const timer = maxWallMs === undefined ? undefined : setTimeout(() => expire('flow wall budget'), maxWallMs);
    const unsubTicks = maxTicks === undefined ? undefined : this.opts.store.eventBus.on('self_tick', (frame) => {
      if (frame.tick - startTick >= maxTicks) expire('flow tick budget');
    });
    try {
      return await this.withProgress(execution, signal, stop, () => {
        const run = () => this.runInternal(program, params, report);
        if (maxTicks !== undefined) {
          if (this.opts.actions.withParentBudget) return this.opts.actions.withParentBudget({ maxTicks }, run);
          if (this.opts.actions.withBudgetScope) return this.opts.actions.withBudgetScope({ maxTicks }, run);
        }
        return run();
      });
    } finally {
      clearTimeout(timer);
      unsubTicks?.();
    }
  }

  private async withProgress(
    execution: FlowExecution | undefined,
    signal: AbortSignal,
    stop: (reason: FailureReason, detail: string) => void,
    run: () => Promise<CompoundActionResult>,
  ): Promise<CompoundActionResult> {
    const idleTimeoutMs = execution?.idleTimeoutMs ?? DEFAULT_FLOW_IDLE_TIMEOUT_MS;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const abort = () => { if (!signal.aborted) stop('cancelled', 'flow caller disconnected'); };
    const progress = () => {
      if (signal.aborted) return;
      clearTimeout(timer);
      timer = setTimeout(() => {
        if (!signal.aborted) stop('stalled', `flow made no progress for ${idleTimeoutMs} ms`);
      }, idleTimeoutMs);
      execution?.onProgress?.();
    };
    this.noteProgress = progress;
    execution?.signal?.addEventListener('abort', abort, { once: true });
    try {
      if (execution?.signal?.aborted) abort();
      progress();
      return await (this.opts.actions.withProgress ? this.opts.actions.withProgress(progress, run) : run());
    } finally {
      clearTimeout(timer);
      this.noteProgress = undefined;
      execution?.signal?.removeEventListener('abort', abort);
    }
  }

  private budgetFor(program: FlowProgram | string): EffectiveBudget {
    const prog = typeof program === 'string' ? this.flows.get(program) : program;
    const requested = { ...this.opts.budget, ...prog?.budget, ...this.budgetOverride };
    const clamp = (value: number, max: number): number => Math.max(1, Math.min(value, max));
    return {
      maxSteps: clamp(requested.maxSteps ?? DEFAULT_FLOW_BUDGET.maxSteps, this.hardLimit.maxSteps),
      ...(requested.maxTicks === undefined ? {} : { maxTicks: clamp(requested.maxTicks, this.hardLimit.maxTicks) }),
      ...(requested.maxWallMs === undefined ? {} : { maxWallMs: clamp(requested.maxWallMs, this.hardLimit.maxWallMs) }),
    };
  }

  private elapsedBudgetExceeded(): boolean {
    const { maxTicks, maxWallMs } = this.budget;
    return (maxTicks !== undefined && this.opts.store.serverTick - this.startTick >= maxTicks)
      || (maxWallMs !== undefined && Date.now() - this.startWall >= maxWallMs);
  }

  private async runInternal(program: FlowProgram | string, params: Record<string, unknown> = {}, report: ReportMode = 'detail'): Promise<CompoundActionResult> {
    let prog = typeof program === 'string' ? this.flows.get(program) : program;
    if (!prog) {
      return this.failResult(typeof program === 'string' ? program : 'flow.run', 'precondition_failed', 'unknown flow');
    }
    try {
      prog = this.validator.validate(prog);
    } catch (e) {
      if (e instanceof FlowValidationError) return this.failResult(prog.name ?? 'flow.run', 'precondition_failed', e.message);
      throw e;
    }
    const argError = validateFlowParams(prog.params, params);
    if (argError) return this.failResult(prog.name ?? 'flow.run', 'precondition_failed', argError);
    const vars = new Map<string, unknown>(Object.entries(defaults(prog.params, params)));
    if (prog.steps.length === 0) return this.failResult(prog.name ?? 'flow.run', 'precondition_failed', 'flow has no steps');
    this.steps = 0;
    this.startTick = this.opts.store.serverTick;
    this.startWall = Date.now();
    this.trace.length = 0;
    this.positive = false;
    this.mergedHuds = new WeakSet<object>();
    try {
      for (const [i, expr] of (prog.preconditions ?? []).entries()) {
        const tri = evalTri(expr, { store: this.opts.store, vars });
        if (tri !== true) {
          return this.failResult(prog.name ?? 'flow.run', tri === undefined ? 'insufficient_evidence' : 'precondition_failed', `precondition ${i} failed`);
        }
      }
      const checkpoint = this.checkpoint();
      let topGuards: GuardSpec[] | undefined;
      if (this.guardsOverride && this.guardsOverride.length > 0) {
        try {
          topGuards = this.resolveGuardList(this.guardsOverride);
        } catch (e) {
          return this.failResult(prog.name ?? 'flow.run', 'precondition_failed', String((e as Error)?.message ?? e));
        }
      }
      const outcome = topGuards && topGuards.length > 0
        ? await this.execGuardScope(`flow:${prog.name ?? 'flow.run'}:top`, topGuards, undefined, prog.steps, vars, prog.name ?? 'flow.run', true)
        : await this.execSteps(prog.steps, vars, prog.name ?? 'flow.run');
      if (outcome.result) this.mergeHud(outcome.result);
      if (outcome.halted && !this.activeSignal.aborted) {
        // A `mode:'halt'` guard is an expected wind-down (spec §6.1-3): the scope's own
        // receipt is the result, so postconditions of the interrupted programme must not
        // turn a clean halt into a failure.
        const haltResult = outcome.result
          ?? this.raw(prog.name ?? 'flow.run', this.positive ? 'pass' : 'no_op', 'completed');
        const delta = checkpoint ? this.finalDelta(checkpoint) : undefined;
        if (delta) haltResult.delta = delta;
        return this.finish(prog.name ?? 'flow.run', haltResult, report);
      }
      if (outcome.failed || this.activeSignal.aborted || (outcome.result && !actionSucceeded(outcome.result))) {
        const result = outcome.result;
        if (isInterruption(outcome, this.activeSignal)) {
          const reason = interruptionReason(outcome, this.activeSignal);
          const interrupted = result
            ? { ...result, controlStatus: 'interrupted' as const, reason } as FlowActionResult
            : this.raw(prog.name ?? 'flow.run', 'unobservable', 'interrupted', undefined, reason);
          const detail = (this.activeSignal.reason as { detail?: string } | undefined)?.detail;
          if (detail && !interrupted.reasonDetail) interrupted.reasonDetail = detail;
          if (checkpoint) interrupted.delta = this.finalDelta(checkpoint);
          return this.finish(prog.name ?? 'flow.run', interrupted, report, reason);
        }
        return this.finish(prog.name ?? 'flow.run', result, report, outcome.reason);
      }
      for (const [i, expr] of (prog.postconditions ?? []).entries()) {
        const tri = evalTri(expr, { store: this.opts.store, vars });
        if (tri === true) continue;
        return formatReport({
          tool: prog.name ?? 'flow.run',
          effectStatus: tri === undefined ? 'unobservable' : 'fail',
          controlStatus: 'completed',
          reason: tri === undefined ? 'insufficient_evidence' : 'effect_not_observed',
          reasonDetail: `postcondition ${i} ${tri === undefined ? 'unknown' : 'failed'}`,
          hud: this.hud,
          trace: this.trace.slice(),
        }, report) as CompoundActionResult;
      }
      const delta = checkpoint ? this.finalDelta(checkpoint) : undefined;
      // The aggregate delta is for the caller's inspection. It is not proof that this
      // Flow's own action caused the change; effect status still needs a positive,
      // non-control-only child receipt.
      const effect = this.positive ? 'pass' : 'no_op';
      const result = this.raw(prog.name ?? 'flow.run', effect, 'completed', outcome.result?.data);
      if (delta) result.delta = delta;
      return formatReport(result, report) as CompoundActionResult;
    } catch (e) {
      return this.failResult(prog.name ?? 'flow.run', 'backend_error', String((e as Error)?.message ?? e));
    }
  }

  private async execSteps(stmts: Stmt[], vars: Map<string, unknown>, tool: string): Promise<ExecOutcome> {
    let lastResult: FlowActionResult | undefined;
    for (const stmt of stmts) {
      if (this.haltChecks.some((fn) => fn())) {
        return { halted: true, ...(lastResult ? { result: lastResult } : {}) };
      }
      if (this.activeSignal.aborted) {
        return { failed: true, reason: interruptionReason(undefined, this.activeSignal) };
      }
      this.steps += 1;
      if (this.steps > this.budget.maxSteps) return { failed: true, reason: 'budget_exceeded' };
      if (this.elapsedBudgetExceeded()) return { failed: true, reason: 'budget_exceeded' };
      const out = await this.execStmt(stmt, vars, tool);
      this.noteProgress?.();
      const unsuccessful = out.failed || (out.result !== undefined && !actionSucceeded(out.result));
      if (out.result) {
        // Merge on receipt, including failed receipts: a catch/finally may replace the
        // result later, but alerts drained by this child must still reach the caller.
        this.mergeHud(out.result);
        if (!unsuccessful) {
          lastResult = out.result;
          if (!this.flows.has(out.result.tool) && isPositiveEvidence(out.result)) this.positive = true;
        }
      }
      if (out.halted) return out;
      if (unsuccessful) return out;
      if (this.haltChecks.some((fn) => fn())) {
        return { halted: true, ...(lastResult ? { result: lastResult } : {}) };
      }
    }
    return lastResult ? { result: lastResult } : {};
  }

  private async execStmt(stmt: Stmt, vars: Map<string, unknown>, tool: string): Promise<ExecOutcome> {
    switch (stmt.op) {
      case 'let':
        vars.set(stmt.name, evalExpr(stmt.value, { store: this.opts.store, vars }));
        return {};
      case 'seq':
        return this.execSteps(stmt.steps, vars, tool);
      case 'call': {
        const args: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(stmt.args ?? {})) {
      // Some action arguments are delayed expressions owned by a watcher/step loop.
      // Keep the expression shape and bind only lexical variables now; world queries
      // continue to be evaluated by the existing tick monitor.
      args[k] = DELAYED_ACTION_ARGS[stmt.action]?.has(k)
        ? bindLexical(v, { store: this.opts.store, vars })
        : evalExpr(v, { store: this.opts.store, vars });
    }
        const stepStart = this.opts.store.serverTick;
        let result: FlowActionResult;
        if (this.flows.has(stmt.action)) {
          const sub = this.flows.get(stmt.action)!;
          const argError = validateFlowParams(sub.params, args);
          if (argError) return { failed: true, reason: 'precondition_failed' };
          const subVars = new Map<string, unknown>(Object.entries(defaults(sub.params, args)));
          for (const [i, expr] of (sub.preconditions ?? []).entries()) {
            const tri = evalTri(expr, { store: this.opts.store, vars: subVars });
            if (tri === true) continue;
            return { failed: true, reason: tri === undefined ? 'insufficient_evidence' : 'precondition_failed' };
          }
          const subOut = await this.execSteps(sub.steps, subVars, sub.name ?? stmt.action);
          if (subOut.halted || subOut.failed || (subOut.result && !actionSucceeded(subOut.result))) return subOut;
          for (const [i, expr] of (sub.postconditions ?? []).entries()) {
            const tri = evalTri(expr, { store: this.opts.store, vars: subVars });
            if (tri === true) continue;
            const reason = tri === undefined ? 'insufficient_evidence' : 'effect_not_observed';
            return {
              failed: true,
              reason,
              result: this.raw(stmt.action, tri === undefined ? 'unobservable' : 'fail', 'completed', subOut.result?.data, reason),
            };
          }
          const subData = subOut.result?.data;
          result = subOut.result ?? this.raw(stmt.action, 'no_op', 'completed', subData);
        } else {
          result = await this.opts.actions.invoke(stmt.action, args, { report: stmt.report, signal: this.activeSignal });
        }
        this.trace.push({
          phase: stmt.action, action: stmt.action,
          status: result.effectStatus, control: result.controlStatus, ticks: Math.max(0, this.opts.store.serverTick - stepStart),
          ...(result.reasonDetail || result.reason ? { detail: result.reasonDetail ?? result.reason } : {}),
        });
        if (stmt.save) vars.set(stmt.save, result.data);
        if (this.elapsedBudgetExceeded()) {
          return { failed: true, reason: 'budget_exceeded' };
        }
        if (this.activeSignal.aborted) {
          return { result, failed: true, reason: interruptionReason(undefined, this.activeSignal) };
        }
        return { result, ...(actionSucceeded(result) ? {} : { failed: true, reason: result.reason }) };
      }
      case 'for_each': {
        const source = evalExpr(stmt.source, { store: this.opts.store, vars });
        if (!Array.isArray(source)) return { failed: true, reason: 'precondition_failed' };
        for (const [index, item] of source.entries()) {
          const inner = new Map(vars);
          inner.set(stmt.as, item);
          if (stmt.indexAs) inner.set(stmt.indexAs, index);
          let attempt = 0;
          for (;;) {
            const out = await this.execSteps(stmt.body, inner, tool);
            if (out.halted || isInterruption(out, this.activeSignal)) return out;
            if (!out.failed && (!out.result || actionSucceeded(out.result))) break;
            if (stmt.onItemFail === 'continue') break;
            if (stmt.onItemFail === 'retry') {
              if (attempt < Math.min(3, stmt.maxRetries ?? 0)) { attempt += 1; continue; }
              return out;
            }
            if (stmt.onItemFail === 'abort' || stmt.onItemFail === undefined) return out;
            break;
          }
          if (this.haltChecks.some((fn) => fn())) return { halted: true };
          if (stmt.onItemFail === 'continue') continue;
        }
        return {};
      }
      case 'loop': {
        const max = Number(evalExpr(stmt.maxIters, { store: this.opts.store, vars }));
        if (!Number.isFinite(max)) return { failed: true, reason: 'precondition_failed' };
        for (let i = 0; i < max; i += 1) {
          if (this.haltChecks.some((fn) => fn())) return { halted: true };
          if (stmt.until && evalTri(stmt.until, { store: this.opts.store, vars }) === true) return {};
          const out = await this.execSteps(stmt.body, vars, tool);
          if (out.halted || out.failed || (out.result && !actionSucceeded(out.result))) return out;
        }
        return {};
      }
      case 'branch': {
        const tri = evalTri(stmt.cond, { store: this.opts.store, vars });
        if (tri === true) return this.execSteps(stmt.then, vars, tool);
        if (tri === false) return stmt.else ? this.execSteps(stmt.else, vars, tool) : {};
        const unknown = stmt.onUnknown ?? 'abort';
        if (Array.isArray(unknown)) return this.execSteps(unknown, vars, tool);
        if (unknown === 'skip') return {};
        if (unknown === 'else') return stmt.else ? this.execSteps(stmt.else, vars, tool) : {};
        return { failed: true, reason: 'insufficient_evidence' };
      }
      case 'assert': {
        let tri: true | false | undefined;
        for (let i = 0; i <= Math.max(0, stmt.retries ?? 0); i += 1) {
          tri = evalTri(stmt.predicate, { store: this.opts.store, vars });
          if (tri === true) return {};
          if (i < (stmt.retries ?? 0)) await new Promise((r) => setTimeout(r, 50));
        }
        if (stmt.onFail === 'recover' && stmt.recover) {
          const recovered = await this.execSteps(stmt.recover, vars, tool);
          if (recovered.failed || (recovered.result && !actionSucceeded(recovered.result))) return recovered;
          // Recovery is a repair, not a discharge: the original predicate must hold now.
          tri = evalTri(stmt.predicate, { store: this.opts.store, vars });
          if (tri === true) return {};
        }
        const reason = tri === undefined ? 'insufficient_evidence' : 'effect_not_observed';
        const res = this.raw(tool, tri === undefined ? 'unobservable' : 'fail', 'completed', undefined, reason);
        if (stmt.message) res.reasonDetail = stmt.message;
        return {
          failed: true,
          reason,
          result: res,
        };
      }
      case 'guard': {
        const extra = stmt.extraInvariants ? evalExpr(stmt.extraInvariants, { store: this.opts.store, vars }) : [];
        if (stmt.extraInvariants && !Array.isArray(extra)) return { failed: true, reason: 'precondition_failed' };
        const evaluatedInvariants = stmt.invariants.map((g) => {
          if ('ref' in g && g.params) {
            const boundParams = Object.fromEntries(
              Object.entries(g.params).map(([k, v]) => [k, evalExpr(v as Expr, { store: this.opts.store, vars })]),
            );
            return { ...g, params: boundParams };
          }
          return g;
        });
        let guards: GuardSpec[];
        try {
          guards = this.resolveGuardList([...evaluatedInvariants, ...(Array.isArray(extra) ? extra : [])]);
        } catch {
          return { failed: true, reason: 'precondition_failed' };
        }
        const id = `flow:${tool}:${this.steps}`;
        return this.execGuardScope(id, guards, stmt.onTrip, stmt.body, vars, tool);
      }
      case 'try': {
        let out: ExecOutcome = {};
        try {
          out = await this.execSteps(stmt.body, vars, tool);
          if (!isInterruption(out, this.activeSignal) && (out.failed || (out.result && !actionSucceeded(out.result))) && stmt.catch) {
            out = await this.execSteps(stmt.catch, vars, tool);
          }
        } catch (e) {
          out = { failed: true, reason: 'backend_error' };
        } finally {
          if (stmt.finally) {
            const originalFailed = out.failed === true || (out.result !== undefined && !actionSucceeded(out.result));
            const fin = await this.cleanup(stmt.finally, vars, tool);
            if (!originalFailed && (fin.failed || (fin.result && !actionSucceeded(fin.result)))) out = fin;
          }
        }
        return out;
      }
    }
  }

  /** Execute a Flow body under a guard scope, distinguishing emergency `trip` from clean `halt`. */
  private async execGuardScope(
    id: string,
    guards: GuardSpec[],
    onTrip: Stmt[] | undefined,
    body: Stmt[],
    vars: Map<string, unknown>,
    tool: string,
    topLevel = false,
  ): Promise<ExecOutcome> {
    let localTrip: GuardTrip | undefined;
    const unsubTrip = this.opts.guards?.onGuardTrip((trip) => {
      if (trip.scopeId === id) localTrip = trip;
    });
    const haltCheck = (): boolean => (localTrip ?? this.opts.guards?.tripForScope(id))?.mode === 'halt' && !this.activeSignal.aborted;
    this.haltChecks.push(haltCheck);
    const pop = this.opts.guards?.pushScope({ id, guards, vars });
    let popped = false;
    const closeScope = (): void => {
      if (popped) return;
      popped = true;
      pop?.();
    };
    try {
      const out = await this.execSteps(body, vars, tool);
      const trip = localTrip ?? this.opts.guards?.tripForScope(id);
      if (!this.activeSignal.aborted && trip?.mode === 'halt') {
        closeScope();
        const prevData = out.result?.data && typeof out.result.data === 'object'
          ? out.result.data as Record<string, unknown>
          : {};
        return {
          // Only the programme-level guard scope ends the programme; a step-level `guard`
          // halts its own body and lets the enclosing sequence continue (spec §6.1-3).
          ...(topLevel ? { halted: true } : {}),
          result: this.raw(tool, this.positive ? 'pass' : 'no_op', 'completed', {
            ...prevData,
            haltedBy: { guardId: trip.guardId, detail: trip.detail },
          }),
        };
      }
      const unsafe = this.opts.guards?.safetyCheck();
      const detail = out.result?.reasonDetail;
      const localGuardTrip = out.result?.reason === 'guard_tripped' &&
        (!detail || detail.startsWith(`${id}/`) || detail.startsWith(`${id}:`));
      const localSafetyTrip = out.failed && unsafe !== undefined && !unsafe.safe &&
        (unsafe.detail?.startsWith(`${id}/`) === true);
      if (trip || localGuardTrip || localSafetyTrip) {
        // The triggering scope must not block its own onTrip rescue; other scopes and
        // the kernel safety baseline remain active.
        closeScope();
        if (onTrip) await this.cleanup(onTrip, vars, tool);
        const tripDetail = trip ? `${trip.guardId}: ${trip.detail}` : (unsafe?.detail ?? detail ?? 'guard invariant tripped');
        const result = out.result
          ? { ...out.result, controlStatus: 'interrupted' as const, reason: 'guard_tripped' as const, reasonDetail: out.result.reasonDetail || tripDetail }
          : this.raw(tool, 'unobservable', 'interrupted', undefined, 'guard_tripped', tripDetail);
        return { ...out, failed: true, reason: 'guard_tripped', result };
      }
      return out;
    } finally {
      const idx = this.haltChecks.lastIndexOf(haltCheck);
      if (idx >= 0) this.haltChecks.splice(idx, 1);
      unsubTrip?.();
      closeScope();
    }
  }

  private resolveGuardList(inputs: readonly unknown[]): GuardSpec[] {
    return this.opts.resolveGuards
      ? this.opts.resolveGuards(inputs)
      : inputs.map((g) => normalizeGuardSpec(g));
  }

  /** Execute recovery/finally with a fresh, short budget and a non-aborted cleanup signal. */
  private async cleanup(steps: Stmt[], vars: Map<string, unknown>, tool: string): Promise<ExecOutcome> {
    const savedSignal = this.activeSignal;
    const savedWall = this.startWall;
    const savedTick = this.startTick;
    const savedSteps = this.steps;
    const savedBudget = this.budget;
    this.startWall = Date.now();
    this.startTick = this.opts.store.serverTick;
    this.steps = 0;
    this.budget = { maxSteps: 50, maxTicks: 200, maxWallMs: 2000 };
    const run = async (signal: AbortSignal): Promise<ExecOutcome> => {
      this.activeSignal = signal;
      const execute = (): Promise<ExecOutcome> => this.execSteps(steps, vars, tool);
      return this.opts.internalScope ? this.opts.internalScope(execute) : execute();
    };
    try {
      return this.activeLease
        ? await this.activeLease.runCleanup(3, `flow.cleanup:${tool}`, run)
        : await run(new AbortController().signal);
    } catch {
      // A preemption without a physical stop acknowledgement must keep its original
      // interrupted result and must not run recovery side effects.
      return { failed: true, reason: 'backend_error' };
    } finally {
      this.activeSignal = savedSignal;
      this.startWall = savedWall;
      this.startTick = savedTick;
      this.steps = savedSteps;
      this.budget = savedBudget;
    }
  }

  private checkpoint(): StateCheckpoint | undefined {
    try {
      return this.diff.checkpoint();
    } catch {
      // Test doubles may not expose the full WorldStore surface.
      return undefined;
    }
  }

  private finalDelta(checkpoint: StateCheckpoint): ReturnType<StateDiffEngine['diff']> | undefined {
    try {
      return this.diff.diff(checkpoint);
    } catch {
      return undefined;
    }
  }

  private finish(tool: string, result: FlowActionResult | undefined, report: ReportMode, reason = 'effect_not_observed'): CompoundActionResult {
    if (result) {
      this.mergeHud(result);
      const raw: RawExecutionResult = {
        ...result,
        tool,
        hud: this.hud,
        failedPhase: this.trace.at(-1)?.phase,
        trace: this.trace.slice(),
      };
      return formatReport(raw, report) as CompoundActionResult;
    }
    return this.failResult(tool, reason as never, reason);
  }

  private raw(tool: string, effect: 'pass' | 'no_op' | 'fail' | 'unobservable' | 'ambiguous', control: 'completed' | 'blocked' | 'interrupted', data?: unknown, reason?: ActionResult['reason'], reasonDetail?: string): RawExecutionResult {
    return {
      tool, effectStatus: effect, controlStatus: control, data,
      ...(reason ? { reason } : {}),
      ...(reasonDetail ? { reasonDetail } : {}),
      hud: this.hud, trace: this.trace.slice(), failedPhase: effect === 'pass' ? undefined : this.trace.at(-1)?.phase,
    };
  }

  private failResult(tool: string, reason: ActionResult['reason'] & string, detail: string): CompoundActionResult {
    return formatReport({
      tool, effectStatus: 'unobservable', controlStatus: 'blocked', reason, reasonDetail: detail,
      hud: this.hud, trace: this.trace.slice(), failedPhase: this.trace.at(-1)?.phase,
    }) as CompoundActionResult;
  }

  private mergeHud(result: FlowActionResult): void {
    if (!result.hud) return;
    if (this.mergedHuds.has(result as object)) return;
    this.mergedHuds.add(result as object);
    const merged = new Map<string, (typeof result.hud.alerts)[number]>();
    for (const alert of [...this.hud.alerts, ...result.hud.alerts]) {
      const key = `${alert.watchId}|${alert.tick}|${alert.policy}|${alert.reason}`;
      // A later receipt wins for the same notification while keeping its original slot.
      merged.set(key, alert);
    }
    this.hud = { ...result.hud, alerts: [...merged.values()] };
  }
}

const INTERRUPT_REASONS = new Set([
  'guard_tripped', 'reflex_triggered', 'watch_preempted', 'budget_exceeded',
  'cancelled', 'stalled', 'stale_intent', 'backend_error',
]);

function interruptionReason(out: ExecOutcome | undefined, signal: AbortSignal): FailureReason {
  const fromSignal = signal.reason && typeof signal.reason === 'object'
    ? (signal.reason as { reason?: unknown }).reason
    : undefined;
  if (typeof fromSignal === 'string') return fromSignal as FailureReason;
  if (out?.reason && INTERRUPT_REASONS.has(out.reason)) return out.reason as FailureReason;
  if (out?.result?.reason && INTERRUPT_REASONS.has(out.result.reason)) return out.result.reason;
  if (signal.aborted) return 'cancelled';
  return (out?.reason as FailureReason | undefined) ?? 'insufficient_evidence';
}

function isInterruption(out: ExecOutcome | undefined, signal: AbortSignal): boolean {
  if (signal.aborted) return true;
  const reason = out?.reason ?? out?.result?.reason;
  return reason !== undefined && INTERRUPT_REASONS.has(reason);
}

function isPositiveEvidence(result: FlowActionResult): boolean {
  if (result.effectStatus !== 'pass' || result.controlStatus !== 'completed' || result.controlOnly) return false;
  // L2 attaches this flag from the pre-compaction delta; compact output intentionally
  // drops per-cell detail, so delta inspection alone cannot recover the effect.
  if (result.evidence?.some((e) => e.claim === 'state_changed' && e.value === true)) return true;
  return result.delta !== undefined && deltaHasChange(result.delta);
}

function actionSucceeded(result: FlowActionResult): boolean {
  return result.controlStatus === 'completed'
    && (result.effectStatus === 'pass' || result.effectStatus === 'no_op');
}

function defaults(params: Record<string, ParamSchema> | undefined, args: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...args };
  for (const [name, schema] of Object.entries(params ?? {})) {
    if (out[name] === undefined && schema.default !== undefined) out[name] = schema.default;
  }
  return out;
}

const L1_ACTION_NAMES = OP_CATALOG
  .filter((c) => c.name.startsWith('obs.') || c.name.startsWith('body.') || c.name.startsWith('watch.'))
  .map((c) => c.name);
