// Offline 3D Blueprint compilers (Layer DSL, .obj voxelizer, .schem/.nbt NBT) and
// multi-view PNG preview renderer producing standard lib.std.blueprint3d grids.

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateSync, gunzipSync } from 'node:zlib';
import type { BlockSpec } from '@mc-agent/schema';
import { normalizeId } from '@mc-agent/schema';

export type BlueprintGrid = Array<Array<Array<BlockSpec | null>>>;

export interface CompiledBlueprint {
  grid: BlueprintGrid;
  dims: [number, number, number]; // [sizeX, sizeY, sizeZ]
  blockCount: number;
  materials: Record<string, number>;
}

export type LayerSliceInput = string[] | { y?: number; rows: string[] };

export interface LayerBlueprintInput {
  palette: Record<string, string | BlockSpec | null>;
  layers: LayerSliceInput[];
}

export interface CompactLayerBlueprint {
  palette: Record<string, string>;
  layers: string[][];
}

export interface BlueprintSourceInput {
  grid?: BlueprintGrid | null;
  palette?: Record<string, string | BlockSpec | null> | null;
  layers?: LayerSliceInput[] | null;
  file?: string | null;
  targetHeight?: number;
  maxDim?: number;
  material?: string | BlockSpec;
  fillInterior?: boolean;
}

/** Parse compact block spec string like `oak_stairs[facing=north,half=bottom]`. */
export function parseBlockString(raw: string): BlockSpec {
  const trimmed = raw.trim();
  const bracket = trimmed.indexOf('[');
  if (bracket < 0) return { id: normalizeId(trimmed) };
  const close = trimmed.lastIndexOf(']');
  if (close <= bracket) throw new Error(`invalid block spec string: ${raw}`);
  const id = normalizeId(trimmed.slice(0, bracket));
  const propsStr = trimmed.slice(bracket + 1, close).trim();
  if (!propsStr) return { id };
  const props: Record<string, string> = {};
  for (const part of propsStr.split(',')) {
    const eq = part.indexOf('=');
    if (eq <= 0) throw new Error(`invalid block property "${part}" in ${raw}`);
    props[part.slice(0, eq).trim()] = part.slice(eq + 1).trim();
  }
  return { id, props };
}

function resolvePaletteEntry(entry: string | BlockSpec | null | undefined): BlockSpec | null {
  if (entry === null || entry === undefined) return null;
  if (typeof entry === 'string') {
    const norm = entry.trim();
    if (!norm || norm === 'air' || norm === 'minecraft:air') return null;
    return parseBlockString(norm);
  }
  const id = normalizeId(entry.id);
  if (id === 'minecraft:air') return null;
  return { id, ...(entry.props ? { props: { ...entry.props } } : {}) };
}

function isSecondaryMultiBlockPart(cell: BlockSpec): boolean {
  const half = cell.props?.half;
  const part = cell.props?.part;
  return half === 'upper' || part === 'head';
}

function summarizeGrid(grid: BlueprintGrid): CompiledBlueprint {
  const sizeY = grid.length;
  const sizeZ = grid[0]?.length ?? 0;
  const sizeX = grid[0]?.[0]?.length ?? 0;
  const materials: Record<string, number> = {};
  let blockCount = 0;
  for (let y = 0; y < sizeY; y += 1) {
    for (let z = 0; z < sizeZ; z += 1) {
      for (let x = 0; x < sizeX; x += 1) {
        const cell = grid[y]?.[z]?.[x];
        if (!cell) continue;
        blockCount += 1;
        // Multi-block items (doors half=lower+upper, beds part=foot+head, tall plants) consume 1 item for both halves.
        if (!isSecondaryMultiBlockPart(cell)) {
          materials[cell.id] = (materials[cell.id] ?? 0) + 1;
        }
      }
    }
  }
  return { grid, dims: [sizeX, sizeY, sizeZ], blockCount, materials };
}

function emptyGrid(sizeX: number, sizeY: number, sizeZ: number): BlueprintGrid {
  return Array.from({ length: sizeY }, () =>
    Array.from({ length: sizeZ }, () =>
      Array.from({ length: sizeX }, () => null),
    ),
  );
}

