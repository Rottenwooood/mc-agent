// Shared three-valued expression evaluation for guards and watchers (spec §3.5, §6.1).
// Queries read only WorldStore; no evaluator here performs I/O or owns control.

import type { BlockSpec, EntityFact, Expr, QuerySpec, SelfField, Vec3 } from '@mc-agent/schema';
import { cardinalBasis, isTagSelector, isUnknown, matchBlockSelector, matchBlockSpec, normalizeExpr, normalizeId, predictInterceptPoint } from '@mc-agent/schema';
import { DEFAULT_RAYCAST_DISTANCE, classifyBlock, dayPhase, isAirSpec, type WorldStore } from '@mc-agent/world/v2';

export interface ExprContext {
  readonly store: WorldStore;
  readonly vars?: ReadonlyMap<string, unknown>;
}

export function evalExpr(expr: Expr, ctx: ExprContext): unknown {
  const normalized = normalizeExpr(expr);
  if (normalized === null || typeof normalized === 'boolean' || typeof normalized === 'number' || typeof normalized === 'string') return normalized;
  expr = normalized;
  if ('var' in expr) {
    const direct = ctx.vars?.get(expr.var);
    if (direct !== undefined) return direct;
    const parts = expr.var.split('.');
    let value = ctx.vars?.get(parts[0]!);
    for (const part of parts.slice(1)) {
      if (value === null || value === undefined) return undefined;
      if (Array.isArray(value)) value = value[Number(part)];
      else if (typeof value === 'object') value = (value as Record<string, unknown>)[part];
      else return undefined;
    }
    return value;
  }
  if ('array' in expr) return expr.array.map((e) => evalExpr(e, ctx));
  if ('object' in expr) {
    const out: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(expr.object)) out[key] = evalExpr(value, ctx);
    return out;
  }
  if ('query' in expr) return evalQuery(expr.query, ctx);
  if ('op' in expr) return evalOp(expr, ctx);
  return undefined;
}

/** Guard/watch truth: only a real boolean is true/false; everything else is unknown. */
export function evalTri(expr: Expr, ctx: ExprContext): true | false | undefined {
  return asTri(evalExpr(expr, ctx));
}

function asTri(value: unknown): true | false | undefined {
  return value === true || value === false ? value : undefined;
}

