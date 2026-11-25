// Live exposed-surface shell (spec §5.1-2). One instance per dimension; membership is
// authoritative (server exposed-only scans). Faces are best-effort because the frozen
// observation port never reveals buried occupancy.

import type { Box, Face, Vec3 } from '@mc-agent/schema';
import { isUnknown } from '@mc-agent/schema';
import type { ExposedCell, ShellSnapshot, ShellSource } from './types.js';
import { FACE_DELTA, FACE_ORDER, bboxOf, boxDiff, expandBox, inBox, key } from './util.js';

export interface SurfaceShellOptions {
  radius?: number;
  halfHeight?: number;
}

export class SurfaceShell {
  readonly dimension: string;
  readonly radius: number;
  readonly halfHeight: number;

  private readonly cells = new Map<string, ExposedCell>();
  private centerPos: Vec3 | null = null;
  /** Region actually filled by the last refresh/recenter (not the desired window). */
  private coverage: Box | null = null;
  private valid = false;
  private tick = 0;
  private generation = 0;
  private syncChain: Promise<unknown> = Promise.resolve();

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
    return this.valid;
  }

  get(pos: Vec3): ExposedCell | undefined {
    return this.cells.get(key(pos));
  }

  all(): ExposedCell[] {
    return [...this.cells.values()];
  }

  cellsIn(box: Box): ExposedCell[] {
    return this.all().filter((c) => inBox(c.pos, box));
  }

  contains(pos: Vec3): boolean {
    return this.cells.has(key(pos));
  }

  windowBox(center: Vec3 = this.centerPos ?? [0, 0, 0]): Box {
    return {
      min: [center[0] - this.radius, center[1] - this.halfHeight, center[2] - this.radius],
      max: [center[0] + this.radius, center[1] + this.halfHeight, center[2] + this.radius],
    };
  }

  /** True when the box is inside the region actually filled by the last sync. */
  covers(box: Box): boolean {
    if (!this.valid || !this.coverage) return false;
    return inBox(box.min, this.coverage) && inBox(box.max, this.coverage);
  }

  refresh(center: Vec3): Promise<boolean> {
    const run = this.syncChain.then(() => this.doRefresh(center));
    this.syncChain = run.catch(() => {});
    return run;
  }

  /**
   * Follows the player on every feet-cell change. The frontier is computed from the
   * actual filled coverage, not from the previous desired window, so walking within a
   * chunk cannot leave a hole that is nevertheless reported as covered.
   */
  recenter(center: Vec3): Promise<boolean> {
    const run = this.syncChain.then(() => this.doRecenter(center));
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
    this.releaseIdle();
    const window = this.windowBox(center);
    const res = await this.source.snapshotBox(this.dimension, expandBox(window, 1), { includeProps: true });
    if (isUnknown(res) || res.value.truncated) {
      this.valid = false;
      this.coverage = null;
      this.cells.clear();
      return false;
    }
    this.tick = res.value.tick;
    this.cells.clear();
    const present = new Set(res.value.cells.map((c) => key(c.pos)));
    for (const cell of res.value.cells) {
      if (!inBox(cell.pos, window)) continue;
      this.cells.set(key(cell.pos), { ...cell, faces: computeFaces(cell.pos, present) });
    }
    this.centerPos = center;
    this.coverage = window;
    this.valid = true;
    return true;
  }

  private async doRecenter(center: Vec3): Promise<boolean> {
    if (!this.valid || !this.centerPos || !this.coverage) return this.doRefresh(center);
    const prev = this.centerPos;
    const sameChunk =
      Math.floor(prev[0] / 16) === Math.floor(center[0] / 16) &&
      Math.floor(prev[2] / 16) === Math.floor(center[2] / 16);
    if (sameChunk) {
      // The frozen spec shifts the filled frontier on chunk boundaries. The uncovered
      // leading strip stays outside `coverage`, so reads report a gap (Unknown) instead
      // of issuing one HTTP request per walked block.
      this.centerPos = center;
      return true;
    }
    const next = this.windowBox(center);
    const additions = boxDiff(next, this.coverage);
    for (const addition of additions) {
      const res = await this.source.snapshotBox(this.dimension, expandBox(addition, 1), { includeProps: true });
      if (isUnknown(res) || res.value.truncated) {
        this.valid = false;
        return false;
      }
      this.tick = Math.max(this.tick, res.value.tick);
      const present = new Set(res.value.cells.map((c) => key(c.pos)));
      for (const cell of res.value.cells) {
        if (!inBox(cell.pos, addition)) continue;
        this.cells.set(key(cell.pos), { ...cell, faces: computeFaces(cell.pos, present) });
      }
    }
    for (const [k, cell] of this.cells) {
      if (!inBox(cell.pos, next)) this.cells.delete(k);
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
      const present = new Set(res.value.cells.map((c) => key(c.pos)));
      for (const [k, cell] of this.cells) {
        if (inBox(cell.pos, region)) this.cells.delete(k);
      }
      for (const cell of res.value.cells) {
        if (!inBox(cell.pos, region)) continue;
        this.cells.set(key(cell.pos), { ...cell, faces: computeFaces(cell.pos, present) });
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
