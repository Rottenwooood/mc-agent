// The one v2 ResidentRuntime (spec §9.3). It owns every cursor, store, guard scope,
// watcher, flow and tool registration; no module-level mutable state is used.

import type {
  ActionBudget,
  AmbientHud,
  BodyPort,
  FlowBudget,
  FlowProgram,
  ProjectionConfig,
  ReflexExecutor,
  SurvivalRuleConfig,
  TagSelector,
  WalkProfile,
  WorldPort,
} from '@mc-agent/schema';
import { paramSchemaToJsonSchema } from '@mc-agent/schema';
import { EventBus, ObservationProjector, WorldStore } from '@mc-agent/world/v2';
import { DEFAULT_SURVIVAL_RULES, KernelRuntime, LeaseBusyError, LeaseStepAbortedError } from '@mc-agent/kernel';
import { KernelActionInvoker, FlowEvaluator, StaticValidator, STDLIB_FLOWS } from '@mc-agent/flow';
import { ActionLibrary, SkillLibrary } from '@mc-agent/knowledge';
import { ToolRegistry, type ToolDef } from '@mc-agent/interfaces-mcp';
import { ObserverWorldPort } from '@mc-agent/adapters-observer';
import { ClientModBodyAdapter } from '@mc-agent/adapters-client-mod';
import { MineflayerBodyAdapter } from '@mc-agent/adapters-mineflayer';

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

const object = (
  properties: Record<string, unknown> = {},
  required: string[] = [],
): Record<string, unknown> => ({ type: 'object', properties, required, additionalProperties: true });

const vec3 = { type: 'array', items: { type: 'number' }, minItems: 3, maxItems: 3 };
const target = {
  type: 'object',
  description: 'Target: {kind:"cell",pos:[x,y,z]}, {kind:"block",match:{kind:"block",id:"minecraft:..."},radius?:n}, or {kind:"object",handle:"obj:..."}',
  additionalProperties: true,
};
const aimTarget = {
  description: 'A yaw/pitch pair, an explicit float Vec3, or a Target resolved to its cell center.',
  oneOf: [
    vec3,
    { type: 'object', properties: { yaw: { type: 'number' }, pitch: { type: 'number' } }, required: ['yaw', 'pitch'], additionalProperties: false },
    { type: 'object', properties: { pos: vec3 }, required: ['pos'], additionalProperties: false },
    { ...target, required: ['kind'] },
  ],
};
const report = { enum: ['detail', 'compact'], default: 'detail' };

