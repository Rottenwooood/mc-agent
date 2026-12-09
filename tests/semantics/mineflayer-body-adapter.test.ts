import { describe, expect, it } from 'vitest';
import { EventEmitter, getEventListeners } from 'node:events';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { MineflayerBodyAdapter, mineflayerLookAngles } from '@mc-agent/adapters-mineflayer';
import type { Face } from '@mc-agent/schema';

class V {
  constructor(public x: number, public y: number, public z: number) {}
  offset(x: number, y: number, z: number): V { return new V(this.x + x, this.y + y, this.z + z); }
  minus(o: V): V { return new V(this.x - o.x, this.y - o.y, this.z - o.z); }
  norm(): number { return Math.hypot(this.x, this.y, this.z); }
  normalize(): V { const n = this.norm() || 1; this.x /= n; this.y /= n; this.z /= n; return this; }
  equals(o: V): boolean { return this.x === o.x && this.y === o.y && this.z === o.z; }
}
const v = (x: number, y: number, z: number): V => new V(x, y, z);
const adapterRequire = createRequire(fileURLToPath(new URL('../../packages/adapters/mineflayer/package.json', import.meta.url)));
const lockedRequire = createRequire(adapterRequire.resolve('mineflayer/package.json'));
const WorldSync = lockedRequire('prismarine-world/src/worldsync.js') as new (world: unknown) => any;
const Vec3 = lockedRequire('vec3') as new (x: number, y: number, z: number) => any;

const FACES: Face[] = ['up', 'down', 'north', 'south', 'east', 'west'];
const FACE_VEC: Record<Face, [number, number, number]> = {
  up: [0, 1, 0], down: [0, -1, 0], north: [0, 0, -1], south: [0, 0, 1], east: [1, 0, 0], west: [-1, 0, 0],
};
const FACE_NUM: Record<Face, number> = { down: 0, up: 1, north: 2, south: 3, west: 4, east: 5 };

function attach(body: MineflayerBodyAdapter, bot: any): void {
  (body as unknown as { bot: any }).bot = bot;
}

function fakeBot() {
  const target = v(1, 64, 2);
  const block = { name: 'minecraft:stone', position: target, shapes: [] };
  const state = {
    activations: [] as Array<{ direction: number[]; cursor: number[] }>,
    packets: [] as Array<Record<string, unknown>>,
    digs: [] as Array<{ face: number[]; packetFace: number }>,
    looks: [] as number[][],
    forcedLooks: [] as boolean[],
    angleLooks: [] as Array<{ yaw: number; pitch: number }>,
    rayFace: FACE_NUM.east,
    rayPosition: target,
  };
  const bot: any = {
    entity: { position: v(0.5, 64, 0.5), eyeHeight: 1.62 },
    blockAt: () => block,
    lookAt: async (p: any, force: boolean) => {
      state.looks.push([p.x, p.y, p.z]);
      state.forcedLooks.push(force);
    },
    look: async (yaw: number, pitch: number) => { state.angleLooks.push({ yaw, pitch }); },
    activateBlock: async (_block: any, direction: any, cursor: any) => {
      state.activations.push({ direction: [direction.x, direction.y, direction.z], cursor: [cursor.x, cursor.y, cursor.z] });
    },
    digTime: () => 100,
    dig: async (_block: any, _force: boolean, face: any) => {
      // Mirrors mineflayer@4.39.0 digging.js: digFace vector selects targetDigFace.
      let packetFace = 1;
      if (face.x) packetFace = face.x > 0 ? 5 : 4;
      else if (face.y) packetFace = face.y > 0 ? 1 : 0;
      else if (face.z) packetFace = face.z > 0 ? 3 : 2;
      state.digs.push({ face: [face.x, face.y, face.z], packetFace });
    },
    supportFeature: (name: string) => name === 'blockPlaceHasInsideBlock',
    swingArm: () => {},
    setControlState: () => {},
    clearControlStates: () => {},
    stopDigging: () => {},
    activateItem: () => {},
    deactivateItem: () => {},
    _client: { write: (_name: string, packet: Record<string, unknown>) => { state.packets.push(packet); } },
    world: {
      raycast: () => ({ position: state.rayPosition, face: state.rayFace, name: 'minecraft:stone', intersect: state.rayPosition }),
    },
  };
  return { bot, state, target };
}

