// The single in-memory world state (spec §5.1-2). All higher layers read facts from here;
// only this class touches WorldPort. L2 never sees the port or HTTP.

import type {
  BlockSpec,
  Box,
  Cell,
  Coverage,
  EntityFact,
  EventCursor,
  Fact,
  InvItemStack,
  ItemStackData,
  MaybeFact,
  OverviewMapCell,
  OverviewMapFact,
  PlacementEvaluation,
  PlacementRequest,
  RaycastResult,
  RecipesResponse,
  RecipeQuery,
  SelfState,
  SoundEvent,
  StreamFrame,
  SystemMessage,
  TagTable,
  ToolCapabilityFact,
  ToolCapabilityTargetResult,
  Vec3,
  WindowState,
  WorldPort,
  WorldSnapshot,
} from '@mc-agent/schema';
import { isUnknown, matchBlockSpec, normalizeId, unknown } from '@mc-agent/schema';
import type { EventBus } from './eventBus.js';
import { DiscoveryGraph } from './discovery.js';
import { HazardRegistry } from './hazard.js';
import { SurfaceShell, computeFaces, spanCells } from './surfaceShell.js';
import { resolveObjectHandle, type ResolvedObject } from './objects.js';
import { ToolCapabilityCache, stableInventoryKey, stableSpecKey } from './toolCapability.js';
import type { BlockChangeRecord, ExposedCell, ReadCellsResult, ShellSnapshot, ShellSource } from './types.js';
import { expandBox, inBox, isAirSpec, key } from './util.js';

type SelfView = { pos: Vec3; yaw: number; pitch: number; eyeHeight: number; dimension: string };

function selfView(self: SelfState): SelfView {
  return { pos: self.pos, yaw: self.yaw, pitch: self.pitch, eyeHeight: self.eyeHeight, dimension: self.dimension };
}

function sameView(a: SelfView, b: SelfView): boolean {
  return a.dimension === b.dimension
    && a.pos[0] === b.pos[0] && a.pos[1] === b.pos[1] && a.pos[2] === b.pos[2]
    && a.yaw === b.yaw && a.pitch === b.pitch && a.eyeHeight === b.eyeHeight;
}

function isDimensionPlaceholder(previous: SelfState | undefined, next: SelfState): boolean {
  // Loading can publish a zeroed self sample before the new level's player state.
  return previous !== undefined && previous.dimension !== next.dimension &&
    next.hp === 0 && next.pos.every((value) => value === 0);
}

export interface WorldStoreOptions {
  shellRadius?: number;
  shellHalfHeight?: number;
  entityRadius?: number;
  maxBlockLog?: number;
  /** Facts older than this are not readable (§3.6: >10 ticks without self_tick = Unknown). */
  freshnessMs?: number;
  /** Spacing between automatic resync attempts after a failed restore. */
  recoveryRetryMs?: number;
  onError?: (e: unknown) => void;
}

const FACT_COVERAGE = { loaded: true, truncated: false } as const;
/** Matches the observer's /raycast default when no maxDistance is supplied. */
export const DEFAULT_RAYCAST_DISTANCE = 5;
const EMPTY_ENTITIES: ReadonlyMap<number, EntityFact> = new Map();
const DEFAULT_FRESHNESS_MS = 500;
const DEFAULT_RECOVERY_RETRY_MS = 500;

export interface RemovedEntity {
  type: string;
  pos: Vec3;
  hp?: number;
}

/** Fair short-term object-permanence memory for directly observed drops that left LOS without pickup. */
export interface LostDropMemory {
  id: number;
  item: string;
  count: number;
  lastPos: Vec3;
  lastTick: number;
  dimension: string;
}

const LOST_DROP_TTL_TICKS = 600;
const LOST_DROP_MAX = 64;

export class WorldStore implements ShellSource {
  private selfFact: Fact<SelfState> | undefined;
  private inventoryFact: Fact<InvItemStack[]> | undefined;
  private cachedInventorySig = '';
  private windowFact: Fact<WindowState> | undefined;
  private tagsFact: Fact<TagTable> | undefined;
  private readonly entityMap = new Map<number, EntityFact>();
  private readonly removed = new Map<number, RemovedEntity>();
  private readonly lostDrops = new Map<number, LostDropMemory>();
  private readonly inventoryMap = new Map<number, ItemStackData>();
  private readonly sounds: SoundEvent[] = [];
  private readonly messages: SystemMessage[] = [];
  private readonly blockLog: BlockChangeRecord[] = [];
  private readonly unsubs: Array<() => void> = [];
  private readonly staleListeners = new Set<(stale: boolean) => void>();
  private staleTimer: ReturnType<typeof setTimeout> | null = null;
  private staleNotified = false;

  readonly shells = new Map<string, SurfaceShell>();
  readonly discoveries = new Map<string, DiscoveryGraph>();
  readonly overviewMaps = new Map<string, Map<string, OverviewMapCell>>();
  readonly hazards = new HazardRegistry();
  readonly toolCapabilities = new ToolCapabilityCache();

  private tick = 0;
  private seq = 0;
  private epoch = 0;
  private droppedThroughSeq = 0;
  private buffer: StreamFrame[] | null = null;
  private bufferOverflow = false;
  private resyncPromise: Promise<void> | null = null;
  private resyncAgain = false;
  private stopped = false;
  private lastObservationWall = 0;
  private recoveryFailed = false;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  /** Reset that triggered the next resync; the bus cursor may already be ahead. */
  private boundary: EventCursor | null = null;
  /** Incremented by every reset so an in-flight restore can be discarded as a unit. */
  private taskToken = 0;
  /** Epoch of the latest reset, used to tell a reconnect within one epoch from a new one. */
  private latestResetEpoch: number | null = null;
  /** Highest block sequence recorded as evidence, separate from the general frame cursor. */
  private lastBlockSeq = 0;
  /** The most recent crosshair-only raycast, with the view that produced it. */
  private crosshairFact: MaybeFact<RaycastResult> | undefined;
  private crosshairView: SelfView | undefined;
  private crosshairScanned = 0;
  /** Changes on every observed view or block evidence change; in-flight rays cannot rebind. */
  private raycastRevision = 0;

