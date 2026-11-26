// The one v2 ResidentRuntime (spec §9.3). It owns every cursor, store, guard scope,
// watcher, flow and tool registration; no module-level mutable state is used.

import type {
  AmbientHud,
  BodyPort,
  FlowBudget,
  FlowProgram,
  ParamSchema,
  WorldPort,
} from '@mc-agent/schema';
import { EventBus, ObservationProjector, WorldStore } from '@mc-agent/world/v2';
import { KernelRuntime } from '@mc-agent/kernel';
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
  shellRadius?: number;
  shellHalfHeight?: number;
  flowHardLimit?: Partial<FlowBudget>;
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
const report = { enum: ['detail', 'compact'], default: 'detail' };

function paramJson(schema: ParamSchema): Record<string, unknown> {
  switch (schema.kind) {
    case 'string': return { type: 'string', ...(schema.enum ? { enum: [...schema.enum] } : {}), ...(schema.description ? { description: schema.description } : {}), ...(schema.default !== undefined ? { default: schema.default } : {}) };
    case 'number':
    case 'integer': return { type: schema.kind === 'integer' ? 'integer' : 'number', ...(schema.min !== undefined ? { minimum: schema.min } : {}), ...(schema.max !== undefined ? { maximum: schema.max } : {}), ...(schema.default !== undefined ? { default: schema.default } : {}) };
    case 'boolean': return { type: 'boolean', ...(schema.default !== undefined ? { default: schema.default } : {}) };
    case 'vec3': return vec3;
    case 'cardinal_dir': return { enum: ['north', 'east', 'south', 'west', 'up', 'down'] };
    case 'block_spec': return { type: 'object', additionalProperties: true };
    case 'target': return target;
    case 'guard_spec': return { type: 'object', additionalProperties: true };
    case 'array': return { type: 'array', items: paramJson(schema.items), ...(schema.maxItems !== undefined ? { maxItems: schema.maxItems } : {}) };
    case 'object': {
      const props = Object.fromEntries(Object.entries(schema.properties).map(([k, v]) => [k, paramJson(v)]));
      const required = Object.entries(schema.properties).filter(([, v]) => (v as { required?: boolean }).required === true).map(([k]) => k);
      return { type: 'object', properties: props, ...(required.length ? { required } : {}), additionalProperties: false };
    }
    default: return {};
  }
}

