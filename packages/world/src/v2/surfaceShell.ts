// Live exposed-surface shell (spec §5.1-2). One instance per dimension; membership is
// authoritative (server exposed-only scans). Faces are best-effort because the frozen
// observation port never reveals buried occupancy.

import type { AirSpan, BlockSpec, Box, Face, Vec3 } from '@mc-agent/schema';
import { isUnknown } from '@mc-agent/schema';
import type { ExposedCell, ShellSnapshot, ShellSource } from './types.js';
import { FACE_DELTA, FACE_ORDER, bboxOf, boxDiff, expandBox, inBox, isAirSpec, key } from './util.js';

export interface SurfaceShellOptions {
  radius?: number;
  halfHeight?: number;
}

export class SurfaceShell {
  readonly dimension: string;
  readonly radius: number;
  readonly halfHeight: number;

  private readonly cells = new Map<string, ExposedCell>();
  /** Chunk-bucketed (cx,cz) spatial index to avoid full-map scans on local box queries. */
  private readonly chunkCells = new Map<string, Map<string, ExposedCell>>();
  private readonly air = new Map<string, BlockSpec>();
  private readonly columns = new Map<string, AirSpan[]>();
  private connected = false;
  private dirty = false;
  private requestedCenter: Vec3 | null = null;
  private centerPos: Vec3 | null = null;
  /** Region actually filled by the last refresh/recenter (not the desired window). */
  private coverage: Box | null = null;
  private valid = false;
  private tick = 0;
  private generation = 0;
  private syncChain: Promise<unknown> = Promise.resolve();
  private recentering?: Promise<boolean>;
  private retryAfter = 0;

  private pending: Vec3[] = [];
  private scheduled = false;
  private flushing = false;
  private flushSeq = 0;
  private idleWaiters: Array<() => void> = [];

  constructor(
    private readonly source: ShellSource,
    dimension: string,
    opts: SurfaceShellOptions = {},
  ) {
    this.dimension = dimension;
    this.radius = opts.radius ?? 24;
    this.halfHeight = opts.halfHeight ?? 16;
  }

  get size(): number {
    return this.cells.size;
  }

  get center(): Vec3 | null {
    return this.centerPos;
  }

  get observedTick(): number {
    return this.tick;
  }

  get ready(): boolean {
    return this.valid && !this.dirty;
  }

  get usesConnectedDomain(): boolean {
    return this.connected;
  }

  get(pos: Vec3): ExposedCell | undefined {
    return this.cells.get(key(pos));
  }

  airAt(pos: Vec3): BlockSpec | undefined {
    const spans = this.columns.get(`${pos[0]},${pos[2]}`);
    if (spans?.some(([, , minY, maxY]) => pos[1] >= minY && pos[1] <= maxY)) return AIR;
    return this.air.get(key(pos));
  }

  all(): ExposedCell[] {
    return [...this.cells.values()];
  }

  cellsIn(box: Box): ExposedCell[] {
    const minCx = Math.floor(box.min[0] / 16);
    const maxCx = Math.floor(box.max[0] / 16);
    const minCz = Math.floor(box.min[2] / 16);
    const maxCz = Math.floor(box.max[2] / 16);
    const out: ExposedCell[] = [];
    for (let cx = minCx; cx <= maxCx; cx += 1) {
      for (let cz = minCz; cz <= maxCz; cz += 1) {
        const bucket = this.chunkCells.get(`${cx},${cz}`);
        if (!bucket) continue;
        for (const c of bucket.values()) {
          if (inBox(c.pos, box)) out.push(c);
        }
      }
    }
    return out;
  }

  /** Explicit air evidence in the box; absent cells carry no occupancy fact. */
  airIn(box: Box): ExposedCell[] {
    const spans: AirSpan[] = [];
    for (let x = box.min[0]; x <= box.max[0]; x += 1) {
      for (let z = box.min[2]; z <= box.max[2]; z += 1) {
        const col = this.columns.get(`${x},${z}`);
        if (col) spans.push(...col);
      }
    }
    const out = spanCells(spans, box);
    for (const [k, spec] of this.air) {
      const pos = k.split(',').map(Number) as [number, number, number];
      if (inBox(pos, box)) out.push({ pos, spec, faces: [] });
    }
    return out;
  }