function flowSchema(program: FlowProgram | undefined): Record<string, unknown> {
  const props = Object.fromEntries(Object.entries(program?.params ?? {}).map(([k, v]) => [k, paramSchemaToJsonSchema(v)]));
  const required = Object.entries(program?.params ?? {}).filter(([, v]) => (v as { required?: boolean }).required === true).map(([k]) => k);
  return object({ ...props, report }, required);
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
  private started = false;
  private stopped = false;
  private toolSignature = '';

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
    this.kernel = new KernelRuntime({
      store: this.worldStore,
      body: bodyPort,
      selfName: config.username,
      projector: this.projector,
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
    this.invoker = new KernelActionInvoker(this.kernel.l1, this.worldStore);
    this.flow = new FlowEvaluator({
      store: this.worldStore,
      actions: this.invoker,
      guards: this.kernel.guards,
      lease: this.kernel.lease,
      hud: this.projector.buildHud(),
      internalScope: (fn) => this.kernel.l1.runInternal(fn),
      ...(config.flowHardLimit ? { hardLimit: config.flowHardLimit } : {}),
    });
    this.library = ActionLibrary.load(config.actionsPath);
    for (const program of Object.values(STDLIB_FLOWS)) this.library.installBuiltin(program);
    this.skills = SkillLibrary.load(config.skillsPath);
    this.installStaticTools();
    this.syncDynamicTools();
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

  /** Publish only active versions; the signature includes the exact version and spec. */
  syncDynamicTools(): boolean {
    const allActive = this.library.activePrograms();
    const active = allActive.filter((v) => (v.program.name ?? '').startsWith('lib.'));
    const sig = active
      .map((v) => `${v.program.name}@${v.version}:${JSON.stringify(v.program)}`)
      .sort()
      .join('\n');
    if (sig === this.toolSignature) return false;
    // Publish a complete active set atomically; validation sees every sibling definition
    // regardless of archive order, and a failure leaves the previous set untouched.
    this.flow.replaceFlows(allActive.map((v) => v.program));
    const activeNames = new Set(active.map((v) => v.program.name!));
    for (const t of this.registry.list()) {
      if (t.name.startsWith('lib.') && !activeNames.has(t.name)) this.registry.unregister(t.name);
    }
    for (const v of active) this.registry.register(this.makeLibTool(v.program, v.version));
    this.toolSignature = sig;
    return true;
  }

  async call(name: string, args: Record<string, unknown> = {}): Promise<unknown> {
    if (this.stopped) {
      this.kernel.l1.noteDelivery();
      return { tool: name, effectStatus: 'unobservable', controlStatus: 'cancelled', reason: 'cancelled', reasonDetail: 'resident stopped', hud: this.hud() };
    }
    const tool = this.registry.get(name);
    if (!tool) {
      this.kernel.l1.noteDelivery();
      return { tool: name, effectStatus: 'unobservable', controlStatus: 'blocked', reason: 'precondition_failed', reasonDetail: `unknown tool ${name}`, hud: this.hud() };
    }
    if (this.kernel.reflex.current.active && isBodyTool(name)) {
      this.kernel.l1.noteDelivery();
      return {
        tool: name,
        effectStatus: 'unobservable',
        controlStatus: 'blocked',
        reason: 'precondition_failed',
        reasonDetail: 'body busy: reflex in progress',
        hud: this.hud(),
      };
    }
    try {
      const result = await this.kernel.l1.runExternal(async () => await tool.handler(args));
      this.kernel.l1.noteDelivery();
      return result;
    } catch (e) {
      this.kernel.l1.noteDelivery();
      if (e instanceof LeaseBusyError) {
        return {
          tool: name,
          effectStatus: 'unobservable',
          controlStatus: 'blocked',
          reason: 'precondition_failed',
          reasonDetail: e.message,
          hud: this.hud(),
        };
      }
      if (e instanceof LeaseStepAbortedError) {
        return {
          tool: name,
          effectStatus: 'unobservable',
          controlStatus: e.reason === 'cancelled' ? 'cancelled' : 'interrupted',
          reason: e.reason,
          reasonDetail: e.detail ?? 'action aborted before dispatch',
          hud: this.hud(),
        };
      }
      return {
        tool: name,
        effectStatus: 'unobservable',
        controlStatus: 'blocked',
        reason: 'backend_error',
        reasonDetail: String((e as Error)?.message ?? e),
        hud: this.hud(),
      };
    }
  }

  private installStaticTools(): void {
    const defs: ToolDef[] = [
      this.actionTool('obs.look', 'Look at the local world at brief/standard/voxel LOD.', object({ detail: { enum: ['brief', 'standard', 'voxel'], default: 'standard' }, radius: { type: 'integer' }, height: { type: 'integer' }, focus: { enum: ['general', 'mining', 'building', 'combat', 'farming'], default: 'general' }, filter: { type: 'object', additionalProperties: true }, maxChars: { type: 'integer' } })),
      this.actionTool('obs.inventory', 'Read the authoritative player inventory.', object({ detail: { enum: ['summary', 'slots'], default: 'summary' } })),
      this.actionTool('obs.inspect', 'Inspect one block, entity or the open window.', object({ target: { type: 'object', additionalProperties: true } }, ['target'])),
      this.actionTool('obs.raycast', 'Raycast from the eye along the view.', object({ maxDistance: { type: 'number' } })),
      this.actionTool('obs.recipes', 'Read recipes and a crafting plan for one item.', object({ item: { type: 'string' }, includeSmelting: { type: 'boolean' }, recipeIndex: { type: 'integer', minimum: 0 }, preferIngredients: { type: 'array', items: { type: 'string' } } }, ['item'])),
      this.actionTool('obs.memory', 'Query discovered resources, structures and waypoints.', object({ query: { type: 'string' }, kind: { enum: ['resource', 'structure', 'waypoint', 'terrain'] }, radius: { type: 'number' }, includeStale: { type: 'boolean' } })),

      this.actionTool('body.motion.aim', 'Aim at yaw/pitch, a float Vec3, or a Target.', object({ target: aimTarget }, ['target'])),
      this.actionTool('body.motion.steer', 'Apply movement controls for bounded ticks.', object({ controls: { type: 'object', additionalProperties: true }, ticks: { type: 'integer', default: 100 }, until: { type: 'object', additionalProperties: true }, budget: this.actionBudgetSchema() }, ['controls'])),
      this.actionTool('body.motion.walk', 'Walk to a target without digging or placing.', object({ target, range: { type: 'number', default: 1 }, profile: { type: 'object', additionalProperties: true }, maxNodes: { type: 'integer', minimum: 1 }, thinkTimeoutMs: { type: 'integer', minimum: 1 }, budget: this.actionBudgetSchema() }, ['target'])),
      this.actionTool('body.motion.track', 'Track an entity for bounded ticks.', object({ entityId: { type: 'integer' }, ticks: { type: 'integer', default: 100 }, until: { type: 'object', additionalProperties: true }, budget: this.actionBudgetSchema() }, ['entityId'])),
      this.actionTool('body.motion.stop', 'Hard-stop all body motion and item use.', object()),
      this.actionTool('body.hand.select', 'Select a hotbar slot 0..8.', object({ slot: { type: 'integer', minimum: 0, maximum: 8 } }, ['slot'])),
      this.actionTool('body.hand.mine', 'Mine the exact block position with strict line of sight.', object({ pos: vec3, face: { enum: ['north', 'east', 'south', 'west', 'up', 'down'] }, budget: this.actionBudgetSchema() }, ['pos'])),
      this.actionTool('body.hand.use_block', 'Use the block at the exact position.', object({ pos: vec3, face: { enum: ['north', 'east', 'south', 'west', 'up', 'down'] }, hitUv: { type: 'array', items: { type: 'number' }, minItems: 2, maxItems: 2 }, hand: { enum: ['main', 'off'] }, sneak: { type: 'boolean' } }, ['pos'])),
      this.actionTool('body.hand.use_entity', 'Use/interact with an entity.', object({ entityId: { type: 'integer' }, hand: { enum: ['main', 'off'] }, sneak: { type: 'boolean' } }, ['entityId'])),
      this.actionTool('body.hand.attack', 'Attack an entity.', object({ entityId: { type: 'integer' } }, ['entityId'])),
      this.actionTool('body.hand.hold', 'Hold a hand item for bounded ticks.', object({ hand: { enum: ['main', 'off'], default: 'main' }, ticks: { type: 'integer', default: 100 }, until: { type: 'object', additionalProperties: true }, budget: this.actionBudgetSchema() })),

      this.actionTool('body.window.click', 'Click one container slot with a native click mode.', object({ menuSlot: { type: 'integer' }, mode: { enum: ['left', 'right', 'shift_left', 'shift_right', 'swap_hotbar', 'drop_one', 'drop_stack'] }, hotbar: { type: 'integer' } }, ['menuSlot', 'mode'])),
      this.actionTool('body.window.button', 'Press a container button.', object({ buttonId: { type: 'integer' } }, ['buttonId'])),
      this.actionTool('body.window.rename', 'Rename the current item/window.', object({ text: { type: 'string' } }, ['text'])),
      this.actionTool('body.window.trade', 'Select a villager trade index.', object({ index: { type: 'integer' } }, ['index'])),
      this.actionTool('body.window.close', 'Close the open window and settle the cursor.', object({ onCursorFull: { enum: ['abort', 'drop'], default: 'abort' } })),
      this.actionTool('body.session.state', 'Read body connection state.', object()),
      this.actionTool('body.session.join', 'Join the configured Minecraft server.', object({ host: { type: 'string' }, port: { type: 'integer' }, username: { type: 'string' }, version: { type: 'string' } })),
      this.actionTool('body.session.leave', 'Leave the server.', object()),
      this.actionTool('body.session.respawn', 'Respawn the body.', object()),
      this.actionTool('body.session.chat', 'Send chat.', object({ message: { type: 'string' } }, ['message'])),
      this.actionTool('body.session.command', 'Send a chat command (with or without slash).', object({ command: { type: 'string' } }, ['command'])),

      this.actionTool('watch.add', 'Register a predicate/timer/at_tick/any_of watch.', object({ id: { type: 'string' }, spec: { type: 'object', additionalProperties: true }, policy: { enum: ['notify', 'preempt'], default: 'notify' }, once: { type: 'boolean', default: true } }, ['id', 'spec'])),
      this.actionTool('watch.remove', 'Remove one watch or all watches.', object({ id: { type: 'string' } })),
      this.actionTool('watch.list', 'List active watches.', object()),
      this.actionTool('watch.await', 'Wait for watches or an expression with a tick budget.', object({ ids: { type: 'array', items: { type: 'string' } }, until: { type: 'object', additionalProperties: true }, maxTicks: { type: 'integer' }, guards: { type: 'array', items: { type: 'object', additionalProperties: true } } }, ['maxTicks'])),

      ...this.l2Tools(),
      this.flowRunTool(),
      this.flowTool('flow.validate', 'Statically validate a FlowProgram without executing it.'),
      this.flowTool('flow.define', 'Define a lib.agent.* FlowProgram as a draft; it is not callable until promoted.'),
      this.flowTool('flow.list', 'List action-library versions, gates and active versions.'),
      this.flowTool('flow.inspect', 'Inspect one library action and version.'),
      this.flowTool('flow.test', 'Run a draft/active FlowProgram and record online evidence.'),
      this.flowTool('flow.promote', 'Evaluate the gate and promote a draft version.'),
      this.flowTool('flow.rollback', 'Restore the previous superseded version.'),
      this.flowTool('flow.retire', 'Retire the active version without deleting history.'),

      this.skillTool('skill.write', 'Write or replace a text skill note.', object({ name: { type: 'string' }, description: { type: 'string' }, tags: { type: 'array', items: { type: 'string' } }, text: { type: 'string' } }, ['name', 'text'])),
      this.skillTool('skill.list', 'List text skill notes.', object({ query: { type: 'string' } })),
      this.skillTool('skill.read', 'Read one text skill note.', object({ name: { type: 'string' } }, ['name'])),
    ];
    for (const d of defs) this.registry.register(d);
  }

  private actionTool(name: string, description: string, inputSchema: Record<string, unknown>): ToolDef {
    return {
      name,
      title: name,
      description,
      inputSchema,
      handler: async (args) => {
        if (name === 'body.session.state') {
          const state = await this.bodyPort.session.state();
          return { tool: name, effectStatus: 'pass', controlStatus: 'completed', data: state, hud: this.hud() };
        }
        if (name.startsWith('act.')) return this.invoker.invoke(name, args, { report: args.report === 'compact' ? 'compact' : 'detail' });
        return this.invoker.invoke(name, args);
      },
    };
  }

  private l2Tools(): ToolDef[] {
    const item = { anyOf: [{ type: 'string' }, { type: 'object', additionalProperties: true }] };
    const itemStack = object({ item: { type: 'string' }, count: { type: 'integer', minimum: 1, maximum: 64 }, metaFilter: { type: 'object', additionalProperties: true } }, ['item']);
    const ab = this.actionBudgetSchema();
    const tools: Array<[string, string, Record<string, unknown>]> = [
      ['act.nav.goto', 'Walk to a semantic target.', object({ target, range: { type: 'number' }, allowMine: { type: 'boolean' }, allowBridge: { type: 'boolean' }, bridgeBlocks: item, profile: { type: 'object', additionalProperties: true }, maxSteps: { type: 'integer' }, maxNodes: { type: 'integer', minimum: 1 }, thinkTimeoutMs: { type: 'integer', minimum: 1 }, budget: ab, report }, ['target'])],
      ['act.inv.equip', 'Equip the best tool for a block/item.', object({ item, dest: { enum: ['hand', 'offhand', 'head', 'chest', 'legs', 'feet'] }, invSlot: { type: 'integer', minimum: 0, maximum: 40 }, bestFor: target, prefer: { type: 'array', items: { type: 'string' } }, budget: ab, report })],
      ['act.inv.distribute', 'Distribute items across inventory slots exactly.', object({ item: { type: 'string' }, layout: { type: 'array', minItems: 1, items: object({ slot: { type: 'integer', minimum: 0, maximum: 35 }, count: { type: 'integer', minimum: 0, maximum: 64 } }, ['slot', 'count']) }, clearOthers: { type: 'boolean' }, budget: ab, report }, ['item', 'layout'])],
      ['act.inv.collect', 'Walk over and collect nearby drops.', object({ radius: { type: 'number' }, filter: { type: 'string' }, maxPickups: { type: 'integer' }, budget: ab, report })],
      ['act.inv.transfer', 'Deposit/withdraw between inventory and a container.', object({ target, items: { type: 'array', minItems: 1, items: itemStack }, direction: { enum: ['deposit', 'withdraw'] }, budget: ab, report }, ['target', 'items', 'direction'])],
      ['act.block.mine', 'Mine one target block with the best tool.', object({ target, autoApproach: { type: 'boolean' }, allowModifyApproach: { type: 'boolean' }, breakThrough: { type: 'boolean' }, equipBest: { type: 'boolean' }, budget: ab, report }, ['target'])],
      ['act.block.place', 'Place a block at a target cell.', object({ target, block: { anyOf: [{ type: 'string' }, { type: 'object', additionalProperties: true }] }, autoApproach: { type: 'boolean' }, replaceExisting: { type: 'boolean' }, sneak: { type: 'boolean' }, selfOverlap: { enum: ['retreat', 'abort'] }, budget: ab, report }, ['target', 'block'])],
      ['act.work.craft', 'Craft a recipe, opening a table when required.', object({ item: { type: 'string' }, count: { type: 'integer', minimum: 1 }, table: target, autoPlaceTable: { type: 'boolean' }, recipeIndex: { type: 'integer', minimum: 0 }, preferIngredients: { type: 'array', items: { type: 'string' } }, budget: ab, report }, ['item'])],
      ['act.work.smelt_load', 'Load a furnace with input and fuel and register a watch.', object({ target, input: itemStack, fuel: itemStack, watch: { anyOf: [{ type: 'boolean', enum: [false] }, object({ id: { type: 'string' }, policy: { enum: ['notify', 'preempt'] } })] }, mode: { enum: ['add', 'ensure_at_least'] }, budget: ab, report }, ['target'])],
      ['act.work.smelt_take', 'Take furnace output and optionally refuel.', object({ target, takeOutput: { type: 'boolean' }, takeInput: { type: 'boolean' }, takeFuel: { type: 'boolean' }, budget: ab, report }, ['target'])],
      ['act.work.enchant', 'Enchant at an enchanting table.', object({ target, item: { type: 'string' }, lapis: { type: 'string' }, option: { type: 'integer' }, budget: ab, report }, ['target'])],
      ['act.work.anvil', 'Combine/rename at an anvil.', object({ target, item: { type: 'string' }, material: { type: 'string' }, name: { type: 'string' }, count: { type: 'integer' }, budget: ab, report }, ['target'])],
      ['act.work.trade', 'Execute a villager trade.', object({ target, entityId: { type: 'integer' }, index: { type: 'integer' }, budget: ab, report }, ['index'])],
      ['act.farm.till', 'Till a soil target.', object({ target, budget: ab, report }, ['target'])],
      ['act.farm.plant', 'Plant a seed on a soil target.', object({ target, seed: { type: 'string' }, face: { enum: ['north', 'east', 'south', 'west', 'up', 'down'] }, expectBlock: { type: 'object', additionalProperties: true }, budget: ab, report }, ['target', 'seed'])],
      ['act.farm.harvest', 'Harvest a mature crop.', object({ target, budget: ab, report }, ['target'])],
    ];
    return tools.map(([name, description, inputSchema]) => this.actionTool(name, description, inputSchema));
  }

  private flowRunTool(): ToolDef {
    return {
      name: 'flow.run',
      title: 'flow.run',
      description: 'Run an active library FlowProgram by name, or an inline program with an explicit budget.',
      inputSchema: object({
        name: { type: 'string' },
        program: { type: 'object', additionalProperties: true },
        params: { type: 'object', additionalProperties: true },
        report,
        budget: this.budgetSchema(),
      }, []),
      handler: async (args) => {
        const params = (args.params as Record<string, unknown> | undefined) ?? {};
        const budget = this.budgetFrom(args);
        if (args.program && typeof args.program === 'object') {
          return this.flow.run(args.program as FlowProgram, params, args.report === 'compact' ? 'compact' : 'detail', budget, this.hud());
        }
        if (typeof args.name !== 'string') return this.bad('flow.run', 'name or program required');
        const active = this.library.active(args.name);
        if (!active) return this.bad('flow.run', `flow ${args.name} has no active version`);
        return this.runRecorded(active.program.name!, active.version, active.program, params, args.report === 'compact' ? 'compact' : 'detail', budget);
      },
    };
  }

  private flowTool(name: string, description: string): ToolDef {
    return {
      name,
      title: name,
      description,
      inputSchema: object({
        name: { type: 'string' },
        version: { type: 'integer' },
        ...(name === 'flow.define' || name === 'flow.validate'
          ? { program: { type: 'object', additionalProperties: true } }
          : {}),
        params: { type: 'object', additionalProperties: true },
        reason: { type: 'string' },
        report,
        budget: this.budgetSchema(),
      }),
      handler: async (args) => {
        switch (name) {
          case 'flow.validate': {
            const program = this.programFrom(args);
            if (!program) return this.bad(name, 'program required');
            try {
              this.validator().validate(program);
              return this.ok(name, { valid: true, name: program.name ?? null });
            } catch (e) {
              return this.bad(name, String((e as Error)?.message ?? e));
            }
          }
          case 'flow.define': {
            const program = this.programFrom(args);
            if (!program) return this.bad(name, 'program required');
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
              });
              return this.ok(name, { name: program.name, version: v.version, status: v.status });
            } catch (e) {
              return this.bad(name, String((e as Error)?.message ?? e));
            }
          }
          case 'flow.list':
            return this.ok(name, { actions: this.library.summary() });
          case 'flow.inspect': {
            if (typeof args.name !== 'string') return this.bad(name, 'name required');
            const rec = this.library.get(args.name);
            if (!rec) return this.bad(name, `unknown flow ${args.name}`);
            const version = typeof args.version === 'number' ? this.library.version(args.name, args.version) : this.library.active(args.name) ?? this.library.version(args.name);
            return this.ok(name, { action: rec, version: version ?? null });
          }
          case 'flow.test': {
            if ('program' in args) return this.bad(name, 'flow.test uses name/version; use flow.run for an inline program');
            if (typeof args.name !== 'string') return this.bad(name, 'name required');
            const versionArg = typeof args.version === 'number' ? args.version : undefined;
            const archived = this.library.version(args.name, versionArg);
            if (!archived) return this.bad(name, `define ${args.name} before testing it`);
            if (!archived.program.name?.startsWith('lib.agent.')) return this.bad(name, 'flow.test only runs lib.agent.* actions');
            try {
              this.validator().validate(archived.program);
            } catch (e) {
              return this.bad(name, String((e as Error)?.message ?? e));
            }
            const result = await this.runRecorded(
              args.name,
              archived.version,
              archived.program,
              (args.params as Record<string, unknown>) ?? {},
              args.report === 'compact' ? 'compact' : 'detail',
              this.budgetFrom(args),
            );
            return { ...result, data: { result: result.data ?? null, version: archived.version, gate: this.library.evaluate(args.name, archived.version) } };
          }
          case 'flow.promote': {
            if (typeof args.name !== 'string') return this.bad(name, 'name required');
            const version = typeof args.version === 'number' ? args.version : undefined;
            const target = this.library.version(args.name, version);
            if (!target) return this.fail(name, 'unknown version');
            const candidates = this.candidateActive(args.name, target.program);
            const invalid = this.validateCandidate(candidates);
            if (invalid) return this.bad(name, invalid);
            const decision = this.library.activate(args.name, version);
            if (!decision.activate) return this.fail(name, decision.reason);
            this.syncDynamicTools();
            return this.ok(name, { name: args.name, version: decision.version, gate: decision });
          }
          case 'flow.rollback': {
            if (typeof args.name !== 'string') return this.bad(name, 'name required');
            if (!this.library.get(args.name)) return this.bad(name, `unknown flow ${args.name}`);
            const previous = this.library.rollbackTarget(args.name);
            const invalid = this.validateCandidate(this.candidateActive(args.name, previous?.program));
            if (invalid) return this.bad(name, invalid);
            if (!this.library.rollback(args.name, typeof args.reason === 'string' ? args.reason : 'rollback requested')) return this.bad(name, `unknown flow ${args.name}`);
            this.syncDynamicTools();
            return this.ok(name, { name: args.name, activeVersion: this.library.active(args.name)?.version ?? null });
          }
          case 'flow.retire': {
            if (typeof args.name !== 'string') return this.bad(name, 'name required');
            if (!this.library.get(args.name)) return this.bad(name, `unknown flow ${args.name}`);
            if (this.kernel.sessionRules.requiredFlows().includes(args.name)) {
              return this.bad(name, `flow ${args.name} is required by a session rule`);
            }
            const invalid = this.validateCandidate(this.candidateActive(args.name, undefined));
            if (invalid) return this.bad(name, invalid);
            if (!this.library.retire(args.name, typeof args.reason === 'string' ? args.reason : 'retired')) return this.bad(name, `unknown flow ${args.name}`);
            this.syncDynamicTools();
            return this.ok(name, { name: args.name, activeVersion: null });
          }
          default:
            return this.bad(name, 'unknown flow tool');
        }
      },
    };
  }

  private skillTool(name: string, description: string, inputSchema: Record<string, unknown>): ToolDef {
    return {
      name, title: name, description, inputSchema,
      handler: async (args) => {
        if (name === 'skill.write') {
          const note = this.skills.write({
            name: String(args.name ?? ''),
            description: args.description !== undefined ? String(args.description) : undefined,
            tags: Array.isArray(args.tags) ? args.tags.map(String) : undefined,
            text: String(args.text ?? ''),
          });
          return this.ok(name, note);
        }
        if (name === 'skill.read') {
          const note = this.skills.get(String(args.name ?? ''));
          return note ? this.ok(name, note) : this.bad(name, `unknown skill ${String(args.name ?? '')}`);
        }
        const notes = this.skills.search(String(args.query ?? ''));
        return this.ok(name, { count: notes.length, skills: notes });
      },
    };
  }

  private makeLibTool(program: FlowProgram, version: number): ToolDef {
    const name = program.name ?? 'lib.agent.unnamed';
    return {
      name,
      title: name,
      description: program.description ?? `Run ${name}.`,
      inputSchema: flowSchema(program),
      handler: async (args) => {
        const { report: mode, ...params } = args;
        return this.runRecorded(name, version, program, params, mode === 'compact' ? 'compact' : 'detail');
      },
    };
  }

  private async runRecorded(
    name: string,
    version: number,
    program: FlowProgram,
    params: Record<string, unknown>,
    report: 'detail' | 'compact',
    budget?: Partial<FlowBudget>,
  ) {
    const result = await this.flow.run(program, params, report, budget, this.hud());
    const outcome = result.effectStatus === 'pass' ? 'pass' : result.effectStatus === 'fail' ? 'fail' : 'unknown';
    this.library.record(name, version, { outcome });
    return result;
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

  private actionBudgetSchema(): Record<string, unknown> {
    return object({
      stallTicks: { type: 'integer', minimum: 1 },
      maxTicks: { type: 'integer', minimum: 1 },
    });
  }

  private budgetSchema(): Record<string, unknown> {
    return object({
      maxSteps: { type: 'integer', minimum: 1 },
      maxTicks: { type: 'integer', minimum: 1 },
      maxWallMs: { type: 'integer', minimum: 1 },
    });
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

  private bad(tool: string, detail: string): Record<string, unknown> {
    return { tool, effectStatus: 'unobservable', controlStatus: 'blocked', reason: 'precondition_failed', reasonDetail: detail, hud: this.hud() };
  }

  private fail(tool: string, detail: string): Record<string, unknown> {
    return { tool, effectStatus: 'fail', controlStatus: 'blocked', reason: 'precondition_failed', reasonDetail: detail, hud: this.hud() };
  }
}

function isBodyTool(name: string): boolean {
  return name === 'flow.run'
    || name === 'flow.test'
    || name.startsWith('lib.')
    || name.startsWith('act.');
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
