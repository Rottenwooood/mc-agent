// L2 navigation actions: act.nav.goto and shared approach helper.

import type { ActionBudget, AmbientHud, BlockSpec, GuardSpec, InvItemStack, ResolvedWalkProfile, TagSelector, Target, Vec3, WalkProfile } from '@mc-agent/schema';
import { isUnknown, normalizeGuardSpec, normalizeId, resolveWalkProfile, resolveWalkSearch } from '@mc-agent/schema';
import { resolveTarget } from '@mc-agent/kernel';
import type { L2Context, RawExecutionResult } from './types.js';
import {
  AIR, DEFAULT_BRIDGE_BLOCKS, checkActive, describeSelector, fail, hazardNeighbor,
  inventory, matchItem, noOp, ok, samePos, succeeded,
} from './shared.js';
import { mineBlock, placeBlock } from './block.js';

export async function approach(
  ctx: L2Context,
  tool: string,
  hud: AmbientHud,
  pos: Vec3,
  range = 3.5,
  trigger = 3.5,
  allowModify = false,
): Promise<RawExecutionResult | undefined> {
  const self = ctx.store.self?.value;
  if (!self) return fail(tool, hud, 'insufficient_evidence', 'self not observed');
  const distance = Math.hypot(self.pos[0] - pos[0] - 0.5, self.pos[1] - pos[1], self.pos[2] - pos[2] - 0.5);
  if (distance <= trigger) return undefined;
  const nav = await goto(ctx, { target: { kind: 'cell', pos }, range, allowMine: allowModify, allowBridge: allowModify });
  if (succeeded(nav)) return undefined;
  return fail(tool, hud, nav.reason ?? 'no_path', nav.reasonDetail ?? 'cannot approach target');
}