  private setCell(k: string, cell: ExposedCell): void {
    this.cells.set(k, cell);
    const ck = `${Math.floor(cell.pos[0] / 16)},${Math.floor(cell.pos[2] / 16)}`;
    let bucket = this.chunkCells.get(ck);
    if (!bucket) {
      bucket = new Map();
      this.chunkCells.set(ck, bucket);
    }
    bucket.set(k, cell);
  }

  private deleteCell(k: string, pos?: Vec3): void {
    const existing = pos ?? this.cells.get(k)?.pos;
    if (!this.cells.delete(k)) return;
    if (!existing) return;
    const ck = `${Math.floor(existing[0] / 16)},${Math.floor(existing[2] / 16)}`;
    const bucket = this.chunkCells.get(ck);
    if (bucket) {
      bucket.delete(k);
      if (bucket.size === 0) this.chunkCells.delete(ck);
    }
  }

  private clearCells(): void {
    this.cells.clear();
    this.chunkCells.clear();
  }

  contains(pos: Vec3): boolean {
    return this.cells.has(key(pos));
  }

  /**
   * The filled window is the current chunk expanded by the observation radius. A player
   * walking anywhere inside that chunk therefore stays inside memory coverage; only a
   * chunk crossing shifts the window and pays for the new frontier.
   */
  private coverageBox(center: Vec3): Box {
    const cx = Math.floor(center[0] / 16) * 16;
    const cz = Math.floor(center[2] / 16) * 16;
    return {
      min: [cx - this.radius, center[1] - this.halfHeight, cz - this.radius],
      max: [cx + 15 + this.radius, center[1] + this.halfHeight, cz + 15 + this.radius],
    };
  }

  /** True when the box is inside the region actually filled by the last sync. */
  covers(box: Box): boolean {
    if (!this.ready || !this.coverage) return false;
    return inBox(box.min, this.coverage) && inBox(box.max, this.coverage);
  }

  refresh(center: Vec3): Promise<boolean> {
    const run = this.syncChain.then(() => this.doRefresh(center));
    this.syncChain = run.catch(() => {});
    return run;
  }

  /**
   * Follows the player on every feet-cell change. The vertical band is checked because a
   * chunk window is anchored at the bootstrap height; horizontal walking inside a chunk
   * reuses memory, while a chunk crossing fills the difference against actual coverage.
   */
  recenter(center: Vec3): Promise<boolean> {
    if (this.recentering) return this.recentering;
    if (!this.valid && Date.now() < this.retryAfter) return Promise.resolve(false);
    if (this.connected && this.requestedCenter) {
      const [x, y, z] = this.requestedCenter;
      if (Math.abs(x - center[0]) < 4 && Math.abs(y - center[1]) <= 2 && Math.abs(z - center[2]) < 4 &&
          this.valid) return Promise.resolve(this.ready);
    }
    this.requestedCenter = center;
    const run = this.syncChain.then(() => this.doRecenter(center)).finally(() => {
      this.recentering = undefined;
      this.retryAfter = this.valid ? 0 : Date.now() + 200;
    });
    this.recentering = run;
    this.syncChain = run.catch(() => {});
    return run;
  }

  /** Resolves after queued sync work and block patches have settled. */
  async whenIdle(): Promise<void> {
    await this.syncChain;
    if (!this.scheduled && !this.flushing && this.pending.length === 0) return;
    await new Promise<void>((resolve) => this.idleWaiters.push(resolve));
  }