function evalOp(expr: Extract<Expr, { op: unknown }>, ctx: ExprContext): unknown {
  const op = expr.op;
  if (op === 'map' || op === 'filter' || op === 'sort_by' || op === 'any' || op === 'every') {
    const src = evalExpr(expr.source, ctx);
    if (!Array.isArray(src)) return undefined;
    if (op === 'filter') {
      return src.filter((item) => {
        const vars = withVar(ctx, expr.as, item);
        return evalExpr(expr.expr, vars) === true;
      });
    }
    if (op === 'map') {
      return src.map((item) => evalExpr(expr.expr, withVar(ctx, expr.as, item)));
    }
    if (op === 'any') {
      let sawUnknown = false;
      for (const item of src) {
        const v = evalExpr(expr.expr, withVar(ctx, expr.as, item));
        if (v === true) return true;
        if (v !== false) sawUnknown = true;
      }
      return sawUnknown ? undefined : false;
    }
    if (op === 'every') {
      let sawUnknown = false;
      for (const item of src) {
        const v = evalExpr(expr.expr, withVar(ctx, expr.as, item));
        if (v === false) return false;
        if (v !== true) sawUnknown = true;
      }
      return sawUnknown ? undefined : true;
    }
    const keyed = src.map((item: unknown) => ({ item, key: evalExpr(expr.expr, withVar(ctx, expr.as, item)) }));
    keyed.sort((a, b) => compare(a.key, b.key) * (expr.order === 'desc' ? -1 : 1));
    return keyed.map((k) => k.item);
  }
  if (op === 'grid3d_expand') return grid3d(expr, ctx);
  if (op === 'grid2d_expand') return grid2d(expr, ctx);
  const args = (expr as Extract<Expr, { args: Expr[] }>).args.map((a: Expr) => evalExpr(a, ctx));
  switch (op) {
    case 'and': {
      if (args.some((v: unknown) => v === false)) return false;
      return args.every((v: unknown) => v === true) ? true : undefined;
    }
    case 'or': {
      if (args.some((v: unknown) => v === true)) return true;
      return args.every((v: unknown) => v === false) ? false : undefined;
    }
    case 'not': {
      const tri = asTri(args[0]);
      return tri === undefined ? undefined : !tri;
    }
    case 'coalesce':
      return args.find((v: unknown) => v !== undefined && v !== null);
    case 'floor':
    case 'ceil':
    case 'abs':
    case 'sqrt': {
      const n = num(args[0]);
      if (n === undefined) return undefined;
      if (op === 'sqrt') return n < 0 ? undefined : Math.sqrt(n);
      return op === 'floor' ? Math.floor(n) : op === 'ceil' ? Math.ceil(n) : Math.abs(n);
    }
    case 'shuffle': {
      const [source, seed] = args;
      if (!Array.isArray(source) || !Number.isSafeInteger(seed) || args.length !== 2) return undefined;
      const copy = source.slice();
      // Seeded Fisher-Yates. Re-evaluating a guard at the same seed is deterministic.
      let state = Number(seed) >>> 0;
      for (let i = copy.length - 1; i > 0; i--) {
        state = (Math.imul(1664525, state) + 1013904223) >>> 0;
        const j = Math.floor((state / 0x100000000) * (i + 1));
        [copy[i], copy[j]] = [copy[j], copy[i]];
      }
      return copy;
    }
    case 'atan2': {
      const y = num(args[0]);
      const x = num(args[1]);
      return y !== undefined && x !== undefined ? Math.atan2(y, x) : undefined;
    }
    case 'min':
    case 'max': {
      const ns = args.map(num);
      if (ns.some((n: number | undefined) => n === undefined)) return undefined;
      return op === 'min' ? Math.min(...(ns as number[])) : Math.max(...(ns as number[]));
    }
    case 'len':
      return Array.isArray(args[0]) || typeof args[0] === 'string' ? args[0].length : undefined;
    case 'at': {
      if (typeof args[1] === 'string' && args[0] && typeof args[0] === 'object' && !Array.isArray(args[0])) {
        return (args[0] as Record<string, unknown>)[args[1]];
      }
      const i = num(args[1]);
      if (i === undefined) return undefined;
      return Array.isArray(args[0]) ? args[0][i] : typeof args[0] === 'string' ? args[0][i] : undefined;
    }
    case 'range': {
      if (args.length === 1) {
        const end = num(args[0]);
        return end === undefined ? undefined : Array.from({ length: Math.max(0, Math.floor(end)) }, (_, i) => i);
      }
      if (args.length === 2) {
        const start = num(args[0]);
        const end = num(args[1]);
        if (start === undefined || end === undefined) return undefined;
        const from = Math.floor(start);
        const to = Math.floor(end);
        return Array.from({ length: Math.max(0, to - from) }, (_, i) => from + i);
      }
      return undefined;
    }
    case 'sum': {
      const arr = args[0];
      if (!Array.isArray(arr)) return undefined;
      const ns = arr.map(num);
      return ns.some((n: number | undefined) => n === undefined) ? undefined : ns.reduce((a: number, b) => a + (b ?? 0), 0);
    }
    case 'concat':
      if (args.some((a: unknown) => a === undefined)) return undefined;
      return args.map(String).join('');
    case 'contains':
      if (args[0] === undefined || args[1] === undefined) return undefined;
      if (Array.isArray(args[0])) return args[0].some((v: unknown) => deepEqual(v, args[1]));
      if (typeof args[0] === 'string') return args[0].includes(String(args[1]));
      return undefined;
    case 'vec_add':
    case 'vec_sub': {
      const a = vec(args[0]);
      const b = vec(args[1]);
      if (!a || !b) return undefined;
      const sign = op === 'vec_add' ? 1 : -1;
      return [a[0] + sign * b[0], a[1] + sign * b[1], a[2] + sign * b[2]];
    }
    case 'vec_scale': {
      const a = vec(args[0]);
      const s = num(args[1]);
      return a && s !== undefined ? [a[0] * s, a[1] * s, a[2] * s] : undefined;
    }
    case 'dist': {
      const a = vec(args[0]);
      const b = vec(args[1]);
      return a && b ? Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]) : undefined;
    }
    case 'dot': {
      const a = vec(args[0]);
      const b = vec(args[1]);
      return a && b ? a[0] * b[0] + a[1] * b[1] + a[2] * b[2] : undefined;
    }
    case 'offset': {
      const a = vec(args[0]);
      const d = vec(args[1]);
      return a && d ? [a[0] + d[0], a[1] + d[1], a[2] + d[2]] : undefined;
    }
    case 'basis': {
      const dir = args[0];
      return typeof dir === 'string' && ['north', 'east', 'south', 'west'].includes(dir)
        ? cardinalBasis(dir as 'north' | 'east' | 'south' | 'west')
        : undefined;
    }
    default:
      return binary(op, args[0], args[1]);
  }
}