export async function goto(
  ctx: L2Context,
  args: {
    target: Target;
    range?: number;
    allowMine?: boolean;
    allowBridge?: boolean;
    bridgeBlocks?: TagSelector;
    profile?: WalkProfile;
    maxSteps?: number;
    maxNodes?: number;
    thinkTimeoutMs?: number;
    budget?: ActionBudget;
    guards?: unknown[];
  },
): Promise<RawExecutionResult> {
  const tool = 'act.nav.goto';
  const hud = ctx.hud();
  const pos = resolveTarget(ctx.store, args.target);
  if (!pos) return fail(tool, hud, 'precondition_failed', 'target did not resolve');
  let resolvedGuards: GuardSpec[] = [];
  if (args.guards && args.guards.length > 0) {
    try {
      resolvedGuards = ctx.resolveGuards
        ? ctx.resolveGuards(args.guards)
        : args.guards.map((g) => normalizeGuardSpec(g));
    } catch (e) {
      return fail(tool, hud, 'precondition_failed', String((e as Error)?.message ?? e));
    }
    if (!ctx.kernel.pushGuardScope) {
      return fail(tool, hud, 'precondition_failed', 'scoped guards are not supported in this kernel');
    }
  }
  let profile: ResolvedWalkProfile;
  let search: { maxNodes: number; thinkTimeoutMs: number };
  try {
    profile = resolveWalkProfile(args.profile, ctx.defaults?.walk);
    search = resolveWalkSearch(args, {
      ...(ctx.defaults?.walkMaxNodes !== undefined ? { maxNodes: ctx.defaults.walkMaxNodes } : {}),
      ...(ctx.defaults?.walkThinkTimeoutMs !== undefined ? { thinkTimeoutMs: ctx.defaults.walkThinkTimeoutMs } : {}),
    });
  } catch (e) {
    return fail(tool, hud, 'precondition_failed', String((e as Error)?.message ?? e));
  }
  const range = Math.max(0, args.range ?? 1.5);
  const initialSelfPos = ctx.store.self?.value?.pos;
  const scopeId = `nav:${Date.now()}:${Math.random().toString(36).slice(2)}`;
  const guardScope = resolvedGuards.length > 0
    ? ctx.kernel.pushGuardScope!(scopeId, resolvedGuards)
    : undefined;
  const checkHalted = (navMode: 'pure_walk' | 'terrain_nav', currentHud: AmbientHud): RawExecutionResult | undefined => {
    const trip = guardScope?.trip();
    if (!trip || trip.mode !== 'halt' || ctx.signal.aborted) return undefined;
    const curPos = ctx.store.self?.value?.pos;
    const moved = initialSelfPos !== undefined && curPos !== undefined
      && Math.hypot(curPos[0] - initialSelfPos[0], curPos[1] - initialSelfPos[1], curPos[2] - initialSelfPos[2]) > 0.1;
    const data = {
      resolvedPos: pos,
      mode: navMode,
      profile,
      haltedBy: { guardId: trip.guardId, detail: trip.detail },
    };
    return moved ? ok(tool, currentHud, data) : noOp(tool, currentHud, data);
  };
  try {
    const earlyHalt = checkHalted('pure_walk', hud);
    if (earlyHalt) return earlyHalt;
    const walked = await ctx.kernel.walk({ kind: 'cell', pos }, range, {
      profile,
      maxNodes: search.maxNodes,
      thinkTimeoutMs: search.thinkTimeoutMs,
      ...(args.budget ? { budget: args.budget } : {}),
    });
    if (succeeded(walked)) {
      return { ...walked, tool, data: { resolvedPos: pos, mode: 'pure_walk', profile } };
    }
    const walkHalt = checkHalted('pure_walk', walked.hud ?? hud);
    if (walkHalt) return walkHalt;
    if (walked.reason !== 'no_path') {
      return {
        ...walked,
        tool,
        hud: walked.hud ?? hud,
      };
    }
    if (!args.allowMine && !args.allowBridge) {
      return {
        ...fail(tool, walked.hud, walked.reason ?? 'no_path', walked.reasonDetail ?? 'pure walk has no path'),
        ...(walked.evidence ? { evidence: walked.evidence } : {}),
      };
    }
  // Bounded 3D terrain planner (spec §7.2): A* over observed cells, shared profile/risk rules.
  const self = ctx.store.self?.value;
  if (!self) return fail(tool, hud, 'insufficient_evidence', 'self not observed');
  const startPos: Vec3 = [self.feetCell[0], self.feetCell[1], self.feetCell[2]];
  const searchLimit = Math.min(4000, search.maxNodes);
  const deadline = Date.now() + search.thinkTimeoutMs;
  const maxSteps = Math.max(1, Math.floor(args.maxSteps ?? 64));
  const allowMine = args.allowMine === true;
  const allowBridge = args.allowBridge === true;
  const bridgeSelector = args.bridgeBlocks ?? ctx.defaults?.bridgeBlocks ?? DEFAULT_BRIDGE_BLOCKS;
  const inv = inventory(ctx);
  const availableBridgeCount = inv.filter((s) => s.count > 0 && matchItem(s, bridgeSelector, ctx)).reduce((n, s) => n + s.count, 0);
  const pickBridgeBlock = (): InvItemStack | undefined =>
    inventory(ctx).find((s) => s.count > 0 && matchItem(s, bridgeSelector, ctx));
  const withinRange = (p: Vec3): boolean => Math.hypot(p[0] - pos[0], p[1] - pos[1], p[2] - pos[2]) <= range;
  const key = (p: Vec3) => `${p[0]},${p[1]},${p[2]}`;

  type CellStatus = 'open' | 'water' | 'solid' | 'hazard' | 'fluid_blocked' | 'unknown';
  const cellStatus = (p: Vec3): { status: CellStatus; spec?: BlockSpec } => {
    const f = ctx.store.blockAt(p);
    if (isUnknown(f)) return { status: 'unknown' };
    if (ctx.store.hazards.isHazard(f.value)) return { status: 'hazard', spec: f.value };
    if (ctx.store.hazards.isFluid(f.value)) {
      if (!profile.allowWater || !ctx.store.hazards.isWater(f.value)) {
        return { status: 'fluid_blocked', spec: f.value };
      }
      const solid = ctx.store.solidAt(p);
      if (solid === undefined) return { status: 'unknown', spec: f.value };
      return { status: solid ? 'solid' : 'water', spec: f.value };
    }
    const solid = ctx.store.solidAt(p);
    if (solid === undefined) return { status: 'unknown', spec: f.value };
    return { status: solid ? 'solid' : 'open', spec: f.value };
  };

  let sawUnknownFrontier = false;
  let sawNoBridge = false;
  let firstBlocker: { pos: Vec3; id: string; fluidFlowDir?: string } | undefined;
  const noteBlocker = (p: Vec3, spec?: BlockSpec): void => {
    if (firstBlocker || !spec) return;
    const flow = spec.fluid ? ctx.store.hazards.fluidFlowDir(ctx.store.activeShell ?? { get: () => undefined }, p) : undefined;
    firstBlocker = { pos: p, id: normalizeId(spec.id), ...(flow ? { fluidFlowDir: flow } : {}) };
  };

  const evaluateMove = (
    from: Vec3,
    q: Vec3,
    dy: number,
    usedBridges: number,
  ): { ok: true; bridgeCost: number; stepCost: number } | { ok: false } => {
    const feet = cellStatus(q);
    const head = cellStatus([q[0], q[1] + 1, q[2]]);
    const floorPos: Vec3 = [q[0], q[1] - 1, q[2]];
    const floor = cellStatus(floorPos);
    if (feet.status === 'unknown' || head.status === 'unknown' || floor.status === 'unknown') {
      sawUnknownFrontier = true;
      return { ok: false };
    }
    if (feet.status === 'hazard' || head.status === 'hazard' || floor.status === 'hazard') {
      noteBlocker(feet.status === 'hazard' ? q : head.status === 'hazard' ? [q[0], q[1] + 1, q[2]] : floorPos,
        feet.spec ?? head.spec ?? floor.spec);
      return { ok: false };
    }
    if (feet.status === 'fluid_blocked' || head.status === 'fluid_blocked' || floor.status === 'fluid_blocked') {
      noteBlocker(feet.status === 'fluid_blocked' ? q : head.status === 'fluid_blocked' ? [q[0], q[1] + 1, q[2]] : floorPos,
        feet.spec ?? head.spec ?? floor.spec);
      return { ok: false };
    }
    const needsMine = feet.status === 'solid' || head.status === 'solid';
    if (needsMine && !allowMine) {
      noteBlocker(feet.status === 'solid' ? q : [q[0], q[1] + 1, q[2]], feet.spec ?? head.spec);
      return { ok: false };
    }
    // Water node requires solid support (no swimming over unsupported water).
    const needsBridge = floor.status === 'open' || floor.status === 'water';
    if (needsBridge) {
      if (!allowBridge || floor.status === 'water') {
        noteBlocker(floorPos, floor.spec);
        return { ok: false };
      }
      if (usedBridges + 1 > availableBridgeCount) {
        sawNoBridge = true;
        noteBlocker(floorPos, floor.spec);
        return { ok: false };
      }
    }
    // Terrain modification steps remain bounded to dy in [-1, 1]; pure walk obeys maxDrop.
    if ((needsMine || needsBridge) && dy < -1) return { ok: false };
    if (dy === 1) {
      const stepHead = cellStatus([from[0], from[1] + 2, from[2]]);
      if (stepHead.status === 'unknown') {
        sawUnknownFrontier = true;
        return { ok: false };
      }
      if (stepHead.status !== 'open' && stepHead.status !== 'water') {
        noteBlocker([from[0], from[1] + 2, from[2]], stepHead.spec);
        return { ok: false };
      }
    }
    if (dy < 0) {
      for (let dropY = from[1] + 1; dropY >= q[1] + 2; dropY -= 1) {
        const col = cellStatus([q[0], dropY, q[2]]);
        if (col.status === 'unknown') {
          sawUnknownFrontier = true;
          return { ok: false };
        }
        if (col.status === 'solid' || col.status === 'hazard' || col.status === 'fluid_blocked') {
          noteBlocker([q[0], dropY, q[2]], col.spec);
          return { ok: false };
        }
      }
    }
    const waterPenalty = feet.status === 'water' || head.status === 'water' ? 1.5 : 0;
    const stepCost = 1 + (dy !== 0 ? Math.abs(dy) : 0) + (needsMine ? 1 : 0) + (needsBridge ? 1 : 0) + waterPenalty;
    return { ok: true, bridgeCost: needsBridge ? 1 : 0, stepCost };
  };

  const h = (p: Vec3) => Math.abs(p[0] - pos[0]) + Math.abs(p[1] - pos[1]) + Math.abs(p[2] - pos[2]);
  const open = new Map<string, { p: Vec3; g: number; f: number; bridges: number; parent?: string }>();
  const nodes = new Map<string, { p: Vec3; g: number; f: number; bridges: number; parent?: string }>();
  const closed = new Set<string>();
  const startNode = { p: startPos, g: 0, f: h(startPos), bridges: 0 };
  open.set(key(startPos), startNode);
  nodes.set(key(startPos), startNode);
  let found: string | undefined;
  let visited = 0;
  let timedOut = false;
  while (open.size > 0 && visited < searchLimit) {
    if (Date.now() >= deadline) {
      timedOut = true;
      break;
    }
    let bestKey: string | undefined;
    let best: { p: Vec3; g: number; f: number; bridges: number; parent?: string } | undefined;
    for (const [k, n] of open) if (!best || n.f < best.f) { best = n; bestKey = k; }
    if (!best || bestKey === undefined) break;
    open.delete(bestKey);
    if (closed.has(bestKey)) continue;
    closed.add(bestKey);
    visited += 1;
    if (withinRange(best.p)) { found = bestKey; break; }
    const dirs: Vec3[] = [[1,0,0],[-1,0,0],[0,0,1],[0,0,-1]];
    for (const d of dirs) {
      for (let dy = 1; dy >= -profile.maxDrop; dy -= 1) {
        const q: Vec3 = [best.p[0] + d[0], best.p[1] + dy, best.p[2] + d[2]];
        const k = key(q);
        if (closed.has(k)) continue;
        const evalRes = evaluateMove(best.p, q, dy, best.bridges);
        if (!evalRes.ok) continue;
        const g = best.g + evalRes.stepCost;
        const prev = open.get(k);
        if (!prev || g < prev.g) {
          const node = { p: q, g, f: g + h(q), bridges: best.bridges + evalRes.bridgeCost, parent: bestKey };
          open.set(k, node);
          nodes.set(k, node);
        }
      }
    }
  }
  if (!found) {
    if (timedOut) {
      return fail(tool, walked.hud, 'budget_exceeded', `terrain planner thinkTimeoutMs (${search.thinkTimeoutMs}ms) exceeded`);
    }
    if (sawUnknownFrontier && !firstBlocker) {
      return fail(tool, walked.hud, 'insufficient_evidence', 'terrain coverage unknown');
    }
    return {
      ...fail(tool, walked.hud, 'no_path', sawNoBridge ? 'insufficient bridgeBlocks in inventory' : 'terrain planner exhausted without a path'),
      ...(firstBlocker ? { evidence: [{ claim: 'terrain_blocker', source: 'authoritative' as const, value: firstBlocker }] } : {}),
    };
  }
  const path: Vec3[] = [];
  for (let k: string | undefined = found; k; ) {
    const n = nodes.get(k);
    if (!n) break;
    path.push(n.p);
    k = n.parent;
  }
  path.reverse();
  if (path.length - 1 > maxSteps) {
    return fail(tool, hud, 'no_path', `terrain path has ${path.length - 1} segments, exceeds maxSteps ${maxSteps}`);
  }
  let cur = startPos;
  for (const next of path.slice(1)) {
    checkActive(ctx);
    const preStepHalt = checkHalted('terrain_nav', ctx.hud());
    if (preStepHalt) return preStepHalt;
    let feet = cellStatus(next);
    let head = cellStatus([next[0], next[1] + 1, next[2]]);
    let floor = cellStatus([next[0], next[1] - 1, next[2]]);
    if (feet.status === 'unknown' || head.status === 'unknown' || floor.status === 'unknown') {
      return fail(tool, hud, 'insufficient_evidence', 'terrain unknown during execution');
    }
    if (feet.status === 'hazard' || head.status === 'hazard' || floor.status === 'hazard'
      || feet.status === 'fluid_blocked' || head.status === 'fluid_blocked' || floor.status === 'fluid_blocked') {
      return fail(tool, hud, 'blocked_by_obstacle', 'terrain cell is hazardous or disallowed fluid');
    }
    const headPos: Vec3 = [next[0], next[1] + 1, next[2]];
    // From standing eye height, the head block can occlude the feet block.
    for (const obstruction of [headPos, next]) {
      if (cellStatus(obstruction).status !== 'solid') continue;
      if (!allowMine) return fail(tool, hud, 'blocked_by_obstacle', 'terrain requires mining but allowMine is false');
      const mined = await mineBlock(ctx, { target: { kind: 'cell', pos: obstruction }, autoApproach: false, breakThrough: false });
      if (!succeeded(mined)) return checkHalted('terrain_nav', mined.hud ?? hud) ?? mined;
    }
    if (floor.status === 'open') {
      if (!allowBridge) return fail(tool, hud, 'blocked_by_obstacle', 'terrain requires bridging but allowBridge is false');
      const bridgeStack = pickBridgeBlock();
      if (!bridgeStack) return fail(tool, hud, 'no_path', 'no matching bridgeBlocks in inventory');
      const placed = await placeBlock(ctx, { target: { kind: 'cell', pos: [next[0], next[1] - 1, next[2]] }, block: { id: bridgeStack.item }, autoApproach: false });
      if (!succeeded(placed)) return checkHalted('terrain_nav', placed.hud ?? hud) ?? placed;
      floor = cellStatus([next[0], next[1] - 1, next[2]]);
    }
    // Re-observe support/head/feet immediately before dispatching walk using the same policy.
    feet = cellStatus(next);
    head = cellStatus([next[0], next[1] + 1, next[2]]);
    floor = cellStatus([next[0], next[1] - 1, next[2]]);
    if (feet.status === 'unknown' || head.status === 'unknown' || floor.status === 'unknown') {
      return fail(tool, hud, 'insufficient_evidence', 'terrain changed to unknown before walk');
    }
    if (feet.status === 'hazard' || head.status === 'hazard' || floor.status === 'hazard'
      || feet.status === 'fluid_blocked' || head.status === 'fluid_blocked' || floor.status === 'fluid_blocked') {
      return fail(tool, hud, 'blocked_by_obstacle', 'terrain became hazardous before walk');
    }
    if (feet.status === 'solid' || head.status === 'solid') {
      return fail(tool, hud, 'blocked_by_obstacle', 'terrain obstruction remained before walk');
    }
    if (floor.status !== 'solid') {
      return fail(tool, hud, 'blocked_by_obstacle', 'terrain solid support missing before walk');
    }
    const step = await ctx.kernel.walk({ kind: 'cell', pos: next }, 0.45, {
      profile,
      maxNodes: search.maxNodes,
      thinkTimeoutMs: search.thinkTimeoutMs,
      ...(args.budget ? { budget: args.budget } : {}),
    });
    if (!succeeded(step)) {
      return checkHalted('terrain_nav', step.hud ?? hud) ?? {
        ...fail(tool, step.hud, step.reason ?? 'no_path', step.reasonDetail ?? 'terrain step failed'),
        ...(step.evidence ? { evidence: step.evidence } : {}),
      };
    }
    cur = next;
  }
  const postLoopHalt = checkHalted('terrain_nav', ctx.hud());
  if (postLoopHalt) return postLoopHalt;
  if (!withinRange(cur)) return fail(tool, hud, 'no_path', 'terrain path did not reach the requested range');
  return ok(tool, hud, { resolvedPos: pos, mode: 'terrain_nav', nodes: visited, profile });
  } finally {
    guardScope?.pop();
  }
}
