// The one v2 ResidentRuntime (spec §9.3). It owns every cursor, store, guard scope,
// watcher, flow and tool registration; no module-level mutable state is used.

import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { dirname } from 'node:path';
import type {
  AmbientHud,
  BodyPort,
  FlowProgram,
  ParamSchema,
  WorldPort,
} from '@mc-agent/schema';
import { EventBus, ObservationProjector, WorldStore } from '@mc-agent/world/v2';
import { KernelRuntime } from '@mc-agent/kernel';
import { KernelActionInvoker, FlowEvaluator, StaticValidator, registerStdlibFlows } from '@mc-agent/flow';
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
}

interface SkillNote {
  name: string;
  description: string;
  tags: string[];
  text: string;
  created: string;
  updated: string;
}

interface SkillFile {
  skills: SkillNote[];
}

interface FlowFile {
  flows: FlowProgram[];
}

const object = (
  properties: Record<string, unknown> = {},
  required: string[] = [],
): Record<string, unknown> => ({ type: 'object', properties, required, additionalProperties: true });

const vec3 = { type: 'array', items: { type: 'number' }, minItems: 3, maxItems: 3 };
const target = {
  type: 'object',
  description: 'Target: {kind:"cell",pos:[x,y,z]}, {kind:"block",block:"id",within?:n}, or {kind:"object",ref:"obj:..."}',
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
  private readonly flows = new Map<string, FlowProgram>();
  private readonly skills = new Map<string, SkillNote>();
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
    });
    registerStdlibFlows(this.flow);
    for (const p of loadFlows(config.actionsPath)) this.flow.define(p);
    for (const name of this.flow.list()) {
      const p = this.flow.get(name);
      if (p) this.flows.set(name, p);
    }
    this.loadSkills();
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

  /** The resident's dynamic tool surface changes when a flow is defined, retired or rolled back. */
  syncDynamicTools(): boolean {
    const libs = this.flow.list().filter((n: string) => n.startsWith('lib.'));
    const sig = libs.sort().join(',');
    if (sig === this.toolSignature) return false;
    for (const t of this.registry.list()) {
      if (t.name.startsWith('lib.') && !libs.includes(t.name)) this.registry.unregister(t.name);
    }
    for (const name of libs) {
      const p = this.flow.get(name);
      if (!p) continue;
      this.registry.register(this.makeLibTool(p));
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
      this.flowTool('flow.define', 'Define and activate a lib.agent.* FlowProgram; the lib tool appears immediately.'),
      this.flowTool('flow.list', 'List defined FlowProgram names.'),
      this.flowTool('flow.inspect', 'Return one FlowProgram.'),
      this.flowTool('flow.test', 'Run one FlowProgram with a bounded test budget.'),
      this.flowTool('flow.promote', 'Promote a defined FlowProgram (already active in this resident).'),
      this.flowTool('flow.rollback', 'Retire a FlowProgram from the active lib surface.'),
      this.flowTool('flow.retire', 'Retire a FlowProgram from the active lib surface.'),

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
    const names: Array<[string, string]> = [
      ['act.nav.goto', 'Walk to a semantic target.'],
      ['act.inv.equip', 'Equip the best tool for a block/item.'],
      ['act.inv.distribute', 'Distribute items across inventory slots exactly.'],
      ['act.inv.collect', 'Walk over and collect nearby drops.'],
      ['act.inv.transfer', 'Deposit/withdraw between inventory and a container.'],
      ['act.block.mine', 'Mine one target block with the best tool and collect its drop.'],
      ['act.block.place', 'Place a block at a target cell.'],
      ['act.work.craft', 'Craft a recipe, opening a table when required.'],
      ['act.work.smelt_load', 'Load a furnace with input and fuel and register a watch.'],
      ['act.work.smelt_take', 'Take furnace output and optionally refuel.'],
      ['act.work.enchant', 'Enchant at an enchanting table.'],
      ['act.work.anvil', 'Combine/rename at an anvil.'],
      ['act.work.trade', 'Execute a villager trade.'],
      ['act.farm.till', 'Till a soil target.'],
      ['act.farm.plant', 'Plant a seed on a soil target.'],
      ['act.farm.harvest', 'Harvest a mature crop.'],
    ];
    return names.map(([name, description]) => this.actionTool(name, description, object({ target, report, item: { type: 'string' }, block: { type: 'string' }, input: { type: 'object', additionalProperties: true }, fuel: { type: 'object', additionalProperties: true }, watchId: { type: 'string' }, recipe: { type: 'object', additionalProperties: true }, takeOutput: { type: 'boolean' }, slots: { type: 'array', items: { type: 'object', additionalProperties: true } }, radius: { type: 'number' }, count: { type: 'integer' }, action: { enum: ['deposit', 'withdraw'] }, container: target, maxPickups: { type: 'integer' }, table: target, autoPlaceTable: { type: 'boolean' }, enchant: { type: 'string' }, level: { type: 'integer' }, name: { type: 'string' }, material: { type: 'string' }, index: { type: 'integer' }, crop: { type: 'string' } })));
  }

  private flowRunTool(): ToolDef {
    return {
      name: 'flow.run',
      title: 'flow.run',
      description: 'Run a defined FlowProgram by name or inline program with params.',
      inputSchema: object({ name: { type: 'string' }, program: { type: 'object', additionalProperties: true }, params: { type: 'object', additionalProperties: true }, report, budget: { type: 'object', additionalProperties: true } }, []),
      handler: async (args) => {
        const params = (args.params as Record<string, unknown> | undefined) ?? {};
        if (args.program && typeof args.program === 'object') {
          return this.flow.run(args.program as FlowProgram, params, args.report === 'compact' ? 'compact' : 'detail');
        }
        if (typeof args.name !== 'string') return this.bad('flow.run', 'name or program required');
        return this.flow.run(args.name, params, args.report === 'compact' ? 'compact' : 'detail');
      },
    };
  }

  private flowTool(name: string, description: string): ToolDef {
    return {
      name,
      title: name,
      description,
      inputSchema: object({ name: { type: 'string' }, program: { type: 'object', additionalProperties: true }, params: { type: 'object', additionalProperties: true }, report, budget: { type: 'object', additionalProperties: true } }),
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
            try {
              this.flow.define(program);
              if (program.name) this.flows.set(program.name, program);
              return this.ok(name, { name: program.name ?? null, active: true });
            } catch (e) {
              return this.bad(name, String((e as Error)?.message ?? e));
            }
          }
          case 'flow.list':
            return this.ok(name, { flows: this.flow.list() });
          case 'flow.inspect': {
            if (typeof args.name !== 'string') return this.bad(name, 'name required');
            const p = this.flow.get(args.name);
            return p ? this.ok(name, p) : this.bad(name, `unknown flow ${args.name}`);
          }
          case 'flow.test': {
            const program = this.programFrom(args);
            if (program) {
              try { this.validator().validate(program); } catch (e) { return this.bad(name, String((e as Error)?.message ?? e)); }
              return this.flow.run(program, (args.params as Record<string, unknown>) ?? {}, args.report === 'compact' ? 'compact' : 'detail');
            }
            if (typeof args.name !== 'string') return this.bad(name, 'name or program required');
            return this.flow.run(args.name, (args.params as Record<string, unknown>) ?? {}, args.report === 'compact' ? 'compact' : 'detail');
          }
          case 'flow.promote':
            return this.ok(name, { promoted: true, name: args.name ?? null });
          case 'flow.rollback':
          case 'flow.retire': {
            if (typeof args.name !== 'string') return this.bad(name, 'name required');
            const existed = this.flows.delete(args.name);
            this.flow.remove(args.name);
            return existed ? this.ok(name, { removed: args.name }) : this.bad(name, `unknown flow ${args.name}`);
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
          const now = new Date().toISOString();
          const existing = this.skills.get(String(args.name));
          const note: SkillNote = {
            name: String(args.name),
            description: String(args.description ?? existing?.description ?? ''),
            tags: Array.isArray(args.tags) ? args.tags.map(String) : existing?.tags ?? [],
            text: String(args.text ?? ''),
            created: existing?.created ?? now,
            updated: now,
          };
          this.skills.set(note.name, note);
          this.persistSkills();
          return this.ok(name, note);
        }
        if (name === 'skill.read') {
          const note = this.readSkill(args);
          return note ? this.ok(name, note) : this.bad(name, `unknown skill ${String(args.name ?? '')}`);
        }
        const q = String(args.query ?? '').toLowerCase();
        const notes = [...this.skills.values()].filter((n) => !q || `${n.name}\n${n.description}\n${n.tags.join(' ')}\n${n.text}`.toLowerCase().includes(q));
        return this.ok(name, { count: notes.length, skills: notes });
      },
    };
  }

  private makeLibTool(program: FlowProgram): ToolDef {
    const name = program.name ?? 'lib.agent.unnamed';
    return {
      name,
      title: name,
      description: program.description ?? `Run ${name}.`,
      inputSchema: flowSchema(program),
      handler: async (args) => this.flow.run(name, args, args.report === 'compact' ? 'compact' : 'detail'),
    };
  }

  private validator(): StaticValidator {
    return new StaticValidator(new Set([...this.invoker.names, ...this.flow.list()]));
  }

  private programFrom(args: Record<string, unknown>): FlowProgram | null {
    const value = args.program ?? args;
    if (!value || typeof value !== 'object') return null;
    const p = value as FlowProgram;
    return Array.isArray(p.steps) ? p : null;
  }

  private ok(tool: string, data: unknown): Record<string, unknown> {
    return { tool, effectStatus: 'pass', controlStatus: 'completed', data };
  }

  private bad(tool: string, detail: string): Record<string, unknown> {
    return { tool, effectStatus: 'unobservable', controlStatus: 'blocked', reason: 'precondition_failed', reasonDetail: detail };
  }

  private loadSkills(): void {
    try {
      const raw = JSON.parse(readFileSync(this.config.skillsPath, 'utf8')) as SkillFile;
      for (const s of raw.skills ?? []) this.skills.set(s.name, s);
    } catch {
      /* an absent skill file is an empty library */
    }
  }

  private persistSkills(): void {
    mkdirSync(dirname(this.config.skillsPath), { recursive: true });
    writeFileSync(this.config.skillsPath, JSON.stringify({ skills: [...this.skills.values()] }, null, 2));
  }

  private readSkill(args: Record<string, unknown>): unknown {
    const name = String(args.name ?? '');
    return this.skills.get(name) ?? null;
  }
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

export function loadFlows(path: string): FlowProgram[] {
  if (!existsSync(path)) return [];
  try {
    const raw = JSON.parse(readFileSync(path, 'utf8')) as FlowFile | FlowProgram[];
    return Array.isArray(raw) ? raw : raw.flows ?? [];
  } catch {
    return [];
  }
}