function grid3d(expr: Extract<Expr, { op: 'grid3d_expand' }>, ctx: ExprContext): unknown {
  const origin = vec(evalExpr(expr.origin, ctx));
  const grid = evalExpr(expr.grid, ctx);
  if (!origin || !Array.isArray(grid)) return undefined;
  const out: Array<{ pos: Vec3; spec: unknown; index: number }> = [];
  grid.forEach((plane, y) => {
    if (!Array.isArray(plane)) return;
    plane.forEach((row, z) => {
      if (!Array.isArray(row)) return;
      row.forEach((spec, x) => {
        if (expr.skipNull && (spec === null || spec === undefined)) return;
        out.push({ pos: [origin[0] + x, origin[1] + y, origin[2] + z], spec, index: out.length });
      });
    });
  });
  if (expr.order === 'y_asc') {
    out.sort((a, b) => a.pos[1] - b.pos[1]
      || Math.hypot(a.pos[0] - origin[0], a.pos[2] - origin[2]) - Math.hypot(b.pos[0] - origin[0], b.pos[2] - origin[2]));
  } else if (expr.order === 'y_asc_nearest') {
    // Place ground/below-supported cells before horizontally-attached overhangs (eaves, ladders, torches)
    // on each Y layer via a 4-neighbor support-wave BFS, breaking ties by distance from origin.
    const byY = new Map<number, Array<{ pos: Vec3; spec: unknown; index: number }>>();
    for (const cell of out) {
      let list = byY.get(cell.pos[1]);
      if (!list) { list = []; byY.set(cell.pos[1], list); }
      list.push(cell);
    }
    const ys = [...byY.keys()].sort((a, b) => a - b);
    const ordered: Array<{ pos: Vec3; spec: unknown; index: number }> = [];
    let below = new Set<string>();
    let curX = origin[0];
    let curZ = origin[2];
    for (const y of ys) {
      const layer = byY.get(y)!;
      const present = new Set<string>();
      for (const c of layer) present.add(`${c.pos[0]},${c.pos[2]}`);
      const wave = new Map<string, number>();
      const queue: Array<[number, number]> = [];
      for (const c of layer) {
        const k = `${c.pos[0]},${c.pos[2]}`;
        // Clicking the top face below produces a bottom slab/stair. An upper
        // half needs a side face from this layer (or a ceiling already in place).
        const props = (c.spec as { props?: Record<string, unknown> } | null)?.props;
        const needsSide = props?.type === 'top' || props?.half === 'top';
        if (!needsSide && (y === origin[1] || below.has(k))) {
          wave.set(k, 0);
          queue.push([c.pos[0], c.pos[2]]);
        }
      }
      for (let head = 0; head < queue.length; head += 1) {
        const [cx, cz] = queue[head]!;
        const w = wave.get(`${cx},${cz}`)! + 1;
        for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]] as const) {
          const nx = cx + dx;
          const nz = cz + dz;
          const nk = `${nx},${nz}`;
          if (present.has(nk) && !wave.has(nk)) {
            wave.set(nk, w);
            queue.push([nx, nz]);
          }
        }
      }
      // Group by support wave and chain cells by greedy nearest-neighbor within each wave
      // so perimeter walls/roofs are built smoothly in a loop instead of ping-ponging across corners.
      const byWave = new Map<number, Array<{ pos: Vec3; spec: unknown; index: number }>>();
      for (const c of layer) {
        const w = wave.get(`${c.pos[0]},${c.pos[2]}`) ?? Number.MAX_SAFE_INTEGER;
        let bucket = byWave.get(w);
        if (!bucket) { bucket = []; byWave.set(w, bucket); }
        bucket.push(c);
      }
      for (const w of [...byWave.keys()].sort((a, b) => a - b)) {
        const rem = byWave.get(w)!.slice();
        while (rem.length > 0) {
          let bestIdx = 0;
          let bestD = Math.hypot(rem[0]!.pos[0] - curX, rem[0]!.pos[2] - curZ);
          for (let i = 1; i < rem.length; i += 1) {
            const d = Math.hypot(rem[i]!.pos[0] - curX, rem[i]!.pos[2] - curZ);
            if (d < bestD - 1e-9) {
              bestD = d;
              bestIdx = i;
            }
          }
          const picked = rem.splice(bestIdx, 1)[0]!;
          ordered.push(picked);
          curX = picked.pos[0];
          curZ = picked.pos[2];
        }
      }
      below = present;
    }
    return ordered;
  } else if (expr.order === 'y_desc') {
    out.sort((a, b) => b.pos[1] - a.pos[1]);
  }
  return out;
}

