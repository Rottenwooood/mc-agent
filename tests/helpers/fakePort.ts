// Test doubles for the world layer: a controllable WorldPort and an async frame source.

import type {
  EventCursor,
  EventPage,
  MaybeFact,
  RaycastResult,
  RecipesResponse,
  SnapshotRequest,
  StreamFrame,
  TagTable,
  ToolCapabilityFact,
  ToolCapabilityRequest,
  WorldPort,
  PlacementEvaluation,
  PlacementRequest,
  WorldSnapshot,
} from '@mc-agent/schema';
import { unknown } from '@mc-agent/schema';

export class FrameSource {
  private readonly queue: StreamFrame[] = [];
  private readonly waiters: Array<(frame: StreamFrame | null) => void> = [];
  private ended = false;

  push(frame: StreamFrame): void {
    const waiter = this.waiters.shift();
    if (waiter) waiter(frame);
    else this.queue.push(frame);
  }

  end(): void {
    this.ended = true;
    for (const waiter of this.waiters.splice(0)) waiter(null);
  }

  async *iterate(signal?: AbortSignal): AsyncIterable<StreamFrame> {
    for (;;) {
      if (signal?.aborted) return;
      if (this.queue.length > 0) {
        yield this.queue.shift()!;
        continue;
      }
      if (this.ended) return;
      const frame = await new Promise<StreamFrame | null>((resolve) => this.waiters.push(resolve));
      if (frame === null) return;
      yield frame;
    }
  }
}

export type SnapshotHandler = (req: SnapshotRequest) => MaybeFact<WorldSnapshot> | Promise<MaybeFact<WorldSnapshot>>;

/** A floor click for tests that exercise action composition rather than vanilla geometry. */
export function defaultPlacement(req: PlacementRequest): MaybeFact<PlacementEvaluation> {
  const [x, y, z] = req.pos;
  return fact({
    dimension: req.dimension, item: req.expected.id,
    plans: [{ refPos: [x, y - 1, z], face: 'up', hitUv: [0.5, 0.5], lookDir: 'north', sneak: req.sneak }],
  });
}

export class FakeWorldPort implements WorldPort {
  placeEvalHandler: (req: PlacementRequest) => MaybeFact<PlacementEvaluation> | Promise<MaybeFact<PlacementEvaluation>> = defaultPlacement;
  snapshotHandler: SnapshotHandler = () => unknown('no snapshot configured');
  tagResult: MaybeFact<TagTable> = {
    value: { blocks: {}, entities: {}, items: {} },
    source: 'authoritative',
    observedTick: 0,
    coverage: { loaded: true, truncated: false },
  };
  raycastResult: MaybeFact<RaycastResult> = unknown('no raycast');
  recipesResult: MaybeFact<RecipesResponse> = unknown('no recipes');
  toolEvalHandler: (req: ToolCapabilityRequest) => MaybeFact<ToolCapabilityFact> | Promise<MaybeFact<ToolCapabilityFact>> = () =>
    unknown('no tool_eval configured');

  readonly snapshotRequests: SnapshotRequest[] = [];
  readonly streamCalls: Array<EventCursor | undefined> = [];
  readonly raycastRequests: Array<{ targetPos?: readonly number[]; face?: string; maxDistance?: number }> = [];
  readonly toolEvalRequests: ToolCapabilityRequest[] = [];
  tagCalls = 0;
  readonly frames = new FrameSource();
  healthResult?: import('@mc-agent/schema').HealthResponse;

  async health() {
    return this.healthResult ?? { ok: true, serverTick: 0, mc: '1.20.1', modVersion: 'test', epoch: 1, seq: 0 };
  }

  async tags(): Promise<MaybeFact<TagTable>> {
    this.tagCalls += 1;
    return this.tagResult;
  }

  async snapshot(req: SnapshotRequest): Promise<MaybeFact<WorldSnapshot>> {
    this.snapshotRequests.push(req);
    return this.snapshotHandler(req);
  }

  async events(): Promise<EventPage> {
    return { cursor: { epoch: 1, seq: 0 }, hasMore: false, events: [] };
  }

  stream(cursor?: EventCursor, signal?: AbortSignal): AsyncIterable<StreamFrame> {
    this.streamCalls.push(cursor);
    return this.frames.iterate(signal);
  }

  async raycast(opts?: { targetPos?: readonly number[]; face?: string; maxDistance?: number }): Promise<MaybeFact<RaycastResult>> {
    this.raycastRequests.push(opts ?? {});
    return this.raycastResult;
  }

  async recipes(): Promise<MaybeFact<RecipesResponse>> {
    return this.recipesResult;
  }

  async toolEval(req: ToolCapabilityRequest): Promise<MaybeFact<ToolCapabilityFact>> {
    this.toolEvalRequests.push(req);
    return this.toolEvalHandler(req);
  }

  async placeEval(req: PlacementRequest): Promise<MaybeFact<PlacementEvaluation>> {
    return this.placeEvalHandler(req);
  }
}

export function fact<T>(value: T, observedTick = 0): MaybeFact<T> {
  return { value, source: 'authoritative', observedTick, coverage: { loaded: true, truncated: false } };
}

export function selfState(over: Partial<import('@mc-agent/schema').SelfState> = {}): import('@mc-agent/schema').SelfState {
  return {
    pos: [0.5, 64, 0.5],
    feetCell: [0, 64, 0],
    eyeHeight: 1.62,
    vel: [0, 0, 0],
    yaw: 0,
    pitch: 0,
    facing: 'south',
    dimension: 'minecraft:overworld',
    biome: 'minecraft:plains',
    dayTime: 6000,
    weather: 'clear',
    hp: 20,
    maxHp: 20,
    food: 20,
    airTicks: 300,
    maxAirTicks: 300,
    airPct: 100,
    blockLight: 0,
    skyLight: 15,
    light: 15,
    onGround: true,
    inLava: false,
    inWater: false,
    sneaking: false,
    gameMode: 'survival',
    attackCooldown: 1,
    windowId: 0,
    windowType: 'minecraft:inventory',
    mainHand: null,
    offHand: null,
    effects: [],
    ...over,
  };
}

export function emptySnapshot(over: Partial<WorldSnapshot> = {}): WorldSnapshot {
  return {
    serverTick: 100,
    dimension: 'minecraft:overworld',
    coverage: { loaded: true, truncated: false },
    ...over,
  };
}

/** Simple flat floor of stone at `y`, exposed from above, for shell/scan tests. */
export function floorCells(minX: number, maxX: number, y: number, minZ: number, maxZ: number) {
  const out: Array<{ pos: [number, number, number]; spec: { id: string }; solid?: boolean; exposed: boolean }> = [];
  for (let x = minX; x <= maxX; x++) {
    for (let z = minZ; z <= maxZ; z++) {
      out.push({ pos: [x, y, z], spec: { id: 'minecraft:stone' }, solid: true, exposed: true });
    }
  }
  return out;
}
