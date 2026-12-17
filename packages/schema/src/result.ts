// Frozen result envelope (spec §3.4). Effect and control axes stay independent.

import type { BlockSpec, Direction, ItemStackData, Source, Vec3 } from './core.js';
import type { SelfState } from './self.js';
import type { WindowState } from './window.js';

export type EffectStatus = 'pass' | 'fail' | 'no_op' | 'ambiguous' | 'unobservable';
export type ControlStatus = 'completed' | 'blocked' | 'interrupted' | 'cancelled' | 'needs_replan';
export type ReportMode = 'detail' | 'compact';
export type Attribution = 'self_confirmed' | 'self_temporal' | 'foreign' | 'unattributed' | 'unknown';

/** Closed failure set (spec §3.6). The strings are the wire values. */
export const FAILURE_REASONS = Object.freeze([
  'precondition_failed', 'effect_not_observed', 'insufficient_evidence',
  'attribution_uncertain', 'blocked_by_obstacle', 'out_of_reach', 'no_path',
  'stalled', 'guard_tripped', 'reflex_triggered', 'watch_preempted', 'stale_intent',
  'budget_exceeded', 'cancelled', 'backend_error',
] as const);
export type FailureReason = (typeof FAILURE_REASONS)[number];

export interface Evidence {
  claim: string;
  source: Source;
  value?: unknown;
}

/** Observation version delivered with every HUD; intervention is instance-local. */
export interface ObservationVersion {
  epoch: number;
  seq: number;
  serverTick: number;
  intervention: number;
}

export interface StepTraceEntry {
  phase: string;
  action?: string;
  status: EffectStatus;
  control?: ControlStatus;
  ticks: number;
  detail?: string;
}

export interface WatchAlert {
  watchId: string;
  tick: number;
  policy: 'notify' | 'preempt';
  reason: string;
  data?: unknown;
}

export interface AmbientHud {
  freeSlots?: number;
  stuckHint?: SelfState['collision'];
  sounds?: Array<{ soundId: string; dist: number; relDir?: { yaw: number; pitch: number } }>;
  tick: number;
  observationVersion: ObservationVersion;
  timeOfDay: string;
  weather: 'clear' | 'rain' | 'thunder';
  self: {
    /** Feet position; same meaning as SelfState.pos. */
    pos: Vec3;
    biome: string;
    hp: number;
    maxHp: number;
    food: number;
    airPct: number;
    /** 0..15, already darkened by time of day and weather. */
    light: number;
    onGround: boolean;
    /** e.g. "minecraft:iron_pickaxe(192/250)". */
    held: string | null;
    /** e.g. null or "minecraft:furnace#3". */
    windowOpen: string | null;
  };
  threats: Array<{ id: number; type: string; dir: Direction; dist: number; hp?: number }>;
  dropsNear: Array<{ id: number; item: string; count: number; dir: Direction; dist: number }>;
  /** Consumed mailbox: cleared after the response that carried it is produced. */
  alerts: WatchAlert[];
  /** Present when an async flow__run job is currently holding the body in the background. */
  activeFlow?: { jobId: string; name: string; startedTick: number; elapsedTicks: number };
}

export interface WorldDelta {
  systemMessages?: import('./world.js').SystemMessage[];
  span: { fromTick: number; toTick: number; elapsedMs: number };
  blocks: {
    changes: Array<{ pos: Vec3; before: BlockSpec; after: BlockSpec; actor?: string }>;
    truncated?: { total: number; summary: Record<string, number> };
  };
  inventory: {
    slotDiffs: Array<{ invSlot: number; before: ItemStackData | null; after: ItemStackData | null }>;
    netCounts: Record<string, number>;
  };
  window?: {
    windowId: number;
    type: string;
    slotDiffs: Array<{ menuSlot: number; before: ItemStackData | null; after: ItemStackData | null }>;
    furnace?: WindowState['furnace'];
  };
  drops: {
    spawned: Array<{ id: number; item: string; count: number; pos: Vec3 }>;
    remainingNearby: Array<{ id: number; item: string; count: number; pos: Vec3; dist: number }>;
  };
  entities: {
    damaged: Array<{ id: number; type: string; hpDelta: number }>;
    killed: Array<{ id: number; type: string; pos: Vec3 }>;
  };
  self: {
    movedFrom?: Vec3;
    movedTo?: Vec3;
    hpDelta: number;
    foodDelta: number;
    airTicksDelta: number;
    heldChanged?: { before: string | null; after: string | null };
  };
}

/** L1 (obs/body/watch) result: no report-related fields. */
export interface ActionResult<T = unknown> {
  tool: string;
  effectStatus: EffectStatus;
  controlStatus: ControlStatus;
  controlOnly?: boolean;
  reason?: FailureReason;
  reasonDetail?: string;
  evidence?: Evidence[];
  attribution?: Attribution;
  data?: T;
  delta?: WorldDelta;
  hud: AmbientHud;
}

/**
 * True only when the authoritative delta contains a concrete state transition.
 * Compaction summaries and truncated history markers are deliberately ignored.
 */
export function deltaHasChange(delta: WorldDelta): boolean {
  if (delta.blocks.changes.length > 0) return true;
  if (delta.inventory.slotDiffs.length > 0) return true;
  if (Object.values(delta.inventory.netCounts).some((n) => n !== 0)) return true;
  if (delta.window && delta.window.slotDiffs.length > 0) return true;
  if (delta.drops.spawned.length > 0) return true;
  if (delta.entities.damaged.length > 0 || delta.entities.killed.length > 0) return true;
  const self = delta.self;
  // Ambient self-harm or hunger/air ticks are not action-caused world progress.
  return !!self.movedFrom || !!self.movedTo || !!self.heldChanged;
}

/** L2/L3 (act/flow/lib) result: adds report folding and phase info. */
export interface CompoundActionResult<T = unknown> extends ActionResult<T> {
  reportMode: ReportMode;
  escalatedFrom?: 'compact';
  failedPhase?: string;
  trace?: StepTraceEntry[];
}

/**
 * Compaction keeps net counts and furnaces progress, drops per-cell detail.
 * Returns a new object; the input is never mutated.
 */
export function compactDelta(delta: WorldDelta): WorldDelta {
  const summary: Record<string, number> = {};
  for (const change of delta.blocks.changes) {
    const key = `${change.before.id}->${change.after.id}`;
    summary[key] = (summary[key] ?? 0) + 1;
  }
  const truncated = delta.blocks.truncated
    ?? (delta.blocks.changes.length > 0
      ? { total: delta.blocks.changes.length, summary }
      : undefined);
  return {
    span: delta.span,
    ...(delta.systemMessages?.length ? { systemMessages: delta.systemMessages } : {}),
    blocks: { changes: [], ...(truncated ? { truncated } : {}) },
    inventory: { slotDiffs: [], netCounts: delta.inventory.netCounts },
    ...(delta.window
      ? {
          window: {
            windowId: delta.window.windowId,
            type: delta.window.type,
            slotDiffs: [],
            ...(delta.window.furnace ? { furnace: delta.window.furnace } : {}),
          },
        }
      : {}),
    drops: delta.drops,
    entities: delta.entities,
    self: delta.self,
  };
}
