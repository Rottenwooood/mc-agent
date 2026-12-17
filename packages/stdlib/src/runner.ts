import type {
  ActionResult,
  AmbientHud,
  WatchAlert,
  CompoundActionResult,
  ReportMode,
  StepTraceEntry,
} from '@mc-agent/schema';
import { compactDelta } from '@mc-agent/schema';
import { PhaseFailure } from './types.js';
import type { L2Context, PhaseResult, RawExecutionResult, StdlibKernel } from './types.js';
import type { StateDiffEngine, WorldStore } from '@mc-agent/world/v2';

export function formatReport<T>(raw: RawExecutionResult<T>, requestedMode: ReportMode = 'detail'): CompoundActionResult<T> {
  const isCleanSuccess =
    (raw.effectStatus === 'pass' || raw.effectStatus === 'no_op') && raw.controlStatus === 'completed';
  if (requestedMode === 'compact' && isCleanSuccess) {
    return {
      tool: raw.tool,
      effectStatus: raw.effectStatus,
      controlStatus: raw.controlStatus,
      reportMode: 'compact',
      evidence: raw.evidence,
      attribution: raw.attribution,
      data: raw.data,
      delta: raw.delta ? compactDelta(raw.delta) : undefined,
      hud: raw.hud,
    };
  }
  const resolvedReason = !isCleanSuccess
    ? (raw.reason ?? (raw.controlStatus === 'cancelled' || raw.controlStatus === 'interrupted' ? 'cancelled' : 'effect_not_observed'))
    : raw.reason;
  const resolvedDetail = !isCleanSuccess
    ? (raw.reasonDetail && raw.reasonDetail.trim().length > 0
      ? raw.reasonDetail
      : `${raw.tool} ${raw.controlStatus} (${resolvedReason ?? raw.effectStatus})`)
    : raw.reasonDetail;
  return {
    tool: raw.tool,
    effectStatus: raw.effectStatus,
    controlStatus: raw.controlStatus,
    ...(resolvedReason !== undefined ? { reason: resolvedReason } : {}),
    ...(resolvedDetail !== undefined ? { reasonDetail: resolvedDetail } : {}),
    evidence: raw.evidence,
    attribution: raw.attribution,
    failedPhase: raw.failedPhase,
    reportMode: 'detail',
    ...(requestedMode === 'compact' ? { escalatedFrom: 'compact' as const } : {}),
    data: raw.data,
    trace: raw.trace,
    delta: raw.delta,
    hud: raw.hud,
  };
}

export class GlassBoxRunner {
  readonly trace: StepTraceEntry[] = [];
  failedPhase?: string;
  private currentHud: AmbientHud;
  private readonly alerts: WatchAlert[] = [];

  constructor(
    private readonly kernel: StdlibKernel,
    private readonly store: WorldStore,
    private readonly signal: AbortSignal,
    hud: AmbientHud,
    private readonly selfName?: string,
    private readonly diff?: StateDiffEngine,
  ) {
    this.currentHud = hud;
  }

  context(): L2Context {
    return {
      kernel: this.kernel,
      store: this.store,
      signal: this.signal,
      ...(this.selfName !== undefined ? { selfName: this.selfName } : {}),
      ...(this.diff !== undefined ? { diff: this.diff } : {}),
      phase: (name, fn) => this.phase(name, fn),
      hud: () => this.mergedHud(),
    };
  }

  setHud(hud: AmbientHud): void {
    this.currentHud = hud;
  }

  absorb(result: ActionResult | undefined): void {
    if (result?.hud?.alerts?.length) this.alerts.push(...result.hud.alerts);
  }

  mergedHud(): AmbientHud {
    if (this.alerts.length === 0) return this.currentHud;
    return { ...this.currentHud, alerts: [...this.currentHud.alerts, ...this.alerts.splice(0)] };
  }

  async phase<T>(name: string, fn: () => Promise<PhaseResult<T>>): Promise<T> {
    const start = Date.now();
    const result = await fn();
    this.trace.push({
      phase: name,
      status: result.effectStatus ?? (result.ok ? 'pass' : 'fail'),
      ...(result.controlStatus ? { control: result.controlStatus } : {}),
      ticks: Math.max(0, Math.round((Date.now() - start) / 50)),
      ...(result.detail ? { detail: result.detail } : {}),
    });
    if (!result.ok) {
      this.failedPhase = name;
      throw new PhaseFailure(name, result);
    }
    return result.value as T;
  }
}

export async function executeL2<T>(
  tool: string,
  report: ReportMode = 'detail',
  runner: GlassBoxRunner,
  fn: (ctx: L2Context) => Promise<RawExecutionResult<T>>,
  decorate?: (raw: RawExecutionResult<T>) => RawExecutionResult<T>,
): Promise<CompoundActionResult<T>> {
  try {
    const raw = await runner.phase(tool, async () => {
      const r = await fn(runner.context());
      return {
        ok: r.controlStatus === 'completed' && (r.effectStatus === 'pass' || r.effectStatus === 'no_op'),
        value: r,
        effectStatus: r.effectStatus,
        controlStatus: r.controlStatus,
        ...(r.reason ? { reason: r.reason } : {}),
        ...(r.reasonDetail ? { detail: r.reasonDetail } : {}),
        ...(r.evidence ? { evidence: r.evidence } : {}),
      };
    });
    runner.setHud(raw.hud);
    const hud = runner.mergedHud();
    const decorated = decorate ? decorate(raw) : raw;
    return formatReport({ ...decorated, hud, failedPhase: decorated.failedPhase ?? runner.failedPhase, trace: decorated.trace ?? runner.trace }, report);
  } catch (e) {
    const failure = e as PhaseFailure;
    const phaseResult = failure?.result as PhaseResult<RawExecutionResult> | undefined;
    const raw = phaseResult?.value;
    const hud = runner.mergedHud();
    if (raw) {
      const decorated = decorate ? decorate(raw as RawExecutionResult<T>) : raw as RawExecutionResult<T>;
      return formatReport({ ...decorated, hud, failedPhase: decorated.failedPhase ?? failure.phase, trace: runner.trace }, report) as CompoundActionResult<T>;
    }
    return formatReport({
      tool,
      effectStatus: phaseResult?.effectStatus ?? 'fail',
      controlStatus: phaseResult?.controlStatus ?? 'blocked',
      ...(phaseResult?.reason ? { reason: phaseResult.reason } : { reason: 'effect_not_observed' as const }),
      reasonDetail: phaseResult?.detail ?? String((e as Error)?.message ?? e),
      ...(phaseResult?.evidence ? { evidence: phaseResult.evidence } : {}),
      data: { failedPhase: failure?.phase ?? runner.failedPhase },
      hud,
      failedPhase: failure?.phase ?? runner.failedPhase,
      trace: runner.trace,
    }, report) as CompoundActionResult<T>;
  }
}