/** Compile a compact character `palette + layers` DSL into a standard `grid[y][z][x]`. */
export function compileLayerBlueprint(input: LayerBlueprintInput): CompiledBlueprint {
  if (!input.layers.length) throw new Error('blueprint requires at least one layer');
  let maxZ = 0;
  let maxX = 0;
  let maxY = 0;
  const layerByY = new Map<number, string[]>();
  input.layers.forEach((layer, idx) => {
    const y = Array.isArray(layer) ? idx : (layer.y ?? idx);
    const rows = Array.isArray(layer) ? layer : layer.rows;
    if (!Number.isInteger(y) || y < 0) throw new Error(`invalid layer y=${y}`);
    if (!Array.isArray(rows)) throw new Error(`layer ${y} rows must be an array of strings`);
    maxY = Math.max(maxY, y);
    maxZ = Math.max(maxZ, rows.length);
    for (const row of rows) maxX = Math.max(maxX, row.length);
    layerByY.set(y, rows);
  });
  const grid = emptyGrid(maxX, maxY + 1, maxZ);
  for (const [y, rows] of layerByY) {
    for (let z = 0; z < rows.length; z += 1) {
      const row = rows[z]!;
      for (let x = 0; x < row.length; x += 1) {
        const ch = row[x]!;
        if (ch === ' ' || ch === '.') {
          if (ch in input.palette) grid[y]![z]![x] = resolvePaletteEntry(input.palette[ch]);
          continue;
        }
        if (!(ch in input.palette)) {
          throw new Error(`palette missing symbol "${ch}" at y=${y} z=${z} x=${x}`);
        }
        grid[y]![z]![x] = resolvePaletteEntry(input.palette[ch]);
      }
    }
  }
  return summarizeGrid(grid);
}

export interface ObjCompileOptions {
  targetHeight?: number;
  material?: string | BlockSpec;
  maxDim?: number;
  /** Optional raw Wavefront .mtl file contents for usemtl color/transparency resolution. */
  mtlText?: string;
  /** Optional explicit mapping from .obj `usemtl` / group names to Minecraft blocks. */
  materialMap?: Record<string, string | BlockSpec>;
  /** Fill enclosed interior voxels inside closed shells (default: false). */
  fillInterior?: boolean;
}

interface ParsedMtl {
  kd?: [number, number, number];
  alpha?: number;
}

const MC_BLOCK_PALETTE: ReadonlyArray<{ id: string; rgb: readonly [number, number, number] }> = [
  { id: 'minecraft:stone_bricks', rgb: [122, 122, 122] },
  { id: 'minecraft:cobblestone', rgb: [110, 110, 110] },
  { id: 'minecraft:andesite', rgb: [136, 138, 139] },
  { id: 'minecraft:deepslate_bricks', rgb: [72, 72, 75] },
  { id: 'minecraft:blackstone', rgb: [42, 36, 41] },
  { id: 'minecraft:white_concrete', rgb: [207, 213, 214] },
  { id: 'minecraft:quartz_block', rgb: [235, 229, 222] },
  { id: 'minecraft:light_gray_concrete', rgb: [125, 125, 115] },
  { id: 'minecraft:gray_concrete', rgb: [54, 57, 61] },
  { id: 'minecraft:oak_planks', rgb: [162, 130, 78] },
  { id: 'minecraft:spruce_planks', rgb: [114, 84, 48] },
  { id: 'minecraft:birch_planks', rgb: [192, 175, 121] },
  { id: 'minecraft:dark_oak_planks', rgb: [66, 43, 20] },
  { id: 'minecraft:oak_log', rgb: [109, 85, 50] },
  { id: 'minecraft:bricks', rgb: [150, 97, 83] },
  { id: 'minecraft:terracotta', rgb: [152, 94, 67] },
  { id: 'minecraft:sandstone', rgb: [216, 203, 155] },
  { id: 'minecraft:red_terracotta', rgb: [143, 61, 46] },
  { id: 'minecraft:cyan_terracotta', rgb: [86, 91, 91] },
  { id: 'minecraft:blue_concrete', rgb: [44, 46, 143] },
  { id: 'minecraft:green_terracotta', rgb: [76, 83, 42] },
  { id: 'minecraft:oak_leaves', rgb: [68, 138, 60] },
  { id: 'minecraft:gold_block', rgb: [246, 208, 61] },
  { id: 'minecraft:copper_block', rgb: [192, 107, 79] },
];

const DIRECT_BLOCK_HINTS = new Set([
  'stone', 'stone_bricks', 'cobblestone', 'andesite', 'diorite', 'granite', 'blackstone', 'deepslate_bricks',
  'oak_planks', 'spruce_planks', 'birch_planks', 'dark_oak_planks', 'oak_log', 'spruce_log', 'stripped_oak_log',
  'bricks', 'terracotta', 'sandstone', 'quartz_block', 'white_concrete', 'gray_concrete', 'light_gray_concrete',
  'glass', 'glass_pane', 'oak_leaves', 'spruce_leaves', 'lantern', 'torch', 'iron_block', 'gold_block', 'copper_block',
  'oak_stairs', 'spruce_stairs', 'stone_brick_stairs', 'oak_slab', 'spruce_slab', 'stone_brick_slab', 'oak_fence', 'stone_brick_wall',
]);