  private async doRefresh(center: Vec3): Promise<boolean> {
    this.generation += 1;
    this.flushSeq += 1;
    this.flushing = false;
    this.scheduled = false;
    this.pending = [];
    const window = this.coverageBox(center);
    const generation = this.generation;
    let res: Awaited<ReturnType<ShellSource['snapshotBox']>>;
    try {
      res = await this.source.snapshotBox(this.dimension, expandBox(window, 1), { includeProps: true });
    } catch (e) {
      this.valid = false;
      throw e;
    } finally {
      if (!this.scheduled && !this.flushing) this.releaseIdle();
    }
    if (generation !== this.generation) return false;
    if (isUnknown(res) || res.value.truncated ||
        (res.value.cells.length === 0 && !res.value.airSpans?.length)) {
      this.valid = false;
      this.coverage = null;
      this.clearCells();
      this.air.clear();
      this.columns.clear();
      return false;
    }
    this.tick = res.value.tick;
    this.clearCells();
    this.air.clear();
    this.columns.clear();
    this.connected = res.value.airSpans !== undefined;
    for (const span of res.value.airSpans ?? []) {
      const column = `${span[0]},${span[1]}`;
      const spans = this.columns.get(column) ?? [];
      spans.push(span);
      this.columns.set(column, spans);
    }
    const present = new Set(res.value.cells.filter((c) => !isAirSpec(c.spec)).map((c) => key(c.pos)));
    for (const cell of res.value.cells) {
      if (!inBox(cell.pos, window)) continue;
      if (isAirSpec(cell.spec)) this.air.set(key(cell.pos), cell.spec);
      else this.setCell(key(cell.pos), { ...cell, faces: computeFaces(cell.pos, present) });
    }
    this.centerPos = center;
    this.requestedCenter ??= center;
    this.coverage = window;
    this.valid = true;
    this.dirty = this.connected && (this.scheduled || this.pending.length > 0);
    return true;
  }

  private async doRecenter(center: Vec3): Promise<boolean> {
    if (!this.valid || !this.centerPos || !this.coverage) return this.doRefresh(center);
    if (this.connected) return this.doRefresh(center);
    const prev = this.centerPos;
    const sameChunk =
      Math.floor(prev[0] / 16) === Math.floor(center[0] / 16) &&
      Math.floor(prev[2] / 16) === Math.floor(center[2] / 16);
    const band: Box = {
      min: [center[0], center[1] - this.halfHeight, center[2]],
      max: [center[0], center[1] + this.halfHeight, center[2]],
    };
    if (sameChunk && this.covers(band)) {
      this.centerPos = center;
      return true;
    }
    const next = this.coverageBox(center);
    const additions = boxDiff(next, this.coverage);
    for (const addition of additions) {
      const res = await this.source.snapshotBox(this.dimension, expandBox(addition, 1), { includeProps: true });
      if (isUnknown(res) || res.value.truncated) {
        this.valid = false;
        return false;
      }
      this.tick = Math.max(this.tick, res.value.tick);
      const present = new Set(res.value.cells.filter((c) => !isAirSpec(c.spec)).map((c) => key(c.pos)));
      for (const cell of res.value.cells) {
        if (!inBox(cell.pos, addition)) continue;
        this.air.delete(key(cell.pos));
        this.deleteCell(key(cell.pos), cell.pos);
        if (isAirSpec(cell.spec)) this.air.set(key(cell.pos), cell.spec);
        else this.setCell(key(cell.pos), { ...cell, faces: computeFaces(cell.pos, present) });
      }
    }
    for (const [k, cell] of [...this.cells.entries()]) {
      if (!inBox(cell.pos, next)) this.deleteCell(k, cell.pos);
    }
    for (const k of this.air.keys()) {
      const pos = k.split(',').map(Number) as [number, number, number];
      if (!inBox(pos, next)) this.air.delete(k);
    }
    this.centerPos = center;
    this.coverage = next;
    return true;
  }

  /** Authoritative 3x3x3 (coalesced) patch driven by block_changed. */
  patch(pos: Vec3): void {
    if (!this.valid || !this.coverage) return;
    if (!inBox(pos, this.coverage)) return;
    this.pending.push(pos);
    if (this.connected) this.dirty = true;
    if (this.scheduled || this.flushing) return;
    this.scheduled = true;
    queueMicrotask(() => {
      void this.flush();
    });
  }

