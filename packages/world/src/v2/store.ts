// The single in-memory world state (spec §5.1-2). All higher layers read facts from here;
// only this class touches WorldPort. L2 never sees the port or HTTP.

import type {
  BlockSpec,
  Box,
  Coverage,
  EntityFact,
  EventCursor,
  Fact,
  InvItemStack,
  MaybeFact,
  RaycastResult,
  RecipesResponse,
  SelfState,
  StreamFrame,
  TagTable,
  Vec3,
  WindowState,
  WorldPort,
  WorldSnapshot,
} from '@mc-agent/schema';
import { isUnknown, unknown } from '@mc-agent/schema';
import type { EventBus } from './eventBus.js';
import { DiscoveryGraph } from './discovery.js';
import { HazardRegistry } from './hazard.js';
import { SurfaceShell, computeFaces } from './surfaceShell.js';
import type { BlockChangeRecord, ExposedCell, ReadCellsResult, ShellSnapshot, ShellSource } from './types.js';
import { expandBox, inBox, key } from './util.js';

export interface WorldStoreOptions {
  /** Shell window radius (horizontal); reads inside it stay in memory. */
  shellRadius?: number;
  /** Shell window half-height. */
  shellHalfHeight?: number;
  /** Bootstrap entity snapshot radius. */
  entityRadius?: number;
  maxBlockLog?: number;
  onError?: (e: unknown) => void;
}

const FACT_COVERAGE = { loaded: true, truncated: false } as const;

export class WorldStore implements ShellSource {
  private selfFact: Fact<SelfState> | undefined;
  private inventoryFact: Fact<InvItemStack[]> | undefined;
  private windowFact: Fact<WindowState> | undefined;
  private tagsFact: Fact<TagTable> | undefined;
  private readonly entityMap = new Map<number, EntityFact>();
  private readonly inventoryMap = new Map<number, { item: string; count: number; meta?: InvItemStack['meta'] }>();
  private readonly blockLog: BlockChangeRecord[] = [];
  private readonly unsubs: Array<() => void> = [];

  readonly shells = new Map<string, SurfaceShell>();
  readonly discoveries = new Map<string, DiscoveryGraph>();
  readonly hazards = new HazardRegistry();