  constructor(
    private readonly port: WorldPort,
    private readonly bus: EventBus,
    private readonly opts: WorldStoreOptions = {},
  ) {
    this.unsubs.push(this.bus.on('self_tick', (f) => this.onFrame(f)));
    this.unsubs.push(this.bus.on('block_changed', (f) => this.onFrame(f)));
    this.unsubs.push(this.bus.on('inventory_changed', (f) => this.onFrame(f)));
    this.unsubs.push(this.bus.on('window_changed', (f) => this.onFrame(f)));
    this.unsubs.push(this.bus.on('entity_delta', (f) => this.onFrame(f)));
    this.unsubs.push(this.bus.on('sound_event', (f) => this.onFrame(f)));
    this.unsubs.push(this.bus.on('system_message', (f) => this.onFrame(f)));
    this.unsubs.push(
      this.bus.on('stream_reset', (f) => {
        // Every reset invalidates the in-flight restore. Crossing an epoch also discards its
        // buffer; a reset within the same epoch keeps buffered action evidence, which the
        // server's snapshot cannot reconstruct.
        const sameEpoch = this.latestResetEpoch === f.epoch;
        this.latestResetEpoch = f.epoch;
        this.boundary = { epoch: f.epoch, seq: f.seq };
        this.taskToken += 1;
        this.raycastRevision += 1;
        this.invalidateCrosshair();
        this.toolCapabilities.clear();
        this.sounds.length = 0;
        this.messages.length = 0;
        if (sameEpoch) this.buffer ??= [];
        else this.buffer = [];
        if (f.reason === 'cursor_expired' || f.reason === 'gap_too_large' || f.reason === 'slow_consumer') {
          // The server could not replay this gap: evidence before this point is incomplete.
          this.droppedThroughSeq = Math.max(this.droppedThroughSeq, f.seq);
        }
        void this.resync();
      }),
    );
  }

  /** The single freshness judgement every higher layer should reuse. */
  isFresh(now = Date.now()): boolean {
    if (this.stopped || this.buffer !== null || this.recoveryFailed) return false;
    return this.selfFact !== undefined && now - this.lastObservationWall <= (this.opts.freshnessMs ?? DEFAULT_FRESHNESS_MS);
  }

  /** One-shot freshness deadline; listeners fire true only after the store actually goes stale. */
  onStaleChange(listener: (stale: boolean) => void): () => void {
    this.staleListeners.add(listener);
    return () => this.staleListeners.delete(listener);
  }

  get self(): Fact<SelfState> | undefined {
    return this.isFresh() ? this.selfFact : undefined;
  }

  get inventory(): Fact<InvItemStack[]> | undefined {
    return this.isFresh() ? this.inventoryFact : undefined;
  }

  get window(): Fact<WindowState> | undefined {
    return this.isFresh() ? this.windowFact : undefined;
  }

  get tags(): Fact<TagTable> | undefined {
    return this.tagsFact;
  }

  /** The single EventBus instance that feeds this store; kernel components subscribe here. */
  get eventBus(): EventBus {
    return this.bus;
  }

  get entities(): ReadonlyMap<number, EntityFact> {
    return this.isFresh() ? this.entityMap : EMPTY_ENTITIES;
  }

  /**
   * Fair short-term memory of recently observed dropped items that left LOS without
   * an inventory increase (e.g. a diamond rolling down a ledge edge). Strictly read from
   * prior lawful observations only; never x-rays live coordinates.
   */
  recentLostDrops(radius?: number, filterItem?: string): LostDropMemory[] {
    if (!this.isFresh()) return [];
    const self = this.selfFact?.value;
    if (!self) return [];
    const minTick = this.tick - LOST_DROP_TTL_TICKS;
    const normFilter = filterItem ? normalizeId(filterItem) : undefined;
    const out: LostDropMemory[] = [];
    for (const [id, entry] of [...this.lostDrops.entries()]) {
      if (entry.dimension !== self.dimension || entry.lastTick < minTick || this.entityMap.has(id)) {
        this.lostDrops.delete(id);
        continue;
      }
      if (normFilter && normalizeId(entry.item) !== normFilter) continue;
      if (radius !== undefined) {
        const d = Math.hypot(entry.lastPos[0] - self.pos[0], entry.lastPos[1] - self.pos[1], entry.lastPos[2] - self.pos[2]);
        if (d > radius) continue;
      }
      out.push(entry);
    }
    return out;
  }

  forgetLostDrop(id: number): void {
    this.lostDrops.delete(id);
  }

  /** Last crosshair raycast, valid only while self position and view are unchanged. */
  get crosshair(): MaybeFact<RaycastResult> | undefined {
    const self = this.self?.value;
    const view = this.crosshairView;
    if (!self || !view || !this.crosshairFact || !sameView(selfView(self), view)) return undefined;
    return this.crosshairFact;
  }

  /** Distance actually sampled by the cached crosshair ray; a miss beyond it is Unknown. */
  get crosshairScannedDistance(): number | undefined {
    return this.crosshair ? this.crosshairScanned : undefined;
  }

  get removedEntities(): ReadonlyMap<number, RemovedEntity> {
    return this.removed;
  }

  get eventSeq(): number {
    return this.seq;
  }

  get streamEpoch(): number {
    return this.epoch;
  }

  get serverTick(): number {
    return this.tick;
  }

  get activeShell(): SurfaceShell | undefined {
    const dim = this.selfFact?.value.dimension;
    return dim ? this.shells.get(dim) : undefined;
  }

  async bootstrap(): Promise<void> {
    const tags = await this.port.tags();
    if (!isUnknown(tags)) {
      this.tagsFact = tags;
      this.hazards.setTags(tags.value);
    }
    await this.resync();
  }

  stop(): void {
    this.stopped = true;
    this.clearRecoveryRetry();
    if (this.staleTimer) {
      clearTimeout(this.staleTimer);
      this.staleTimer = null;
    }
    for (const unsub of this.unsubs.splice(0)) unsub();
  }

