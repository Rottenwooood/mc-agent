// The one v2 ResidentRuntime (spec §9.3). It owns every cursor, store, guard scope,
// watcher, flow and tool registration; no module-level mutable state is used.

import type {
  ActionBudget,
  AmbientHud,
  BodyPort,
  FlowBudget,
  FlowProgram,
  GuardTemplate,
  MotionStreamRequest,
  ProjectionConfig,
  ReflexExecutor,
  SurvivalRuleConfig,
  TagSelector,
  WalkProfile,
  WorldPort,
} from '@mc-agent/schema';
import { buildMcpInputSchema, DEFAULT_FLOW_IDLE_TIMEOUT_MS, isUnknown, MCP_TOOLS, validateMcpCall } from '@mc-agent/schema';
import { EventBus, ObservationProjector, WorldStore } from '@mc-agent/world/v2';
import { DEFAULT_SURVIVAL_RULES, KernelRuntime, LeaseBusyError, LeaseStepAbortedError } from '@mc-agent/kernel';
import { KernelActionInvoker, FlowEvaluator, StaticValidator, STDLIB_FLOWS, STDLIB_GUARDS, type FlowExecution } from '@mc-agent/flow';
import { ActionLibrary, FLOW_IR_SPEC, SkillLibrary, WorkingMemory, type SkillInput } from '@mc-agent/knowledge';
import { ToolRegistry } from '@mc-agent/interfaces-mcp';
import { ObserverWorldPort } from '@mc-agent/adapters-observer';
import { ClientModBodyAdapter } from '@mc-agent/adapters-client-mod';
import { MineflayerBodyAdapter } from '@mc-agent/adapters-mineflayer';
import { asFrame, projectedRay, type FrameView } from './vision.js';

export interface ResidentConfig {
  username: string;
  actionsPath: string;
  skillsPath: string;
  /** Mineflayer owns its join; client-mod must never auto-join. */
  autoJoin?: boolean;
  shellRadius?: number;
  shellHalfHeight?: number;
  freshnessMs?: number;
  flowHardLimit?: Partial<FlowBudget>;
  survivalRules?: readonly SurvivalRuleConfig[];
  projection?: ProjectionConfig;
  reflexHardLimit?: Partial<FlowBudget>;
  walk?: WalkProfile;
  walkMaxNodes?: number;
  walkThinkTimeoutMs?: number;
  actionBudget?: ActionBudget;
  actionBudgetHardLimit?: ActionBudget;
  bridgeBlocks?: TagSelector;
  smeltWatch?: false | { policy: 'notify' | 'preempt' };
}

export class ResidentRuntime {
  readonly eventBus: EventBus;
  readonly worldStore: WorldStore;
  readonly projector: ObservationProjector;
  readonly kernel: KernelRuntime;
  readonly invoker: KernelActionInvoker;
  readonly flow: FlowEvaluator;
  readonly registry = new ToolRegistry();
  readonly config: ResidentConfig;
  readonly library: ActionLibrary;
  readonly skills: SkillLibrary;
  private readonly working: WorkingMemory;
  private visualReplayAfter = -1;
  private started = false;
  private stopped = false;
  private toolSignature = '';
  private readonly runningFlows = new Set<string>();

