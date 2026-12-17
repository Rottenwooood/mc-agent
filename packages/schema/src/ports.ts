// Body/world ports (spec §3.3, §3.6). Adapters implement these; no policy lives here.

import type { Face, Hand, Vec3 } from './core.js';

/** The seven click modes both backends support natively (spec §3.3). */
export const CLICK_MODES = Object.freeze([
  'left', 'right', 'shift_left', 'shift_right', 'swap_hotbar', 'drop_one', 'drop_stack',
] as const);
export type ClickMode = (typeof CLICK_MODES)[number];

export interface ControlFlags {
  forward?: boolean;
  back?: boolean;
  left?: boolean;
  right?: boolean;
  jump?: boolean;
  sprint?: boolean;
  sneak?: boolean;
}

export const MOTION_STREAM_GRACE_MS = 600;
export interface MotionChunk {
  ticks: number;
  keys: ControlFlags;
  aim?: { pos: Vec3 } | { entityId: number };
  slot?: number;
  /** Trigger a fresh click on the first tick, then release. */
  press?: boolean;
  yawDelta?: number;
  pitchDelta?: number;
  hand?: 'none' | 'attack' | 'use';
}

export interface MotionStreamRequest {
  streamId: string;
  chunks: MotionChunk[];
  holdTail?: boolean;
}

export const RECEIPT_CODES = Object.freeze([
  'ok', 'cancelled', 'blocked_by', 'out_of_reach', 'no_path',
  'stalled', 'invalid_window', 'busy', 'error',
] as const);
export type ReceiptCode = (typeof RECEIPT_CODES)[number];

export interface Receipt {
  accepted: boolean;
  code?: ReceiptCode;
  detail?: string;
  blocker?: { pos: Vec3; block?: string };
}

export interface ConnectOptions {
  host?: string;
  port?: number;
  username?: string;
  version?: string;
}

export interface BodyState {
  connected: boolean;
  /** Whether the program may join/leave; unrelated to whether the body can be driven. */
  sessionControllable: boolean;
  backend: 'mineflayer' | 'client-mod';
  server?: string;
  username?: string;
}

export interface AbortOpts {
  signal?: AbortSignal;
}

export type AimMode = 'center' | 'lead';

export interface TrackAimOpts extends AbortOpts {
  aimMode?: AimMode;
  projectileSpeed?: number;
  gravity?: number;
}

export type HoldAimTarget =
  | { entityId: number; aimMode?: AimMode; projectileSpeed?: number; gravity?: number }
  | { pos: Vec3 };

export interface HoldOpts extends AbortOpts {
  aim?: HoldAimTarget;
}

/** Window actions bind the menu identity they were authorized against at the execution point. */
export interface WindowOpOpts extends AbortOpts {
  expectedWindowId?: number;
}

/** Shared dual-backend walking profile; defaults live here once (spec §3.3, §4.3). */
export interface WalkProfile {
  allowSprint?: boolean;
  maxDrop?: number;
  allowWater?: boolean;
  allowSwim?: boolean;
}

export interface ResolvedWalkProfile {
  allowSprint: boolean;
  maxDrop: number;
  allowWater: boolean;
  allowSwim: boolean;
}

/** Positive finite execution budget; explicit overrides default, clamped by hard limits (spec §3.3). */
export interface ActionBudget {
  stallTicks?: number;
  maxTicks?: number;
}

export interface ResolvedActionBudget {
  stallTicks: number;
  maxTicks: number;
}

export interface WalkOptions {
  range: number;
  maxNodes?: number;
  thinkTimeoutMs?: number;
  profile?: WalkProfile;
  signal?: AbortSignal;
}

export const DEFAULT_WALK_PROFILE: Readonly<ResolvedWalkProfile> = Object.freeze({
  allowSprint: true,
  maxDrop: 3,
  allowWater: false,
  allowSwim: false,
});

export const WALK_HARD_LIMITS = Object.freeze({
  maxDrop: 4,
  maxNodes: 60000,
  defaultMaxNodes: 20000,
  thinkTimeoutMs: 5000,
  defaultThinkTimeoutMs: 300,
  minThinkTimeoutMs: 10,
});

export const DEFAULT_ACTION_BUDGET: Readonly<ResolvedActionBudget> = Object.freeze({
  stallTicks: 60,
  maxTicks: 1200,
});

export const ACTION_BUDGET_HARD_LIMITS: Readonly<ResolvedActionBudget> = Object.freeze({
  stallTicks: 200,
  maxTicks: 6000,
});

function assertPositiveFinite(value: number, name: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw new Error(`${name} must be a positive finite number`);
  }
  return value;
}

export function resolveWalkProfile(
  explicit?: WalkProfile,
  sessionDefault?: WalkProfile,
): ResolvedWalkProfile {
  const allowSprint = explicit?.allowSprint ?? sessionDefault?.allowSprint ?? DEFAULT_WALK_PROFILE.allowSprint;
  const allowWater = explicit?.allowWater ?? sessionDefault?.allowWater ?? DEFAULT_WALK_PROFILE.allowWater;
  const allowSwim = explicit?.allowSwim ?? sessionDefault?.allowSwim ?? DEFAULT_WALK_PROFILE.allowSwim;
  const rawDrop = explicit?.maxDrop ?? sessionDefault?.maxDrop ?? DEFAULT_WALK_PROFILE.maxDrop;
  if (typeof rawDrop !== 'number' || !Number.isFinite(rawDrop) || !Number.isInteger(rawDrop) || rawDrop < 0) {
    throw new Error('WalkProfile.maxDrop must be a non-negative integer');
  }
  return {
    allowSprint: Boolean(allowSprint),
    maxDrop: Math.min(rawDrop, WALK_HARD_LIMITS.maxDrop),
    allowWater: Boolean(allowWater),
    allowSwim: Boolean(allowSwim),
  };
}