function parseMtlText(mtlText: string): Map<string, ParsedMtl> {
  const out = new Map<string, ParsedMtl>();
  let cur: ParsedMtl | undefined;
  for (const rawLine of mtlText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const parts = line.split(/\s+/);
    const key = parts[0]?.toLowerCase();
    if (key === 'newmtl' && parts[1]) {
      cur = {};
      out.set(parts.slice(1).join(' '), cur);
    } else if (cur && key === 'kd' && parts.length >= 4) {
      const r = Math.max(0, Math.min(255, Math.round(Number(parts[1]) * 255)));
      const g = Math.max(0, Math.min(255, Math.round(Number(parts[2]) * 255)));
      const b = Math.max(0, Math.min(255, Math.round(Number(parts[3]) * 255)));
      if (Number.isFinite(r) && Number.isFinite(g) && Number.isFinite(b)) cur.kd = [r, g, b];
    } else if (cur && key === 'd' && parts[1]) {
      const a = Number(parts[1]);
      if (Number.isFinite(a)) cur.alpha = a;
    } else if (cur && key === 'tr' && parts[1]) {
      const tr = Number(parts[1]);
      if (Number.isFinite(tr)) cur.alpha = 1 - tr;
    }
  }
  return out;
}

function nearestBlockForRgb([r, g, b]: readonly [number, number, number]): BlockSpec {
  let best = MC_BLOCK_PALETTE[0]!;
  let bestDist = Infinity;
  for (const entry of MC_BLOCK_PALETTE) {
    // Weighted perceptual RGB distance
    const dr = r - entry.rgb[0];
    const dg = g - entry.rgb[1];
    const db = b - entry.rgb[2];
    const dist = dr * dr * 0.299 + dg * dg * 0.587 + db * db * 0.114;
    if (dist < bestDist) {
      bestDist = dist;
      best = entry;
    }
  }
  return { id: best.id };
}

function matchBlockHint(rawName: string): BlockSpec | undefined {
  const clean = rawName.trim();
  if (!clean) return undefined;
  if (clean.startsWith('minecraft:')) return parseBlockString(clean);
  const stripped = clean.replace(/^(mat_|mc_|block_)/i, '').replace(/(_mat|_material)$/i, '').toLowerCase();
  const baseName = stripped.split('[')[0]!;
  if (DIRECT_BLOCK_HINTS.has(baseName)) return parseBlockString(stripped);
  return undefined;
}

function resolveObjFaceSpec(
  matName: string | undefined,
  groupName: string | undefined,
  mtls: Map<string, ParsedMtl>,
  opts: ObjCompileOptions,
  fallback: BlockSpec,
): BlockSpec {
  for (const key of [matName, groupName]) {
    if (!key) continue;
    const mapped = opts.materialMap?.[key];
    if (mapped) return resolvePaletteEntry(mapped) ?? fallback;
    const direct = matchBlockHint(key);
    if (direct) return direct;
  }
  const mtl = matName ? mtls.get(matName) : undefined;
  if (mtl) {
    if ((mtl.alpha !== undefined && mtl.alpha < 0.78) || matName?.toLowerCase().includes('glass')) {
      return { id: 'minecraft:glass' };
    }
    if (mtl.kd) return nearestBlockForRgb(mtl.kd);
  }
  if (matName?.toLowerCase().includes('glass') || groupName?.toLowerCase().includes('glass')) {
    return { id: 'minecraft:glass' };
  }
  return fallback;
}