function grid2d(expr: Extract<Expr, { op: 'grid2d_expand' }>, ctx: ExprContext): unknown {
  const origin = vec(evalExpr(expr.origin, ctx));
  const facing = evalExpr(expr.facing, ctx);
  const pattern = evalExpr(expr.pattern, ctx);
  if (!origin || typeof facing !== 'string' || !['north', 'east', 'south', 'west'].includes(facing) || !Array.isArray(pattern)) return undefined;
  const basis = cardinalBasis(facing as 'north' | 'east' | 'south' | 'west');
  const out: Array<{ pos: Vec3; value: unknown; index: number; order?: number }> = [];
  pattern.forEach((row, v) => {
    if (!Array.isArray(row)) return;
    row.forEach((value, u) => {
      if (value === null || value === undefined || value === 0) return;
      const pos: Vec3 = [
        origin[0] + basis.right[0] * u + basis.up[0] * v,
        origin[1] + basis.right[1] * u + basis.up[1] * v,
        origin[2] + basis.right[2] * u + basis.up[2] * v,
      ];
      out.push({ pos, value, index: out.length, ...(typeof value === 'number' ? { order: value } : {}) });
    });
  });
  if (expr.order === 'numeric') out.sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
  return out;
}

function binary(op: string, a: unknown, b: unknown): unknown {
  if (op === '==' || op === '!=') {
    if (a === undefined || b === undefined) return undefined;
    return op === '==' ? deepEqual(a, b) : !deepEqual(a, b);
  }
  if (op === '+' && (typeof a === 'string' || typeof b === 'string')) {
    if (a === undefined || b === undefined) return undefined;
    return String(a) + String(b);
  }
  const x = num(a);
  const y = num(b);
  if (x === undefined || y === undefined) return undefined;
  switch (op) {
    case '+': return x + y;
    case '-': return x - y;
    case '*': return x * y;
    case '/': return y === 0 ? undefined : x / y;
    case '%': return y === 0 ? undefined : x % y;
    case '<': return x < y;
    case '<=': return x <= y;
    case '>': return x > y;
    case '>=': return x >= y;
    default: return undefined;
  }
}