function flowSchema(program: FlowProgram | undefined): Record<string, unknown> {
  const props = Object.fromEntries(Object.entries(program?.params ?? {}).map(([k, v]) => [k, paramJson(v)]));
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
      onError: (e) => console.error('[resident] world error:', String((e as Error)?.message ?? e)),
    });
    this.projector = new ObservationProjector(this.worldStore);
    this.kernel = new KernelRuntime({ store: this.worldStore, body: bodyPort, selfName: config.username });
    this.invoker = new KernelActionInvoker(this.kernel.l1, this.worldStore);
    this.flow = new FlowEvaluator({
      store: this.worldStore,
      actions: this.invoker,
      guards: this.kernel.guards,
      lease: this.kernel.lease,
      hud: this.projector.buildHud(),
      ...(config.flowHardLimit ? { hardLimit: config.flowHardLimit } : {}),
    });
    this.library = ActionLibrary.load(config.actionsPath);
    for (const program of Object.values(STDLIB_FLOWS)) this.library.installBuiltin(program);
    for (const active of this.library.activePrograms()) this.flow.define(active.program);
    this.skills = SkillLibrary.load(config.skillsPath);
    this.installStaticTools();
    this.syncDynamicTools();
  }

  async start(): Promise<void> {
    if (this.started || this.stopped) return;
    this.started = true;
    await this.worldStore.bootstrap().catch((e: unknown) => console.error('[resident] bootstrap failed:', String((e as Error)?.message ?? e)));
    this.eventBus.start();
    this.kernel.start();
    // Mineflayer owns the session join; client-mod attaches on first socket call.
    const state = await this.bodyPort.session.state().catch(() => undefined);
    if (state?.backend === 'mineflayer') {
      await this.bodyPort.session.join().catch((e: unknown) => console.error('[resident] body join failed:', String((e as Error)?.message ?? e)));
    }
  }

  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    this.kernel.stop();
    await this.eventBus.stop();
    this.worldStore.stop();
    await this.bodyPort.motion.stop().catch(() => {});
    await this.bodyPort.session.leave().catch(() => {});
  }

  hud(): AmbientHud {
    return this.projector.buildHud(this.kernel.alerts.drain());
  }

  /** Publish only active versions; the signature includes the exact version and spec. */
  syncDynamicTools(): boolean {
    const active = this.library.activePrograms().filter((v) => (v.program.name ?? '').startsWith('lib.'));
    const sig = active
      .map((v) => `${v.program.name}@${v.version}:${JSON.stringify(v.program)}`)
      .sort()
      .join('\n');
    if (sig === this.toolSignature) return false;
    const activeNames = new Set(active.map((v) => v.program.name!));
    for (const t of this.registry.list()) {
      if (t.name.startsWith('lib.') && !activeNames.has(t.name)) this.registry.unregister(t.name);
    }
    for (const name of this.flow.list()) {
      if (name.startsWith('lib.') && !activeNames.has(name)) this.flow.remove(name);
    }
    for (const v of active) {
      this.flow.define(v.program);
      this.registry.register(this.makeLibTool(v.program, v.version));
    }
    this.toolSignature = sig;
    return true;
  }

  async call(name: string, args: Record<string, unknown> = {}): Promise<unknown> {
    const tool = this.registry.get(name);
    if (!tool) {
      return { tool: name, effectStatus: 'unobservable', controlStatus: 'blocked', reason: 'precondition_failed', reasonDetail: `unknown tool ${name}` };
    }
    try {
      return await tool.handler(args);
    } catch (e) {
      return {
        tool: name,
        effectStatus: 'unobservable',
        controlStatus: 'blocked',
        reason: 'backend_error',
        reasonDetail: String((e as Error)?.message ?? e),
      };
    }
  }

  private installStaticTools(): void {
    const defs: ToolDef[] = [
      this.actionTool('obs.look', 'Look at the local world at brief/standard/voxel LOD.', object({ detail: { enum: ['brief', 'standard', 'voxel'], default: 'standard' }, radius: { type: 'integer' }, height: { type: 'integer' }, filter: { type: 'object', additionalProperties: true }, maxChars: { type: 'integer' } })),
      this.actionTool('obs.inventory', 'Read the authoritative player inventory.', object({ detail: { enum: ['summary', 'slots'], default: 'summary' } })),
      this.actionTool('obs.inspect', 'Inspect one block, entity or the open window.', object({ target: { type: 'object', additionalProperties: true } }, ['target'])),
      this.actionTool('obs.raycast', 'Raycast from the eye along the view.', object({ maxDistance: { type: 'number' } })),
      this.actionTool('obs.recipes', 'Read recipes and a crafting plan for one item.', object({ item: { type: 'string' }, includeSmelting: { type: 'boolean' } }, ['item'])),
      this.actionTool('obs.memory', 'Query discovered resources, structures and waypoints.', object({ query: { type: 'string' }, kind: { enum: ['resource', 'structure', 'waypoint', 'terrain'] }, radius: { type: 'number' }, includeStale: { type: 'boolean' } })),

      this.actionTool('body.motion.aim', 'Aim at yaw/pitch or a world position.', object({ target: { type: 'object', additionalProperties: true } }, ['target'])),
      this.actionTool('body.motion.steer', 'Apply movement controls for bounded ticks.', object({ controls: { type: 'object', additionalProperties: true }, ticks: { type: 'integer', default: 100 }, until: { type: 'object', additionalProperties: true } }, ['controls'])),
      this.actionTool('body.motion.walk', 'Walk to a target without digging or placing.', object({ target, range: { type: 'number', default: 1 } }, ['target'])),
      this.actionTool('body.motion.track', 'Track an entity for bounded ticks.', object({ entityId: { type: 'integer' }, ticks: { type: 'integer', default: 100 }, until: { type: 'object', additionalProperties: true } }, ['entityId'])),
      this.actionTool('body.motion.stop', 'Hard-stop all body motion and item use.', object()),
      this.actionTool('body.hand.select', 'Select a hotbar slot 0..8.', object({ slot: { type: 'integer', minimum: 0, maximum: 8 } }, ['slot'])),
      this.actionTool('body.hand.mine', 'Mine the target block with strict line of sight.', object({ target, face: { enum: ['north', 'east', 'south', 'west', 'up', 'down'] } }, ['target'])),
      this.actionTool('body.hand.use_block', 'Use a block at the target.', object({ target, face: { enum: ['north', 'east', 'south', 'west', 'up', 'down'] }, hitUv: vec3, hand: { enum: ['main', 'off'] }, sneak: { type: 'boolean' } }, ['target'])),
      this.actionTool('body.hand.use_entity', 'Use/interact with an entity.', object({ entityId: { type: 'integer' }, hand: { enum: ['main', 'off'] }, sneak: { type: 'boolean' } }, ['entityId'])),
      this.actionTool('body.hand.attack', 'Attack an entity.', object({ entityId: { type: 'integer' } }, ['entityId'])),
      this.actionTool('body.hand.hold', 'Hold a hand item for bounded ticks.', object({ hand: { enum: ['main', 'off'], default: 'main' }, ticks: { type: 'integer', default: 100 }, until: { type: 'object', additionalProperties: true } })),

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
          return { tool: name, effectStatus: 'pass', controlStatus: 'completed', data: state };
        }
        if (name.startsWith('act.')) return this.invoker.invoke(name, args, { report: args.report === 'compact' ? 'compact' : 'detail' });
        return this.invoker.invoke(name, args);
      },
    };
  }

  private l2Tools(): ToolDef[] {
    const item = { anyOf: [{ type: 'string' }, { type: 'object', additionalProperties: true }] };
    const itemStack = object({ item: { type: 'string' }, count: { type: 'integer', minimum: 1, maximum: 64 }, metaFilter: { type: 'object', additionalProperties: true } }, ['item']);
    const tools: Array<[string, string, Record<string, unknown>]> = [
      ['act.nav.goto', 'Walk to a semantic target.', object({ target, range: { type: 'number' }, allowMine: { type: 'boolean' }, allowBridge: { type: 'boolean' }, maxSteps: { type: 'integer' }, report }, ['target'])],
      ['act.inv.equip', 'Equip the best tool for a block/item.', object({ item, dest: { enum: ['hand', 'offhand', 'head', 'chest', 'legs', 'feet'] }, bestForBlock: { type: 'string' }, report }, ['item'])],
      ['act.inv.distribute', 'Distribute items across inventory slots exactly.', object({ item: { type: 'string' }, layout: { type: 'array', minItems: 1, items: object({ slot: { type: 'integer', minimum: 0, maximum: 35 }, count: { type: 'integer', minimum: 0, maximum: 64 } }, ['slot', 'count']) }, clearOthers: { type: 'boolean' }, report }, ['item', 'layout'])],
      ['act.inv.collect', 'Walk over and collect nearby drops.', object({ radius: { type: 'number' }, filter: { type: 'string' }, maxPickups: { type: 'integer' }, report })],
      ['act.inv.transfer', 'Deposit/withdraw between inventory and a container.', object({ target, items: { type: 'array', minItems: 1, items: itemStack }, direction: { enum: ['deposit', 'withdraw'] }, report }, ['target', 'items', 'direction'])],
      ['act.block.mine', 'Mine one target block with the best tool and collect its drop.', object({ target, autoApproach: { type: 'boolean' }, allowModifyApproach: { type: 'boolean' }, breakThrough: { type: 'boolean' }, equipBest: { type: 'boolean' }, report }, ['target'])],
      ['act.block.place', 'Place a block at a target cell.', object({ target, block: { anyOf: [{ type: 'string' }, { type: 'object', additionalProperties: true }] }, autoApproach: { type: 'boolean' }, replaceExisting: { type: 'boolean' }, report }, ['target', 'block'])],
      ['act.work.craft', 'Craft a recipe, opening a table when required.', object({ item: { type: 'string' }, count: { type: 'integer', minimum: 1 }, table: target, autoPlaceTable: { type: 'boolean' }, report }, ['item'])],
      ['act.work.smelt_load', 'Load a furnace with input and fuel and register a watch.', object({ target, input: itemStack, fuel: itemStack, watchId: { type: 'string' }, report }, ['target'])],
      ['act.work.smelt_take', 'Take furnace output and optionally refuel.', object({ target, takeOutput: { type: 'boolean' }, takeInput: { type: 'boolean' }, takeFuel: { type: 'boolean' }, report }, ['target'])],
      ['act.work.enchant', 'Enchant at an enchanting table.', object({ target, item: { type: 'string' }, lapis: { type: 'string' }, option: { type: 'integer' }, report }, ['target'])],
      ['act.work.anvil', 'Combine/rename at an anvil.', object({ target, item: { type: 'string' }, material: { type: 'string' }, name: { type: 'string' }, count: { type: 'integer' }, report }, ['target'])],
      ['act.work.trade', 'Execute a villager trade.', object({ target, entityId: { type: 'integer' }, index: { type: 'integer' }, report }, ['index'])],
      ['act.farm.till', 'Till a soil target.', object({ target, report }, ['target'])],
      ['act.farm.plant', 'Plant a seed on a soil target.', object({ target, seed: { type: 'string' }, report }, ['target', 'seed'])],
      ['act.farm.harvest', 'Harvest a mature crop.', object({ target, report }, ['target'])],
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
          return this.flow.run(args.program as FlowProgram, params, args.report === 'compact' ? 'compact' : 'detail', budget);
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
        program: { type: 'object', additionalProperties: true },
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
              this.validator().validate(program);
              const v = this.library.define({
                name: program.name,
                description: program.description,
                params: program.params,
                preconditions: program.preconditions,
                postconditions: program.postconditions,
                steps: program.steps,
                budget: program.budget,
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
            const inline = this.programFrom(args);
            const nameArg = typeof args.name === 'string' ? args.name : undefined;
            if (!inline && !nameArg) return this.bad(name, 'name or program required');
            let targetName = nameArg ?? inline?.name;
            if (!targetName) return this.bad(name, 'program.name required');
            if (inline && inline.name && nameArg && inline.name !== nameArg) {
              return this.bad(name, 'program.name and name must identify the same archived action');
            }
            const versionArg = typeof args.version === 'number' ? args.version : undefined;
            const archived = this.library.version(targetName, versionArg);
            if (!archived) return this.bad(name, `define ${targetName} before testing it`);
            if (inline && !sameProgram(archived.program, inline)) {
              return this.bad(name, 'program differs from the archived version; define a new draft first');
            }
            if (!archived.program.name?.startsWith('lib.agent.')) return this.bad(name, 'flow.test only runs lib.agent.* actions');
            try {
              this.validator().validate(archived.program);
            } catch (e) {
              return this.bad(name, String((e as Error)?.message ?? e));
            }
            const result = await this.runRecorded(
              targetName,
              archived.version,
              archived.program,
              (args.params as Record<string, unknown>) ?? {},
              args.report === 'compact' ? 'compact' : 'detail',
              this.budgetFrom(args),
            );
            return { ...result, data: { result: result.data ?? null, version: archived.version, gate: this.library.evaluate(targetName, archived.version) } };
          }
          case 'flow.promote': {
            if (typeof args.name !== 'string') return this.bad(name, 'name required');
            const version = typeof args.version === 'number' ? args.version : undefined;
            const decision = this.library.activate(args.name, version);
            if (!decision.activate) return this.fail(name, decision.reason);
            this.syncDynamicTools();
            return this.ok(name, { name: args.name, version: decision.version, gate: decision });
          }
          case 'flow.rollback': {
            if (typeof args.name !== 'string') return this.bad(name, 'name required');
            if (!this.library.rollback(args.name, typeof args.reason === 'string' ? args.reason : 'rollback requested')) return this.bad(name, `unknown flow ${args.name}`);
            this.syncDynamicTools();
            return this.ok(name, { name: args.name, activeVersion: this.library.active(args.name)?.version ?? null });
          }
          case 'flow.retire': {
            if (typeof args.name !== 'string') return this.bad(name, 'name required');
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
      handler: async (args) => this.runRecorded(name, version, program, args, args.report === 'compact' ? 'compact' : 'detail'),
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
    const result = await this.flow.run(program, params, report, budget);
    const outcome = result.effectStatus === 'pass' || result.effectStatus === 'no_op' ? 'pass' : result.effectStatus === 'fail' ? 'fail' : 'unknown';
    this.library.record(name, version, { outcome });
    return result;
  }

  private validator(): StaticValidator {
    return new StaticValidator(new Set([...this.invoker.names, ...this.library.list().map((a) => a.name)]));
  }

  private programFrom(args: Record<string, unknown>): FlowProgram | null {
    const value = args.program ?? args;
    if (!value || typeof value !== 'object') return null;
    const p = value as FlowProgram;
    return Array.isArray(p.steps) ? p : null;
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
    return { tool, effectStatus: 'pass', controlStatus: 'completed', data };
  }

  private bad(tool: string, detail: string): Record<string, unknown> {
    return { tool, effectStatus: 'unobservable', controlStatus: 'blocked', reason: 'precondition_failed', reasonDetail: detail };
  }

  private fail(tool: string, detail: string): Record<string, unknown> {
    return { tool, effectStatus: 'fail', controlStatus: 'blocked', reason: 'precondition_failed', reasonDetail: detail };
  }
}

function sameProgram(a: FlowProgram, b: FlowProgram): boolean {
  return stableStringify(a) === stableStringify(b);
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const obj = value as Record<string, unknown>;
  return `{${Object.keys(obj).sort().map((k) => `${JSON.stringify(k)}:${stableStringify(obj[k])}`).join(',')}}`;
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
  };
}