/** Voxelize a Wavefront .obj mesh (+ optional .mtl materials) into a bounded `grid[y][z][x]`. */
export function compileObjBlueprint(
  objText: string,
  opts: ObjCompileOptions = {},
): CompiledBlueprint {
  const vertices: Array<[number, number, number]> = [];
  const faces: Array<{ verts: [number, number, number]; mat?: string; group?: string }> = [];
  let curMat: string | undefined;
  let curGroup: string | undefined;

  for (const rawLine of objText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const parts = line.split(/\s+/);
    if (parts[0] === 'v' && parts.length >= 4) {
      vertices.push([Number(parts[1]), Number(parts[2]), Number(parts[3])]);
    } else if (parts[0] === 'usemtl' && parts[1]) {
      curMat = parts.slice(1).join(' ');
    } else if ((parts[0] === 'o' || parts[0] === 'g') && parts[1]) {
      curGroup = parts.slice(1).join(' ');
    } else if (parts[0] === 'f' && parts.length >= 4) {
      const idxs = parts.slice(1).map((tok) => {
        const vIdx = Number(tok.split('/')[0]);
        return vIdx < 0 ? vertices.length + vIdx : vIdx - 1;
      });
      for (let i = 1; i + 1 < idxs.length; i += 1) {
        faces.push({
          verts: [idxs[0]!, idxs[i]!, idxs[i + 1]!],
          ...(curMat ? { mat: curMat } : {}),
          ...(curGroup ? { group: curGroup } : {}),
        });
      }
    }
  }
  if (vertices.length === 0) throw new Error('OBJ contains no vertices');
  const mtls = opts.mtlText ? parseMtlText(opts.mtlText) : new Map<string, ParsedMtl>();

  let minX = Infinity, minY = Infinity, minZ = Infinity;
  let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
  for (const [vx, vy, vz] of vertices) {
    if (vx < minX) minX = vx;
    if (vy < minY) minY = vy;
    if (vz < minZ) minZ = vz;
    if (vx > maxX) maxX = vx;
    if (vy > maxY) maxY = vy;
    if (vz > maxZ) maxZ = vz;
  }
  const spanY = Math.max(1e-6, maxY - minY);
  const maxDim = opts.maxDim ?? 48;
  const targetH = Math.max(2, Math.min(maxDim, opts.targetHeight ?? 12));
  const rawScale = (targetH - 1) / spanY;
  const maxSpan = Math.max(maxX - minX, maxY - minY, maxZ - minZ);
  const scale = maxSpan * rawScale > maxDim - 1 ? (maxDim - 1) / Math.max(1e-6, maxSpan) : rawScale;

  const sizeX = Math.max(1, Math.round((maxX - minX) * scale) + 1);
  const sizeY = Math.max(1, Math.round((maxY - minY) * scale) + 1);
  const sizeZ = Math.max(1, Math.round((maxZ - minZ) * scale) + 1);
  const midX = (minX + maxX) * 0.5;
  const midZ = (minZ + maxZ) * 0.5;
  const centerX = (sizeX - 1) * 0.5;
  const centerZ = (sizeZ - 1) * 0.5;
  const fallbackSpec = resolvePaletteEntry(opts.material ?? 'minecraft:stone_bricks') ?? { id: 'minecraft:stone_bricks' };
  const grid = emptyGrid(sizeX, sizeY, sizeZ);

  // Center X/Z around the grid midpoint with mirror-symmetric half-integer rounding
  // so symmetric meshes never quantize lopsidedly.
  const roundSymmetric = (center: number, delta: number): number => {
    const raw = center + delta;
    if (Math.abs((raw - Math.floor(raw)) - 0.5) < 1e-9) {
      return delta >= 0 ? Math.ceil(raw) : Math.floor(raw);
    }
    return Math.round(raw);
  };
  const plot = (wx: number, wy: number, wz: number, spec: BlockSpec): void => {
    const gx = Math.max(0, Math.min(sizeX - 1, roundSymmetric(centerX, (wx - midX) * scale)));
    const gy = Math.max(0, Math.min(sizeY - 1, Math.round((wy - minY) * scale)));
    const gz = Math.max(0, Math.min(sizeZ - 1, roundSymmetric(centerZ, (wz - midZ) * scale)));
    grid[gy]![gz]![gx] = { ...spec, ...(spec.props ? { props: { ...spec.props } } : {}) };
  };

  if (faces.length === 0) {
    for (const [vx, vy, vz] of vertices) plot(vx, vy, vz, fallbackSpec);
  } else {
    for (const face of faces) {
      const [i0, i1, i2] = face.verts;
      const a = vertices[i0];
      const b = vertices[i1];
      const c = vertices[i2];
      if (!a || !b || !c) continue;
      const faceSpec = resolveObjFaceSpec(face.mat, face.group, mtls, opts, fallbackSpec);
      const edgeMax = Math.max(
        Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2]),
        Math.hypot(c[0] - b[0], c[1] - b[1], c[2] - b[2]),
        Math.hypot(a[0] - c[0], a[1] - c[1], a[2] - c[2]),
      ) * scale;
      const steps = Math.max(4, Math.min(96, Math.ceil(edgeMax * 3)));
      for (let u = 0; u <= steps; u += 1) {
        const fu = u / steps;
        for (let v = 0; u + v <= steps; v += 1) {
          const fv = v / steps;
          const fw = 1 - fu - fv;
          plot(
            a[0] * fw + b[0] * fu + c[0] * fv,
            a[1] * fw + b[1] * fu + c[1] * fv,
            a[2] * fw + b[2] * fu + c[2] * fv,
            faceSpec,
          );
        }
      }
    }
  }

  if (opts.fillInterior) {
    for (let y = 0; y < sizeY; y += 1) {
      for (let z = 0; z < sizeZ; z += 1) {
        let firstX = -1;
        let lastX = -1;
        for (let x = 0; x < sizeX; x += 1) {
          if (grid[y]![z]![x]) {
            if (firstX < 0) firstX = x;
            lastX = x;
          }
        }
        if (firstX >= 0 && lastX > firstX + 1) {
          for (let x = firstX + 1; x < lastX; x += 1) {
            if (!grid[y]![z]![x]) grid[y]![z]![x] = { ...fallbackSpec };
          }
        }
      }
    }
  }
  return summarizeGrid(grid);
}

// ---- Minimal zero-dep NBT parser for Sponge .schem and vanilla .nbt ----

class NbtReader {
  private off = 0;
  constructor(private readonly buf: Buffer) {}

  u8(): number { return this.buf.readUInt8(this.off++); }
  i16(): number { const v = this.buf.readInt16BE(this.off); this.off += 2; return v; }
  i32(): number { const v = this.buf.readInt32BE(this.off); this.off += 4; return v; }
  i64(): bigint { const v = this.buf.readBigInt64BE(this.off); this.off += 8; return v; }
  f32(): number { const v = this.buf.readFloatBE(this.off); this.off += 4; return v; }
  f64(): number { const v = this.buf.readDoubleBE(this.off); this.off += 8; return v; }
  str(): string {
    const len = this.buf.readUInt16BE(this.off);
    this.off += 2;
    const s = this.buf.toString('utf8', this.off, this.off + len);
    this.off += len;
    return s;
  }