  constructor(
    readonly worldPort: WorldPort,
    readonly bodyPort: BodyPort,
    config: ResidentConfig,
  ) {
    this.config = config;
    this.eventBus = new EventBus(worldPort, { retryMs: 250, onError: (e) => console.error('[resident] stream error:', String((e as Error)?.message ?? e)) });
    this.worldStore = new WorldStore(worldPort, this.eventBus, {
      ...(config.shellRadius !== undefined ? { shellRadius: config.shellRadius } : {}),
      ...(config.shellHalfHeight !== undefined ? { shellHalfHeight: config.shellHalfHeight } : {}),
      ...(config.freshnessMs !== undefined ? { freshnessMs: config.freshnessMs } : {}),
      onError: (e) => console.error('[resident] world error:', String((e as Error)?.message ?? e)),
    });
    this.projector = new ObservationProjector(this.worldStore, config.projection);
    const guardCapture = () => {
      this.visualReplayAfter = this.worldStore.serverTick + 20;
      if (bodyPort instanceof ClientModBodyAdapter) void bodyPort.markFrame(3).catch(() => {});
    };
    this.kernel = new KernelRuntime({
      store: this.worldStore,
      body: bodyPort,
      selfName: config.username,
      projector: this.projector,
      onGuardTrip: guardCapture,
      onReflexTrigger: guardCapture,
      ...(config.reflexHardLimit ? { reflexHardLimit: config.reflexHardLimit } : {}),
      l1: {
        ...(config.walk ? { walk: config.walk } : {}),
        ...(config.walkMaxNodes !== undefined ? { walkMaxNodes: config.walkMaxNodes } : {}),
        ...(config.walkThinkTimeoutMs !== undefined ? { walkThinkTimeoutMs: config.walkThinkTimeoutMs } : {}),
        ...(config.actionBudget ? { actionBudget: config.actionBudget } : {}),
        ...(config.actionBudgetHardLimit ? { actionBudgetHardLimit: config.actionBudgetHardLimit } : {}),
        ...(config.bridgeBlocks ? { bridgeBlocks: config.bridgeBlocks } : {}),
        ...(config.smeltWatch !== undefined ? { smeltWatch: config.smeltWatch } : {}),
      },
    });
    this.library = ActionLibrary.load(config.actionsPath);
    for (const program of Object.values(STDLIB_FLOWS)) this.library.installBuiltin(program);
    for (const guard of Object.values(STDLIB_GUARDS)) this.library.installBuiltinGuard(guard);
    const resolveGuards = (inputs: readonly unknown[]) => this.library.resolveGuards(inputs as never);
    const resolveGuardTemplate = (name: string) => this.library.activeGuard(name)?.template;
    this.invoker = new KernelActionInvoker(this.kernel.l1, this.worldStore, resolveGuards);
    this.flow = new FlowEvaluator({
      store: this.worldStore,
      actions: this.invoker,
      guards: this.kernel.guards,
      lease: this.kernel.lease,
      hud: this.projector.buildHud(),
      internalScope: (fn) => this.kernel.l1.runInternal(fn),
      resolveGuards,
      resolveGuardTemplate,
      ...(config.flowHardLimit ? { hardLimit: config.flowHardLimit } : {}),
    });
    this.skills = SkillLibrary.load(config.skillsPath);
    this.skills.installBuiltin(FLOW_IR_SPEC);
    this.working = new WorkingMemory(this.skills, config.skillsPath);
    this.installStaticTools();
    this.syncActiveFlows();
    const reflexExecutor: ReflexExecutor = async (request) => {
      const active = this.library.active(request.flow);
      if (!active) {
        return {
          tool: request.flow,
          effectStatus: 'unobservable',
          controlStatus: 'blocked',
          reason: 'precondition_failed',
          reasonDetail: `reflex flow is not active: ${request.flow}`,
          hud: this.hud(),
        };
      }
      return this.kernel.l1.runInternal(() => this.flow.run(
        active.program,
        request.params,
        'detail',
        request.budget,
        this.projector.buildHud([], this.kernel.reflex.intervention),
        0,
      ));
    };
    this.kernel.configureReflex(reflexExecutor, (flow) => !!this.library.active(flow) && !!this.flow.get(flow));
    this.kernel.installSurvivalRules(config.survivalRules ?? DEFAULT_SURVIVAL_RULES);
  }