function evalQuery(q: QuerySpec, ctx: ExprContext): unknown {
  const store = ctx.store;
  switch (q.kind) {
    case 'self':
      return selfField(store, q.field);
    case 'block': {
      const pos = vec(evalExpr(q.pos, ctx));
      if (!pos) return undefined;
      const f = store.blockAt(pos);
      return isUnknown(f) ? undefined : f.value;
    }
    case 'match_block': {
      const pos = vec(evalExpr(q.pos, ctx));
      const expect = evalExpr(q.expect, ctx);
      if (!pos) return undefined;
      const f = store.blockAt(pos);
      if (isUnknown(f)) return undefined;
      if (isTagSelector(expect)) return matchBlockSelector(f.value.id, expect, store.tags?.value.blocks);
      if (!isBlockSpec(expect)) return undefined;
      return matchBlockSpec(f.value, expect);
    }
    case 'block_prop': {
      const pos = vec(evalExpr(q.pos, ctx));
      if (!pos) return undefined;
      const f = store.blockAt(pos);
      if (isUnknown(f)) return undefined;
      const spec = f.value;
      if (q.prop === 'is_air') return isAirSpec(spec);
      if (q.prop === 'is_fluid') return spec.fluid !== undefined;
      if (q.prop === 'is_hazard') return store.hazards.isHazardTri(spec);
      if (q.prop === 'is_ore') return store.tags ? classifyBlock(normalizeId(spec.id), spec, store.tags.value) === 'ore' : undefined;
      if (q.prop === 'is_log') return store.tags ? classifyBlock(normalizeId(spec.id), spec, store.tags.value) === 'log' : undefined;
      if (q.prop === 'is_mature') return spec.isMature;
      if (q.prop === 'has_block_entity') return Boolean(spec.hasBlockEntity || spec.hasMenu);
      return store.solidAt?.(pos);
    }
    case 'crosshair': {
      // The evaluator is synchronous and side-effect free: it reads the last crosshair-only
      // raycast fact. A missing or view-invalidated fact is Unknown, not an inferred hit.
      const ray = store.crosshair;
      if (!ray || isUnknown(ray)) return undefined;
      const hit = ray.value.block;
      const max = q.maxDist === undefined ? undefined : num(evalExpr(q.maxDist, ctx));
      if (q.maxDist !== undefined && max === undefined) return undefined;
      if (!hit) {
        // A miss only clears the distance the explicit sample actually scanned.
        const scanned = store.crosshairScannedDistance;
        const requested = max ?? DEFAULT_RAYCAST_DISTANCE;
        if (scanned === undefined || requested > scanned) return undefined;
        return null;
      }
      if (max !== undefined && hit.dist > max) return null;
      return { pos: hit.pos, face: hit.face, block: hit.block };
    }
    case 'inv_count': {
      if (!store.isFresh() || !store.inventory) return undefined;
      const item = evalExpr(q.item, ctx);
      return typeof item === 'string' ? (store.inventoryCounts().get(normalizeId(item)) ?? 0) : undefined;
    }
    case 'inv_slot': {
      if (!store.isFresh() || !store.inventory) return undefined;
      const slot = num(evalExpr(q.invSlot, ctx));
      return slot === undefined ? undefined : store.inventory.value.find((s) => s.invSlot === slot) ?? null;
    }
    case 'window_slot': {
      if (!store.isFresh() || !store.window) return undefined;
      const slot = num(evalExpr(q.menuSlot, ctx));
      return slot === undefined ? undefined : store.window.value.slots.find((s) => s.menuSlot === slot)?.stack ?? null;
    }
    case 'window_data': {
      if (!store.isFresh() || !store.window) return undefined;
      const idx = num(evalExpr(q.index, ctx));
      if (idx === undefined || !Number.isInteger(idx) || idx < 0) return undefined;
      const slots = store.window.value.dataSlots;
      return slots && idx < slots.length ? slots[idx] : undefined;
    }
    case 'cursor':
      return store.isFresh() && store.window ? store.window.value.carried : undefined;
    case 'find_slot': {
      if (!store.isFresh()) return undefined;
      const item = q.item === undefined ? undefined : evalExpr(q.item, ctx);
      if (q.item !== undefined && typeof item !== 'string') return undefined;
      const excludeRaw = q.exclude === undefined ? undefined : evalExpr(q.exclude, ctx);
      if (q.exclude !== undefined && excludeRaw === undefined) return undefined;
      const excluded = slotSet(excludeRaw);
      let pools: Array<{ slot: number; stack: { item: string; count: number } | null }>;
      if (q.scope === 'inv') {
        if (!store.inventory) return undefined;
        // The inventory fact carries only non-empty stacks; empty slots are still known
        // over the frozen 0..40 player-inventory index range.
        const occupied = new Map(store.inventory.value.map((s) => [s.invSlot, s]));
        pools = Array.from({ length: 41 }, (_, slot) => ({ slot, stack: occupied.get(slot) ?? null }));
      } else {
        if (!store.window) return undefined;
        pools = store.window.value.slots
          .filter((s) => (q.scope === 'window_player' ? s.invIndex !== undefined : s.invIndex === undefined))
          .map((s) => ({ slot: s.menuSlot, stack: s.stack }));
      }
      for (const p of pools) {
        if (excluded.has(p.slot)) continue;
        const matches = q.empty === true
          ? p.stack === null
          : p.stack !== null && (item === undefined || normalizeId(p.stack.item) === normalizeId(String(item)));
        if (matches) return p.slot;
      }
      return null;
    }
    case 'object_cells': {
      const handle = evalExpr(q.handle, ctx);
      if (typeof handle !== 'string') return undefined;
      return store.objectCells(handle);
    }
    case 'area_cells': {
      const anchor = vec(evalExpr(q.anchor, ctx));
      if (!anchor) return undefined;
      const raw = evalExpr(q.size, ctx);
      if (raw === undefined) return undefined;
      const size = Array.isArray(raw) ? raw.map((v) => Math.floor(Number(v))) : [raw, raw, raw].map((v) => Math.floor(Number(v)));
      if (size.length !== 3 || size.some((n) => !Number.isFinite(n) || n < 0)) return undefined;
      const off = q.offset ? vec(evalExpr(q.offset, ctx)) : [0, 0, 0];
      if (!off) return undefined;
      const out: Array<{ pos: Vec3; spec?: BlockSpec; index: number }> = [];
      for (let y = 0; y < size[1]!; y += 1) for (let z = 0; z < size[2]!; z += 1) for (let x = 0; x < size[0]!; x += 1) {
        const pos: Vec3 = [anchor[0] + off[0] + x, anchor[1] + off[1] + y, anchor[2] + off[2] + z];
        const f = store.blockAt(pos);
        out.push({ pos, index: out.length, ...(isUnknown(f) ? {} : { spec: f.value }) });
      }
      return out;
    }
    case 'exposed_blocks': {
      if (!store.isFresh()) return undefined;
      const self = store.self?.value;
      if (!self || !store.activeShell?.ready) return undefined;
      const radius = q.radius !== undefined ? num(evalExpr(q.radius, ctx)) : 8;
      if (radius === undefined || radius < 0) return undefined;
      let matchVal: unknown;
      if (q.match !== undefined) {
        matchVal = evalExpr(q.match, ctx);
        if (matchVal === undefined) return undefined;
        if (matchVal !== null && !isTagSelector(matchVal) && !isBlockSpec(matchVal)) return undefined;
      }
      const tags = store.tags?.value.blocks;
      if (isTagSelector(matchVal) && matchVal.kind === 'tag' && !tags) return undefined;
      const matches: Array<{ pos: Vec3; spec: BlockSpec; dist: number }> = [];
      for (const cell of store.activeShell.all()) {
        const d = Math.hypot(cell.pos[0] - self.pos[0], cell.pos[1] - self.pos[1], cell.pos[2] - self.pos[2]);
        if (d > radius) continue;
        if (matchVal !== undefined && matchVal !== null) {
          if (isTagSelector(matchVal)) {
            const matched = matchBlockSelector(cell.spec.id, matchVal, tags);
            if (matched === undefined) return undefined;
            if (!matched) continue;
          } else if (!matchBlockSpec(cell.spec, matchVal as BlockSpec)) {
            continue;
          }
        }
        matches.push({ pos: cell.pos, spec: cell.spec, dist: d });
      }
      matches.sort((a, b) => a.dist - b.dist);
      return matches.map((m, index) => ({ pos: m.pos, spec: m.spec, index }));
    }
    case 'entities': {
      if (!store.isFresh()) return undefined;
      const self = store.self?.value;
      if (!self) return undefined;
      let out = store.entityList();
      if (q.filter?.hostile !== undefined) {
        const want = evalExpr(q.filter.hostile, ctx);
        if (want !== null) {
          if (typeof want !== 'boolean') return undefined;
          out = out.filter((e) => e.hostile === want);
        }
      }
      if (q.filter?.projectile !== undefined) {
        const want = evalExpr(q.filter.projectile, ctx);
        if (want !== null) {
          if (typeof want !== 'boolean') return undefined;
          out = out.filter((e) => e.projectile === want);
        }
      }
      if (q.filter?.type !== undefined) {
        const want = evalExpr(q.filter.type, ctx);
        if (want !== null) {
          if (typeof want !== 'string') return undefined;
          out = out.filter((e) => e.type === normalizeId(want));
        }
      }
      if (q.filter?.radius !== undefined) {
        const raw = evalExpr(q.filter.radius, ctx);
        if (raw !== null) {
          const r = num(raw);
          if (r === undefined) return undefined;
          out = out.filter((e) => entityDistance(self.pos, e.pos) <= r);
        }
      }
      if (q.filter?.inFovDeg !== undefined) {
        const raw = evalExpr(q.filter.inFovDeg, ctx);
        if (raw !== null) {
          const fov = num(raw);
          if (fov === undefined) return undefined;
          out = out.filter((e) => entityAngle(self, e.pos) <= fov);
        }
      }
      const sortBy = q.sortBy ?? 'dist';
      if (sortBy === 'angle') {
        out = [...out].sort((a, b) => entityAngle(self, a.pos) - entityAngle(self, b.pos)
          || entityDistance(self.pos, a.pos) - entityDistance(self.pos, b.pos));
      } else {
        out = [...out].sort((a, b) => entityDistance(self.pos, a.pos) - entityDistance(self.pos, b.pos));
      }
      return out;
    }
    case 'ground_dist': {
      if (!store.isFresh()) return undefined;
      const self = store.self?.value;
      if (!self) return undefined;
      const maxDist = q.maxDist !== undefined ? num(evalExpr(q.maxDist, ctx)) : 64;
      if (maxDist === undefined || maxDist < 0) return undefined;
      const [fx, fy, fz] = self.feetCell;
      const limit = Math.ceil(maxDist);
      for (let dy = 0; dy <= limit; dy += 1) {
        const y = fy - dy;
        const solid = store.solidAt([fx, y, fz]);
        if (solid === undefined) return undefined;
        if (solid === true) {
          return Math.max(0, self.pos[1] - (y + 1));
        }
      }
      return maxDist;
    }
    case 'predict_aim': {
      if (!store.isFresh()) return undefined;
      const self = store.self?.value;
      if (!self) return undefined;
      const id = num(evalExpr(q.entityId, ctx));
      if (id === undefined) return undefined;
      const e = store.entities.get(id);
      if (!e) return undefined;
      const speed = q.projectileSpeed !== undefined ? num(evalExpr(q.projectileSpeed, ctx)) : 3.0;
      const gravity = q.gravity !== undefined ? num(evalExpr(q.gravity, ctx)) : 0.05;
      if (speed === undefined || gravity === undefined) return undefined;
      const eye: Vec3 = [self.pos[0], self.pos[1] + self.eyeHeight, self.pos[2]];
      const center: Vec3 = [e.pos[0], e.pos[1] + 0.9, e.pos[2]];
      return predictInterceptPoint(eye, center, e.vel, speed, gravity);
    }
    case 'nearest_hostile_dist': {
      if (!store.isFresh()) return undefined;
      const self = store.self?.value;
      if (!self) return undefined;
      let best: number | undefined;
      for (const e of store.entityList()) {
        if (!e.hostile) continue;
        const d = Math.hypot(e.pos[0] - self.pos[0], e.pos[1] - self.pos[1], e.pos[2] - self.pos[2]);
        if (best === undefined || d < best) best = d;
      }
      return best === undefined ? 1_000_000 : best;
    }
    case 'hazard_adjacent': {
      if (!store.isFresh()) return undefined;
      const self = store.self?.value;
      if (!self) return undefined;
      const [x, y, z] = self.feetCell;
      const unknownPositions: Vec3[] = [];
      let centerOpen: boolean | undefined;
      let anyUnknownHazard = false;
      for (const [dx, dy, dz] of [[0, 0, 0], [1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]] as const) {
        const pos: Vec3 = [x + dx, y + dy, z + dz];
        const f = store.blockAt(pos);
        if (isUnknown(f)) {
          unknownPositions.push(pos);
          continue;
        }
        // Known evidence wins even when the centre cell is still unknown.
        const matched = store.hazards.matchesKindTri(f.value, q.kindFilter ?? 'any');
        if (matched === true) return true;
        if (matched === undefined) anyUnknownHazard = true;
        if (dx === 0 && dy === 0 && dz === 0) {
          centerOpen = isAirSpec(f.value) || f.value.fluid !== undefined;
        }
      }
      if (anyUnknownHazard) return undefined;
      if (unknownPositions.length === 0) return false;
      if (centerOpen !== true) return undefined;
      // The observer only emits air touching an exposed solid. When the self cell is known
      // open, a non-air neighbour would itself be exposed and present in a complete scan.
      // Only cells inside the actual shell coverage can be excluded this way; elsewhere the
      // local evidence is still Unknown, never fabricated as air.
      const shell = store.activeShell;
      if (!shell?.ready) return undefined;
      for (const pos of unknownPositions) {
        if (!shell.covers({ min: pos, max: pos })) return undefined;
      }
      return false;
    }
    case 'entity_alive': {
      if (!store.isFresh()) return undefined;
      const id = num(evalExpr(q.entityId, ctx));
      if (id === undefined) return undefined;
      const e = store.entities.get(id);
      return e !== undefined && (e.hp === undefined || e.hp > 0);
    }
  }
}