  readRoot(): Record<string, unknown> {
    const tag = this.u8();
    if (tag !== 10) throw new Error(`expected NBT compound root, got ${tag}`);
    this.str(); // root name
    return this.readPayload(10) as Record<string, unknown>;
  }

  private readPayload(tag: number): unknown {
    switch (tag) {
      case 0: return null;
      case 1: return this.buf.readInt8(this.off++);
      case 2: return this.i16();
      case 3: return this.i32();
      case 4: return this.i64();
      case 5: return this.f32();
      case 6: return this.f64();
      case 7: {
        const len = this.i32();
        const slice = this.buf.subarray(this.off, this.off + len);
        this.off += len;
        return slice;
      }
      case 8: return this.str();
      case 9: {
        const itemTag = this.u8();
        const len = this.i32();
        const arr: unknown[] = [];
        for (let i = 0; i < len; i += 1) arr.push(this.readPayload(itemTag));
        return arr;
      }
      case 10: {
        const out: Record<string, unknown> = {};
        for (;;) {
          const childTag = this.u8();
          if (childTag === 0) break;
          const name = this.str();
          out[name] = this.readPayload(childTag);
        }
        return out;
      }
      case 11: {
        const len = this.i32();
        const arr: number[] = [];
        for (let i = 0; i < len; i += 1) arr.push(this.i32());
        return arr;
      }
      case 12: {
        const len = this.i32();
        const arr: bigint[] = [];
        for (let i = 0; i < len; i += 1) arr.push(this.i64());
        return arr;
      }
      default:
        throw new Error(`unsupported NBT tag ${tag}`);
    }
  }
}

/** Compile a Sponge `.schem` or vanilla structure `.nbt` buffer into a standard `grid[y][z][x]`. */
export function compileSchemBlueprint(raw: Buffer): CompiledBlueprint {
  const buf = raw.length >= 2 && raw[0] === 0x1f && raw[1] === 0x8b ? gunzipSync(raw) : raw;
  const root = new NbtReader(buf).readRoot();
  const data = (root.Schematic && typeof root.Schematic === 'object' ? root.Schematic : root) as Record<string, unknown>;

  if (typeof data.Width === 'number' && typeof data.Height === 'number' && typeof data.Length === 'number') {
    const w = data.Width;
    const h = data.Height;
    const l = data.Length;
    const blocksObj = (data.Blocks && typeof data.Blocks === 'object' ? data.Blocks : data) as Record<string, unknown>;
    const paletteObj = (blocksObj.Palette ?? data.Palette) as Record<string, number> | undefined;
    const blockData = (blocksObj.Data ?? data.BlockData) as Buffer | undefined;
    if (!paletteObj || !Buffer.isBuffer(blockData)) {
      throw new Error('invalid .schem: missing Palette or BlockData');
    }
    const revPalette = new Map<number, BlockSpec | null>();
    for (const [specStr, id] of Object.entries(paletteObj)) {
      revPalette.set(Number(id), resolvePaletteEntry(specStr));
    }
    const grid = emptyGrid(w, h, l);
    let idx = 0;
    let offset = 0;
    const total = w * h * l;
    while (offset < blockData.length && idx < total) {
      let value = 0;
      let shift = 0;
      for (;;) {
        const byte = blockData[offset++]!;
        value |= (byte & 0x7f) << shift;
        if ((byte & 0x80) === 0) break;
        shift += 7;
      }
      const y = Math.floor(idx / (w * l));
      const rem = idx % (w * l);
      const z = Math.floor(rem / w);
      const x = rem % w;
      grid[y]![z]![x] = revPalette.get(value) ?? null;
      idx += 1;
    }
    return summarizeGrid(grid);
  }

  if (Array.isArray(data.size) && Array.isArray(data.palette) && Array.isArray(data.blocks)) {
    const [w, h, l] = data.size as [number, number, number];
    const palette = (data.palette as Array<{ Name: string; Properties?: Record<string, string> }>).map((entry) =>
      resolvePaletteEntry({ id: entry.Name, ...(entry.Properties ? { props: entry.Properties } : {}) }),
    );
    const grid = emptyGrid(w, h, l);
    for (const blk of data.blocks as Array<{ pos: [number, number, number]; state: number }>) {
      const [bx, by, bz] = blk.pos;
      if (by >= 0 && by < h && bz >= 0 && bz < l && bx >= 0 && bx < w) {
        grid[by]![bz]![bx] = palette[blk.state] ?? null;
      }
    }
    return summarizeGrid(grid);
  }

  throw new Error('unrecognized NBT blueprint format (expected .schem or vanilla structure .nbt)');
}