  private async flush(): Promise<void> {
    if (this.flushing) return;
    this.scheduled = false;
    const token = ++this.flushSeq;
    this.flushing = true;
    const positions = this.pending;
    this.pending = [];
    const generation = this.generation;
    if (!this.valid) {
      this.finish(token);
      return;
    }
    if (this.connected && this.centerPos) {
      await this.refresh(this.requestedCenter ?? this.centerPos).catch(() => false);
      return;
    }
    for (const group of groupPositions(positions)) {
      // A change can expose or hide its six neighbours: replace the full 3x3x3 region.
      const region = expandBox(group, 1);
      const res = await this.source.snapshotBox(this.dimension, expandBox(region, 1), { includeProps: true });
      if (generation !== this.generation || token !== this.flushSeq) {
        this.finish(token);
        return;
      }
      if (isUnknown(res) || res.value.truncated) {
        // A failed/partial patch cannot be served as fresh memory; the next self_tick
        // refreshes the shell (reads fall back to scanExtended in the meantime).
        this.valid = false;
        this.finish(token);
        return;
      }
      this.tick = Math.max(this.tick, res.value.tick);
      const present = new Set(res.value.cells.filter((c) => !isAirSpec(c.spec)).map((c) => key(c.pos)));
      for (const [k, cell] of [...this.cells.entries()]) {
        if (inBox(cell.pos, region)) this.deleteCell(k, cell.pos);
      }
      for (const [k] of this.air) {
        const p = k.split(',').map(Number) as [number, number, number];
        if (inBox(p, region)) this.air.delete(k);
      }
      for (const cell of res.value.cells) {
        if (!inBox(cell.pos, region)) continue;
        if (isAirSpec(cell.spec)) this.air.set(key(cell.pos), cell.spec);
        else this.setCell(key(cell.pos), { ...cell, faces: computeFaces(cell.pos, present) });
      }
    }
    this.finish(token);
  }

  private finish(token: number): void {
    if (token !== this.flushSeq) return;
    this.flushing = false;
    if (this.pending.length > 0) {
      this.scheduled = true;
      queueMicrotask(() => {
        void this.flush();
      });
      return;
    }
    this.releaseIdle();
  }

  private releaseIdle(): void {
    const waiters = this.idleWaiters;
    this.idleWaiters = [];
    for (const resolve of waiters) resolve();
  }
}

const AIR: BlockSpec = Object.freeze({ id: 'minecraft:air' });

export function spanCells(spans: readonly AirSpan[], box: Box): ExposedCell[] {
  const out: ExposedCell[] = [];
  for (const [x, z, minY, maxY] of spans) {
    if (x < box.min[0] || x > box.max[0] || z < box.min[2] || z > box.max[2]) continue;
    for (let y = Math.max(minY, box.min[1]); y <= Math.min(maxY, box.max[1]); y++) {
      out.push({ pos: [x, y, z], spec: AIR, faces: [] });
    }
  }
  return out;
}

/** Best-effort normals: unknown (buried) neighbours are treated as open; membership is authoritative. */
export function computeFaces(pos: Vec3, present: ReadonlySet<string>): Face[] {
  const out: Face[] = [];
  for (const face of FACE_ORDER) {
    const d = FACE_DELTA[face];
    const neighbour: Vec3 = [pos[0] + d[0], pos[1] + d[1], pos[2] + d[2]];
    // A neighbour absent from the exposed set is open or unknown; treat it as a surface
    // direction. LOS and contact still go through the authoritative raycast.
    if (!present.has(key(neighbour))) out.push(face);
  }
  return out;
}

function groupPositions(positions: readonly Vec3[]): Box[] {
  if (positions.length === 0) return [];
  if (positions.length <= 8) {
    const [min, max] = bboxOf(positions);
    return [{ min, max }];
  }
  const groups: Box[] = [];
  for (let i = 0; i < positions.length; i += 8) {
    const [min, max] = bboxOf(positions.slice(i, i + 8));
    groups.push({ min, max });
  }
  return groups;
}
