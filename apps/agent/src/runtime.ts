// The one v2 ResidentRuntime (spec §9.3). It owns every cursor, store, guard scope,
// watcher, flow and tool registration; no module-level mutable state is used.

import fs from 'node:fs';
import path from 'node:path';
import type {
  ActionBudget,
  ActionResult,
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
  Vec3,
  WalkProfile,
  WorldPort,
} from '@mc-agent/schema';
import { buildMcpInputSchema, DEFAULT_FLOW_IDLE_TIMEOUT_MS, isUnknown, MCP_TOOLS, normalizeId, validateMcpCall } from '@mc-agent/schema';
import { EventBus, ObservationProjector, WorldStore } from '@mc-agent/world/v2';
import { DEFAULT_SURVIVAL_RULES, KernelRuntime, LeaseBusyError, LeaseStepAbortedError, type ReflexCompletionEvent, type ReflexInterruptEvent } from '@mc-agent/kernel';
import {
  captureWorldBlueprint,
  FlowEvaluator,
  gridToLayerBlueprint,
  KernelActionInvoker,
  renderBlueprintViewsPng,
  resolveBlueprintInput,
  StaticValidator,
  STDLIB_FLOWS,
  STDLIB_GUARDS,
  type BlueprintSourceInput,
  type FlowExecution,
} from '@mc-agent/flow';
import {
  buildWorldId,
  FLOW_IR_SPEC,
  FlowLibrary,
  KnowledgeStore,
  WorldMemoryStore,
  type FlowScope,
  type ResolvedFlowScope,
  type WorldMemoryImageInput,
} from '@mc-agent/knowledge';
import { ToolRegistry } from '@mc-agent/interfaces-mcp';
import { ObserverWorldPort } from '@mc-agent/adapters-observer';
import { ClientModBodyAdapter } from '@mc-agent/adapters-client-mod';
import { MineflayerBodyAdapter } from '@mc-agent/adapters-mineflayer';
import { asFrame, projectedRay, type FrameView } from './vision.js';

export interface ResidentConfig {
  username: string;
  /** Root L4 data directory (contains global/ and worlds/<worldId>/). Defaults to ./.mc-agent */
  dataDir?: string;
  /** Optional explicit worldId override for world-scoped memory; otherwise derived from server /health. */
  worldId?: string;
  /** Optional override paths for global flows/knowledge (useful in tests). */
  flowsPath?: string;
  knowledgePath?: string;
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

export interface BackgroundFlowJobSummary {
  jobId: string;
  name: string;
  status: 'running' | 'done';
  startedTick: number;
  finishedTick?: number;
  effectStatus?: ActionResult['effectStatus'];
  controlStatus?: ActionResult['controlStatus'];
  reason?: ActionResult['reason'];
  reasonDetail?: string;
  failedPhase?: string;
  lastFailedStep?: { phase?: string; action?: string; status?: string; detail?: string };
  data?: unknown;
}

interface ActiveBackgroundFlowJob {
  jobId: string;
  name: string;
  startedTick: number;
  controller: AbortController;
  promise: Promise<void>;
  summary: BackgroundFlowJobSummary;
}

export interface InterruptStartedEvent extends ReflexInterruptEvent {
  kind: 'interrupt_started';
  hud: {
    tick: number;
    self?: AmbientHud['self'];
    threats?: AmbientHud['threats'];
    activeFlow?: AmbientHud['activeFlow'];
  };
}

export interface L4Brief {
  worldId: string;
  worldName: string;
  memories: string[];
  knowledge: string[];
  flows: string[];
}

export interface PlayerDiedEvent {
  kind: 'player_died';
  tick: number;
  dim: string;
  pos: Vec3;
  threats: string[];
}

export type RuntimeEvent =
  | InterruptStartedEvent
  | ({ kind: 'reflex_completed' } & ReflexCompletionEvent)
  | PlayerDiedEvent;

export class ResidentRuntime {
  readonly eventBus: EventBus;
  readonly worldStore: WorldStore;
  readonly projector: ObservationProjector;
  readonly kernel: KernelRuntime;
  readonly invoker: KernelActionInvoker;
  readonly flow: FlowEvaluator;
  readonly reflexFlow: FlowEvaluator;
  readonly registry = new ToolRegistry();
  readonly config: ResidentConfig;
  readonly library: FlowLibrary;
  readonly memory: WorldMemoryStore;
  readonly knowledge: KnowledgeStore;
  private readonly runtimeEventListeners = new Set<(event: RuntimeEvent) => void>();
  private visualReplayAfter = -1;
  private started = false;
  private stopped = false;
  private toolSignature = '';
  private readonly runningFlows = new Set<string>();
  private nextJobSeq = 1;
  private activeBackgroundJob?: ActiveBackgroundFlowJob;
  private readonly recentBackgroundJobs: BackgroundFlowJobSummary[] = [];
  private lastObservedHp?: number;
  private lastDeathInfo?: { tick: number; dim: string; pos: Vec3; threats: string[] };
  private unsubDeathWatch?: () => void;
  private lastHostSessionId?: string;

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
      onInterruptStart: (event) => {
        const snap = this.projector.buildHud([], this.kernel.reflex.intervention);
        const bg = this.activeBackgroundJob;
        this.emitRuntimeEvent({
          kind: 'interrupt_started',
          ...event,
          hud: {
            tick: snap.tick,
            ...(snap.self ? { self: snap.self } : {}),
            ...(snap.threats ? { threats: snap.threats } : {}),
            ...(bg ? {
              activeFlow: {
                jobId: bg.jobId,
                name: bg.name,
                startedTick: bg.startedTick,
                elapsedTicks: Math.max(0, this.worldStore.serverTick - bg.startedTick),
              },
            } : {}),
          },
        });
      },
      onReflexComplete: (event) => this.emitRuntimeEvent({ kind: 'reflex_completed', ...event }),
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
    const dataDir = config.dataDir ?? path.join(process.cwd(), '.mc-agent');
    const flowsPath = config.flowsPath ?? path.join(dataDir, 'global', 'flows.json');
    const knowledgePath = config.knowledgePath ?? path.join(dataDir, 'global', 'knowledge.json');
    this.library = FlowLibrary.load(flowsPath);
    for (const program of Object.values(STDLIB_FLOWS)) this.library.installBuiltin(program);
    for (const guard of Object.values(STDLIB_GUARDS)) this.library.installBuiltinGuard(guard);
    const resolveGuards = (inputs: readonly unknown[]) => this.library.resolveGuards(inputs as never);
    const resolveGuardTemplate = (name: string) => this.library.getGuard(name)?.template;
    this.invoker = new KernelActionInvoker(this.kernel.l1, this.worldStore, resolveGuards);
    const flowOpts = {
      store: this.worldStore,
      actions: this.invoker,
      guards: this.kernel.guards,
      lease: this.kernel.lease,
      hud: this.projector.buildHud(),
      internalScope: (fn: () => Promise<unknown>) => this.kernel.l1.runInternal(fn),
      resolveGuards,
      resolveGuardTemplate,
      ...(config.flowHardLimit ? { hardLimit: config.flowHardLimit } : {}),
    };
    this.flow = new FlowEvaluator(flowOpts as ConstructorParameters<typeof FlowEvaluator>[0]);
    this.reflexFlow = new FlowEvaluator(flowOpts as ConstructorParameters<typeof FlowEvaluator>[0]);
    this.memory = new WorldMemoryStore(dataDir, config.worldId ? { worldId: config.worldId } : undefined);
    this.knowledge = KnowledgeStore.load(knowledgePath);
    this.knowledge.installSpec(FLOW_IR_SPEC);
    this.installStaticTools();
    this.syncActiveFlows();
    const reflexExecutor: ReflexExecutor = async (request) => {
      const stored = this.library.get(request.flow);
      if (!stored) {
        return {
          tool: request.flow,
          effectStatus: 'unobservable',
          controlStatus: 'blocked',
          reason: 'precondition_failed',
          reasonDetail: `reflex flow is not defined: ${request.flow}`,
          hud: this.hud(),
        };
      }
      return this.kernel.l1.runInternal(() => this.reflexFlow.run(
        stored.program,
        request.params,
        'detail',
        request.budget,
        this.projector.buildHud([], this.kernel.reflex.intervention),
        0,
      ));
    };
    this.kernel.configureReflex(reflexExecutor, (flow) => !!this.library.get(flow) && !!this.reflexFlow.get(flow));
    this.kernel.installSurvivalRules(config.survivalRules ?? DEFAULT_SURVIVAL_RULES);
    this.unsubDeathWatch = this.eventBus.on('self_tick', (frame) => {
      if (frame.kind !== 'self_tick') return;
      const hp = frame.self.hp;
      if (this.lastObservedHp !== undefined && this.lastObservedHp > 0 && hp <= 0) {
        const snap = this.projector.buildHud();
        const threats = (snap.threats ?? []).slice(0, 5).map((t) => `${t.type}@${t.dist.toFixed(1)}m`);
        const info = {
          tick: frame.tick,
          dim: frame.self.dimension,
          pos: [frame.self.pos[0], frame.self.pos[1], frame.self.pos[2]] as Vec3,
          threats,
        };
        this.lastDeathInfo = info;
        this.kernel.alerts.push({
          watchId: 'runtime:player_died',
          tick: frame.tick,
          policy: 'notify',
          reason: 'player_died',
          data: {
            ...info,
            hint: 'Player died. After respawning, consider saving death coords via memory(op="put") or recording reusable lessons via knowledge(op="put").',
          },
        });
        this.emitRuntimeEvent({ kind: 'player_died', ...info });
        this.emitRuntimeEvent({
          kind: 'interrupt_started',
          ruleId: 'runtime:player_died',
          description: 'Player died (hp=0). Call body.session({op:"respawn"}) immediately.',
          tick: frame.tick,
          hud: {
            tick: snap.tick,
            ...(snap.self ? { self: snap.self } : {}),
            ...(snap.threats ? { threats: snap.threats } : {}),
          },
        });
      }
      this.lastObservedHp = hp;
    });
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
    await this.bindWorldFromHealth();
    await this.worldStore.bootstrap().catch((e: unknown) => console.error('[resident] bootstrap failed:', String((e as Error)?.message ?? e)));
    this.eventBus.start();
    await this.kernel.start();
  }