/** Format a BlockSpec into a compact palette string like `spruce_stairs[facing=north,half=bottom]`. */
export function formatBlockString(spec: BlockSpec): string {
  const shortId = normalizeId(spec.id).replace(/^minecraft:/, '');
  const entries = Object.entries(spec.props ?? {}).sort(([a], [b]) => a.localeCompare(b));
  if (entries.length === 0) return shortId;
  return `${shortId}[${entries.map(([k, v]) => `${k}=${v}`).join(',')}]`;
}

const COMPACT_SYMBOLS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789@#$%&*+=-~^!?/:;<>[]{}()';
const AIR_BLOCK_IDS = new Set(['minecraft:air', 'minecraft:cave_air', 'minecraft:void_air']);

/** Encode a `BlueprintGrid` into a compact LLM-friendly `{ palette, layers }` Layer DSL. */
export function gridToLayerBlueprint(grid: BlueprintGrid): CompactLayerBlueprint {
  const sizeY = grid.length;
  const sizeZ = grid[0]?.length ?? 0;
  const sizeX = grid[0]?.[0]?.length ?? 0;
  const freq = new Map<string, number>();
  for (let y = 0; y < sizeY; y += 1) {
    for (let z = 0; z < sizeZ; z += 1) {
      for (let x = 0; x < sizeX; x += 1) {
        const cell = grid[y]?.[z]?.[x];
        if (!cell || AIR_BLOCK_IDS.has(normalizeId(cell.id))) continue;
        const key = formatBlockString(cell);
        freq.set(key, (freq.get(key) ?? 0) + 1);
      }
    }
  }
  const sortedSpecs = [...freq.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  const specToChar = new Map<string, string>();
  const palette: Record<string, string> = {};
  sortedSpecs.forEach(([specStr], i) => {
    if (i >= COMPACT_SYMBOLS.length) {
      throw new Error(`blueprint has more than ${COMPACT_SYMBOLS.length} unique block states for compact Layer DSL`);
    }
    const ch = COMPACT_SYMBOLS[i]!;
    specToChar.set(specStr, ch);
    palette[ch] = specStr;
  });
  const layers: string[][] = [];
  for (let y = 0; y < sizeY; y += 1) {
    const rows: string[] = [];
    for (let z = 0; z < sizeZ; z += 1) {
      let row = '';
      for (let x = 0; x < sizeX; x += 1) {
        const cell = grid[y]?.[z]?.[x];
        if (!cell || AIR_BLOCK_IDS.has(normalizeId(cell.id))) {
          row += '.';
        } else {
          row += specToChar.get(formatBlockString(cell)) ?? '.';
        }
      }
      rows.push(row);
    }
    layers.push(rows);
  }
  return { palette, layers };
}

/**
 * Capture observed non-air blocks inside `[from..to]` into a reusable blueprint + compact Layer DSL.
 * Strictly respects the caller's readBlock function (only observed blocks; unknown cells stay empty
 * and are counted in `unknownCount`).
 */
export function captureWorldBlueprint(
  readBlock: (pos: [number, number, number]) => BlockSpec | null | undefined,
  from: readonly [number, number, number],
  to: readonly [number, number, number],
  maxDim = 32,
): { compiled: CompiledBlueprint; compact: CompactLayerBlueprint; origin: [number, number, number]; unknownCount: number } {
  const minX = Math.floor(Math.min(from[0], to[0]));
  const maxX = Math.floor(Math.max(from[0], to[0]));
  const minY = Math.floor(Math.min(from[1], to[1]));
  const maxY = Math.floor(Math.max(from[1], to[1]));
  const minZ = Math.floor(Math.min(from[2], to[2]));
  const maxZ = Math.floor(Math.max(from[2], to[2]));
  const sizeX = maxX - minX + 1;
  const sizeY = maxY - minY + 1;
  const sizeZ = maxZ - minZ + 1;
  if (sizeX > maxDim || sizeY > maxDim || sizeZ > maxDim) {
    throw new Error(`capture volume ${sizeX}x${sizeY}x${sizeZ} exceeds maxDim=${maxDim}`);
  }
  const grid = emptyGrid(sizeX, sizeY, sizeZ);
  let unknownCount = 0;
  for (let y = 0; y < sizeY; y += 1) {
    for (let z = 0; z < sizeZ; z += 1) {
      for (let x = 0; x < sizeX; x += 1) {
        const spec = readBlock([minX + x, minY + y, minZ + z]);
        if (spec === undefined) {
          unknownCount += 1;
          continue;
        }
        if (!spec || AIR_BLOCK_IDS.has(normalizeId(spec.id))) continue;
        grid[y]![z]![x] = {
          id: normalizeId(spec.id),
          ...(spec.props && Object.keys(spec.props).length > 0 ? { props: { ...spec.props } } : {}),
        };
      }
    }
  }
  const compiled = summarizeGrid(grid);
  const compact = gridToLayerBlueprint(grid);
  return { compiled, compact, origin: [minX, minY, minZ], unknownCount };
}

/** Single-source resolver for Layer DSL (`palette`+`layers`), `.json`/`.schem`/`.nbt`/`.obj` files, or raw `grid`. */
export function resolveBlueprintInput(input: BlueprintSourceInput): CompiledBlueprint {
  if (Array.isArray(input.grid)) {
    return summarizeGrid(input.grid);
  }
  if (input.palette && input.layers) {
    return compileLayerBlueprint({ palette: input.palette, layers: input.layers });
  }
  if (typeof input.file === 'string' && input.file.trim()) {
    const filePath = path.resolve(input.file.trim());
    if (!fs.existsSync(filePath)) throw new Error(`blueprint file not found: ${filePath}`);
    const ext = path.extname(filePath).toLowerCase();
    if (ext === '.json') {
      const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8')) as {
        grid?: BlueprintGrid;
        palette?: Record<string, string | BlockSpec | null>;
        layers?: LayerSliceInput[];
      };
      if (Array.isArray(parsed.grid)) return summarizeGrid(parsed.grid);
      if (parsed.palette && Array.isArray(parsed.layers)) {
        return compileLayerBlueprint({ palette: parsed.palette, layers: parsed.layers });
      }
      throw new Error(`unrecognized JSON blueprint format in ${filePath}`);
    }
    if (ext === '.schem' || ext === '.nbt') {
      return compileSchemBlueprint(fs.readFileSync(filePath));
    }
    if (ext === '.obj') {
      const objText = fs.readFileSync(filePath, 'utf8');
      let mtlText: string | undefined;
      const mtllibMatch = objText.match(/^\s*mtllib\s+(.+)$/im);
      if (mtllibMatch?.[1]) {
        const candidate = path.resolve(path.dirname(filePath), mtllibMatch[1].trim());
        if (fs.existsSync(candidate)) mtlText = fs.readFileSync(candidate, 'utf8');
      }
      return compileObjBlueprint(objText, {
        ...(input.targetHeight !== undefined ? { targetHeight: input.targetHeight } : {}),
        ...(input.maxDim !== undefined ? { maxDim: input.maxDim } : {}),
        ...(input.material !== undefined ? { material: input.material } : {}),
        ...(mtlText ? { mtlText } : {}),
        ...(input.fillInterior !== undefined ? { fillInterior: input.fillInterior } : {}),
      });
    }
    throw new Error(`unsupported blueprint file extension: ${ext}`);
  }
  throw new Error('blueprint requires one of: (palette + layers), file, or grid');
}