  // ---- snapshot / reset handoff ----

  async resync(): Promise<void> {
    if (this.resyncPromise) {
      this.resyncAgain = true;
      return this.resyncPromise;
    }
    // A reset or a manual resync supersedes a pending timed retry; a failure schedules one.
    this.clearRecoveryRetry();
    this.resyncPromise = this.doResync().finally(() => {
      this.resyncPromise = null;
      if (this.resyncAgain && !this.stopped) {
        this.resyncAgain = false;
        void this.resync();
      }
    });
    return this.resyncPromise;
  }

  private async doResync(): Promise<void> {
    // Freeze this task's boundary and token; a later reset supersedes the task. The buffer
    // is shared across resets of one epoch so buffered action evidence survives, and is
    // replaced only when the reset crosses into a new epoch.
    const token = this.taskToken;
    this.bufferOverflow = false;
    const buffer = this.buffer ?? (this.buffer = []);
    const cursor = this.boundary ?? this.bus.streamCursor;
    this.boundary = null;
    const radius = this.opts.entityRadius ?? 48;
    let snap: MaybeFact<WorldSnapshot> | undefined;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      snap = await this.port.snapshot({
        scope: { kind: 'egocentric', radius },
        want: ['self', 'entities', 'inventory', 'window'],
        maxItems: 2048,
      });
      if (token !== this.taskToken) return;
      if (!isUnknown(snap) && snap.value.self !== undefined &&
          !isDimensionPlaceholder(this.selfFact?.value, snap.value.self)) break;
      await sleep(200);
      if (token !== this.taskToken) return;
    }
    if (!snap || isUnknown(snap) || snap.value.self === undefined ||
        isDimensionPlaceholder(this.selfFact?.value, snap.value.self)) {
      // A recovery with a gap must not reopen global readiness. Self ticks may still keep
      // the body position current, but facts stay unreadable until a resync succeeds.
      this.recoveryFailed = true;
      this.lastObservationWall = 0;
      if (this.buffer === buffer) this.buffer = null;
      for (const frame of buffer) this.applyFrame(frame);
      this.touchFreshness();
      this.opts.onError?.('snapshot failed');
      this.scheduleRecoveryRetry();
      return;
    }
    this.clearRecoveryRetry();
    this.applySnapshot(snap.value);
    this.recoveryFailed = false;
    if (cursor) {
      if (cursor.epoch !== this.epoch) {
        // A new epoch invalidates every old sequence number: restart the log at the boundary.
        this.epoch = cursor.epoch;
        this.seq = cursor.seq;
        this.droppedThroughSeq = cursor.seq;
        this.blockLog.length = 0;
        this.lastBlockSeq = 0;
      } else {
        this.seq = Math.max(this.seq, cursor.seq);
      }
    }
    const self = this.selfFact?.value;
    if (self) {
      const shell = this.shellFor(self.dimension);
      await shell.refresh(self.feetCell);
      await shell.whenIdle();
    }
    if (token !== this.taskToken) return;
    if (this.bufferOverflow) {
      this.recoveryFailed = true;
      this.lastObservationWall = 0;
      if (this.buffer === buffer) this.buffer = null;
      this.touchFreshness();
      this.opts.onError?.('resync buffer overflow');
      this.resyncAgain = true;
      return;
    }
    const cutTick = snap.value.serverTick;
    if (this.buffer === buffer) this.buffer = null;
    for (const frame of buffer) {
      if (frame.kind === 'stream_reset') continue;
      const t = frameTick(frame);
      if (frame.kind === 'block_changed') {
        // The snapshot covers the state at cutTick but not the evidence history. A
        // replayed block change at or before cutTick is still recorded for the diff.
        // Evidence is deduplicated by block sequence, not by the shared frame cursor:
        // a same-epoch reset can advance the cursor past a buffered change.
        if (frame.seq > this.lastBlockSeq) this.recordBlock(frame, t !== undefined && t > cutTick);
        continue;
      }
      if (t !== undefined && t <= cutTick && frame.kind !== 'sound_event' && frame.kind !== 'system_message') continue;
      this.applyFrame(frame);
    }
    // Publish freshness only after the snapshot and buffer handoff is complete; while the
    // buffer was open isFresh() was necessarily false, so an earlier touch could not clear
    // staleNotified and would suppress the next disconnect notification.
    this.touchFreshness();
  }

  private touchFreshness(): void {
    if (this.stopped) return;
    const delay = Math.max(1, this.opts.freshnessMs ?? DEFAULT_FRESHNESS_MS);
    if (this.staleTimer) clearTimeout(this.staleTimer);
    if (this.staleNotified && this.isFresh()) this.notifyStale(false);
    this.staleTimer = setTimeout(() => {
      this.staleTimer = null;
      if (this.stopped) return;
      if (!this.isFresh()) {
        this.notifyStale(true);
        return;
      }
      this.touchFreshness();
    }, delay + 1);
  }

  private notifyStale(stale: boolean): void {
    if (this.staleNotified === stale) return;
    this.staleNotified = stale;
    for (const listener of [...this.staleListeners]) {
      try {
        listener(stale);
      } catch {
        /* health listeners must never break the store */
      }
    }
  }

  private applySnapshot(snap: WorldSnapshot): void {
    // The snapshot tick is authoritative, including after an epoch change with a lower tick.
    this.tick = snap.serverTick;
    this.lastObservationWall = Date.now();
    const coverage = snap.coverage;
    this.selfFact = { value: snap.self!, source: 'authoritative', observedTick: snap.serverTick, coverage };
    this.inventoryMap.clear();
    for (const stack of snap.inventory ?? []) {
      this.inventoryMap.set(stack.invSlot, { item: stack.item, count: stack.count, ...(stack.meta ? { meta: stack.meta } : {}) });
    }
    this.inventoryFact = this.buildInventoryFact(snap.serverTick, coverage);
    this.windowFact = snap.window
      ? { value: snap.window, source: 'authoritative', observedTick: snap.serverTick, coverage }
      : undefined;
    this.entityMap.clear();
    this.removed.clear();
    this.lostDrops.clear();
    this.raycastRevision += 1;
    this.invalidateCrosshair();
    this.toolCapabilities.clear();
    for (const entity of snap.entities ?? []) this.entityMap.set(entity.id, entity);
  }

  // ---- stream frames ----

  private onFrame(frame: StreamFrame): void {
    if (this.buffer) {
      this.buffer.push(frame);
      if (this.buffer.length > 4096) {
        this.buffer.shift();
        this.bufferOverflow = true;
      }
      return;
    }
    this.applyFrame(frame);
  }

  private applyFrame(frame: StreamFrame): void {
    switch (frame.kind) {
      case 'self_tick': {
        const previous = this.selfFact?.value;
        if (isDimensionPlaceholder(previous, frame.self)) {
          this.lastObservationWall = Number.NEGATIVE_INFINITY;
          this.notifyStale(true);
          return;
        }
        if (previous && !sameView(selfView(previous), selfView(frame.self))) {
          this.raycastRevision += 1;
          this.invalidateCrosshair();
        }
        const dimChanged = previous !== undefined && previous.dimension !== frame.self.dimension;
        if (dimChanged) {
          this.toolCapabilities.clear();
          this.sounds.length = 0;
          this.messages.length = 0;
          this.entityMap.clear();
          this.removed.clear();
          this.lostDrops.clear();
        }
        this.tick = Math.max(this.tick, frame.tick);
        this.lastObservationWall = Date.now();
        this.touchFreshness();
        this.selfFact = {
          value: frame.self,
          source: 'authoritative',
          observedTick: frame.tick,
          coverage: FACT_COVERAGE,
        };
        this.touchShell(frame.self, dimChanged);
        return;
      }
      case 'block_changed':
        if (frame.seq > this.lastBlockSeq) this.recordBlock(frame, true);
        return;
      case 'inventory_changed': {
        this.tick = Math.max(this.tick, frame.tick);
        this.seq = Math.max(this.seq, frame.seq);
        const gainedItems = new Set<string>();
        for (const diff of frame.slotDiffs) {
          const prev = this.inventoryMap.get(diff.invSlot);
          if (diff.after === null) this.inventoryMap.delete(diff.invSlot);
          else {
            const prevCount = prev && normalizeId(prev.item) === normalizeId(diff.after.item) ? prev.count : 0;
            if (diff.after.count > prevCount) gainedItems.add(normalizeId(diff.after.item));
            this.inventoryMap.set(diff.invSlot, { ...diff.after });
          }
        }
        if (gainedItems.size > 0 && this.lostDrops.size > 0) {
          // Prune recently lost drops of an item we just picked up.
          for (const [id, entry] of [...this.lostDrops.entries()]) {
            if (gainedItems.has(normalizeId(entry.item)) && Math.abs(frame.tick - entry.lastTick) <= 40) {
              this.lostDrops.delete(id);
            }
          }
        }
        this.inventoryFact = this.buildInventoryFact(frame.tick, FACT_COVERAGE);
        this.toolCapabilities.invalidateInventory();
        return;
      }
      case 'window_changed': {
        this.tick = Math.max(this.tick, frame.tick);
        this.seq = Math.max(this.seq, frame.seq);
        this.windowFact = {
          value: frame.window,
          source: 'authoritative',
          observedTick: frame.tick,
          coverage: FACT_COVERAGE,
        };
        return;
      }
      case 'entity_delta': {
        if (frame.dimension !== this.selfFact?.value.dimension) return;
        this.tick = Math.max(this.tick, frame.tick);
        this.seq = Math.max(this.seq, frame.seq);
        for (const entity of frame.spawned) {
          this.entityMap.set(entity.id, entity);
          this.removed.delete(entity.id);
          this.lostDrops.delete(entity.id);
        }
        for (const entity of frame.updated) {
          this.entityMap.set(entity.id, entity);
          this.removed.delete(entity.id);
          this.lostDrops.delete(entity.id);
        }
        const selfPos = this.selfFact?.value.pos;
        for (const id of frame.removed) {
          const before = this.entityMap.get(id);
          if (before) {
            this.removed.set(id, {
              type: before.type,
              pos: before.pos,
              ...(frame.died?.includes(id) ? { hp: 0 } : before.hp !== undefined ? { hp: before.hp } : {}),
            });
            while (this.removed.size > 256) {
              const first = this.removed.keys().next().value;
              if (first === undefined) break;
              this.removed.delete(first);
            }
            // Record directly observed ItemEntities that vanished while outside immediate pickup reach
            // (>1.6m) so collect() can lawfully peek near lastPos without x-raying.
            if (before.itemDrop) {
              const d = selfPos
                ? Math.hypot(before.pos[0] - selfPos[0], before.pos[1] - selfPos[1], before.pos[2] - selfPos[2])
                : Infinity;
              if (d > 1.6) {
                this.lostDrops.set(id, {
                  id,
                  item: before.itemDrop.item,
                  count: before.itemDrop.count,
                  lastPos: before.pos,
                  lastTick: frame.tick,
                  dimension: frame.dimension,
                });
                while (this.lostDrops.size > LOST_DROP_MAX) {
                  const first = this.lostDrops.keys().next().value;
                  if (first === undefined) break;
                  this.lostDrops.delete(first);
                }
              }
            }
          }
          this.entityMap.delete(id);
        }
        return;
      }
      case 'sound_event':
      case 'system_message': {
        if (frame.dimension !== this.selfFact?.value.dimension) return;
        this.seq = Math.max(this.seq, frame.seq);
        if (frame.kind === 'sound_event') {
          this.sounds.push(frame);
          if (this.sounds.length > 32) this.sounds.shift();
        } else {
          this.messages.push(frame);
          if (this.messages.length > 32) this.messages.shift();
        }
        return;
      }
      case 'stream_reset':
        return;
    }
  }

  recentSounds(): SoundEvent[] {
    return this.isFresh() ? this.sounds.filter((f) => f.tick >= this.tick - 100) : [];
  }

  messagesSince(seq: number, fromTick: number): SystemMessage[] {
    return this.isFresh() ? this.messages.filter((f) => f.seq > seq && f.tick >= Math.max(fromTick, this.tick - 100)).slice(-8) : [];
  }

  private recordBlock(frame: Extract<StreamFrame, { kind: 'block_changed' }>, patchShell: boolean): void {
    this.tick = Math.max(this.tick, frame.tick);
    this.seq = Math.max(this.seq, frame.seq);
    this.lastBlockSeq = Math.max(this.lastBlockSeq, frame.seq);
    this.blockLog.push({
      seq: frame.seq,
      tick: frame.tick,
      dimension: frame.dimension,
      pos: frame.pos,
      before: frame.before,
      after: frame.after,
      ...(frame.actor !== undefined ? { actor: frame.actor } : {}),
    });
    while (this.blockLog.length > (this.opts.maxBlockLog ?? 1024)) {
      const dropped = this.blockLog.shift();
      if (dropped) this.droppedThroughSeq = Math.max(this.droppedThroughSeq, dropped.seq);
    }
    this.raycastRevision += 1;
    this.invalidateCrosshair();
    this.toolCapabilities.invalidatePos(frame.dimension, frame.pos);
    if (patchShell) {
      this.shells.get(frame.dimension)?.patch(
        frame.pos,
        frame.topologyChanged !== undefined ? { topologyChanged: frame.topologyChanged } : undefined,
      );
    }
  }

  private currentView(): SelfView | undefined {
    const self = this.self?.value;
    return self ? selfView(self) : undefined;
  }

  private invalidateCrosshair(): void {
    this.crosshairFact = undefined;
    this.crosshairView = undefined;
    this.crosshairScanned = 0;
  }

  private touchShell(self: SelfState, forceRefresh = false): void {
    const shell = this.shellFor(self.dimension);
    const op = forceRefresh ? shell.refresh(self.feetCell) : shell.recenter(self.feetCell);
    void op.catch((e) => this.opts.onError?.(e));
  }

  private buildInventoryFact(tick: number, coverage: Coverage): Fact<InvItemStack[]> {
    const value = [...this.inventoryMap.entries()]
      .map(([invSlot, stack]) => ({
        invSlot,
        item: stack.item,
        count: stack.count,
        ...(stack.meta ? { meta: stack.meta } : {}),
      }))
      .sort((a, b) => a.invSlot - b.invSlot);
    this.cachedInventorySig = stableInventoryKey(value);
    return { value, source: 'authoritative', observedTick: tick, coverage };
  }

  private shellFor(dimension: string): SurfaceShell {
    let shell = this.shells.get(dimension);
    if (!shell) {
      shell = new SurfaceShell(this, dimension, {
        radius: this.opts.shellRadius ?? 24,
        halfHeight: this.opts.shellHalfHeight ?? 16,
      });
      this.shells.set(dimension, shell);
    }
    return shell;
  }

  discoveryFor(dimension: string): DiscoveryGraph {
    let graph = this.discoveries.get(dimension);
    if (!graph) {
      graph = new DiscoveryGraph();
      this.discoveries.set(dimension, graph);
    }
    return graph;
  }

  // ---- read exits (the only three; L2 may not touch WorldPort) ----

  async snapshotBox(dimension: string, box: Box, opts: { includeProps?: boolean; extended?: boolean } = {}): Promise<MaybeFact<ShellSnapshot>> {
    const res = await this.port.snapshot({
      dimension,
      scope: { kind: 'box', min: box.min, max: box.max },
      want: ['blocks'],
      exposedOnly: true,
      ...(opts.extended ? { extended: true } : {}),
      includeProps: opts.includeProps ?? true,
      maxItems: 65536,
    });
    if (isUnknown(res)) return res;
    if (!res.value.coverage.loaded) return unknown('region not loaded');
    const cells: ExposedCell[] = (res.value.blocks ?? []).map((b) => ({
      pos: b.pos,
      spec: b.spec,
      faces: [],
      ...(b.solid !== undefined ? { solid: b.solid } : {}),
    }));
    return {
      value: { tick: res.value.serverTick, cells, airSpans: res.value.airSpans, truncated: res.value.coverage.truncated },
      source: 'authoritative',
      observedTick: res.observedTick,
      coverage: res.coverage,
    };
  }

  /**
   * Memory-first read. Radius <= the shell window must be served without HTTP; a coverage
   * gap is Unknown. Only an explicit `allowExtended` (radius beyond the shell) scans.
   */
  async readCells(box: Box, opts: { allowExtended?: boolean; includeAir?: boolean } = {}): Promise<MaybeFact<ReadCellsResult>> {
    if (!this.isFresh()) return unknown('observation stale');
    const includeAir = opts.includeAir !== false;
    const shell = this.activeShell;
    const memory = shell?.ready && shell.covers(box) ? this.memoryResult(shell, box, includeAir) : undefined;
    if (memory) return memory;
    if (!opts.allowExtended) {
      if (!shell) return unknown('shell not ready');
      const epochBefore = this.epoch;
      await shell.whenIdle();
      if (!this.isFresh() || epochBefore !== this.epoch || this.activeShell !== shell) {
        return unknown('observation stale');
      }
      if (shell.ready && shell.covers(box)) return this.memoryResult(shell, box, includeAir);
      return unknown('shell coverage gap');
    }
    return this.scanExtended(box, includeAir);
  }

  private memoryResult(shell: SurfaceShell, box: Box, includeAir = true): MaybeFact<ReadCellsResult> {
    const tick = Math.max(shell.observedTick, this.tick);
    return {
      value: { tick, cells: shell.cellsIn(box), ...(includeAir ? { air: shell.airIn(box) } : { air: [] }), extended: false, truncated: false },
      source: 'observed',
      observedTick: tick,
      coverage: FACT_COVERAGE,
    };
  }

  async scanExtended(box: Box, includeAir = true): Promise<MaybeFact<ReadCellsResult>> {
    if (!this.isFresh()) return unknown('observation stale');
    const dimension = this.selfFact?.value.dimension;
    if (!dimension) return unknown('self not observed');
    const expanded = expandBox(box, 1);
    const res = await this.snapshotBox(dimension, expanded, { includeProps: true, extended: true });
    if (isUnknown(res)) return res;
    if (this.self?.value.dimension !== dimension) return unknown('dimension changed during extended scan');
    if (res.value.truncated) return unknown('extended scan truncated');
    const present = new Set(res.value.cells.filter((c) => !isAirSpec(c.spec)).map((c) => key(c.pos)));
    const cells: ExposedCell[] = res.value.cells
      .filter((c) => !isAirSpec(c.spec) && inBox(c.pos, box))
      .map((c) => ({ ...c, faces: computeFaces(c.pos, present) }));
    const air: ExposedCell[] = includeAir
      ? [
          ...res.value.cells
            .filter((c) => isAirSpec(c.spec) && inBox(c.pos, box))
            .map((c) => ({ ...c, faces: [] })),
          ...spanCells(res.value.airSpans ?? [], box),
        ]
      : [];
    return {
      value: { tick: res.value.tick, cells, air, extended: true, truncated: res.value.truncated },
      source: res.source,
      observedTick: res.observedTick,
      coverage: res.coverage,
    };
  }

  async raycast(opts?: { targetPos?: Vec3; face?: string; maxDistance?: number; projection?: import('@mc-agent/schema').RaycastRequest['projection'] }): Promise<MaybeFact<RaycastResult>> {
    const crosshair = opts?.targetPos === undefined && opts?.face === undefined && opts?.projection === undefined;
    const requestView = crosshair ? this.currentView() : undefined;
    const requestRevision = this.raycastRevision;
    const fact = await this.port.raycast(opts as never);
    if (crosshair && requestView && requestRevision === this.raycastRevision) {
      this.crosshairFact = fact;
      this.crosshairView = requestView;
      this.crosshairScanned = opts?.maxDistance ?? DEFAULT_RAYCAST_DISTANCE;
    }
    return fact;
  }

  recipes(item: string, opts?: RecipeQuery): Promise<MaybeFact<RecipesResponse>> {
    return this.port.recipes(item, opts);
  }

  /**
   * Authoritative placement rule query bound to epoch, dimension, target BlockSpec, and stance;
   * retries transient observation drift during `/place_eval` and fails closed on persistent churn.
   */
  async placeCapability(req: Omit<PlacementRequest, 'dimension' | 'current'>): Promise<MaybeFact<PlacementEvaluation>> {
    return this.retryTransient('placement observation changed during place_eval', () => this.evalPlaceCapabilityOnce(req));
  }

  private async evalPlaceCapabilityOnce(
    req: Omit<PlacementRequest, 'dimension' | 'current'>,
  ): Promise<MaybeFact<PlacementEvaluation>> {
    const self = this.selfFact?.value;
    if (!self || !this.isFresh()) return unknown('placement observation is stale');
    const current = this.blockAt(req.pos);
    if (isUnknown(current)) return current;
    const epoch = this.epoch;
    const res = await this.port.placeEval({ ...req, dimension: self.dimension, current: current.value });
    if (isUnknown(res)) return res;
    const now = this.selfFact?.value;
    const target = this.blockAt(req.pos);
    if (this.stopped || !this.isFresh() || epoch !== this.epoch || !now
      || res.value.dimension !== self.dimension || now.dimension !== self.dimension
      || Math.hypot(...now.pos.map((v, i) => v - self.pos[i]!)) > 0.15
      || isUnknown(target) || stableSpecKey(current.value) !== stableSpecKey(target.value)) {
      return unknown('placement observation changed during place_eval');
    }
    return res;
  }

  /** Cache-only synchronous lookup for Expr, HUD, and object projection (zero HTTP). */
  peekToolCapability(pos: Vec3): ToolCapabilityTargetResult | undefined {
    if (!this.isFresh()) return undefined;
    const self = this.selfFact?.value;
    const inv = this.inventoryFact?.value;
    if (!self || !inv) return undefined;
    const current = this.blockAt(pos);
    if (isUnknown(current)) return undefined;
    const entry = this.toolCapabilities.get(this.epoch, self.dimension, pos, current.value, this.cachedInventorySig);
    if (!entry) return undefined;
    return {
      pos: entry.pos,
      spec: entry.spec,
      requiresCorrectToolForDrops: entry.requiresCorrectToolForDrops,
      tools: entry.tools.map((t) => ({ ...t })),
    };
  }

  /**
   * Authoritative batch tool capability query bound to epoch, dimension, BlockSpec, and inventory.
   * Reuses valid cached entries and batches remaining targets; retries transient pickup races and
   * fails closed with Unknown on persistent mismatch.
   */
  async toolCapability(
    targets: ReadonlyArray<Vec3 | { pos: Vec3; expected?: BlockSpec }>,
  ): Promise<MaybeFact<ToolCapabilityFact>> {
    return this.retryTransient('inventory changed during tool_eval', () => this.evalToolCapabilityOnce(targets));
  }

  private async retryTransient<T>(transientReason: string, op: () => Promise<MaybeFact<T>>): Promise<MaybeFact<T>> {
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const res = await op();
      if (!isUnknown(res) || res.reason !== transientReason || attempt === 3) {
        return res;
      }
      await new Promise((r) => setTimeout(r, 50));
    }
    return unknown(transientReason);
  }

  private async evalToolCapabilityOnce(
    targets: ReadonlyArray<Vec3 | { pos: Vec3; expected?: BlockSpec }>,
  ): Promise<MaybeFact<ToolCapabilityFact>> {
    if (!this.isFresh()) return unknown('observation stale');
    const self = this.selfFact?.value;
    const invFact = this.inventoryFact;
    if (!self || !invFact) return unknown('self or inventory not observed');
    if (targets.length === 0) return unknown('empty targets');

    const dimension = self.dimension;
    const epoch = this.epoch;
    const inv = invFact.value;
    const invSig = stableInventoryKey(inv);

    const unique: Array<{ keyStr: string; pos: Vec3; expected: BlockSpec }> = [];
    const seen = new Set<string>();
    const requestedKeys: string[] = [];

    for (const item of targets) {
      const pos: Vec3 = 'pos' in item ? item.pos : item;
      const expected = 'pos' in item ? item.expected : undefined;
      const observed = this.blockAt(pos);
      if (isUnknown(observed)) return unknown(observed.reason);
      if (expected && !matchBlockSpec(observed.value, expected)) {
        return unknown('expected block state mismatch before tool_eval');
      }
      const k = key(pos);
      requestedKeys.push(k);
      if (!seen.has(k)) {
        seen.add(k);
        unique.push({ keyStr: k, pos, expected: observed.value });
      }
    }

    const byKey = new Map<string, ToolCapabilityTargetResult>();
    const misses: Array<{ keyStr: string; pos: Vec3; expected: BlockSpec }> = [];
    for (const u of unique) {
      const cached = this.toolCapabilities.get(epoch, dimension, u.pos, u.expected, invSig);
      if (cached) {
        byKey.set(u.keyStr, {
          pos: cached.pos,
          spec: cached.spec,
          requiresCorrectToolForDrops: cached.requiresCorrectToolForDrops,
          tools: cached.tools.map((t) => ({ ...t })),
        });
      } else {
        misses.push(u);
      }
    }

    const BATCH_LIMIT = 64;
    for (let i = 0; i < misses.length; i += BATCH_LIMIT) {
      const batch = misses.slice(i, i + BATCH_LIMIT);
      const res = await this.port.toolEval({
        dimension,
        targets: batch.map((b) => ({ pos: b.pos, expected: b.expected })),
      });
      if (isUnknown(res)) return res;
      if (this.stopped || !this.isFresh()) return unknown('observation became stale during tool_eval');
      const nowSelf = this.selfFact?.value;
      const nowInv = this.inventoryFact?.value;
      if (!nowSelf || !nowInv) return unknown('self or inventory lost during tool_eval');
      if (nowSelf.dimension !== dimension || res.value.dimension !== dimension) {
        return unknown('dimension changed during tool_eval');
      }
      if (this.epoch !== 0 && res.value.cursor.epoch !== this.epoch) {
        return unknown('epoch changed during tool_eval');
      }
      if (stableInventoryKey(res.value.inventory) !== stableInventoryKey(nowInv)) {
        return unknown('inventory changed during tool_eval');
      }
      const nowInvSig = stableInventoryKey(nowInv);
      if (nowInvSig !== invSig) {
        return unknown('inventory changed during tool_eval');
      }
      for (const evaluated of res.value.targets) {
        const nowBlock = this.blockAt(evaluated.pos);
        if (isUnknown(nowBlock)) return unknown('target became unknown during tool_eval');
        if (stableSpecKey(nowBlock.value) !== stableSpecKey(evaluated.spec)) {
          return unknown('target block changed during tool_eval');
        }
        const k = key(evaluated.pos);
        this.toolCapabilities.set({
          epoch: this.epoch,
          dimension,
          pos: evaluated.pos,
          blockSig: stableSpecKey(evaluated.spec),
          invSig: nowInvSig,
          spec: evaluated.spec,
          requiresCorrectToolForDrops: evaluated.requiresCorrectToolForDrops,
          tools: evaluated.tools.map((t) => ({ ...t })),
        });
        byKey.set(k, evaluated);
      }
    }

    const resultTargets: ToolCapabilityTargetResult[] = [];
    for (const k of requestedKeys) {
      const entry = byKey.get(k);
      if (!entry) return unknown('missing tool capability result');
      resultTargets.push(entry);
    }

    return {
      value: {
        cursor: { epoch: this.epoch, seq: this.seq },
        dimension,
        serverTick: this.tick,
        inventory: [...(this.inventoryFact?.value ?? inv)],
        targets: resultTargets,
        caveat: 'base_destroy_speed_only',
      },
      source: 'authoritative',
      observedTick: this.tick,
      coverage: FACT_COVERAGE,
    };
  }

  // ---- reads used by the projector/diff ----

  getCell(pos: Vec3): ExposedCell | undefined {
    const shell = this.activeShell;
    return this.isFresh() && shell?.ready ? shell.get(pos) : undefined;
  }

  /** Resolve an object handle against the current dimension's live exposed shell only. */
  resolveObject(handle: string): ResolvedObject | undefined {
    const self = this.self?.value;
    if (!self) return undefined;
    const shell = this.shells.get(self.dimension);
    if (!shell?.ready) return undefined;
    return resolveObjectHandle(handle, self.dimension, (pos) => shell.get(pos), this.tags?.value);
  }

  /** Object cells in the same order and membership as a successful handle resolution. */
  objectCells(handle: string): Cell[] | undefined {
    const object = this.resolveObject(handle);
    if (!object) return undefined;
    return object.cells.map((cell, index) => ({ pos: cell.pos, spec: cell.spec, index }));
  }

  /** Authoritative collision presence for one observed cell; absent evidence stays Unknown. */
  solidAt(pos: Vec3): boolean | undefined {
    if (!this.isFresh()) return undefined;
    const shell = this.activeShell;
    if (!shell?.ready || !shell.covers({ min: pos, max: pos })) return undefined;
    const cell = shell.get(pos);
    if (cell) return cell.solid;
    if (shell.airAt(pos)) return false;
    return undefined;
  }

  /** The shell lexically, then the recent change log; both bounded by dimension and coverage. */
  blockAt(pos: Vec3): MaybeFact<BlockSpec> {
    if (!this.isFresh()) return unknown('observation stale');
    const shell = this.activeShell;
    if (!shell?.ready || !shell.covers({ min: pos, max: pos })) return unknown('outside shell coverage');
    const cell = shell.get(pos);
    if (cell) {
      return { value: cell.spec, source: 'observed', observedTick: this.tick, coverage: FACT_COVERAGE };
    }
    if (!shell.usesConnectedDomain) {
      const dimension = this.selfFact?.value.dimension;
      const event = this.blockLog.findLast((entry) => entry.dimension === dimension && key(entry.pos) === key(pos));
      if (event) return { value: event.after, source: 'observed', observedTick: event.tick, coverage: FACT_COVERAGE };
    }
    const air = shell.airAt(pos);
    if (air) {
      return { value: air, source: 'observed', observedTick: this.tick, coverage: FACT_COVERAGE };
    }
    return unknown('not observed in the active shell');
  }

  inventoryCounts(): Map<string, number> {
    const out = new Map<string, number>();
    if (!this.isFresh()) return out;
    for (const stack of this.inventoryMap.values()) {
      out.set(stack.item, (out.get(stack.item) ?? 0) + stack.count);
    }
    return out;
  }

  /** Block changes after `seq` for the active dimension; truncation is explicit. */
  blockChangesSince(seq: number): { changes: BlockChangeRecord[]; truncated?: { total: number; summary: Record<string, number> } } {
    const dimension = this.selfFact?.value.dimension;
    const changes = this.blockLog.filter((c) => c.seq > seq && (dimension === undefined || c.dimension === dimension));
    if (seq < this.droppedThroughSeq) {
      const summary: Record<string, number> = {};
      for (const c of changes) {
        const k = `${c.before.id}->${c.after.id}`;
        summary[k] = (summary[k] ?? 0) + 1;
      }
      return { changes, truncated: { total: changes.length, summary } };
    }
    return { changes };
  }

  entityList(): EntityFact[] {
    return this.isFresh() ? [...this.entityMap.values()] : [];
  }

  /**
   * Read coarse 4x4 surface overview within `radius` (defaults to 128), merging into
   * the per-dimension explored cache. Sealed underground views return cached history only.
   */
  async readOverviewMap(opts: { radius?: number; cellSize?: number } = {}): Promise<MaybeFact<OverviewMapFact>> {
    if (!this.isFresh()) return unknown('observation stale');
    const self = this.selfFact?.value;
    if (!self) return unknown('self not observed');
    const radius = Math.max(16, Math.min(192, Math.floor(opts.radius ?? 128)));
    const cellSize = Math.max(2, Math.min(8, Math.floor(opts.cellSize ?? 4)));
    let cache = this.overviewMaps.get(self.dimension);
    if (!cache) {
      cache = new Map<string, OverviewMapCell>();
      this.overviewMaps.set(self.dimension, cache);
    }

    let skyVisible = self.skyLight > 0;
    let observedTick = this.tick;
    let source: 'authoritative' | 'observed' = 'observed';

    if (this.port.overviewMap) {
      const fact = await this.port.overviewMap({ radius, cellSize });
      if (!isUnknown(fact)) {
        skyVisible = fact.value.skyVisible;
        observedTick = fact.observedTick;
        source = 'authoritative';
        if (skyVisible) {
          for (const cell of fact.value.cells) {
            cache.set(`${cell.cx},${cell.cz}`, cell);
          }
        }
      } else if (!this.activeShell?.ready) {
        return fact;
      }
    } else if (skyVisible && this.activeShell?.ready) {
      // Fallback for offline/test WorldPorts without /overview_map: aggregate visible top shell blocks.
      const highest = new Map<string, ExposedCell>();
      for (const cell of this.activeShell.all()) {
        if (isAirSpec(cell.spec)) continue;
        const cx = Math.floor(cell.pos[0] / cellSize);
        const cz = Math.floor(cell.pos[2] / cellSize);
        const k = `${cx},${cz}`;
        const prev = highest.get(k);
        if (!prev || cell.pos[1] > prev.pos[1]) highest.set(k, cell);
      }
      for (const [k, cell] of highest) {
        const [cx, cz] = k.split(',').map(Number);
        const fluid = cell.spec.fluid?.kind;
        const id = cell.spec.id;
        const terrain = fluid === 'lava'
          ? 'lava'
          : fluid === 'water'
            ? 'water'
            : (id.includes('leaves') || id.includes('log'))
              ? 'forest'
              : 'land';
        cache.set(k, { cx: cx!, cz: cz!, surfaceY: cell.pos[1], biome: self.biome, terrain });
      }
    }

    const px = self.feetCell[0];
    const pz = self.feetCell[2];
    const minCx = Math.floor((px - radius) / cellSize);
    const maxCx = Math.floor((px + radius) / cellSize);
    const minCz = Math.floor((pz - radius) / cellSize);
    const maxCz = Math.floor((pz + radius) / cellSize);
    const cells: OverviewMapCell[] = [];
    for (let cz = minCz; cz <= maxCz; cz += 1) {
      for (let cx = minCx; cx <= maxCx; cx += 1) {
        const hit = cache.get(`${cx},${cz}`);
        cells.push(hit ?? { cx, cz, surfaceY: null, biome: 'unknown', terrain: 'unknown' });
      }
    }
    return {
      value: { serverTick: observedTick, dimension: self.dimension, cellSize, skyVisible, cells },
      source,
      observedTick,
      coverage: FACT_COVERAGE,
    };
  }

  playerCursor(): EventCursor | undefined {
    return this.bus.streamCursor;
  }

  /** One timed attempt, not one task per tick: normal ticks never start a restore. */
  private scheduleRecoveryRetry(): void {
    if (this.stopped || this.retryTimer) return;
    const timer = setTimeout(() => {
      this.retryTimer = null;
      if (!this.stopped && this.recoveryFailed) void this.resync();
    }, this.opts.recoveryRetryMs ?? DEFAULT_RECOVERY_RETRY_MS);
    (timer as { unref?: () => void }).unref?.();
    this.retryTimer = timer;
  }

  private clearRecoveryRetry(): void {
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
  }
}

function frameTick(frame: StreamFrame): number | undefined {
  return frame.kind === 'stream_reset' ? undefined : frame.tick;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