  private async bindWorldFromHealth(): Promise<void> {
    const health = await this.worldPort.health().catch(() => undefined);
    const worldId = this.config.worldId
      ?? (health?.worldName || health?.worldFingerprint
        ? buildWorldId(health.worldName, health.worldFingerprint)
        : 'default');
    this.memory.bindWorld({
      worldId,
      ...(health?.worldName ? { worldName: health.worldName } : {}),
      ...(health?.worldFingerprint ? { worldFingerprint: health.worldFingerprint } : {}),
      ...(health?.worldGameTime !== undefined ? { gameTime: health.worldGameTime } : {}),
    });
  }

  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    this.unsubDeathWatch?.();
    this.unsubDeathWatch = undefined;
    const bg = this.activeBackgroundJob;
    if (bg) {
      bg.controller.abort();
      await bg.promise.catch(() => {});
    }
    await this.kernel.stop();
    await this.eventBus.stop();
    this.worldStore.stop();
    this.memory.close();
    await this.bodyPort.session.leave().catch(() => {});
  }

  /** Compact L4 directory index for OpenCode plugin cold-start / post-compaction injection. */
  l4Brief(opts: { includeSession?: boolean } = {}): L4Brief {
    return {
      worldId: this.memory.worldId,
      worldName: this.memory.worldName,
      memories: this.memory.brief(12),
      knowledge: this.knowledge.brief(15),
      flows: this.library.brief(12, opts.includeSession === true),
    };
  }

  /** Clear temporary session-scoped flows/guards when a new host session attaches. */
  resetSession(sessionId?: string): { flowsCleared: number; guardsCleared: number; reset: boolean } {
    if (sessionId) {
      const prev = this.lastHostSessionId;
      this.lastHostSessionId = sessionId;
      if (!prev || prev === sessionId) {
        return { flowsCleared: 0, guardsCleared: 0, reset: false };
      }
    }
    const cleared = this.library.clearSession();
    this.syncActiveFlows();
    return { ...cleared, reset: true };
  }

  onRuntimeEvent(listener: (event: RuntimeEvent) => void): () => void {
    this.runtimeEventListeners.add(listener);
    return () => this.runtimeEventListeners.delete(listener);
  }

  /** Called by external host plugins (e.g. OpenCode) after delivering fresh interrupt context to the LLM. */
  async acknowledgeInterrupt(opts: { captureFrame?: boolean } = {}): Promise<{ tick: number; reflexActive: boolean; framePath?: string }> {
    this.kernel.l1.noteDelivery();
    let framePath: string | undefined;
    if (opts.captureFrame && this.bodyPort instanceof ClientModBodyAdapter) {
      const vision = this.bodyPort;
      const frame = await Promise.race([
        vision.readFrame({ capture: true, low: true }).then((raw) => asFrame(raw)).catch(() => undefined),
        new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), 350)),
      ]);
      if (frame?.image) {
        const dest = `/tmp/mc-agent-interrupt-${Date.now()}-${Math.random().toString(36).slice(2, 6)}.png`;
        try {
          fs.writeFileSync(dest, Buffer.from(frame.image, 'base64'));
          framePath = dest;
        } catch {
          /* ignore disk write failure */
        }
      }
    }
    return {
      tick: this.worldStore.serverTick,
      reflexActive: this.kernel.reflex.current.active,
      ...(framePath ? { framePath } : {}),
    };
  }

  private emitRuntimeEvent(event: RuntimeEvent): void {
    for (const listener of [...this.runtimeEventListeners]) {
      try {
        listener(event);
      } catch {
        /* listeners must never disrupt kernel execution */
      }
    }
  }

  hud(): AmbientHud {
    const hud = this.projector.buildHud(this.kernel.alerts.drain(), this.kernel.reflex.intervention);
    const bg = this.activeBackgroundJob;
    if (bg) {
      hud.activeFlow = {
        jobId: bg.jobId,
        name: bg.name,
        startedTick: bg.startedTick,
        elapsedTicks: Math.max(0, this.worldStore.serverTick - bg.startedTick),
      };
    }
    return hud;
  }

  /** Sync effective Flow definitions into FlowEvaluator without changing the fixed 16 MCP tools. */
  syncActiveFlows(): void {
    const allActive = this.library.activePrograms();
    const sig = allActive
      .map((v) => `${v.program.name}@${v.scope}:${JSON.stringify(v.program)}`)
      .sort()
      .join('\n');
    if (sig === this.toolSignature) return;
    const programs = allActive.map((v) => v.program);
    this.flow.replaceFlows(programs);
    this.reflexFlow.replaceFlows(programs);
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
    if (validated.opName === 'body.motion.stop' && this.activeBackgroundJob) {
      this.activeBackgroundJob.controller.abort();
    }
    let reflexOverridden = false;
    if (validated.overrideReflex === true && isBodyOp(validated.opName)) {
      if (this.kernel.reflex.current.active) {
        reflexOverridden = await this.kernel.reflex.cancelActive(`overridden by ${validated.opName}`);
      }
      // Acknowledge the interrupt/reflex epoch so the agent's deliberate action runs directly
      // whether the reflex was forcibly stopped above or had already completed.
      this.kernel.l1.noteDelivery();
    }
    if (this.kernel.reflex.current.active && isBodyOp(validated.opName)) {
      this.kernel.l1.noteDelivery();
      const rule = this.kernel.reflex.current.lastRule;
      return {
        tool: validated.opName,
        effectStatus: 'unobservable',
        controlStatus: 'blocked',
        reason: 'precondition_failed',
        reasonDetail: `body busy: reflex${rule ? ` (${rule})` : ''} in progress; pass top-level overrideReflex:true to interrupt it and run this action`,
        hud: this.hud(),
      };
    }
    if (this.activeBackgroundJob && isBodyOp(validated.opName)) {
      this.kernel.l1.noteDelivery();
      return {
        tool: validated.opName,
        effectStatus: 'unobservable',
        controlStatus: 'blocked',
        reason: 'precondition_failed',
        reasonDetail: `body busy: async flow ${this.activeBackgroundJob.name} (${this.activeBackgroundJob.jobId}) is running`,
        hud: this.hud(),
      };
    }
    if (validated.opName === 'flow.run' && validated.args.async === true) {
      const started = await this.startAsyncFlow(validated.args, validated.report);
      return reflexOverridden ? { ...started, reflexOverridden: true } : started;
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
      const receipt: Record<string, unknown> = {
        ...(result as Record<string, unknown>),
        ...(exit?.delta ? { streamExitDelta: exit.delta } : {}),
        ...(reflexOverridden ? { reflexOverridden: true } : {}),
      };
      if (this.activeBackgroundJob && receipt.hud && typeof receipt.hud === 'object') {
        const bg = this.activeBackgroundJob;
        receipt.hud = {
          ...(receipt.hud as Record<string, unknown>),
          activeFlow: {
            jobId: bg.jobId,
            name: bg.name,
            startedTick: bg.startedTick,
            elapsedTicks: Math.max(0, this.worldStore.serverTick - bg.startedTick),
          },
        };
      }
      const silent = /^(act\.(inv|work)\.|body\.window\.|(memory|knowledge)\.|obs\.screenshot$|flow\.(?!run$))/.test(validated.opName);
      const streamEnd = stream && receipt.controlStatus === 'completed' &&
        !(receipt.data as { continues?: boolean } | undefined)?.continues;
      const motionEnd = motion && receipt.controlStatus !== 'cancelled';
      const isOverviewMap = validated.opName === 'obs.look' && validated.args.detail === 'overviewMap';
      if (vision && !silent && !isOverviewMap && (motionEnd || streamEnd || validated.opName === 'obs.look' || receipt.controlStatus === 'interrupted' || receipt.reason === 'stale_intent')) {
        const frame = asFrame(await vision.readFrame({ capture: true, low: true }).catch(() => undefined));
        if (frame?.image) {
          const { image, ...view } = frame;
          const prevImages = Array.isArray(receipt._images) ? (receipt._images as string[]) : [];
          return { ...receipt, view, _images: [...prevImages, image] };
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
    if (opName === 'obs.screenshot') return this.dispatchScreenshot(args);
    if (opName === 'obs.blueprint') return this.dispatchBlueprintQuery(args);
    if (opName === 'body.session.state') {
      const state = await this.bodyPort.session.state();
      return {
        tool: opName,
        effectStatus: 'pass',
        controlStatus: 'completed',
        data: { ...state, ...(this.activeBackgroundJob ? { activeFlow: this.activeBackgroundJob.name, jobId: this.activeBackgroundJob.jobId } : {}) },
        hud: this.hud(),
      };
    }
    if (opName.startsWith('act.')) return this.invoker.invoke(opName, args, { report, ...(client?.signal ? { signal: client.signal } : {}) });
    if (opName === 'obs.look') {
      const res = await this.invoker.invoke(opName, args, client?.signal ? { signal: client.signal } : undefined) as { effectStatus?: string; data?: Record<string, unknown>; _images?: string[] };
      const imgPath = typeof res?.data?.imagePath === 'string' ? res.data.imagePath : undefined;
      if (imgPath && fs.existsSync(imgPath)) {
        try {
          const b64 = fs.readFileSync(imgPath).toString('base64');
          const prev = Array.isArray(res._images) ? res._images : [];
          res._images = [...prev, b64];
        } catch {
          /* unreadable preview file should never break obs.look */
        }
      }
      return res;
    }
    if (opName === 'watch.await' && this.isFlowJoinArgs(args)) {
      return this.joinBackgroundFlow(args, client?.signal);
    }
    if (opName === 'body.session.respawn') {
      const res = await this.invoker.invoke(opName, args, client?.signal ? { signal: client.signal } : undefined) as unknown as Record<string, unknown>;
      if (this.lastDeathInfo) {
        const death = this.lastDeathInfo;
        this.lastDeathInfo = undefined;
        return {
          ...res,
          data: {
            ...(res.data && typeof res.data === 'object' ? (res.data as Record<string, unknown>) : {}),
            lastDeath: death,
            postMortemHint: 'Consider recording any reusable survival lesson via knowledge(op="put") or saving the death site via memory(op="put").',
          },
        };
      }
      return res;
    }
    if (opName.startsWith('obs.') || opName.startsWith('body.') || opName.startsWith('watch.')) {
      return this.invoker.invoke(opName, args, client?.signal ? { signal: client.signal } : undefined);
    }
    if (opName === 'flow.run') {
      const prepared = this.prepareFlowRun(args);
      if (!prepared.ok) return prepared.error;
      const execution: FlowExecution = { ...client, idleTimeoutMs: Number(args.idleTimeoutMs ?? DEFAULT_FLOW_IDLE_TIMEOUT_MS) };
      if (prepared.inline) {
        return this.flow.run(prepared.program, prepared.params, report, prepared.budget, this.hud(), 3, prepared.guards, execution);
      }
      return this.runTracked(prepared.name, prepared.program, prepared.params, report, prepared.budget, prepared.guards, execution);
    }
    if (opName.startsWith('flow.')) return this.dispatchFlowLib(opName, args);
    if (opName.startsWith('memory.')) return this.dispatchMemory(opName, args);
    if (opName.startsWith('knowledge.')) return this.dispatchKnowledge(opName, args);
    return this.bad(opName, `unknown operation ${opName}`);
  }

  private async dispatchScreenshot(args: Record<string, unknown>): Promise<Record<string, unknown>> {
    const highRes = args.highRes === true;
    if (this.bodyPort instanceof ClientModBodyAdapter) {
      const vision = this.bodyPort;
      const frame = await Promise.race([
        vision.readFrame({ capture: true, low: !highRes }).then((raw) => asFrame(raw)).catch(() => undefined),
        new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), 1500)),
      ]);
      if (frame?.image) {
        const { image, ...view } = frame;
        return {
          ...this.ok('obs.screenshot', { source: 'pov', temporary: true, view }),
          _images: [image],
        };
      }
    }
    const radius = typeof args.radius === 'number' ? args.radius : 32;
    const look = await this.projector.projectLook({ detail: 'overviewMap', radius, renderImage: true });
    if (!isUnknown(look) && look.value.imagePath && fs.existsSync(look.value.imagePath)) {
      try {
        const b64 = fs.readFileSync(look.value.imagePath).toString('base64');
        try { fs.unlinkSync(look.value.imagePath); } catch {}
        return {
          ...this.ok('obs.screenshot', { source: 'overview', temporary: true, radius, tick: this.worldStore.serverTick }),
          _images: [b64],
        };
      } catch {
        /* fall through to unavailable */
      }
    }
    return this.bad('obs.screenshot', 'live screenshot unavailable');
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

  private prepareFlowRun(args: Record<string, unknown>):
    | { ok: true; inline: boolean; name: string; program: FlowProgram; params: Record<string, unknown>; guards?: unknown[]; budget?: Partial<FlowBudget> }
    | { ok: false; error: Record<string, unknown> } {
    const rawParams = (args.params as Record<string, unknown> | undefined) ?? {};
    const guards = Array.isArray(args.guards) ? args.guards : undefined;
    const budget = this.budgetFrom(args);
    let program: FlowProgram;
    let name: string;
    let inline = false;

    if (args.program && typeof args.program === 'object') {
      program = args.program as FlowProgram;
      name = program.name ?? 'inline';
      inline = true;
    } else {
      name = String(args.name);
      const stored = this.library.get(name);
      if (!stored) {
        const activeFlows = this.library.activePrograms().map((v) => v.program.name!).sort();
        return {
          ok: false,
          error: this.bad(
            'flow.run',
            `unknown flow ${name}; available: [${activeFlows.join(', ')}]`,
            { activeFlows },
          ),
        };
      }
      program = stored.program;
    }

    let params = rawParams;
    if (name === 'lib.std.blueprint3d' && !Array.isArray(rawParams.grid)) {
      if ((rawParams.palette && rawParams.layers) || typeof rawParams.file === 'string') {
        try {
          const compiled = resolveBlueprintInput(rawParams as BlueprintSourceInput);
          params = { ...rawParams, grid: compiled.grid, palette: null, layers: null, file: null };
        } catch (e) {
          return { ok: false, error: this.bad('flow.run', `blueprint compile failed: ${String((e as Error)?.message ?? e)}`) };
        }
      } else {
        return { ok: false, error: this.bad('flow.run', 'lib.std.blueprint3d requires grid, (palette + layers), or file') };
      }
    }

    return { ok: true, inline, name, program, params, ...(guards ? { guards } : {}), ...(budget ? { budget } : {}) };
  }

  private async startAsyncFlow(args: Record<string, unknown>, report: 'detail' | 'compact'): Promise<Record<string, unknown>> {
    const stale = this.kernel.l1.checkStaleIntent('flow.run');
    if (stale) {
      const vision = this.bodyPort instanceof ClientModBodyAdapter ? this.bodyPort : undefined;
      if (vision && stale.reason === 'stale_intent') {
        const frame = asFrame(await vision.readFrame({ capture: true, low: true }).catch(() => undefined));
        if (frame?.image) {
          const { image, ...view } = frame;
          return { ...(stale as unknown as Record<string, unknown>), view, _images: [image] };
        }
      }
      return stale as unknown as Record<string, unknown>;
    }
    if (this.activeBackgroundJob || this.kernel.lease.busy) {
      const holder = this.activeBackgroundJob?.name ?? this.kernel.lease.info?.label ?? 'active task';
      return this.bad('flow.run', `body busy: ${holder} is running; stop it with body__motion(op="stop") or wait for completion`);
    }
    const prepared = this.prepareFlowRun(args);
    if (!prepared.ok) return prepared.error;
    try {
      this.validator().validate(prepared.program);
    } catch (e) {
      return this.bad('flow.run', String((e as Error)?.message ?? e));
    }

    const exit = await this.kernel.l1.exitStream();
    if (exit?.reason === 'backend_error') {
      this.kernel.l1.noteDelivery();
      return exit as unknown as Record<string, unknown>;
    }

    const jobId = `job-${this.nextJobSeq++}`;
    const startedTick = this.worldStore.serverTick;
    const controller = new AbortController();
    const summary: BackgroundFlowJobSummary = {
      jobId,
      name: prepared.name,
      status: 'running',
      startedTick,
    };
    this.recentBackgroundJobs.unshift(summary);
    if (this.recentBackgroundJobs.length > 8) this.recentBackgroundJobs.length = 8;

    const execution: FlowExecution = {
      signal: controller.signal,
      idleTimeoutMs: Number(args.idleTimeoutMs ?? DEFAULT_FLOW_IDLE_TIMEOUT_MS),
    };
    const bgHud = this.projector.buildHud([], this.kernel.reflex.intervention);
    const promise = this.kernel.l1.runExternal(async () => {
      let res: ActionResult;
      try {
        res = prepared.inline
          ? await this.flow.run(prepared.program, prepared.params, report, prepared.budget, bgHud, 3, prepared.guards, execution)
          : await this.runTracked(prepared.name, prepared.program, prepared.params, report, prepared.budget, prepared.guards, execution);
      } catch (e) {
        res = {
          tool: 'flow.run',
          effectStatus: 'unobservable',
          controlStatus: controller.signal.aborted ? 'cancelled' : 'blocked',
          reason: controller.signal.aborted ? 'cancelled' : 'backend_error',
          reasonDetail: String((e as Error)?.message ?? e),
          hud: bgHud,
        };
      }
      summary.status = 'done';
      summary.finishedTick = this.worldStore.serverTick;
      summary.effectStatus = res.effectStatus;
      summary.controlStatus = res.controlStatus;
      const compound = res as ActionResult & {
        failedPhase?: string;
        trace?: Array<{ phase?: string; action?: string; status?: string; detail?: string }>;
      };
      const lastFail = [...(compound.trace ?? [])].reverse().find((t) => t.status === 'fail' || t.status === 'unobservable' || t.status === 'ambiguous');
      if (res.reason) summary.reason = res.reason;
      if (res.reasonDetail) summary.reasonDetail = res.reasonDetail;
      if (compound.failedPhase) summary.failedPhase = compound.failedPhase;
      if (lastFail) summary.lastFailedStep = lastFail;
      if (res.data !== undefined) summary.data = res.data;
      if (this.activeBackgroundJob?.jobId === jobId) this.activeBackgroundJob = undefined;
      this.kernel.alerts.push({
        watchId: `flow:${jobId}`,
        tick: this.worldStore.serverTick,
        policy: res.controlStatus === 'interrupted' ? 'preempt' : 'notify',
        reason: res.effectStatus === 'pass' ? 'flow_completed' : res.controlStatus === 'interrupted' ? 'flow_interrupted' : 'flow_failed',
        data: {
          jobId,
          name: prepared.name,
          effectStatus: res.effectStatus,
          controlStatus: res.controlStatus,
          ...(res.reason ? { reason: res.reason } : {}),
          ...(res.reasonDetail ? { reasonDetail: res.reasonDetail } : {}),
          ...(compound.failedPhase ? { failedPhase: compound.failedPhase } : {}),
          ...(lastFail ? { lastFailedStep: lastFail } : {}),
        },
      });
    }, controller.signal);

    this.activeBackgroundJob = { jobId, name: prepared.name, startedTick, controller, promise, summary };
    this.kernel.l1.noteDelivery();
    return this.ok('flow.run', {
      async: true,
      jobId,
      name: prepared.name,
      status: 'running',
      bodyLockHeld: true,
      hint: `Running in background. Non-body tools remain usable; join via watch(op="await", args={"jobId":"${jobId}"}); stop via body__motion(op="stop"); completion also arrives in hud.alerts.`,
    });
  }

  private isFlowJoinArgs(args: Record<string, unknown>): boolean {
    if (typeof args.jobId === 'string') return true;
    return Array.isArray(args.ids) && args.ids.some((id) => typeof id === 'string' && id.startsWith('flow:'));
  }

  private async joinBackgroundFlow(args: Record<string, unknown>, signal?: AbortSignal): Promise<Record<string, unknown>> {
    const requestedIds: string[] = [];
    if (typeof args.jobId === 'string') requestedIds.push(args.jobId.replace(/^flow:/, ''));
    if (Array.isArray(args.ids)) {
      for (const id of args.ids) {
        if (typeof id === 'string' && id.startsWith('flow:')) requestedIds.push(id.slice(5));
      }
    }
    const targetIds = [...new Set(requestedIds)];
    const active = this.activeBackgroundJob && targetIds.includes(this.activeBackgroundJob.jobId)
      ? this.activeBackgroundJob
      : undefined;
    const done = !active
      ? this.recentBackgroundJobs.find((j) => targetIds.includes(j.jobId) && j.status === 'done')
      : undefined;

    if (done) {
      return this.ok('watch.await', { joined: true, alreadyDone: true, job: done });
    }
    if (!active) {
      return this.bad('watch.await', `unknown background flow job: ${targetIds.join(', ')}`);
    }

    if (signal?.aborted) {
      return {
        tool: 'watch.await',
        effectStatus: 'unobservable',
        controlStatus: 'cancelled',
        reason: 'cancelled',
        data: { joined: false, job: active.summary },
        hud: this.hud(),
      };
    }

    const maxTicks = typeof args.maxTicks === 'number' ? args.maxTicks : 600;
    const startTick = this.worldStore.serverTick;

    const outcome = await new Promise<'done' | 'timeout' | 'cancelled'>((resolve) => {
      let settled = false;
      const finish = (how: 'done' | 'timeout' | 'cancelled') => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        unsubTick();
        signal?.removeEventListener('abort', onAbort);
        resolve(how);
      };
      const onAbort = () => finish('cancelled');
      const unsubTick = this.eventBus.on('self_tick', (frame) => {
        if (frame.tick - startTick >= maxTicks) finish('timeout');
      });
      const timer = setTimeout(() => finish('timeout'), Math.max(50, maxTicks * 50));
      signal?.addEventListener('abort', onAbort, { once: true });
      void active.promise.then(() => finish('done'), () => finish('done'));
    });

    if (outcome === 'cancelled') {
      return {
        tool: 'watch.await',
        effectStatus: 'unobservable',
        controlStatus: 'cancelled',
        reason: 'cancelled',
        data: { joined: false, job: active.summary },
        hud: this.hud(),
      };
    }
    if (outcome === 'timeout' && active.summary.status !== 'done') {
      return {
        tool: 'watch.await',
        effectStatus: 'fail',
        controlStatus: 'interrupted',
        reason: 'budget_exceeded',
        reasonDetail: `join timed out after ${maxTicks} ticks; job ${active.jobId} still running`,
        data: {
          joined: false,
          job: {
            ...active.summary,
            elapsedTicks: Math.max(0, this.worldStore.serverTick - active.startedTick),
          },
        },
        hud: this.hud(),
      };
    }
    return this.ok('watch.await', { joined: true, alreadyDone: false, job: active.summary });
  }

  private dispatchBlueprintQuery(args: Record<string, unknown>): Record<string, unknown> {
    try {
      let compiled;
      let compact;
      let unknownCount: number | undefined;
      let captureOrigin: Vec3 | undefined;

      if (args.capture && typeof args.capture === 'object') {
        const cap = args.capture as { from: Vec3; to: Vec3; maxDim?: number };
        const captured = captureWorldBlueprint(
          (pos) => {
            const fact = this.worldStore.blockAt(pos);
            return isUnknown(fact) ? undefined : fact.value;
          },
          cap.from,
          cap.to,
          cap.maxDim ?? 32,
        );
        compiled = captured.compiled;
        compact = captured.compact;
        unknownCount = captured.unknownCount;
        captureOrigin = captured.origin;
      } else {
        compiled = resolveBlueprintInput(args as BlueprintSourceInput);
        try {
          compact = gridToLayerBlueprint(compiled.grid);
        } catch {
          // Very large multi-state schematics (>86 unique states) skip inline Layer DSL encoding.
        }
      }

      const invCounts = this.worldStore.inventoryCounts();
      const missingInInventory: Record<string, number> = {};
      for (const [blockId, needed] of Object.entries(compiled.materials)) {
        const have = invCounts.get(normalizeId(blockId)) ?? 0;
        if (have < needed) missingInInventory[blockId] = needed - have;
      }

      const title = typeof args.name === 'string' && args.name.trim()
        ? args.name.trim()
        : typeof args.file === 'string'
          ? path.basename(args.file, path.extname(args.file))
          : 'blueprint';

      let savedTo: string | undefined;
      if (typeof args.saveTo === 'string' && args.saveTo.trim()) {
        savedTo = path.resolve(args.saveTo.trim());
        fs.mkdirSync(path.dirname(savedTo), { recursive: true });
        const payload = compact
          ? { name: title, dims: compiled.dims, blockCount: compiled.blockCount, materials: compiled.materials, palette: compact.palette, layers: compact.layers }
          : { name: title, dims: compiled.dims, blockCount: compiled.blockCount, materials: compiled.materials, grid: compiled.grid };
        fs.writeFileSync(savedTo, JSON.stringify(payload, null, 2));
      }

      let imagePath: string | undefined;
      let images: string[] | undefined;
      if (args.renderImage === true) {
        imagePath = `/tmp/mc-agent-blueprint-${Date.now()}-${Math.random().toString(36).slice(2, 7)}.png`;
        renderBlueprintViewsPng(compiled.grid, imagePath, { name: title });
        if (fs.existsSync(imagePath)) {
          images = [fs.readFileSync(imagePath).toString('base64')];
        }
      }

      return {
        ...this.ok('obs.blueprint', {
          name: title,
          dims: compiled.dims,
          blockCount: compiled.blockCount,
          materials: compiled.materials,
          missingInInventory,
          readyToBuild: Object.keys(missingInInventory).length === 0,
          ...(captureOrigin ? { origin: captureOrigin } : {}),
          ...(unknownCount !== undefined ? { unknownCount } : {}),
          ...(compact && compiled.blockCount <= 600 ? { palette: compact.palette, layers: compact.layers } : {}),
          ...(savedTo ? { savedTo } : {}),
          ...(imagePath ? { imagePath } : {}),
        }),
        ...(images ? { _images: images } : {}),
      };
    } catch (e) {
      return this.bad('obs.blueprint', String((e as Error)?.message ?? e));
    }
  }

  private dispatchFlowLib(name: string, args: Record<string, unknown>): Record<string, unknown> {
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
        const scope: FlowScope = args.scope === 'global' ? 'global' : 'session';
        if (args.guard && typeof args.guard === 'object') {
          const guardInput = args.guard as GuardTemplate;
          if (!guardInput.name?.startsWith('lib.guard.')) return this.bad(name, 'guard name must start with lib.guard.');
          try {
            const normalized = this.validator().validateGuard(guardInput);
            const saved = this.library.defineGuard(normalized, scope);
            return this.ok(name, { name: saved.name, kind: 'guard', scope: saved.scope });
          } catch (e) {
            return this.bad(name, String((e as Error)?.message ?? e));
          }
        }
        const program = this.programFrom(args);
        if (!program) return this.bad(name, 'program or guard required');
        if (!program.name?.startsWith('lib.agent.')) return this.bad(name, 'program name must start with lib.agent.');
        try {
          const normalized = this.validator().validate(program);
          const candidate = this.candidateActive(normalized.name!, normalized);
          const invalid = this.validateCandidate(candidate);
          if (invalid) return this.bad(name, invalid);
          const saved = this.library.define({
            name: normalized.name!,
            description: normalized.description,
            params: normalized.params,
            preconditions: normalized.preconditions,
            postconditions: normalized.postconditions,
            steps: normalized.steps,
            budget: normalized.budget,
          }, scope);
          this.syncActiveFlows();
          return this.ok(name, { name: saved.name, scope: saved.scope });
        } catch (e) {
          return this.bad(name, String((e as Error)?.message ?? e));
        }
      }
      case 'flow.remove': {
        const flowName = String(args.name);
        const scope = args.scope === 'session' || args.scope === 'global' ? args.scope : undefined;
        if (this.runningFlows.has(flowName)) {
          return this.bad(name, `flow ${flowName} is currently running`);
        }
        if (this.library.isBuiltin(flowName) || this.library.isBuiltinGuard(flowName)) {
          return this.bad(name, `cannot remove built-in ${flowName}`);
        }
        if (this.library.getGuard(flowName, scope) && !this.library.get(flowName, scope)) {
          const removed = this.library.removeGuard(flowName, scope);
          if (!removed.removed) return this.bad(name, `unknown guard ${flowName}`);
          return this.ok(name, { name: flowName, kind: 'guard', removed: true, scope: removed.scope });
        }
        if (!this.library.get(flowName, scope)) return this.bad(name, `unknown flow ${flowName}`);
        // If removing completely leaves no fallback definition, check dependents & session rules.
        const fallback = scope === 'session'
          ? this.library.get(flowName, 'global')?.program
          : scope === 'global'
            ? this.library.get(flowName, 'session')?.program
            : undefined;
        if (!fallback && this.kernel.sessionRules.requiredFlows().includes(flowName)) {
          return this.bad(name, `flow ${flowName} is required by a session rule`);
        }
        const invalid = this.validateCandidate(this.candidateActive(flowName, fallback));
        if (invalid) return this.bad(name, invalid);
        const removed = this.library.remove(flowName, scope);
        if (!removed.removed) return this.bad(name, `unknown flow ${flowName}`);
        this.syncActiveFlows();
        return this.ok(name, { name: flowName, removed: true, scope: removed.scope });
      }
      case 'flow.list': {
        const scope = args.scope === 'session' || args.scope === 'global' || args.scope === 'std'
          ? (args.scope as ResolvedFlowScope)
          : undefined;
        return this.ok(name, {
          actions: this.library.summary(scope),
          guards: this.library.guardSummary(scope),
          jobs: this.recentBackgroundJobs,
        });
      }
      case 'flow.inspect': {
        const flowName = String(args.name);
        const scope = args.scope === 'session' || args.scope === 'global' || args.scope === 'std'
          ? (args.scope as ResolvedFlowScope)
          : undefined;
        const stored = this.library.get(flowName, scope);
        if (stored) {
          const jsonDepth = (v: unknown, d = 0): number => {
            if (d > 24 || !v || typeof v !== 'object') return d;
            let max = d;
            for (const child of Object.values(v as Record<string, unknown>)) {
              const cd = jsonDepth(child, d + 1);
              if (cd > max) max = cd;
              if (max > 24) return max;
            }
            return max;
          };
          if (jsonDepth(stored) > 20) {
            return this.ok(name, {
              flow: {
                name: stored.name,
                scope: stored.scope,
                ...(stored.program.description ? { description: stored.program.description } : {}),
                ...(stored.program.params ? { params: stored.program.params } : {}),
                ...(stored.program.budget ? { budget: stored.program.budget } : {}),
                stepCount: stored.program.steps.length,
                programJson: JSON.stringify(stored.program),
              },
            });
          }
          return this.ok(name, { flow: stored });
        }
        const gStored = this.library.getGuard(flowName, scope);
        if (!gStored) return this.bad(name, `unknown flow or guard ${flowName}`);
        return this.ok(name, { guard: gStored });
      }
      default:
        return this.bad(name, `unknown flow op ${name}`);
    }
  }

  private async captureMemoryImage(
    capture: 'auto' | 'pov' | 'overview' | 'none' | undefined,
    imageFile: string | undefined,
    isUpdate: boolean,
  ): Promise<{ image?: WorldMemoryImageInput | null; warning?: string }> {
    if (imageFile) {
      if (!fs.existsSync(imageFile)) {
        throw new Error(`imageFile not found: ${imageFile}`);
      }
      return { image: { bytes: fs.readFileSync(imageFile), source: 'file' } };
    }
    if (capture === 'none') {
      return { image: null };
    }
    // Preserve existing image on update when capture mode is omitted.
    if (capture === undefined && isUpdate) {
      return { image: undefined };
    }
    const mode = capture ?? 'auto';
    if ((mode === 'pov' || mode === 'auto') && this.bodyPort instanceof ClientModBodyAdapter) {
      const vision = this.bodyPort;
      const frame = await Promise.race([
        vision.readFrame({ capture: true, low: true }).then((raw) => asFrame(raw)).catch(() => undefined),
        new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), 500)),
      ]);
      if (frame?.image) {
        return { image: { bytes: Buffer.from(frame.image, 'base64'), source: 'pov' } };
      }
      if (mode === 'pov') {
        return { image: undefined, warning: 'pov frame unavailable; saved entry without image' };
      }
    } else if (mode === 'pov') {
      return { image: undefined, warning: 'pov capture requires client-mod backend; saved entry without image' };
    }

    // Fallback or explicit 'overview': render a compact local overview map PNG.
    try {
      const look = await this.projector.projectLook({ detail: 'overviewMap', radius: 32, renderImage: true });
      if (!isUnknown(look) && look.value.imagePath && fs.existsSync(look.value.imagePath)) {
        const bytes = fs.readFileSync(look.value.imagePath);
        try { fs.unlinkSync(look.value.imagePath); } catch {}
        return { image: { bytes, source: 'overview' } };
      }
    } catch {
      /* overview capture unavailable offline/underground; save text memory cleanly */
    }
    return { image: undefined };
  }

  private async dispatchMemory(name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
    try {
      switch (name) {
        case 'memory.put': {
          const self = this.worldStore.self?.value;
          const dim = typeof args.dim === 'string' ? args.dim : (self?.dimension ?? 'minecraft:overworld');
          const pos: Vec3 = Array.isArray(args.pos) && args.pos.length === 3
            ? [Number(args.pos[0]), Number(args.pos[1]), Number(args.pos[2])]
            : (self ? [Math.round(self.pos[0] * 10) / 10, Math.round(self.pos[1] * 10) / 10, Math.round(self.pos[2] * 10) / 10] : [0, 0, 0]);
          const tick = this.worldStore.serverTick;
          const idArg = typeof args.id === 'string' ? args.id : undefined;
          const isUpdate = idArg ? !!this.memory.get(idArg) : false;
          const { image, warning } = await this.captureMemoryImage(
            args.capture as 'auto' | 'pov' | 'overview' | 'none' | undefined,
            typeof args.imageFile === 'string' ? args.imageFile : undefined,
            isUpdate,
          );
          const entry = this.memory.put({
            ...(idArg ? { id: idArg } : {}),
            title: String(args.title),
            note: String(args.note),
            tags: Array.isArray(args.tags) ? args.tags.map(String) : undefined,
            dim,
            pos,
            tick,
          }, image);
          return this.ok(name, {
            worldId: this.memory.worldId,
            entry,
            ...(warning ? { warning } : {}),
          });
        }
        case 'memory.list': {
          const self = this.worldStore.self?.value;
          const explicitNear = Array.isArray(args.near) && args.near.length === 3
            ? ([Number(args.near[0]), Number(args.near[1]), Number(args.near[2])] as Vec3)
            : undefined;
          const radius = typeof args.radius === 'number' ? args.radius : undefined;
          const near = explicitNear ?? (radius !== undefined && self ? self.pos : undefined);
          const items = this.memory.list({
            ...(typeof args.query === 'string' ? { query: args.query } : {}),
            ...(Array.isArray(args.tags) ? { tags: args.tags.map(String) } : {}),
            ...(typeof args.dim === 'string' ? { dim: args.dim } : {}),
            ...(near ? { near } : {}),
            ...(radius !== undefined ? { radius } : {}),
            ...(typeof args.limit === 'number' ? { limit: args.limit } : {}),
          });
          // Attach live distance hint for same-dimension items even when not sorting by near.
          if (!near && self) {
            for (const item of items) {
              if (item.dim === self.dimension) {
                const dx = item.pos[0] - self.pos[0];
                const dy = item.pos[1] - self.pos[1];
                const dz = item.pos[2] - self.pos[2];
                item.dist = Number(Math.sqrt(dx * dx + dy * dy + dz * dz).toFixed(1));
              }
            }
          }
          return this.ok(name, {
            worldId: this.memory.worldId,
            count: items.length,
            memories: items,
          });
        }
        case 'memory.get': {
          const entry = this.memory.get(String(args.id));
          if (!entry) return this.bad(name, `unknown memory ${String(args.id)}`);
          const { imageAbsPath, ...publicEntry } = entry;
          const includeImage = args.includeImage !== false;
          let images: string[] | undefined;
          if (includeImage && imageAbsPath && fs.existsSync(imageAbsPath)) {
            try {
              images = [fs.readFileSync(imageAbsPath).toString('base64')];
            } catch {
              /* unreadable image file should not break text retrieval */
            }
          }
          return {
            ...this.ok(name, {
              worldId: this.memory.worldId,
              entry: publicEntry,
              imageAttached: Boolean(images && images.length > 0),
            }),
            ...(images ? { _images: images } : {}),
          };
        }
        case 'memory.delete': {
          const deleted = this.memory.delete(String(args.id));
          if (!deleted) return this.bad(name, `unknown memory ${String(args.id)}`);
          return this.ok(name, { worldId: this.memory.worldId, id: String(args.id), deleted: true });
        }
        default:
          return this.bad(name, `unknown memory op ${name}`);
      }
    } catch (e) {
      return this.bad(name, String((e as Error)?.message ?? e));
    }
  }

  private dispatchKnowledge(name: string, args: Record<string, unknown>): Record<string, unknown> {
    try {
      switch (name) {
        case 'knowledge.put': {
          const entry = this.knowledge.put({
            ...(typeof args.id === 'string' ? { id: args.id } : {}),
            title: String(args.title),
            ...(typeof args.when === 'string' ? { when: args.when } : {}),
            tags: Array.isArray(args.tags) ? args.tags.map(String) : undefined,
            content: String(args.content),
          });
          return this.ok(name, { entry });
        }
        case 'knowledge.list': {
          const items = this.knowledge.list({
            ...(typeof args.query === 'string' ? { query: args.query } : {}),
            ...(Array.isArray(args.tags) ? { tags: args.tags.map(String) } : {}),
            ...(typeof args.limit === 'number' ? { limit: args.limit } : {}),
          });
          return this.ok(name, {
            count: items.length,
            entries: items,
          });
        }
        case 'knowledge.get': {
          const entry = this.knowledge.get(String(args.id));
          if (!entry) return this.bad(name, `unknown knowledge ${String(args.id)}`);
          return this.ok(name, { entry });
        }
        case 'knowledge.delete': {
          const deleted = this.knowledge.delete(String(args.id));
          if (!deleted) return this.bad(name, `unknown knowledge ${String(args.id)}`);
          return this.ok(name, { id: String(args.id), deleted: true });
        }
        case 'knowledge.spec': {
          const specName = typeof args.name === 'string' ? args.name : 'flow-ir-spec';
          const spec = this.knowledge.getSpec(specName);
          if (!spec) {
            return this.bad(name, `unknown spec ${specName}; available: [${this.knowledge.listSpecs().map((s) => s.name).join(', ')}]`);
          }
          return this.ok(name, spec);
        }
        default:
          return this.bad(name, `unknown knowledge op ${name}`);
      }
    } catch (e) {
      return this.bad(name, String((e as Error)?.message ?? e));
    }
  }

  private async runTracked(
    name: string,
    program: FlowProgram,
    params: Record<string, unknown>,
    report: 'detail' | 'compact',
    budget?: Partial<FlowBudget>,
    guards?: unknown[],
    execution?: FlowExecution,
  ) {
    this.runningFlows.add(name);
    try {
      return await this.flow.run(program, params, report, budget, this.hud(), 3, guards, execution);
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

  private validator(): StaticValidator {
    const active = this.library.activePrograms();
    const byName = new Map(active.map((v) => [v.program.name!, v.program]));
    return new StaticValidator(
      new Set([...this.invoker.names, ...byName.keys()]),
      (name) => byName.get(name),
      (name) => this.library.getGuard(name)?.template,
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
}

function isBodyOp(opName: string): boolean {
  return opName === 'flow.run'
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
  const dataDir = process.env.MCAGENT_DATA_DIR ?? path.join(process.cwd(), '.mc-agent');
  return {
    username: process.env.MC_USER ?? 'Bot',
    dataDir,
    ...(process.env.MCAGENT_WORLD_ID ? { worldId: process.env.MCAGENT_WORLD_ID } : {}),
    ...(process.env.MCAGENT_FLOWS ? { flowsPath: process.env.MCAGENT_FLOWS } : {}),
    ...(process.env.MCAGENT_KNOWLEDGE ? { knowledgePath: process.env.MCAGENT_KNOWLEDGE } : {}),
    autoJoin: (process.env.MCAGENT_CONTROL ?? 'mineflayer') !== 'client-mod',
  };
}
