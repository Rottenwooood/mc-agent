// Flow IR AST (spec §3.5) plus the closed ParamSchema (spec §3.6).

/** pos = precise feet floats; feet_cell = integer cell; time_of_day is the 'day'/'night' string derived from dayTime. */
export type SelfField =
  | 'pos' | 'feet_cell' | 'vel' | 'hp' | 'food' | 'air_ticks' | 'air_pct' | 'on_ground' | 'fall_distance' | 'attack_cooldown'
  | 'window_id' | 'held_item' | 'held_durability_left'
  | 'tick' | 'yaw' | 'pitch' | 'facing'
  | 'in_lava' | 'in_water' | 'block_light' | 'sky_light' | 'light'
  | 'dimension' | 'weather' | 'time_of_day' | 'day_time' | 'effects' | 'sneaking' | 'game_mode';

export type ExprOp =
  | '+' | '-' | '*' | '/' | '%'
  | 'floor' | 'ceil' | 'min' | 'max' | 'abs' | 'sqrt' | 'atan2' | 'shuffle'
  | '==' | '!=' | '<' | '<=' | '>' | '>=' | 'and' | 'or' | 'not' | 'coalesce'
  | 'vec_add' | 'vec_sub' | 'vec_scale' | 'dot' | 'dist' | 'offset' | 'basis'
  | 'len' | 'at' | 'range' | 'sum' | 'concat' | 'contains';

export type QuerySpec =
  | { kind: 'self'; field: SelfField }
  | { kind: 'block'; pos: Expr }
  | { kind: 'match_block'; pos: Expr; expect: Expr }
  | { kind: 'block_prop'; pos: Expr; prop: 'is_solid' | 'is_fluid' | 'is_air' | 'is_hazard' | 'is_ore' | 'is_log' | 'is_mature' | 'has_block_entity' }
  | { kind: 'crosshair'; maxDist?: Expr }
  | { kind: 'inv_count'; item: Expr }
  | { kind: 'inv_slot'; invSlot: Expr }
  | { kind: 'window_slot'; menuSlot: Expr }
  | { kind: 'window_data'; index: Expr }
  | { kind: 'cursor' }
  | { kind: 'find_slot'; scope: 'inv' | 'window_container' | 'window_player'; item?: Expr; empty?: boolean; exclude?: Expr }
  | { kind: 'object_cells'; handle: Expr; surfaceOnly?: boolean }
  | { kind: 'area_cells'; anchor: Expr; size: Expr; offset?: Expr }
  | { kind: 'exposed_blocks'; match?: Expr; radius?: Expr }
  | { kind: 'entities'; filter?: { type?: Expr; hostile?: Expr; projectile?: Expr; radius?: Expr; inFovDeg?: Expr }; sortBy?: 'dist' | 'angle' }
  | { kind: 'ground_dist'; maxDist?: Expr }
  | { kind: 'predict_aim'; entityId: Expr; projectileSpeed?: Expr; gravity?: Expr }
  | { kind: 'nearest_hostile_dist' }
  | { kind: 'hazard_adjacent'; kindFilter?: 'any' | 'lava' | 'fire' | 'fluid' }
  | { kind: 'entity_alive'; entityId: Expr };

/**
 * Objects may be written explicitly as `{ object: ... }` or as bare objects when they
 * contain none of the reserved keys var/op/query/array/object. JSON is normalised to
 * the explicit form before it reaches this type; hand-written IR should use it too.
 */
export type Expr =
  | null | boolean | number | string
  | { var: string }
  | { array: Expr[] }
  | { object: Record<string, Expr> }
  | { op: ExprOp; args: Expr[] }
  | { op: 'map' | 'filter' | 'sort_by' | 'any' | 'every'; source: Expr; as: string; expr: Expr; order?: 'asc' | 'desc' }
  | { op: 'grid3d_expand'; origin: Expr; grid: Expr; order?: 'y_asc_nearest' | 'y_asc' | 'y_desc'; skipNull?: boolean }
  | { op: 'grid2d_expand'; origin: Expr; facing: Expr; pattern: Expr; order?: 'numeric' | 'row_major' }
  | { query: QuerySpec };

export interface GuardSpec {
  id: string;
  /** Safety polarity: true = safe, false = trigger. unknown defaults to 'trip'. */
  when: Expr;
  onUnknown?: 'ignore' | 'trip';
  /** 'trip' (default): abort as guard_tripped; 'halt': stop scope cleanly as completed. */
  mode?: 'trip' | 'halt';
}

export interface GuardRef {
  ref: string;
  params?: Record<string, unknown>;
  id?: string;
  onUnknown?: 'ignore' | 'trip';
  mode?: 'trip' | 'halt';
}

export type GuardInput = GuardSpec | GuardRef;

export interface GuardTemplate {
  name: string;
  description?: string;
  params?: Record<string, ParamSchema>;
  guard: GuardSpec;
}