  private tick = 0;
  private seq = 0;
  private epoch = 0;
  private droppedThroughSeq = 0;
  private buffer: StreamFrame[] | null = null;
  private resyncPromise: Promise<void> | null = null;
  private resyncAgain = false;
  private stopped = false;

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
    this.unsubs.push(this.bus.on('stream_reset', () => void this.resync()));
  }

  get self(): Fact<SelfState> | undefined {
    return this.selfFact;
  }

  get inventory(): Fact<InvItemStack[]> | undefined {
    return this.inventoryFact;
  }

  get window(): Fact<WindowState> | undefined {
    return this.windowFact;
  }

  get tags(): Fact<TagTable> | undefined {
    return this.tagsFact;
  }

  get entities(): ReadonlyMap<number, EntityFact> {
    return this.entityMap;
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
    for (const unsub of this.unsubs.splice(0)) unsub();
  }

  // ---- snapshot / reset handoff ----

  async resync(): Promise<void> {
    if (this.resyncPromise) {
      this.resyncAgain = true;
      return this.resyncPromise;
    }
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
    this.buffer = [];
    const radius = this.opts.entityRadius ?? 32;
    let snap: MaybeFact<WorldSnapshot> | undefined;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      snap = await this.port.snapshot({
        scope: { kind: 'egocentric', radius },
        want: ['self', 'entities', 'inventory', 'window'],
        maxItems: 2048,
      });
      if (!isUnknown(snap) && snap.value.self !== undefined) break;
      await sleep(200);
    }
    if (!snap || isUnknown(snap) || snap.value.self === undefined) {
      // The snapshot failed: keep live frames alive against the previous state.
      const buffered = this.buffer ?? [];
      this.buffer = null;
      for (const frame of buffered) this.applyFrame(frame);
      this.opts.onError?.(isUnknown(snap ?? unknown('snapshot failed')) ? snap : 'snapshot without self');
      return;
    }
    this.applySnapshot(snap.value);
    const cursor = this.bus.streamCursor;
    if (cursor) {
      if (cursor.epoch !== this.epoch) {
        // A new epoch invalidates every old sequence number: restart the log at the boundary.
        this.epoch = cursor.epoch;
        this.seq = cursor.seq;
        this.droppedThroughSeq = cursor.seq;
        this.blockLog.length = 0;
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
    const cutTick = snap.value.serverTick;
    const buffered = this.buffer ?? [];
    this.buffer = null;
    for (const frame of buffered) {
      if (frame.kind === 'stream_reset') continue;
      const t = frameTick(frame);
      if (t !== undefined && t <= cutTick) continue;
      this.applyFrame(frame);
    }
  }

  private applySnapshot(snap: WorldSnapshot): void {
    this.tick = Math.max(this.tick, snap.serverTick);
    const coverage = snap.coverage;
    this.selfFact = {
      value: snap.self!,
      source: 'authoritative',
      observedTick: snap.serverTick,
      coverage,
    };
    this.inventoryMap.clear();
    for (const stack of snap.inventory ?? []) {
      this.inventoryMap.set(stack.invSlot, { item: stack.item, count: stack.count, ...(stack.meta ? { meta: stack.meta } : {}) });
    }
    this.inventoryFact = this.buildInventoryFact(snap.serverTick, coverage);
    this.windowFact = snap.window
      ? { value: snap.window, source: 'authoritative', observedTick: snap.serverTick, coverage }
      : undefined;
    this.entityMap.clear();
    for (const entity of snap.entities ?? []) this.entityMap.set(entity.id, entity);
  }

  // ---- stream frames ----

  private onFrame(frame: StreamFrame): void {
    if (this.buffer) {
      this.buffer.push(frame);
      if (this.buffer.length > 4096) this.buffer.shift();
      return;
    }
    this.applyFrame(frame);
  }

  private applyFrame(frame: StreamFrame): void {
    switch (frame.kind) {
      case 'self_tick': {
        this.tick = Math.max(this.tick, frame.tick);
        this.selfFact = {
          value: frame.self,
          source: 'authoritative',
          observedTick: frame.tick,
          coverage: FACT_COVERAGE,
        };
        this.touchShell(frame.self);
        return;
      }
      case 'block_changed': {
        this.tick = Math.max(this.tick, frame.tick);
        this.seq = Math.max(this.seq, frame.seq);
        const record: BlockChangeRecord = {
          seq: frame.seq,
          tick: frame.tick,
          dimension: frame.dimension,
          pos: frame.pos,
          before: frame.before,
          after: frame.after,
          ...(frame.actor !== undefined ? { actor: frame.actor } : {}),
        };
        this.blockLog.push(record);
        while (this.blockLog.length > (this.opts.maxBlockLog ?? 1024)) {
          const dropped = this.blockLog.shift();
          if (dropped) this.droppedThroughSeq = Math.max(this.droppedThroughSeq, dropped.seq);
        }
        this.shells.get(frame.dimension)?.patch(frame.pos);
        return;
      }
      case 'inventory_changed': {
        this.tick = Math.max(this.tick, frame.tick);
        this.seq = Math.max(this.seq, frame.seq);
        for (const diff of frame.slotDiffs) {
          if (diff.after === null) this.inventoryMap.delete(diff.invSlot);
          else this.inventoryMap.set(diff.invSlot, { ...diff.after });
        }
        this.inventoryFact = this.buildInventoryFact(frame.tick, FACT_COVERAGE);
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
        this.tick = Math.max(this.tick, frame.tick);
        this.seq = Math.max(this.seq, frame.seq);
        for (const entity of frame.spawned) this.entityMap.set(entity.id, entity);
        for (const entity of frame.updated) this.entityMap.set(entity.id, entity);
        for (const id of frame.removed) this.entityMap.delete(id);
        return;
      }
      case 'stream_reset':
        return;
    }
  }

  private touchShell(self: SelfState): void {
    const shell = this.shellFor(self.dimension);
    if (!shell.ready) {
      void shell.refresh(self.feetCell).catch((e) => this.opts.onError?.(e));
      return;
    }
    void shell.recenter(self.feetCell).catch((e) => this.opts.onError?.(e));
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

  async snapshotBox(box: Box, opts: { includeProps?: boolean } = {}): Promise<MaybeFact<ShellSnapshot>> {
    const res = await this.port.snapshot({
      scope: { kind: 'box', min: box.min, max: box.max },
      want: ['blocks'],
      exposedOnly: true,
      includeProps: opts.includeProps ?? true,
      maxItems: 65536,
    });
    if (isUnknown(res)) return res;
    if (!res.value.coverage.loaded) return unknown('region not loaded');
    const cells: ExposedCell[] = (res.value.blocks ?? []).map((b) => ({ pos: b.pos, spec: b.spec, faces: [] }));
    return {
      value: { tick: res.value.serverTick, cells, truncated: res.value.coverage.truncated },
      source: 'authoritative',
      observedTick: res.observedTick,
      coverage: res.coverage,
    };
  }

  /**
   * Memory-first read. A box fully inside the active shell window is served without HTTP;
   * anything larger goes through one exposed-only snapshot and is marked extended.
   */
  async readCells(box: Box): Promise<MaybeFact<ReadCellsResult>> {
    const shell = this.activeShell;
    if (shell?.ready && shell.covers(box)) {
      return {
        value: {
          tick: Math.max(shell.observedTick, this.tick),
          cells: shell.cellsIn(box),
          extended: false,
          truncated: false,
        },
        source: 'observed',
        observedTick: Math.max(shell.observedTick, this.tick),
        coverage: FACT_COVERAGE,
      };
    }
    return this.scanExtended(box);
  }

  async scanExtended(box: Box): Promise<MaybeFact<ReadCellsResult>> {
    const expanded = expandBox(box, 1);
    const res = await this.snapshotBox(expanded, { includeProps: true });
    if (isUnknown(res)) return res;
    if (res.value.truncated) return unknown('extended scan truncated');
    const present = new Set(res.value.cells.map((c) => key(c.pos)));
    const cells: ExposedCell[] = res.value.cells
      .filter((c) => inBox(c.pos, box))
      .map((c) => ({ ...c, faces: computeFaces(c.pos, present) }));
    return {
      value: { tick: res.value.tick, cells, extended: true, truncated: res.value.truncated },
      source: res.source,
      observedTick: res.observedTick,
      coverage: res.coverage,
    };
  }

  raycast(opts?: { targetPos?: Vec3; face?: string; maxDistance?: number }): Promise<MaybeFact<RaycastResult>> {
    return this.port.raycast(opts as never);
  }

  recipes(item: string, opts?: { includeSmelting?: boolean }): Promise<MaybeFact<RecipesResponse>> {
    return this.port.recipes(item, opts);
  }

  // ---- reads used by the projector/diff ----

  getCell(pos: Vec3): ExposedCell | undefined {
    return this.activeShell?.get(pos);
  }

  /** The shell, then the recent change log; otherwise Unknown (never fabricate air). */
  blockAt(pos: Vec3): MaybeFact<BlockSpec> {
    const cell = this.activeShell?.get(pos);
    if (cell) {
      return { value: cell.spec, source: 'observed', observedTick: this.tick, coverage: FACT_COVERAGE };
    }
    for (let i = this.blockLog.length - 1; i >= 0; i -= 1) {
      const entry = this.blockLog[i]!;
      if (entry.pos[0] === pos[0] && entry.pos[1] === pos[1] && entry.pos[2] === pos[2]) {
        return { value: entry.after, source: 'observed', observedTick: entry.tick, coverage: FACT_COVERAGE };
      }
    }
    return unknown('not observed in the active shell');
  }

  inventoryCounts(): Map<string, number> {
    const out = new Map<string, number>();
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
    return [...this.entityMap.values()];
  }

  playerCursor(): EventCursor | undefined {
    return this.bus.streamCursor;
  }
}

function frameTick(frame: StreamFrame): number | undefined {
  return frame.kind === 'stream_reset' ? undefined : frame.tick;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