// ---- Multi-view PNG preview renderer (Top / Front / Side / Isometric) ----

function blockColor(id: string): readonly [number, number, number] {
  if (id.includes('glass')) return [165, 225, 245];
  if (id.includes('leaves')) return [56, 138, 62];
  if (id.includes('log') || id.includes('wood')) return [116, 82, 48];
  if (id.includes('planks') || id.includes('oak') || id.includes('spruce') || id.includes('birch')) return [176, 132, 78];
  if (id.includes('brick') || id.includes('terracotta')) return [168, 86, 68];
  if (id.includes('water')) return [64, 132, 224];
  if (id.includes('lava')) return [236, 98, 34];
  if (id.includes('torch') || id.includes('lantern') || id.includes('glow')) return [248, 214, 92];
  return [148, 154, 166];
}

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c ^= buf[i]!;
    for (let k = 0; k < 8; k += 1) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const tag = Buffer.from(type, 'ascii');
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([tag, data])), 0);
  return Buffer.concat([len, tag, data, crcBuf]);
}

function findBlueprintRenderScript(): string | undefined {
  const candidates = [
    path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../tools/blueprint-render.py'),
    path.resolve(process.cwd(), 'tools/blueprint-render.py'),
  ];
  return candidates.find((p) => fs.existsSync(p));
}