  async start(): Promise<void> {
    if (this.started || this.stopped) return;
    this.started = true;
    // Mineflayer owns the session join; it must precede the first observable bootstrap
    // and stream start. Client-mod only attaches to an existing client and never joins.
    if (this.config.autoJoin !== false) {
      const state = await this.bodyPort.session.state().catch(() => undefined);
      if (state?.backend === 'mineflayer') {
        await this.bodyPort.session.join().catch((e: unknown) => console.error('[resident] body join failed:', String((e as Error)?.message ?? e)));
      }
    }
    await this.worldStore.bootstrap().catch((e: unknown) => console.error('[resident] bootstrap failed:', String((e as Error)?.message ?? e)));
    this.eventBus.start();
    await this.kernel.start();
  }

  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    await this.kernel.stop();
    await this.eventBus.stop();
    this.worldStore.stop();
    await this.bodyPort.session.leave().catch(() => {});
  }

  hud(): AmbientHud {
    return this.projector.buildHud(this.kernel.alerts.drain(), this.kernel.reflex.intervention);
  }

  /** Sync active archived Flow definitions into FlowEvaluator without changing the 15 MCP tools. */
  syncActiveFlows(): void {
    const allActive = this.library.activePrograms();
    const sig = allActive
      .map((v) => `${v.program.name}@${v.version}:${JSON.stringify(v.program)}`)
      .sort()
      .join('\n');
    if (sig === this.toolSignature) return;
    // Publish a complete active set atomically; validation sees every sibling definition
    // regardless of archive order, and a failure leaves the previous set untouched.
    this.flow.replaceFlows(allActive.map((v) => v.program));
    this.toolSignature = sig;
  }

  async call(name: string, args: Record<string, unknown> = {}, client?: Omit<FlowExecution, 'idleTimeoutMs'>): Promise<unknown> {
    if (this.stopped) {
      this.kernel.l1.noteDelivery();
      return { tool: name, effectStatus: 'unobservable', controlStatus: 'cancelled', reason: 'cancelled', reasonDetail: 'resident stopped', hud: this.hud() };
    }
    const tool = this.registry.get(name);
    if (!tool) {
      return { tool: name, effectStatus: 'unobservable', controlStatus: 'blocked', reason: 'precondition_failed', reasonDetail: `unknown tool ${name}`, hud: this.hud() };
    }
    const validated = validateMcpCall(name, args);
    if (!validated.ok) {
      const detail = validated.signature ? `${validated.error}\nsignature: ${validated.signature}` : validated.error;
      return this.bad(
        validated.opName ?? name,
        detail,
        validated.opName && validated.signature ? { op: validated.opName, signature: validated.signature } : undefined,
      );
    }
    if (this.kernel.reflex.current.active && isBodyOp(validated.opName)) {
      this.kernel.l1.noteDelivery();
      return {
        tool: validated.opName,
        effectStatus: 'unobservable',
        controlStatus: 'blocked',
        reason: 'precondition_failed',
        reasonDetail: 'body busy: reflex in progress',
        hud: this.hud(),
      };
    }
    try {
      const exit = usesDiscreteBody(validated.opName) ? await this.kernel.l1.exitStream() : undefined;
      if (exit?.reason === 'backend_error') {
        this.kernel.l1.noteDelivery();
        return exit;
      }
      const vision = this.bodyPort instanceof ClientModBodyAdapter ? this.bodyPort : undefined;
      const motion = ['act.nav.goto', 'body.motion.walk', 'body.motion.steer', 'body.motion.track'].includes(validated.opName);
      const stream = validated.opName === 'body.motion.stream';
      if (vision && motion) void vision.markFrame().catch(() => {});
      const result = await this.kernel.l1.runExternal(
        async () => await this.dispatchOp(validated.opName, validated.args, validated.report, client),
        client?.signal,
      );
      this.kernel.l1.noteDelivery();
      const receipt: Record<string, unknown> = { ...(result as Record<string, unknown>), ...(exit?.delta ? { streamExitDelta: exit.delta } : {}) };
      const silent = /^(act\.(inv|work)\.|body\.window\.|skill\.|flow\.(?!run$))/.test(validated.opName);
      const streamEnd = stream && receipt.controlStatus === 'completed' &&
        !(receipt.data as { continues?: boolean } | undefined)?.continues;
      const motionEnd = motion && receipt.controlStatus !== 'cancelled';
      if (vision && !silent && (motionEnd || streamEnd || validated.opName === 'obs.look' || receipt.controlStatus === 'interrupted')) {
        const frame = asFrame(await vision.readFrame({ capture: true, low: true }).catch(() => undefined));
        if (frame?.image) {
          const { image, ...view } = frame;
          return { ...receipt, view, _images: [image] };
        }
      }
      return receipt;
    } catch (e) {
      this.kernel.l1.noteDelivery();
      if (e instanceof LeaseBusyError) {
        return {
          tool: validated.opName,
          effectStatus: 'unobservable',
          controlStatus: 'blocked',
          reason: 'precondition_failed',
          reasonDetail: e.message,
          hud: this.hud(),
        };
      }
      if (e instanceof LeaseStepAbortedError) {
        return {
          tool: validated.opName,
          effectStatus: 'unobservable',
          controlStatus: e.reason === 'cancelled' ? 'cancelled' : 'interrupted',
          reason: e.reason,
          reasonDetail: e.detail ?? 'action aborted before dispatch',
          hud: this.hud(),
        };
      }
      return {
        tool: validated.opName,
        effectStatus: 'unobservable',
        controlStatus: 'blocked',
        reason: 'backend_error',
        reasonDetail: String((e as Error)?.message ?? e),
        hud: this.hud(),
      };
    }
  }

  private installStaticTools(): void {
    for (const spec of MCP_TOOLS) {
      this.registry.register({
        name: spec.name,
        title: spec.title,
        description: spec.description,
        inputSchema: buildMcpInputSchema(spec),
      });
    }
  }

  private async dispatchOp(opName: string, args: Record<string, unknown>, report: 'detail' | 'compact', client?: Omit<FlowExecution, 'idleTimeoutMs'>): Promise<unknown> {
    if (opName === 'body.motion.stream') return this.kernel.l1.stream(args as unknown as MotionStreamRequest);
    if (opName === 'obs.inspect_view' || opName === 'obs.pixel_raycast') return this.dispatchVision(opName, args);
    if (opName === 'body.session.state') {
      const state = await this.bodyPort.session.state();
      return { tool: opName, effectStatus: 'pass', controlStatus: 'completed', data: state, hud: this.hud() };
    }
    if (opName.startsWith('act.')) return this.invoker.invoke(opName, args, { report, ...(client?.signal ? { signal: client.signal } : {}) });
    if (opName === 'obs.look') {
      const res = await this.invoker.invoke(opName, args, client?.signal ? { signal: client.signal } : undefined) as { effectStatus?: string; data?: Record<string, unknown> };
      const agentFlows = this.activeAgentFlowNames();
      if (agentFlows.length > 0 && res?.effectStatus === 'pass' && res.data && typeof res.data === 'object') {
        const line = `active lib.agent.*: ${agentFlows.join(', ')}`;
        const prevText = typeof res.data.text === 'string' ? res.data.text : undefined;
        res.data = {
          ...res.data,
          activeAgentFlows: agentFlows,
          ...(prevText !== undefined ? { text: prevText ? `${prevText}\n${line}` : line } : {}),
        };
      }
      return res;
    }
    if (opName.startsWith('obs.') || opName.startsWith('body.') || opName.startsWith('watch.')) {
      return this.invoker.invoke(opName, args, client?.signal ? { signal: client.signal } : undefined);
    }
    if (opName === 'flow.run') {
      const params = (args.params as Record<string, unknown> | undefined) ?? {};
      const guards = Array.isArray(args.guards) ? args.guards : undefined;
      const budget = this.budgetFrom(args);
      const execution: FlowExecution = { ...client, idleTimeoutMs: Number(args.idleTimeoutMs ?? DEFAULT_FLOW_IDLE_TIMEOUT_MS) };
      if (args.program && typeof args.program === 'object') {
        return this.flow.run(args.program as FlowProgram, params, report, budget, this.hud(), 3, guards, execution);
      }
      const name = String(args.name);
      const active = this.library.active(name);
      if (!active) {
        const activeFlows = this.library.activePrograms().map((v) => v.program.name!).sort();
        return this.bad(
          'flow.run',
          `flow ${name} has no active version; active: [${activeFlows.join(', ')}]`,
          { activeFlows },
        );
      }
      return this.runRecorded(active.program.name!, active.version, active.program, params, report, budget, guards, execution);
    }
    if (opName.startsWith('flow.')) return this.dispatchFlowLib(opName, args, report, client);
    if (opName.startsWith('skill.')) return this.dispatchSkill(opName, args);
    return this.bad(opName, `unknown operation ${opName}`);
  }

  private async dispatchVision(op: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
    if (!(this.bodyPort instanceof ClientModBodyAdapter)) return this.bad(op, 'no visual backend');
    const body = this.bodyPort;
    if (op === 'obs.inspect_view') {
      if (!this.worldStore.isFresh() || this.projector.hasThreats() || this.kernel.reflex.current.active ||
          this.worldStore.serverTick < this.visualReplayAfter) {
        return this.bad(op, 'visual review deferred until safe');
      }
      const views = await Promise.all((args.views as FrameView[]).map(async (view) => {
        const frame = asFrame(await body.readFrame(view as unknown as Record<string, unknown>));
        return frame?.image ? frame : undefined;
      }));
      if (views.some((frame) => frame === undefined)) return this.bad(op, 'frame unavailable or crop outside frame');
      const records = views.filter((frame) => frame !== undefined).map(({ image, ...frame }) => ({ image: image!, frame }));
      return { ...this.ok(op, { question: args.question, views: records.map((r) => r.frame) }), _images: records.map((r) => r.image) };
    }
    const latest = asFrame(await body.readFrame({ frameId: 'latest', metadataOnly: true }));
    const frame = args.frameId === 'latest' || args.frameId === latest?.frameId ? latest
      : asFrame(await body.readFrame({ frameId: args.frameId, metadataOnly: true }));
    if (!frame) return this.bad(op, 'frame unavailable');
    const { eye, dimension, direction, yaw, pitch } = projectedRay(frame, args.u as number, args.v as number);
    const maxDistance = (args.maxDistance as number | undefined) ?? 24;
    const self = this.worldStore.self?.value;
    const currentEye = self && [self.pos[0], self.pos[1] + self.eyeHeight, self.pos[2]];
    const current = latest?.frameId === frame.frameId && self?.dimension === dimension && currentEye &&
      Date.now() - frame.capturedAt <= 1000 && Math.hypot(...eye.map((n, i) => n - currentEye[i]!)) <= 0.15;
    const ray = current ? await this.worldStore.raycast({ projection: { eye, dimension, direction }, maxDistance }) : undefined;
    return this.ok(op, {
      frameId: frame.frameId, yaw, pitch,
      ...(!ray ? { directionOnly: true, rayStatus: 'frame_not_current' }
        : isUnknown(ray) ? { directionOnly: true, rayStatus: 'unavailable', reason: ray.reason }
        : {
            source: 'live_authoritative',
            rayStatus: ray.value.block || ray.value.entity ? 'hit' : 'miss',
            ...(ray.value.block ? { block: ray.value.block } : {}),
            ...(ray.value.entity ? { entity: ray.value.entity } : {}),
          }),
    });
  }

  private async dispatchFlowLib(
    name: string,
    args: Record<string, unknown>,
    report: 'detail' | 'compact',
    client?: Omit<FlowExecution, 'idleTimeoutMs'>,
  ): Promise<unknown> {
    switch (name) {
      case 'flow.validate': {
        if (args.guard && typeof args.guard === 'object') {
          try {
            const normalized = this.validator().validateGuard(args.guard as GuardTemplate);
            return this.ok(name, { valid: true, kind: 'guard', name: normalized.name });
          } catch (e) {
            return this.bad(name, String((e as Error)?.message ?? e));
          }
        }
        const program = this.programFrom(args);
        if (!program) return this.bad(name, 'program or guard required');
        try {
          this.validator().validate(program);
          return this.ok(name, { valid: true, name: program.name ?? null });
        } catch (e) {
          return this.bad(name, String((e as Error)?.message ?? e));
        }
      }
      case 'flow.define': {
        if (args.guard && typeof args.guard === 'object') {
          const guardInput = args.guard as GuardTemplate;
          if (!guardInput.name?.startsWith('lib.guard.')) return this.bad(name, 'guard name must start with lib.guard.');
          try {
            const normalized = this.validator().validateGuard(guardInput);
            const v = this.library.defineGuard(normalized, { draft: args.draft === true });
            return this.ok(name, { name: normalized.name, kind: 'guard', version: v.version, status: v.status });
          } catch (e) {
            return this.bad(name, String((e as Error)?.message ?? e));
          }
        }
        const program = this.programFrom(args);
        if (!program) return this.bad(name, 'program or guard required');
        if (!program.name?.startsWith('lib.agent.')) return this.bad(name, 'program name must start with lib.agent.');
        try {
          const normalized = this.validator().validate(program);
          const v = this.library.define({
            name: normalized.name!,
            description: normalized.description,
            params: normalized.params,
            preconditions: normalized.preconditions,
            postconditions: normalized.postconditions,
            steps: normalized.steps,
            budget: normalized.budget,
          }, { draft: args.draft === true });
          if (v.status === 'active') this.syncActiveFlows();
          return this.ok(name, { name: program.name, version: v.version, status: v.status });
        } catch (e) {
          return this.bad(name, String((e as Error)?.message ?? e));
        }
      }
      case 'flow.list':
        return this.ok(name, { actions: this.library.summary(), guards: this.library.guardSummary() });
      case 'flow.inspect': {
        const flowName = String(args.name);
        const rec = this.library.get(flowName);
        if (rec) {
          const version = typeof args.version === 'number' ? this.library.version(flowName, args.version) : this.library.active(flowName) ?? this.library.version(flowName);
          return this.ok(name, { action: rec, version: version ?? null });
        }
        const gRec = this.library.getGuard(flowName);
        if (!gRec) return this.bad(name, `unknown flow or guard ${flowName}`);
        const version = typeof args.version === 'number' ? this.library.guardVersion(flowName, args.version) : this.library.activeGuard(flowName) ?? this.library.guardVersion(flowName);
        return this.ok(name, { guard: gRec, version: version ?? null });
      }
      case 'flow.test': {
        const flowName = String(args.name);
        const versionArg = typeof args.version === 'number' ? args.version : undefined;
        const archived = this.library.version(flowName, versionArg);
        if (!archived) return this.bad(name, `define ${flowName} before testing it`);
        if (!archived.program.name?.startsWith('lib.agent.')) return this.bad(name, 'flow.test only runs lib.agent.* actions');
        try {
          this.validator().validate(archived.program);
        } catch (e) {
          return this.bad(name, String((e as Error)?.message ?? e));
        }
        const execution: FlowExecution | undefined = client
          ? { ...client, idleTimeoutMs: Number(args.idleTimeoutMs ?? DEFAULT_FLOW_IDLE_TIMEOUT_MS) }
          : undefined;
        const result = await this.runRecorded(
          flowName,
          archived.version,
          archived.program,
          (args.params as Record<string, unknown>) ?? {},
          report,
          this.budgetFrom(args),
          undefined,
          execution,
        );
        return { ...result, data: { result: result.data ?? null, version: archived.version, gate: this.library.evaluate(flowName, archived.version) } };
      }
      case 'flow.promote': {
        const flowName = String(args.name);
        const version = typeof args.version === 'number' ? args.version : undefined;
        const gRec = this.library.getGuard(flowName);
        if (gRec && !this.library.get(flowName)) {
          const activated = this.library.activateGuard(flowName, version);
          if (!activated) return this.fail(name, 'unknown version');
          return this.ok(name, { name: flowName, kind: 'guard', version: activated.version, status: activated.status });
        }
        const target = this.library.version(flowName, version);
        if (!target) return this.fail(name, 'unknown version');
        const candidates = this.candidateActive(flowName, target.program);
        const invalid = this.validateCandidate(candidates);
        if (invalid) return this.bad(name, invalid);
        const decision = this.library.activate(flowName, version);
        if (!decision.activate) return this.fail(name, decision.reason);
        this.syncActiveFlows();
        return this.ok(name, { name: flowName, version: decision.version, gate: decision });
      }
      case 'flow.rollback': {
        const flowName = String(args.name);
        const reason = typeof args.reason === 'string' ? args.reason : 'rollback requested';
        if (this.runningFlows.has(flowName)) {
          return this.bad(name, `flow ${flowName} is currently running`);
        }
        if (this.library.getGuard(flowName) && !this.library.get(flowName)) {
          if (!this.library.rollbackGuard(flowName, reason)) return this.bad(name, `cannot rollback guard ${flowName}`);
          return this.ok(name, { name: flowName, kind: 'guard', activeVersion: this.library.activeGuard(flowName)?.version ?? null });
        }
        if (!this.library.get(flowName)) return this.bad(name, `unknown flow ${flowName}`);
        const previous = this.library.rollbackTarget(flowName);
        const invalid = this.validateCandidate(this.candidateActive(flowName, previous?.program));
        if (invalid) return this.bad(name, invalid);
        if (!this.library.rollback(flowName, reason)) return this.bad(name, `unknown flow ${flowName}`);
        this.syncActiveFlows();
        return this.ok(name, { name: flowName, activeVersion: this.library.active(flowName)?.version ?? null });
      }
      case 'flow.retire': {
        const flowName = String(args.name);
        const reason = typeof args.reason === 'string' ? args.reason : 'retired';
        if (this.runningFlows.has(flowName)) {
          return this.bad(name, `flow ${flowName} is currently running`);
        }
        if (this.library.getGuard(flowName) && !this.library.get(flowName)) {
          if (!this.library.retireGuard(flowName, reason)) return this.bad(name, `cannot retire guard ${flowName}`);
          return this.ok(name, { name: flowName, kind: 'guard', activeVersion: null });
        }
        if (!this.library.get(flowName)) return this.bad(name, `unknown flow ${flowName}`);
        if (this.kernel.sessionRules.requiredFlows().includes(flowName)) {
          return this.bad(name, `flow ${flowName} is required by a session rule`);
        }
        const invalid = this.validateCandidate(this.candidateActive(flowName, undefined));
        if (invalid) return this.bad(name, invalid);
        if (!this.library.retire(flowName, reason)) return this.bad(name, `unknown flow ${flowName}`);
        this.syncActiveFlows();
        return this.ok(name, { name: flowName, activeVersion: null });
      }
      default:
        return this.bad(name, `unknown flow op ${name}`);
    }
  }

  private dispatchSkill(name: string, args: Record<string, unknown>): Record<string, unknown> {
    try {
      this.working.recover();
      if (name === 'skill.working_read') return this.ok(name, { text: this.working.read() });
      if (name === 'skill.working_write') {
        this.working.write(args.text as string);
        return this.ok(name, { saved: true });
      }
      if (name === 'skill.checkpoint') {
        this.working.checkpoint(args.text as string, args.skill as SkillInput | undefined);
        return this.ok(name, { saved: true });
      }
    } catch (e) {
      return this.bad(name, String((e as Error)?.message ?? e));
    }
    if (name === 'skill.write') {
      try {
        const note = this.skills.write({
          name: String(args.name ?? ''),
          description: args.description !== undefined ? String(args.description) : undefined,
          tags: Array.isArray(args.tags) ? args.tags.map(String) : undefined,
          text: String(args.text ?? ''),
        });
        return this.ok(name, note);
      } catch (e) {
        return this.bad(name, String((e as Error)?.message ?? e));
      }
    }
    if (name === 'skill.read') {
      const note = this.skills.get(String(args.name ?? ''));
      return note ? this.ok(name, note) : this.bad(name, `unknown skill ${String(args.name ?? '')}`);
    }
    const notes = this.skills.search(String(args.query ?? ''));
    return this.ok(name, {
      count: notes.length,
      skills: notes.map((n) => ({
        name: n.name,
        description: n.description,
        tags: n.tags,
        builtin: this.skills.isBuiltin(n.name),
      })),
    });
  }

  private async runRecorded(
    name: string,
    version: number,
    program: FlowProgram,
    params: Record<string, unknown>,
    report: 'detail' | 'compact',
    budget?: Partial<FlowBudget>,
    guards?: unknown[],
    execution?: FlowExecution,
  ) {
    this.runningFlows.add(name);
    try {
      const result = await this.flow.run(program, params, report, budget, this.hud(), 3, guards, execution);
      const outcome = result.effectStatus === 'pass' ? 'pass' : result.effectStatus === 'fail' ? 'fail' : 'unknown';
      this.library.record(name, version, { outcome });
      return result;
    } finally {
      this.runningFlows.delete(name);
    }
  }

  private candidateActive(name: string, replacement: FlowProgram | undefined): FlowProgram[] {
    const programs = this.library.activePrograms()
      .filter((v) => v.program.name !== name)
      .map((v) => v.program);
    if (replacement) programs.push(replacement);
    return programs;
  }

  private activeAgentFlowNames(): string[] {
    return this.library.activePrograms()
      .map((v) => v.program.name!)
      .filter((n) => n.startsWith('lib.agent.'))
      .sort();
  }

  private validator(): StaticValidator {
    const active = this.library.activePrograms();
    const byName = new Map(active.map((v) => [v.program.name!, v.program]));
    return new StaticValidator(
      new Set([...this.invoker.names, ...byName.keys()]),
      (name) => byName.get(name),
      (name) => this.library.activeGuard(name)?.template,
    );
  }

  /** Validate a candidate active set before any library mutation or persistence. */
  private validateCandidate(programs: FlowProgram[]): string | null {
    try {
      this.flow.validateFlows(programs);
      return null;
    } catch (e) {
      return String((e as Error)?.message ?? e);
    }
  }

  private programFrom(args: Record<string, unknown>): FlowProgram | null {
    const value = args.program ?? args;
    if (!value || typeof value !== 'object') return null;
    const p = value as FlowProgram;
    return Array.isArray(p.steps) ? p : null;
  }

  private budgetFrom(args: Record<string, unknown>): Partial<FlowBudget> | undefined {
    const raw = args.budget;
    if (!raw || typeof raw !== 'object') return undefined;
    const b = raw as Record<string, unknown>;
    const out: Partial<FlowBudget> = {};
    if (typeof b.maxSteps === 'number') out.maxSteps = b.maxSteps;
    if (typeof b.maxTicks === 'number') out.maxTicks = b.maxTicks;
    if (typeof b.maxWallMs === 'number') out.maxWallMs = b.maxWallMs;
    return Object.keys(out).length > 0 ? out : undefined;
  }

  private ok(tool: string, data: unknown): Record<string, unknown> {
    return { tool, effectStatus: 'pass', controlStatus: 'completed', data, hud: this.hud() };
  }

  private bad(tool: string, detail: string, data?: unknown): Record<string, unknown> {
    return {
      tool,
      effectStatus: 'unobservable',
      controlStatus: 'blocked',
      reason: 'precondition_failed',
      reasonDetail: detail,
      ...(data !== undefined ? { data } : {}),
      hud: this.hud(),
    };
  }

  private fail(tool: string, detail: string): Record<string, unknown> {
    return { tool, effectStatus: 'fail', controlStatus: 'blocked', reason: 'precondition_failed', reasonDetail: detail, hud: this.hud() };
  }
}

