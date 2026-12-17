// Live exposed-surface shell (spec §5.1-2). One instance per dimension; membership is
// authoritative (server exposed-only scans). Faces are best-effort because the frozen
// observation port never reveals buried occupancy.

import type { AirSpan, BlockSpec, Box, Face, Vec3 } from '@mc-agent/schema';
import { isUnknown } from '@mc-agent/schema';
import type { ExposedCell, ShellSnapshot, ShellSource } from './types.js';
import { FACE_DELTA, FACE_ORDER, boxDiff, boxVolume, expandBox, inBox, isAirSpec, key } from './util.js';

export interface SurfaceShellOptions {
  radius?: number;
  halfHeight?: number;
}

export interface PatchOptions {
  /** Set when the server reports a non-local exposure topology change (sealed cave opened/closed). */
  topologyChanged?: boolean;
}

interface AirEntry {
  pos: Vec3;
  spec: BlockSpec;
}

const DIRECT_DELETE_VOLUME_LIMIT = 512;
const CLUSTER_MERGE_SLACK = 27;
const CLUSTER_MAX_VOLUME = 4096;

export class SurfaceShell {
  readonly dimension: string;
  readonly radius: number;
  readonly halfHeight: number;

  private readonly cells = new Map<string, ExposedCell>();
  /** Chunk-bucketed (cx,cz) spatial index to avoid full-map scans on local box queries/evictions. */
  private readonly chunkCells = new Map<string, Map<string, ExposedCell>>();
  private readonly air = new Map<string, AirEntry>();
  /** Chunk-bucketed spatial index for explicit air entries (eliminates string split scans). */
  private readonly chunkAir = new Map<string, Map<string, AirEntry>>();
  private readonly columns = new Map<string, AirSpan[]>();
  private connected = false;
  private dirty = false;
  private needsFullRefresh = false;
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
    return this.air.get(key(pos))?.spec;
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
    if (this.chunkAir.size > 0) {
      const minCx = Math.floor(box.min[0] / 16);
      const maxCx = Math.floor(box.max[0] / 16);
      const minCz = Math.floor(box.min[2] / 16);
      const maxCz = Math.floor(box.max[2] / 16);
      for (let cx = minCx; cx <= maxCx; cx += 1) {
        for (let cz = minCz; cz <= maxCz; cz += 1) {
          const bucket = this.chunkAir.get(`${cx},${cz}`);
          if (!bucket) continue;
          for (const entry of bucket.values()) {
            if (inBox(entry.pos, box)) out.push({ pos: entry.pos, spec: entry.spec, faces: [] });
          }
        }
      }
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

  private setAir(k: string, pos: Vec3, spec: BlockSpec): void {
    const entry: AirEntry = { pos, spec };
    this.air.set(k, entry);
    const ck = `${Math.floor(pos[0] / 16)},${Math.floor(pos[2] / 16)}`;
    let bucket = this.chunkAir.get(ck);
    if (!bucket) {
      bucket = new Map();
      this.chunkAir.set(ck, bucket);
    }
    bucket.set(k, entry);
  }

  private deleteAir(k: string, pos?: Vec3): void {
    const existing = pos ?? this.air.get(k)?.pos;
    if (!this.air.delete(k)) return;
    if (!existing) return;
    const ck = `${Math.floor(existing[0] / 16)},${Math.floor(existing[2] / 16)}`;
    const bucket = this.chunkAir.get(ck);
    if (bucket) {
      bucket.delete(k);
      if (bucket.size === 0) this.chunkAir.delete(ck);
    }
  }

  private clearCells(): void {
    this.cells.clear();
    this.chunkCells.clear();
  }

  private clearAir(): void {
    this.air.clear();
    this.chunkAir.clear();
  }

  /** Removes all cells and explicit air inside `region` in O(min(vol(region), overlapping chunk cells)). */
  private deleteRegion(region: Box): void {
    if (boxVolume(region) <= DIRECT_DELETE_VOLUME_LIMIT) {
      for (let x = region.min[0]; x <= region.max[0]; x += 1) {
        for (let z = region.min[2]; z <= region.max[2]; z += 1) {
          for (let y = region.min[1]; y <= region.max[1]; y += 1) {
            const pos: Vec3 = [x, y, z];
            const k = key(pos);
            if (this.cells.has(k)) this.deleteCell(k, pos);
            if (this.air.has(k)) this.deleteAir(k, pos);
          }
        }
      }
      return;
    }
    const minCx = Math.floor(region.min[0] / 16);
    const maxCx = Math.floor(region.max[0] / 16);
    const minCz = Math.floor(region.min[2] / 16);
    const maxCz = Math.floor(region.max[2] / 16);
    for (let cx = minCx; cx <= maxCx; cx += 1) {
      for (let cz = minCz; cz <= maxCz; cz += 1) {
        const ck = `${cx},${cz}`;
        const cellBucket = this.chunkCells.get(ck);
        if (cellBucket) {
          for (const [k, cell] of cellBucket) {
            if (inBox(cell.pos, region)) {
              this.cells.delete(k);
              cellBucket.delete(k);
            }
          }
          if (cellBucket.size === 0) this.chunkCells.delete(ck);
        }
        const airBucket = this.chunkAir.get(ck);
        if (airBucket) {
          for (const [k, entry] of airBucket) {
            if (inBox(entry.pos, region)) {
              this.air.delete(k);
              airBucket.delete(k);
            }
          }
          if (airBucket.size === 0) this.chunkAir.delete(ck);
        }
      }
    }
  }

  /** Removes all cells and explicit air outside `keep` without copying full maps. */
  private pruneOutside(keep: Box): void {
    const minCx = Math.floor(keep.min[0] / 16);
    const maxCx = Math.floor(keep.max[0] / 16);
    const minCz = Math.floor(keep.min[2] / 16);
    const maxCz = Math.floor(keep.max[2] / 16);

    for (const [ck, bucket] of this.chunkCells) {
      const comma = ck.indexOf(',');
      const cx = Number(ck.slice(0, comma));
      const cz = Number(ck.slice(comma + 1));
      if (cx < minCx || cx > maxCx || cz < minCz || cz > maxCz) {
        for (const k of bucket.keys()) this.cells.delete(k);
        this.chunkCells.delete(ck);
        continue;
      }
      for (const [k, cell] of bucket) {
        if (!inBox(cell.pos, keep)) {
          this.cells.delete(k);
          bucket.delete(k);
        }
      }
      if (bucket.size === 0) this.chunkCells.delete(ck);
    }

    for (const [ck, bucket] of this.chunkAir) {
      const comma = ck.indexOf(',');
      const cx = Number(ck.slice(0, comma));
      const cz = Number(ck.slice(comma + 1));
      if (cx < minCx || cx > maxCx || cz < minCz || cz > maxCz) {
        for (const k of bucket.keys()) this.air.delete(k);
        this.chunkAir.delete(ck);
        continue;
      }
      for (const [k, entry] of bucket) {
        if (!inBox(entry.pos, keep)) {
          this.air.delete(k);
          bucket.delete(k);
        }
      }
      if (bucket.size === 0) this.chunkAir.delete(ck);
    }
  }

  /** Replaces air-span intervals inside `region` in O(area(region)), merging adjacent spans. */
  private patchColumns(region: Box, incoming: readonly AirSpan[] | undefined): void {
    const y0 = region.min[1];
    const y1 = region.max[1];
    const addedByCol = new Map<string, AirSpan[]>();
    if (incoming) {
      for (const [x, z, sMinY, sMaxY] of incoming) {
        if (x < region.min[0] || x > region.max[0] || z < region.min[2] || z > region.max[2]) continue;
        const cMinY = Math.max(sMinY, y0);
        const cMaxY = Math.min(sMaxY, y1);
        if (cMinY > cMaxY) continue;
        const colKey = `${x},${z}`;
        let list = addedByCol.get(colKey);
        if (!list) {
          list = [];
          addedByCol.set(colKey, list);
        }
        list.push([x, z, cMinY, cMaxY]);
      }
    }

    for (let x = region.min[0]; x <= region.max[0]; x += 1) {
      for (let z = region.min[2]; z <= region.max[2]; z += 1) {
        const colKey = `${x},${z}`;
        const prev = this.columns.get(colKey);
        const added = addedByCol.get(colKey);
        if (!prev && !added) continue;

        const next: AirSpan[] = [];
        if (prev) {
          for (const span of prev) {
            const [, , a, b] = span;
            if (b < y0 || a > y1) {
              next.push(span);
            } else {
              if (a < y0) next.push([x, z, a, y0 - 1]);
              if (b > y1) next.push([x, z, y1 + 1, b]);
            }
          }
        }
        if (added) {
          for (const span of added) next.push(span);
        }
        if (next.length === 0) {
          this.columns.delete(colKey);
          continue;
        }
        next.sort((u, v) => u[2] - v[2]);
        const merged: AirSpan[] = [next[0]!];
        for (let i = 1; i < next.length; i += 1) {
          const cur = next[i]!;
          const last = merged[merged.length - 1]!;
          if (cur[2] <= last[3] + 1) {
            if (cur[3] > last[3]) merged[merged.length - 1] = [last[0], last[1], last[2], cur[3]];
          } else {
            merged.push(cur);
          }
        }
        this.columns.set(colKey, merged);
      }
    }
  }

  /** Refreshes `faces` for existing cells immediately bordering `region` (1-block skirt). */
  private refreshBoundaryFaces(region: Box): void {
    const updateAt = (x: number, y: number, z: number): void => {
      const k = `${x},${y},${z}`;
      const cell = this.cells.get(k);
      if (!cell) return;
      cell.faces = computeFacesFromLookup(cell.pos, this.cells);
    };
    const x0 = region.min[0], x1 = region.max[0];
    const y0 = region.min[1], y1 = region.max[1];
    const z0 = region.min[2], z1 = region.max[2];
    for (let y = y0; y <= y1; y += 1) {
      for (let z = z0; z <= z1; z += 1) {
        updateAt(x0 - 1, y, z);
        updateAt(x1 + 1, y, z);
      }
    }
    for (let x = x0; x <= x1; x += 1) {
      for (let z = z0; z <= z1; z += 1) {
        updateAt(x, y0 - 1, z);
        updateAt(x, y1 + 1, z);
      }
    }
    for (let x = x0; x <= x1; x += 1) {
      for (let y = y0; y <= y1; y += 1) {
        updateAt(x, y, z0 - 1);
        updateAt(x, y, z1 + 1);
      }
    }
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
    if (!this.scheduled && !this.flushing && this.pending.length === 0 && !this.needsFullRefresh) return;
    await new Promise<void>((resolve) => this.idleWaiters.push(resolve));
  }

  private async doRefresh(center: Vec3): Promise<boolean> {
    this.generation += 1;
    this.flushSeq += 1;
    this.flushing = false;
    this.scheduled = false;
    this.needsFullRefresh = false;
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
      this.clearAir();
      this.columns.clear();
      return false;
    }
    this.tick = res.value.tick;
    this.clearCells();
    this.clearAir();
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
      if (isAirSpec(cell.spec)) this.setAir(key(cell.pos), cell.pos, cell.spec);
      else this.setCell(key(cell.pos), { ...cell, faces: computeFaces(cell.pos, present) });
    }
    this.centerPos = center;
    this.requestedCenter ??= center;
    this.coverage = window;
    this.valid = true;
    this.dirty = this.connected && (this.scheduled || this.pending.length > 0 || this.needsFullRefresh);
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
        const k = key(cell.pos);
        this.deleteAir(k, cell.pos);
        this.deleteCell(k, cell.pos);
        if (isAirSpec(cell.spec)) this.setAir(k, cell.pos, cell.spec);
        else this.setCell(k, { ...cell, faces: computeFaces(cell.pos, present) });
      }
    }
    this.pruneOutside(next);
    this.centerPos = center;
    this.coverage = next;
    return true;
  }

  /**
   * Authoritative local (3x3x3 spatially clustered) patch driven by block_changed.
   * In connected-domain mode, runs a local patch whenever the server proves locality
   * (`topologyChanged: false`), and falls back to a coalesced full refresh when a
   * non-local topology change occurs (`topologyChanged: true`) or locality is unproven.
   */
  patch(pos: Vec3, opts?: PatchOptions): void {
    if (!this.valid || !this.coverage) return;
    const mustRefresh = opts?.topologyChanged === true || (this.connected && opts?.topologyChanged === undefined);
    if (!mustRefresh && !inBox(pos, this.coverage)) return;
    if (mustRefresh) {
      this.needsFullRefresh = true;
    } else {
      this.pending.push(pos);
    }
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
    const fullRefresh = this.needsFullRefresh;
    this.needsFullRefresh = false;
    const positions = this.pending;
    this.pending = [];
    const generation = this.generation;
    if (!this.valid || !this.coverage) {
      this.finish(token);
      return;
    }
    if (fullRefresh && this.centerPos) {
      await this.refresh(this.requestedCenter ?? this.centerPos).catch(() => false);
      return;
    }
    for (const group of groupPositions(positions)) {
      // A change can expose or hide its six neighbours: replace the bounded 3x3x3 region
      // intersected with the active coverage window.
      const expanded = expandBox(group, 1);
      const region = intersectBox(expanded, this.coverage);
      if (!region) continue;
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
      this.deleteRegion(region);
      if (this.connected || res.value.airSpans !== undefined) {
        this.patchColumns(region, res.value.airSpans);
      }
      for (const cell of res.value.cells) {
        if (!inBox(cell.pos, region)) continue;
        const k = key(cell.pos);
        if (isAirSpec(cell.spec)) this.setAir(k, cell.pos, cell.spec);
        else this.setCell(k, { ...cell, faces: computeFaces(cell.pos, present) });
      }
      this.refreshBoundaryFaces(region);
    }
    this.finish(token);
  }

  private finish(token: number): void {
    if (token !== this.flushSeq) return;
    this.flushing = false;
    if (this.pending.length > 0 || this.needsFullRefresh) {
      this.scheduled = true;
      queueMicrotask(() => {
        void this.flush();
      });
      return;
    }
    this.dirty = false;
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

function computeFacesFromLookup(pos: Vec3, present: ReadonlyMap<string, ExposedCell>): Face[] {
  const out: Face[] = [];
  for (const face of FACE_ORDER) {
    const d = FACE_DELTA[face];
    if (!present.has(`${pos[0] + d[0]},${pos[1] + d[1]},${pos[2] + d[2]}`)) out.push(face);
  }
  return out;
}

function intersectBox(a: Box, b: Box): Box | null {
  const min: Vec3 = [
    Math.max(a.min[0], b.min[0]),
    Math.max(a.min[1], b.min[1]),
    Math.max(a.min[2], b.min[2]),
  ];
  const max: Vec3 = [
    Math.min(a.max[0], b.max[0]),
    Math.min(a.max[1], b.max[1]),
    Math.min(a.max[2], b.max[2]),
  ];
  if (min[0] > max[0] || min[1] > max[1] || min[2] > max[2]) return null;
  return { min, max };
}

function unionBox(a: Box, b: Box): Box {
  return {
    min: [Math.min(a.min[0], b.min[0]), Math.min(a.min[1], b.min[1]), Math.min(a.min[2], b.min[2])],
    max: [Math.max(a.max[0], b.max[0]), Math.max(a.max[1], b.max[1]), Math.max(a.max[2], b.max[2])],
  };
}

/**
 * Spatial bounding-box clustering: merges nearby changes (e.g. a 15-block vertical bamboo stalk
 * becomes one tight 3x17x3 patch) without ever fusing two distant corners into a giant box.
 */
export function groupPositions(positions: readonly Vec3[]): Box[] {
  if (positions.length === 0) return [];
  const clusters: Box[] = [];
  for (const p of positions) {
    const pointBox: Box = { min: [p[0], p[1], p[2]], max: [p[0], p[1], p[2]] };
    let bestIdx = -1;
    let bestCost = Infinity;
    for (let i = 0; i < clusters.length; i += 1) {
      const existing = clusters[i]!;
      const merged = unionBox(existing, pointBox);
      const mergedVol = boxVolume(expandBox(merged, 1));
      const separateVol = boxVolume(expandBox(existing, 1)) + 27;
      if (mergedVol <= CLUSTER_MAX_VOLUME && mergedVol <= separateVol + CLUSTER_MERGE_SLACK && mergedVol < bestCost) {
        bestCost = mergedVol;
        bestIdx = i;
      }
    }
    if (bestIdx >= 0) {
      clusters[bestIdx] = unionBox(clusters[bestIdx]!, pointBox);
    } else {
      clusters.push(pointBox);
    }
  }
  return clusters;
}