/** Render Top / Front / Side / Isometric high-res textured studio blueprint sheet PNG to `outPath`. */
export function renderBlueprintViewsPng(grid: BlueprintGrid, outPath: string, opts: { name?: string } = {}): string {
  const script = findBlueprintRenderScript();
  if (script) {
    try {
      const args = [script, '--stdin', '--out', outPath, ...(opts.name ? ['--name', opts.name] : [])];
      execFileSync('python3', args, {
        input: JSON.stringify({ name: opts.name ?? '3D Blueprint', grid }),
        timeout: 10_000,
        stdio: ['pipe', 'ignore', 'pipe'],
      });
      if (fs.existsSync(outPath) && fs.statSync(outPath).size > 0) return outPath;
    } catch {
      // Fall through cleanly to built-in pure-Node fallback when python3/PIL is unavailable.
    }
  }
  const sizeY = Math.max(1, grid.length);
  const sizeZ = Math.max(1, grid[0]?.length ?? 1);
  const sizeX = Math.max(1, grid[0]?.[0]?.length ?? 1);
  const panelW = 240;
  const panelH = 240;
  const W = panelW * 2;
  const H = panelH * 2;
  const rgb = Buffer.alloc(W * H * 3);
  for (let i = 0; i < W * H; i += 1) {
    rgb[i * 3] = 17;
    rgb[i * 3 + 1] = 22;
    rgb[i * 3 + 2] = 33;
  }

  const fillRect = (px: number, py: number, rw: number, rh: number, col: readonly [number, number, number]): void => {
    const x0 = Math.max(0, Math.floor(px));
    const y0 = Math.max(0, Math.floor(py));
    const x1 = Math.min(W, Math.ceil(px + rw));
    const y1 = Math.min(H, Math.ceil(py + rh));
    for (let y = y0; y < y1; y += 1) {
      for (let x = x0; x < x1; x += 1) {
        const off = (y * W + x) * 3;
        rgb[off] = col[0];
        rgb[off + 1] = col[1];
        rgb[off + 2] = col[2];
      }
    }
  };

  // Top-left: Top view (X x Z, top-most Y)
  const cellTop = Math.max(2, Math.floor(Math.min((panelW - 24) / sizeX, (panelH - 24) / sizeZ)));
  for (let z = 0; z < sizeZ; z += 1) {
    for (let x = 0; x < sizeX; x += 1) {
      for (let y = sizeY - 1; y >= 0; y -= 1) {
        const cell = grid[y]?.[z]?.[x];
        if (!cell) continue;
        const base = blockColor(cell.id);
        const shade = 0.72 + (0.28 * (y + 1)) / sizeY;
        fillRect(12 + x * cellTop, 12 + z * cellTop, cellTop - 0.5, cellTop - 0.5, [
          Math.min(255, Math.round(base[0] * shade)),
          Math.min(255, Math.round(base[1] * shade)),
          Math.min(255, Math.round(base[2] * shade)),
        ]);
        break;
      }
    }
  }

  // Top-right: Front view (X x Y, nearest Z)
  const cellFront = Math.max(2, Math.floor(Math.min((panelW - 24) / sizeX, (panelH - 24) / sizeY)));
  for (let y = 0; y < sizeY; y += 1) {
    for (let x = 0; x < sizeX; x += 1) {
      for (let z = 0; z < sizeZ; z += 1) {
        const cell = grid[y]?.[z]?.[x];
        if (!cell) continue;
        const base = blockColor(cell.id);
        const shade = 1 - (0.3 * z) / sizeZ;
        fillRect(panelW + 12 + x * cellFront, 12 + (sizeY - 1 - y) * cellFront, cellFront - 0.5, cellFront - 0.5, [
          Math.round(base[0] * shade),
          Math.round(base[1] * shade),
          Math.round(base[2] * shade),
        ]);
        break;
      }
    }
  }

  // Bottom-left: Side view (Z x Y, nearest X)
  const cellSide = Math.max(2, Math.floor(Math.min((panelW - 24) / sizeZ, (panelH - 24) / sizeY)));
  for (let y = 0; y < sizeY; y += 1) {
    for (let z = 0; z < sizeZ; z += 1) {
      for (let x = 0; x < sizeX; x += 1) {
        const cell = grid[y]?.[z]?.[x];
        if (!cell) continue;
        const base = blockColor(cell.id);
        const shade = 1 - (0.3 * x) / sizeX;
        fillRect(12 + z * cellSide, panelH + 12 + (sizeY - 1 - y) * cellSide, cellSide - 0.5, cellSide - 0.5, [
          Math.round(base[0] * shade),
          Math.round(base[1] * shade),
          Math.round(base[2] * shade),
        ]);
        break;
      }
    }
  }

  // Bottom-right: Isometric painter's projection
  const isoCells: Array<{ x: number; y: number; z: number; col: readonly [number, number, number] }> = [];
  for (let y = 0; y < sizeY; y += 1) {
    for (let z = 0; z < sizeZ; z += 1) {
      for (let x = 0; x < sizeX; x += 1) {
        const cell = grid[y]?.[z]?.[x];
        if (cell) isoCells.push({ x, y, z, col: blockColor(cell.id) });
      }
    }
  }
  isoCells.sort((a, b) => (a.x + a.z + a.y * 0.5) - (b.x + b.z + b.y * 0.5));
  const isoScale = Math.max(2, Math.floor(Math.min(panelW, panelH) / Math.max(4, sizeX + sizeZ + sizeY)));
  const cx0 = panelW + panelW / 2;
  const cy0 = panelH + panelH * 0.72;
  for (const c of isoCells) {
    const sx = cx0 + (c.x - c.z) * isoScale * 0.85;
    const sy = cy0 + (c.x + c.z) * isoScale * 0.42 - c.y * isoScale * 0.9;
    fillRect(sx, sy, isoScale, isoScale, c.col);
  }

  // Panel divider lines
  fillRect(panelW - 1, 0, 2, H, [45, 58, 82]);
  fillRect(0, panelH - 1, W, 2, [45, 58, 82]);

  const stride = 1 + W * 3;
  const raw = Buffer.alloc(stride * H);
  for (let y = 0; y < H; y += 1) {
    raw[y * stride] = 0;
    rgb.copy(raw, y * stride + 1, y * W * 3, (y + 1) * W * 3);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(W, 0);
  ihdr.writeUInt32BE(H, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const png = Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, png);
  return outPath;
}
