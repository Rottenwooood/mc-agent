import { describe, expect, it } from 'vitest';
import { getEventListeners } from 'node:events';
import { MineflayerBodyAdapter } from '@mc-agent/adapters-mineflayer';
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
    rayFace: FACE_NUM.east,
    rayPosition: target,
  };
  const bot: any = {
    entity: { position: v(0.5, 64, 0.5), eyeHeight: 1.62 },
    blockAt: () => block,
    lookAt: async (p: any) => { state.looks.push([p.x, p.y, p.z]); },
    activateBlock: async (_block: any, direction: any, cursor: any) => {
      state.activations.push({ direction: [direction.x, direction.y, direction.z], cursor: [cursor.x, cursor.y, cursor.z] });
    },
    dig: async (_block: any, _force: boolean, face: any) => {
      // Mirrors mineflayer@4.33.0 digging.js: digFace vector selects targetDigFace.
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
      expect(state.activations.at(-1)).toEqual({ direction: FACE_VEC[face], cursor: expected[face] });
      const off = await body.hand.useBlock([1, 64, 2], face, { hitUv: [0.2, 0.8], hand: 'off' });
      expect(off.accepted).toBe(true);
      const packet = state.packets.at(-1)!;
      expect([packet.cursorX, packet.cursorY, packet.cursorZ]).toEqual(expected[face]);
      expect(packet.insideBlock).toBe(false);
      expect(packet.sequence).toBe(0);
    }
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
});