function slotSet(raw: unknown): Set<number> {
  const out = new Set<number>();
  const add = (value: unknown): void => {
    if (typeof value === 'number' && Number.isInteger(value)) out.add(value);
    else if (typeof value === 'string' && value.trim() !== '' && Number.isInteger(Number(value))) out.add(Number(value));
    else if (value && typeof value === 'object') {
      const record = value as Record<string, unknown>;
      add(record.slot ?? record.invSlot ?? record.menuSlot);
    }
  };
  if (Array.isArray(raw)) for (const item of raw) add(item);
  else add(raw);
  return out;
}

function entityDistance(from: Vec3, to: Vec3): number {
  return Math.hypot(to[0] - from[0], to[1] - from[1], to[2] - from[2]);
}

/** Minecraft yaw 0 looks +Z; positive pitch looks down. */
function entityAngle(self: { pos: Vec3; yaw: number; pitch: number }, target: Vec3): number {
  const dx = target[0] - self.pos[0];
  const dy = target[1] - self.pos[1];
  const dz = target[2] - self.pos[2];
  const len = Math.hypot(dx, dy, dz);
  if (len === 0) return 0;
  const yaw = self.yaw * Math.PI / 180;
  const pitch = self.pitch * Math.PI / 180;
  const view: Vec3 = [-Math.sin(yaw) * Math.cos(pitch), -Math.sin(pitch), Math.cos(yaw) * Math.cos(pitch)];
  const dot = (dx * view[0] + dy * view[1] + dz * view[2]) / len;
  return Math.acos(Math.max(-1, Math.min(1, dot))) * 180 / Math.PI;
}

