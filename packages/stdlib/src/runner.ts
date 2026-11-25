import type {
  ActionResult,
  AmbientHud,
  CompoundActionResult,
  ReportMode,
  StepTraceEntry,
} from '@mc-agent/schema';
import { compactDelta } from '@mc-agent/schema';
import { PhaseFailure } from './types.js';
import type { L2Context, PhaseResult, RawExecutionResult, StdlibKernel } from './types.js';
import type { WorldStore } from '@mc-agent/world/v2';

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
  return {
    tool: raw.tool,
    effectStatus: raw.effectStatus,
    controlStatus: raw.controlStatus,
    reason: raw.reason,
    reasonDetail: raw.reasonDetail,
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

  constructor(
    private readonly kernel: StdlibKernel,
    private readonly store: WorldStore,
    private readonly signal: AbortSignal,
    hud: AmbientHud,
  ) {
    this.currentHud = hud;
  }

  context(): L2Context {
    return {
      kernel: this.kernel,
      store: this.store,
      signal: this.signal,
      phase: (name, fn) => this.phase(name, fn),
      hud: () => this.currentHud,
    };
  }

  setHud(hud: AmbientHud): void {
    this.currentHud = hud;
  }

  private async phase<T>(name: string, fn: () => Promise<PhaseResult<T>>): Promise<T> {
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
): Promise<CompoundActionResult<T>> {
  try {
    const raw = await fn(runner.context());
    runner.setHud(raw.hud);
    return formatReport({ ...raw, failedPhase: runner.failedPhase, trace: runner.trace }, report);
  } catch (e) {
    const failure = e as PhaseFailure;
    const phaseResult = failure?.result as PhaseResult | undefined;
    const hud = runner.context().hud();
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