export function resolveWalkSearch(
  opts?: { maxNodes?: number; thinkTimeoutMs?: number },
  sessionDefault?: { maxNodes?: number; thinkTimeoutMs?: number },
): { maxNodes: number; thinkTimeoutMs: number } {
  const rawNodes = opts?.maxNodes ?? sessionDefault?.maxNodes ?? WALK_HARD_LIMITS.defaultMaxNodes;
  const rawThink = opts?.thinkTimeoutMs ?? sessionDefault?.thinkTimeoutMs ?? WALK_HARD_LIMITS.defaultThinkTimeoutMs;
  assertPositiveFinite(rawNodes, 'maxNodes');
  assertPositiveFinite(rawThink, 'thinkTimeoutMs');
  return {
    maxNodes: Math.min(Math.floor(rawNodes), WALK_HARD_LIMITS.maxNodes),
    thinkTimeoutMs: Math.max(
      WALK_HARD_LIMITS.minThinkTimeoutMs,
      Math.min(Math.floor(rawThink), WALK_HARD_LIMITS.thinkTimeoutMs),
    ),
  };
}

export function resolveActionBudget(
  explicit?: ActionBudget,
  sessionDefault?: ActionBudget,
  hardLimit: ActionBudget = ACTION_BUDGET_HARD_LIMITS,
): ResolvedActionBudget {
  const rawStall = explicit?.stallTicks ?? sessionDefault?.stallTicks ?? DEFAULT_ACTION_BUDGET.stallTicks;
  const rawMax = explicit?.maxTicks ?? sessionDefault?.maxTicks ?? DEFAULT_ACTION_BUDGET.maxTicks;
  assertPositiveFinite(rawStall, 'ActionBudget.stallTicks');
  assertPositiveFinite(rawMax, 'ActionBudget.maxTicks');
  const hardStall = hardLimit.stallTicks !== undefined ? assertPositiveFinite(hardLimit.stallTicks, 'hardLimit.stallTicks') : ACTION_BUDGET_HARD_LIMITS.stallTicks;
  const hardMax = hardLimit.maxTicks !== undefined ? assertPositiveFinite(hardLimit.maxTicks, 'hardLimit.maxTicks') : ACTION_BUDGET_HARD_LIMITS.maxTicks;
  return {
    stallTicks: Math.min(Math.floor(rawStall), Math.floor(hardStall)),
    maxTicks: Math.min(Math.floor(rawMax), Math.floor(hardMax)),
  };
}

export interface BodyPort {
  readonly motion: {
    aim(target: { yaw: number; pitch: number } | { pos: Vec3 }): Promise<Receipt>;
    steer(controls: ControlFlags, maxTicks: number, opts?: AbortOpts): Promise<Receipt>;
    stream?(request: MotionStreamRequest, opts: AbortOpts): Promise<Receipt>;
    /** Pure walking: canDig=false, canPlace=false; fails fast with no_path. */
    walk(pos: Vec3, opts: WalkOptions): Promise<Receipt>;
    /** 20Hz closed-loop aim at entity centre or predicted intercept; ends on maxTicks, target loss, signal or stop(). */
    track(entityId: number, maxTicks: number, opts?: TrackAimOpts): Promise<Receipt>;
    /** Highest priority 1-tick hard stop: keys, pathing, digging, item use, pending tasks. */
    stop(): Promise<void>;
  };
  // Both backends bind the view first and enforce strict line of sight; no wall mining, no digging through blockers.
  readonly hand: {
    select(slot: number): Promise<Receipt>;
    mine(pos: Vec3, face: Face, opts?: AbortOpts): Promise<Receipt>;
    useBlock(pos: Vec3, face: Face, opts?: { hitUv?: [number, number]; hand?: Hand; sneak?: boolean } & AbortOpts): Promise<Receipt>;
    useEntity(entityId: number, opts?: { hand?: Hand; sneak?: boolean } & AbortOpts): Promise<Receipt>;
    attack(entityId: number): Promise<Receipt>;
    hold(hand: Hand, maxTicks: number, opts?: HoldOpts): Promise<Receipt>;
  };
  // 1:1 vanilla container protocol. Ordinary slots wait at most 1 tick; result slots wait for an update or time out.
  // Authoritative confirmation comes from the server window_changed / inventory_changed frames (spec §2.1-6).
  readonly window: {
    click(menuSlot: number, mode: ClickMode, hotbar?: number, opts?: WindowOpOpts): Promise<Receipt>;
    button(buttonId: number, opts?: WindowOpOpts): Promise<Receipt>;
    rename(text: string, opts?: WindowOpOpts): Promise<Receipt>;
    trade(index: number, opts?: WindowOpOpts): Promise<Receipt>;
    /** Sends the close packet only, zero policy; cursor handling lives in L1 body.window.close. */
    close(opts?: WindowOpOpts): Promise<Receipt>;
  };
  readonly session: {
    state(): Promise<BodyState>;
    /** Non-controllable backends return { accepted: false, code: 'error', detail: 'session not controllable' }. */
    join(opts?: ConnectOptions): Promise<Receipt>;
    leave(): Promise<Receipt>;
    respawn(): Promise<Receipt>;
    chat(message: string): Promise<Receipt>;
    command(cmd: string): Promise<Receipt>;
  };
}