function selfField(store: WorldStore, field: SelfField): unknown {
  const self = store.self?.value;
  if (!self) return undefined;
  switch (field) {
    case 'pos': return self.pos;
    case 'feet_cell': return self.feetCell;
    case 'vel': return self.vel;
    case 'hp': return self.hp;
    case 'food': return self.food;
    case 'air_ticks': return self.airTicks;
    case 'air_pct': return self.airPct;
    case 'on_ground': return self.onGround;
    case 'fall_distance': return self.fallDistance ?? 0;
    case 'attack_cooldown': return self.attackCooldown;
    case 'window_id': return self.windowId;
    case 'held_item': return self.mainHand?.item ?? null;
    case 'held_durability_left': {
      const m = self.mainHand?.meta;
      return m?.maxDamage !== undefined ? m.maxDamage - (m.damage ?? 0) : undefined;
    }
    case 'tick': return store.serverTick;
    case 'yaw': return self.yaw;
    case 'pitch': return self.pitch;
    case 'facing': return self.facing;
    case 'in_lava': return self.inLava;
    case 'in_water': return self.inWater;
    case 'block_light': return self.blockLight;
    case 'sky_light': return self.skyLight;
    case 'light': return self.light;
    case 'dimension': return self.dimension;
    case 'weather': return self.weather;
    case 'time_of_day': return dayPhase(self.dayTime);
    case 'day_time': return self.dayTime;
    case 'effects': return self.effects;
    case 'sneaking': return self.sneaking;
    case 'game_mode': return self.gameMode;
  }
}

function withVar(ctx: ExprContext, name: string, value: unknown): ExprContext {
  const vars = new Map(ctx.vars ?? []);
  vars.set(name, value);
  return { store: ctx.store, vars };
}

function num(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
}

function vec(v: unknown): Vec3 | undefined {
  if (!Array.isArray(v) || v.length < 3) return undefined;
  const [x, y, z] = v;
  if (typeof x !== 'number' || typeof y !== 'number' || typeof z !== 'number') return undefined;
  return [x, y, z];
}

function isBlockSpec(v: unknown): v is BlockSpec {
  return typeof v === 'object' && v !== null && typeof (v as { id?: unknown }).id === 'string';
}

function compare(a: unknown, b: unknown): number {
  if (typeof a === 'number' && typeof b === 'number') return a - b;
  return String(a).localeCompare(String(b));
}

function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== typeof b) return false;
  return JSON.stringify(a) === JSON.stringify(b);
}

export function entityListOf(value: unknown): EntityFact[] {
  return Array.isArray(value) ? value.filter((v): v is EntityFact => typeof v === 'object' && v !== null && 'id' in v) : [];
}