export type Stmt =
  | { op: 'let'; name: string; value: Expr }
  | { op: 'call'; action: string; args?: Record<string, Expr>; save?: string; report?: 'detail' | 'compact' }
  | { op: 'seq'; steps: Stmt[] }
  /** onItemFail defaults to abort; maxRetries defaults to 0 and only applies to retry; hard cap 3. */
  | { op: 'for_each'; source: Expr; as: string; indexAs?: string; body: Stmt[]; onItemFail?: 'abort' | 'continue' | 'retry'; maxRetries?: number }
  | { op: 'loop'; maxIters: Expr; until?: Expr; body: Stmt[] }
  /** onUnknown defaults to abort; 'skip' runs nothing. */
  | { op: 'branch'; cond: Expr; then: Stmt[]; else?: Stmt[]; onUnknown?: 'abort' | 'skip' | 'else' | Stmt[] }
  /** retries defaults to 0; onFail defaults to abort; recover must be non-empty when declared. */
  | { op: 'assert'; predicate: Expr; message?: string; retries?: number; onFail?: 'abort' | 'recover'; recover?: Stmt[] }
  | { op: 'guard'; invariants: GuardInput[]; extraInvariants?: Expr; body: Stmt[]; onTrip?: Stmt[] }
  | { op: 'try'; body: Stmt[]; catch?: Stmt[]; finally?: Stmt[] };


/** Action arguments that carry delayed expressions into a watch/step monitor. */
export const DELAYED_ACTION_ARGS: Readonly<Record<string, ReadonlySet<string>>> = Object.freeze({
  'act.nav.goto': new Set(['guards']),
  'watch.await': new Set(['until']),
  'watch.add': new Set(['spec']),
  'body.motion.steer': new Set(['until']),
  'body.motion.track': new Set(['until']),
  'body.hand.hold': new Set(['until']),
});

export interface FlowBudget {
  /** Default 1000: one per statement entered. */
  maxSteps?: number;
  /** Total server ticks; unset means no total tick cap. */
  maxTicks?: number;
  /** Total wall time; unset means no total wall cap. Independent of the idle watchdog. */
  maxWallMs?: number;
}

export const DEFAULT_FLOW_IDLE_TIMEOUT_MS = 120_000;
export const MAX_FLOW_IDLE_TIMEOUT_MS = 600_000;
// Hard limits: 10000 steps / 24000 ticks / 600000 ms (ResidentConfig.flowHardLimit).

/** Closed parameter schema: static validation, runtime arg check, MCP inputSchema. */
export type ParamSchema =
  | { kind: 'string'; enum?: readonly string[]; description?: string; default?: string; required?: boolean; nullable?: boolean }
  | { kind: 'number' | 'integer'; min?: number; max?: number; description?: string; default?: number; required?: boolean; nullable?: boolean }
  | { kind: 'boolean'; description?: string; default?: boolean; required?: boolean; nullable?: boolean }
  | { kind: 'vec3' | 'cardinal_dir' | 'block_spec' | 'selector' | 'target' | 'guard_spec'; description?: string; default?: unknown; required?: boolean; nullable?: boolean }
  | { kind: 'array'; items: ParamSchema; maxItems?: number; description?: string; default?: unknown[]; required?: boolean; nullable?: boolean }
  | { kind: 'object'; properties: Record<string, ParamSchema>; description?: string; default?: Record<string, unknown>; required?: boolean; nullable?: boolean };

export interface FlowProgram {
  name?: string;
  description?: string;
  params?: Record<string, ParamSchema>;
  preconditions?: Expr[];
  steps: Stmt[];
  postconditions?: Expr[];
  budget?: FlowBudget;
}

/** Only advanced by a fresh self_tick; previous never crosses epoch/dimension/stale. */
export interface RuleSample {
  self: import('./self.js').SelfState;
  serverTick: number;
}

export type SessionTriggerAction = 'record' | 'stop' | 'runFlow';
export type SessionBusyMode = 'keepRunning' | 'queueAfter' | 'interruptNow';
export type SessionRepeatMode = 'once' | 'untilReset';

/** The executor is injected by the assembly layer; kernel never imports flow. */
export interface ReflexRequest {
  flow: string;
  params: Record<string, unknown>;
  budget: FlowBudget;
}
export type ReflexExecutor = (request: ReflexRequest, signal: AbortSignal) => Promise<import('./result.js').ActionResult>;

export interface SessionWatchSpec {
  kind: 'session';
  description?: string;        // human/model-readable reason shown on trigger
  when: Expr;                  // true = rule condition triggers
  repeat?: SessionRepeatMode;  // 'once' | 'untilReset' (default 'untilReset' when resetWhen is set, else 'once')
  resetWhen?: Expr;            // required when repeat is 'untilReset'; may read previous/current RuleSample
  cooldownTicks?: number;      // minimum ticks between retriggers (rate-limits ongoing danger)
  hardCooldown?: boolean;      // when true, resetWhen also cannot unlatch during cooldownTicks
  resetDwellTicks?: number;    // consecutive ticks resetWhen must hold true before unlatching (anti-flicker)
  onTrigger: SessionTriggerAction;
  ifBusy?: SessionBusyMode;    // 'keepRunning' | 'queueAfter' | 'interruptNow'
  flow?: string;               // required when onTrigger === 'runFlow'
  params?: Record<string, Expr>;
  budget?: FlowBudget;
}

export interface SurvivalRuleConfig {
  id: string;
  enabled?: boolean;
  spec: SessionWatchSpec;
}

export type OrdinaryWatchSpec =
  | { kind: 'predicate'; predicate: Expr }
  | { kind: 'timer'; afterTicks: number | Expr }
  | { kind: 'at_tick'; serverTick: number | Expr }
  | { kind: 'any_of'; branches: OrdinaryWatchSpec[] };

export type WatchSpec = OrdinaryWatchSpec | SessionWatchSpec;