describe('MineflayerBodyAdapter', () => {
  it('sends the 1.20 window button packet with the current window and option', async () => {
    const body = new MineflayerBodyAdapter();
    const { bot } = fakeBot();
    const packets: unknown[][] = [];
    bot.currentWindow = { id: 4 };
    bot._client.write = (...args: unknown[]) => { packets.push(args); };
    attach(body, bot);
    expect((await body.window.button(2, { expectedWindowId: 4 })).accepted).toBe(true);
    expect(packets).toEqual([['enchant_item', { windowId: 4, enchantment: 2 }]]);
    expect((await body.window.button(1, { expectedWindowId: 3 })).accepted).toBe(false);
    expect(packets).toHaveLength(1);
  });

  it('maps one asymmetric hitUv to the ClientMod block-local cursor on every face and hand', async () => {
    const body = new MineflayerBodyAdapter();
    const { bot, state } = fakeBot();
    attach(body, bot);
    const expected: Record<Face, [number, number, number]> = {
      up: [0.2, 1, 0.8],
      down: [0.2, 0, 0.8],
      north: [0.2, 0.8, 0],
      south: [0.2, 0.8, 1],
      east: [1, 0.8, 0.2],
      west: [0, 0.8, 0.2],
    };
    for (const face of FACES) {
      const main = await body.hand.useBlock([1, 64, 2], face, { hitUv: [0.2, 0.8], hand: 'main' });
      expect(main.accepted).toBe(true);
      expect(state.packets.at(-1)).toMatchObject({ hand: 0, direction: FACE_NUM[face] });
      expect(state.looks.at(-1)).toEqual(expected[face].map((v, i) => v + [1, 64, 2][i]!));
      const off = await body.hand.useBlock([1, 64, 2], face, { hitUv: [0.2, 0.8], hand: 'off' });
      expect(off.accepted).toBe(true);
      const packet = state.packets.at(-1)!;
      expect(packet).toMatchObject({ hand: 1, direction: FACE_NUM[face] });
      expect([packet.cursorX, packet.cursorY, packet.cursorZ]).toEqual(expected[face]);
      expect(packet.insideBlock).toBe(false);
      expect(packet.sequence).toBe(0);
    }
    expect(state.activations).toHaveLength(0);
    expect(state.forcedLooks).toEqual(Array(12).fill(false));
  });

  it('re-verifies the first hit and requested face before passing digFace to Mineflayer', async () => {
    const body = new MineflayerBodyAdapter();
    const { bot, state } = fakeBot();
    attach(body, bot);
    for (const face of FACES) {
      state.rayFace = FACE_NUM[face];
      state.rayPosition = v(1, 64, 2);
      state.digs.length = 0;
      const ok = await body.hand.mine([1, 64, 2], face);
      expect(ok.accepted).toBe(true);
      expect(state.digs).toEqual([{ face: FACE_VEC[face], packetFace: FACE_NUM[face] }]);
    }

    state.rayFace = FACE_NUM.up;
    const wrongFace = await body.hand.mine([1, 64, 2], 'east');
    expect(wrongFace.accepted).toBe(false);
    expect(wrongFace.code).toBe('blocked_by');
    expect(state.digs).toHaveLength(1);

    state.rayFace = FACE_NUM.east;
    state.rayPosition = v(0, 64, 2);
    const occluded = await body.hand.mine([1, 64, 2], 'east');
    expect(occluded.accepted).toBe(false);
    expect(occluded.code).toBe('blocked_by');
    expect(state.digs).toHaveLength(1);

    state.rayPosition = v(1, 64, 2);
    bot.entity.position = v(10, 64, 0);
    const far = await body.hand.mine([1, 64, 2], 'east');
    expect(far.accepted).toBe(false);
    expect(far.code).toBe('out_of_reach');
    expect(state.digs).toHaveLength(1);
  });

  it('converts Minecraft yaw/pitch degrees at the Mineflayer boundary', async () => {
    const lockedConv = lockedRequire('mineflayer/lib/conversions.js') as {
      fromNotchianYaw(yaw: number): number;
      fromNotchianPitch(pitch: number): number;
    };
    const forward = (yaw: number, pitch: number): [number, number, number] => [
      -Math.sin(yaw) * Math.cos(pitch),
      Math.sin(pitch),
      -Math.cos(yaw) * Math.cos(pitch),
    ];
    const zero = mineflayerLookAngles(0, 0);
    expect(zero.yaw).toBeCloseTo(lockedConv.fromNotchianYaw(0), 12);
    expect(zero.pitch).toBeCloseTo(lockedConv.fromNotchianPitch(0), 12);
    const south = forward(zero.yaw, zero.pitch);
    expect(south[0]).toBeCloseTo(0, 12);
    expect(south[1]).toBeCloseTo(0, 12);
    expect(south[2]).toBeCloseTo(1, 12);
    const angled = mineflayerLookAngles(90, 30);
    expect(angled.yaw).toBeCloseTo(lockedConv.fromNotchianYaw(90), 12);
    expect(angled.pitch).toBeCloseTo(lockedConv.fromNotchianPitch(30), 12);
    const westDown = forward(angled.yaw, angled.pitch);
    expect(westDown[0]).toBeCloseTo(-Math.cos(Math.PI / 6), 12);
    expect(westDown[1]).toBeCloseTo(-0.5, 12);
    expect(westDown[2]).toBeCloseTo(0, 12);
    const body = new MineflayerBodyAdapter();
    const { bot, state } = fakeBot();
    attach(body, bot);
    await body.motion.aim({ yaw: 0, pitch: 0 });
    await body.motion.aim({ yaw: 90, pitch: 30 });
    expect(state.angleLooks[0]!.yaw).toBeCloseTo(lockedConv.fromNotchianYaw(0), 12);
    expect(state.angleLooks[0]!.pitch).toBeCloseTo(lockedConv.fromNotchianPitch(0), 12);
    expect(state.angleLooks[1]!.yaw).toBeCloseTo(lockedConv.fromNotchianYaw(90), 12);
    expect(state.angleLooks[1]!.pitch).toBeCloseTo(lockedConv.fromNotchianPitch(30), 12);
  });

  it('reports an infinite dig time as an obstacle without dispatching a dig', async () => {
    const { bot, state, target } = fakeBot();
    const block = { ...bot.blockAt(target), name: 'bedrock' };
    bot.blockAt = () => block;
    bot.digTime = () => Infinity;
    const body = new MineflayerBodyAdapter();
    attach(body, bot);
    expect(await body.hand.mine([1, 64, 2], 'east')).toEqual({
      accepted: false, code: 'blocked_by', detail: 'bedrock cannot be broken',
      blocker: { pos: [1, 64, 2], block: 'bedrock' },
    });
    expect(state.digs).toHaveLength(0);
    expect(state.looks).toHaveLength(0);
  });

  it('uses the locked prismarine-world first-hit face before calling dig', async () => {
    const fullCube = [[0, 0, 0, 1, 1, 1]];
    const target = { name: 'minecraft:stone', shapes: fullCube };
    const blocker = { name: 'minecraft:dirt', shapes: fullCube };
    const chunk = (block: any) => ({
      getBlock: (p: any) => (p.y === 64 && p.z === 0 ? block : null),
    });
    const source = (withBlocker: boolean) => ({
      getLoadedColumnAt: (pos: any) => {
        if (Math.floor(pos.y) !== 64 || Math.floor(pos.z) !== 0) return null;
        if (Math.floor(pos.x) === 1) return chunk(target);
        if (withBlocker && Math.floor(pos.x) === 2) return chunk(blocker);
        return null;
      },
    });
    const world = new WorldSync(source(false));
    const digs: Array<{ face: number[] }> = [];
    const bot: any = {
      entity: { position: new Vec3(3, 64.5, 0.5), eyeHeight: 0.12 },
      blockAt: (pos: any) => world.getBlock(pos),
      world,
      lookAt: async () => {},
      digTime: () => 100,
      dig: async (_block: any, _force: boolean, face: any) => { digs.push({ face: [face.x, face.y, face.z] }); },
      stopDigging: () => {},
    };
    const body = new MineflayerBodyAdapter();
    attach(body, bot);
    const legal = await body.hand.mine([1, 64, 0], 'east');
    expect(legal.accepted).toBe(true);
    expect(digs).toEqual([{ face: [1, 0, 0] }]);

    const wrongFace = await body.hand.mine([1, 64, 0], 'west');
    expect(wrongFace.accepted).toBe(false);
    expect(wrongFace.code).toBe('blocked_by');
    expect(digs).toHaveLength(1);

    // A block between the eye and the target must be the first hit; the target face is not used.
    bot.entity.position = new Vec3(3.5, 64.5, 0.5);
    const blockedWorld = new WorldSync(source(true));
    bot.world = blockedWorld;
    bot.blockAt = (pos: any) => blockedWorld.getBlock(pos);
    const blocked = await body.hand.mine([1, 64, 0], 'east');
    expect(blocked.accepted).toBe(false);
    expect(blocked.code).toBe('blocked_by');
    expect(digs).toHaveLength(1);
  });

  it('releases the parent signal and active operation when the initial block lookup throws', async () => {
    const body = new MineflayerBodyAdapter();
    const { bot } = fakeBot();
    attach(body, bot);
    bot.blockAt = () => { throw new Error('block lookup failed'); };
    const parent = new AbortController();
    const result = await body.hand.mine([1, 64, 2], 'east', { signal: parent.signal });
    expect(result.accepted).toBe(false);
    expect(result.code).toBe('error');
    expect(getEventListeners(parent.signal, 'abort')).toHaveLength(0);
    expect((body as unknown as { active: Set<AbortController> }).active.size).toBe(0);
  });

  it('removes parent abort listeners after success, rejection, cancellation and explicit stop', async () => {
    const body = new MineflayerBodyAdapter();
    const { bot } = fakeBot();
    attach(body, bot);
    const parent = new AbortController();
    expect(getEventListeners(parent.signal, 'abort')).toHaveLength(0);
    await body.motion.steer({ forward: true }, 1, { signal: parent.signal });
    expect(getEventListeners(parent.signal, 'abort')).toHaveLength(0);
    await body.hand.hold('main', 1, { signal: parent.signal });
    expect(getEventListeners(parent.signal, 'abort')).toHaveLength(0);

    bot.activateItem = () => { throw new Error('rejected'); };
    await body.hand.hold('main', 1, { signal: parent.signal });
    expect(getEventListeners(parent.signal, 'abort')).toHaveLength(0);
    bot.activateItem = () => {};

    const cancelled = new AbortController();
    const pending = body.motion.steer({ forward: true }, 100, { signal: cancelled.signal });
    setTimeout(() => cancelled.abort(), 10);
    expect((await pending).code).toBe('cancelled');
    expect(getEventListeners(cancelled.signal, 'abort')).toHaveLength(0);

    const stopped = new AbortController();
    const running = body.motion.steer({ forward: true }, 100, { signal: stopped.signal });
    setTimeout(() => { void body.motion.stop(); }, 10);
    expect((await running).code).toBe('cancelled');
    expect(getEventListeners(stopped.signal, 'abort')).toHaveLength(0);
  });

  it.each([0, 1, 3])('honors maxDrop=%i, allows supported wading and rejects swimming', (maxDrop) => {
    const mcDataFactory = adapterRequire('minecraft-data') as (v: string) => any;
    const mcData = mcDataFactory('1.21.1');
    const stoneId = mcData.blocksByName.stone.id;
    const waterId = mcData.blocksByName.water.id;
    const airId = mcData.blocksByName.air.id;
    const blockEntry = (id: number, boundingBox: 'block' | 'empty', pos: any) => ({
      type: id,
      name: id === stoneId ? 'stone' : id === waterId ? 'water' : 'air',
      boundingBox,
      position: pos,
      shapes: id === stoneId ? [[0, 0, 0, 1, 1, 1]] : [],
    });
    const grid = new Map<string, { id: number; bb: 'block' | 'empty' }>();
    const set = (x: number, y: number, z: number, id: number, bb: 'block' | 'empty') => grid.set(`${x},${y},${z}`, { id, bb });
    // Stand at [0,64,0] on stone [0,63,0]
    set(0, 63, 0, stoneId, 'block');
    // Neighbor [1,64,0]: 2-deep water ([1,64,0]=water, [1,65,0]=water) on solid stone floor [1,63,0] -> allowed!
    set(1, 63, 0, stoneId, 'block');
    set(1, 64, 0, waterId, 'empty');
    set(1, 65, 0, waterId, 'empty');
    // Neighbor [0,64,1]: deep water with water below [0,63,1] (no solid floor) -> rejected!
    set(0, 62, 1, waterId, 'empty');
    set(0, 63, 1, waterId, 'empty');
    set(0, 64, 1, waterId, 'empty');
    set(0, 65, 1, airId, 'empty');
    // Neighbor [0,64,-1]: surface water swimming (feet=air, below=water) -> rejected!
    set(0, 63, -1, waterId, 'empty');
    // One-block drops in both cardinal and diagonal directions.
    set(-1, 62, 0, stoneId, 'block');
    set(-1, 62, -1, stoneId, 'block');

    let capturedMoves: any;
    const bot = {
      version: '1.21.1',
      registry: mcData,
      game: { minY: -64 },
      world: { minY: -64 },
      entity: { position: new Vec3(0.5, 64, 0.5) },
      blockAt: (p: any) => {
        // Real mineflayer calls p.floored(); passing plain {x,y,z} objects must fail here too.
        const fp = p.floored();
        const e = grid.get(`${fp.x},${fp.y},${fp.z}`) ?? { id: airId, bb: 'empty' as const };
        return blockEntry(e.id, e.bb, fp);
      },
      pathfinder: { setMovements: (m: any) => { capturedMoves = m; } },
    };
    const body = new MineflayerBodyAdapter();
    attach(body, bot);
    (body as any).strictMovements(bot, { allowSprint: true, maxDrop, allowWater: true });
    const neighbors = capturedMoves.getNeighbors(new Vec3(0, 64, 0));
    expect(neighbors.some((m: any) => m.x === 1 && m.y === 64 && m.z === 0)).toBe(true);
    expect(neighbors.some((m: any) => m.x === 0 && m.y === 64 && m.z === 1)).toBe(false);
    expect(neighbors.some((m: any) => m.x === 0 && m.y === 64 && m.z === -1)).toBe(false);
    for (const z of [0, -1]) {
      expect(neighbors.some((m: any) => m.x === -1 && m.y === 63 && m.z === z)).toBe(maxDrop >= 1);
    }

    // With allowSwim: true, unsupported deep water neighbors are permitted.
    (body as any).strictMovements(bot, { allowSprint: true, maxDrop, allowWater: true, allowSwim: true });
    const swimNeighbors = capturedMoves.getNeighbors(new Vec3(0, 64, 0));
    expect(swimNeighbors.some((m: any) => m.x === 0 && m.y === 64 && m.z === 1)).toBe(true);
  });

  it('treats the native main-hand entity interaction as a synchronous dispatch', async () => {
    const body = new MineflayerBodyAdapter();
    const entity = { id: 7 };
    const used: unknown[] = [];
    attach(body, { entities: { 7: entity }, useOn: (target: unknown) => { used.push(target); } });
    expect((await body.hand.useEntity(7)).accepted).toBe(true);
    expect(used).toEqual([entity]);
  });

  it('binds merchant click confirmation to the server resync of the same window', async () => {
    const body = new MineflayerBodyAdapter();
    const writes: Array<{ name: string; data: unknown }> = [];
    const bot = Object.assign(new EventEmitter(), {
      currentWindow: { id: 8, type: 'minecraft:merchant', selectedItem: null },
      supportFeature: (feature: string) => feature === 'stateIdUsed',
      _client: { write: (name: string, data: unknown) => writes.push({ name, data }) },
    });
    attach(body, bot);
    expect((await body.window.click(2, 'left', undefined, { expectedWindowId: 7 })).code).toBe('invalid_window');
    expect(writes).toHaveLength(0);
    const pending = body.window.click(2, 'left', undefined, { expectedWindowId: 8 });
    expect(writes).toEqual([{ name: 'window_click', data: {
      windowId: 8, stateId: -1, slot: 2, mouseButton: 0, mode: 0, changedSlots: [], cursorItem: { present: false },
    } }]);
    expect(bot.emit('setWindowItems:7')).toBe(false);
    expect(bot.emit('setWindowItems:8')).toBe(true);
    expect((await pending).accepted).toBe(true);
    const controller = new AbortController();
    const cancelled = body.window.click(2, 'left', undefined, { expectedWindowId: 8, signal: controller.signal });
    controller.abort();
    expect((await cancelled).code).toBe('cancelled');
    expect(bot.listenerCount('setWindowItems:8')).toBe(0);
  });

  it('hand.select re-syncs held_item_slot when quickBarSlot drifted from server', async () => {
    const body = new MineflayerBodyAdapter();
    const writes: Array<{ name: string; data: unknown }> = [];
    let setSlotCalls = 0;
    let updateHeldCalls = 0;
    attach(body, {
      quickBarSlot: 6,
      setQuickBarSlot: () => { setSlotCalls += 1; },
      updateHeldItem: () => { updateHeldCalls += 1; },
      _client: { write: (name: string, data: unknown) => writes.push({ name, data }) },
    });

    const synced = await body.hand.select(6);
    expect(synced.accepted).toBe(true);
    expect(setSlotCalls).toBe(0);
    expect(updateHeldCalls).toBe(1);
    expect(writes).toEqual([{ name: 'held_item_slot', data: { slotId: 6 } }]);

    const switched = await body.hand.select(2);
    expect(switched.accepted).toBe(true);
    expect(setSlotCalls).toBe(1);
  });

  it('useBlock, window.click, and window.close cancel on AbortSignal without hanging', async () => {
    const body = new MineflayerBodyAdapter();
    const { bot } = fakeBot();
    bot.activateBlock = () => new Promise(() => {});
    bot.clickWindow = () => new Promise(() => {});
    bot.closeWindow = () => new Promise(() => {});
    bot.currentWindow = { id: 3 };
    attach(body, bot);

    for (const run of [
      (signal: AbortSignal) => body.hand.useBlock([1, 64, 2], 'east', { signal }),
      (signal: AbortSignal) => body.window.click(1, 'left', undefined, { expectedWindowId: 3, signal }),
      (signal: AbortSignal) => body.window.close({ expectedWindowId: 3, signal }),
    ]) {
      const ac = new AbortController();
      setTimeout(() => ac.abort(), 15);
      const r = await run(ac.signal);
      expect(r.code).toBe('cancelled');
    }
  });

  it('accepts range=0 walk arrival near target cell center and stops residual motion on miss', async () => {
    const body = new MineflayerBodyAdapter();
    let cleared = 0;
    let pathStopped = 0;
    const bot: any = {
      version: '1.20.1',
      registry: (adapterRequire('minecraft-data') as (v: string) => any)('1.20.1'),
      entity: { position: new Vec3(25.65, 100, 5.65) },
      blockAt: () => null,
      clearControlStates: () => { cleared += 1; },
      stopDigging: () => {},
      deactivateItem: () => {},
      pathfinder: {
        setMovements: () => {},
        getPathFromTo: function* () {
          yield { result: { status: 'partial' } };
          yield { result: { status: 'success' } };
        },
        goto: async () => {},
        stop: () => { pathStopped += 1; },
      },
    };
    attach(body, bot);

    // Distance to corner (25,100,5) is ~0.92 > 0.75, but distance to cell center (25.5,100,5.5) is ~0.21 <= 0.75.
    const arrived = await body.motion.walk([25, 100, 5], { range: 0 });
    expect(arrived.accepted).toBe(true);
    expect(pathStopped).toBe(0);

    bot.entity.position = new Vec3(24.0, 101, 5.5);
    const missed = await body.motion.walk([25, 100, 5], { range: 0 });
    expect(missed.accepted).toBe(false);
    expect(missed.code).toBe('no_path');
    expect(pathStopped).toBe(1);
    expect(cleared).toBe(1);

    // Real Mineflayer step-down can resolve goto() on the first falling tick (y=100.92, onGround=false).
    bot.entity = { position: new Vec3(25.55, 100.92, 5.5), onGround: false };
    setTimeout(() => {
      bot.entity.position = new Vec3(25.55, 100, 5.5);
      bot.entity.onGround = true;
    }, 30);
    const landed = await body.motion.walk([25, 100, 5], { range: 0 });
    expect(landed.accepted).toBe(true);
  });
});