function isBodyOp(opName: string): boolean {
  return opName === 'flow.run'
    || opName === 'flow.test'
    || opName.startsWith('act.')
    || (opName.startsWith('body.') && opName !== 'body.session.state' && opName !== 'body.motion.stop');
}

function usesDiscreteBody(opName: string): boolean {
  return isBodyOp(opName) && opName !== 'body.motion.stream';
}

export function createRuntimeFromEnv(): ResidentRuntime {
  const config = residentConfigFromEnv();
  const backend = process.env.MCAGENT_CONTROL ?? 'mineflayer';
  const world = new ObserverWorldPort({ player: config.username });
  const body = backend === 'client-mod'
    ? new ClientModBodyAdapter({ port: Number(process.env.MCAGENT_CONTROL_PORT ?? 8766) })
    : new MineflayerBodyAdapter({ username: config.username });
  return new ResidentRuntime(world, body, config);
}

export function residentConfigFromEnv(): ResidentConfig {
  return {
    username: process.env.MC_USER ?? 'Bot',
    actionsPath: process.env.MCAGENT_ACTIONS ?? `${process.cwd()}/.mc-agent/actions.json`,
    skillsPath: process.env.MCAGENT_SKILLS ?? `${process.cwd()}/.mc-agent/skills.json`,
    autoJoin: (process.env.MCAGENT_CONTROL ?? 'mineflayer') !== 'client-mod',
  };
}
