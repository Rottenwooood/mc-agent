// §4.4 C1–C5 conformance. Requires a live server, the observer mod, and both backends:
//   MCAGENT_CONFORMANCE=1 npx vitest run tests/conformance
// The test is skipped otherwise; no fake driver is accepted as evidence here.

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { BodyPort, Vec3 } from '@mc-agent/schema';
import { isUnknown } from '@mc-agent/schema';
import { MineflayerBodyAdapter } from '@mc-agent/adapters-mineflayer';
import { ClientModBodyAdapter } from '@mc-agent/adapters-client-mod';
import { ObserverWorldPort } from '@mc-agent/adapters-observer';

const ENABLED = process.env.MCAGENT_CONFORMANCE === '1';
const BOT = process.env.MCAGENT_CONFORMANCE_BOT ?? 'ConBot';
const CLIENT = process.env.MCAGENT_CONFORMANCE_CLIENT ?? process.env.MC_USER ?? 'Agent';

interface Backend {
  name: string;
  body: BodyPort;
  world: ObserverWorldPort;
  base: Vec3;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function selfPos(world: ObserverWorldPort): Promise<Vec3> {
  const s = await world.snapshot({ scope: { kind: 'egocentric', radius: 0 }, want: ['self'] });
  if (isUnknown(s) || !s.value.self) throw new Error('no self');
  return s.value.self.feetCell;
}

async function blockAt(world: ObserverWorldPort, pos: Vec3): Promise<{ id: string; props?: Record<string, string> } | null> {
  const s = await world.snapshot({ scope: { kind: 'box', min: pos, max: pos }, want: ['blocks'], exposedOnly: false, includeProps: true });
  if (isUnknown(s)) throw new Error(s.reason);
  return s.value.blocks?.[0]?.spec ?? (s.value.airSpans?.some(([x, z, from, to]) =>
    x === pos[0] && z === pos[2] && pos[1] >= from && pos[1] <= to) ? { id: 'minecraft:air' } : null);
}

async function command(body: BodyPort, cmd: string): Promise<void> {
  const r = await body.session.command(cmd);
  if (!r.accepted) throw new Error(`command failed: ${cmd}: ${r.detail ?? r.code}`);
  // Vanilla kicks a connection that sends ten chat commands without ten seconds of decay.
  await sleep(1050);
}

async function inventory(world: ObserverWorldPort): Promise<Array<{ invSlot: number; item: string; count: number }>> {
  const s = await world.snapshot({ scope: { kind: 'egocentric', radius: 0 }, want: ['inventory'] });
  if (isUnknown(s)) throw new Error(s.reason);
  return s.value.inventory ?? [];
}

async function entityIds(world: ObserverWorldPort): Promise<number[]> {
  const s = await world.snapshot({ scope: { kind: 'egocentric', radius: 16 }, want: ['entities'] });
  if (isUnknown(s)) return [];
  return (s.value.entities ?? []).map((e) => e.id);
}

async function selfFact(world: ObserverWorldPort): Promise<{ pos: Vec3; vel: Vec3 }> {
  const s = await world.snapshot({ scope: { kind: 'egocentric', radius: 0 }, want: ['self'] });
  if (isUnknown(s) || !s.value.self) throw new Error('no self');
  return { pos: s.value.self.pos, vel: s.value.self.vel };
}

async function waitFor<T>(fn: () => Promise<T | undefined>, ms: number): Promise<T | undefined> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = await fn();
    if (v !== undefined) return v;
    await sleep(50);
  }
  return undefined;
}

async function resetArena(backend: Backend): Promise<Vec3> {
  const p = await selfPos(backend.world);
  const x = Math.floor(p[0]);
  const y = Math.floor(p[1]);
  const z = Math.floor(p[2]);
  await command(backend.body, `/fill ${x - 6} ${y - 1} ${z - 6} ${x + 6} ${y - 1} ${z + 6} minecraft:stone`);
  await command(backend.body, `/fill ${x - 6} ${y} ${z - 6} ${x + 6} ${y + 3} ${z + 6} minecraft:air`);
  await command(backend.body, `/tp @s ${x + 0.5} ${y} ${z + 0.5}`);
  return [x, y, z];
}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

describe.skipIf(!ENABLED)('BodyPort conformance C1–C5', () => {
  const backends: Backend[] = [];
  let mineflayer: MineflayerBodyAdapter;
  let client: ClientModBodyAdapter;

  beforeAll(async () => {
    mineflayer = new MineflayerBodyAdapter({ username: BOT });
    const joined = await mineflayer.session.join();
    assert(joined.accepted, `mineflayer join failed: ${joined.detail ?? joined.code}`);
    client = new ClientModBodyAdapter();
    const state = await client.session.state();
    assert(state.connected, 'client-mod is not in a world');
    await client.session.command(`/op ${BOT}`);
    await sleep(300);
    backends.push(
      { name: 'mineflayer', body: mineflayer, world: new ObserverWorldPort({ player: BOT }), base: [0, 0, 0] },
      { name: 'client-mod', body: client, world: new ObserverWorldPort({ player: CLIENT }), base: [0, 0, 0] },
    );
    for (const b of backends) {
      await waitFor(async () => ((await selfPos(b.world)) ? true : undefined), 15000);
      b.base = await selfPos(b.world);
    }
  }, 60000);

  afterAll(async () => {
    for (const b of backends) await b.body.motion.stop();
    await mineflayer?.session.leave();
    await client?.close();
  });

  for (const backend of ['mineflayer', 'client-mod'] as const) {
    const b = () => backends.find((x) => x.name === backend)!;

    it(`${backend} C1_no_wall_mining`, async () => {
      const be = b();
      const [x, y, z] = await resetArena(be);
      const wall: Vec3 = [x, y, z - 1];
      const target: Vec3 = [x, y, z - 2];
      await command(be.body, `/setblock ${wall[0]} ${wall[1]} ${wall[2]} minecraft:stone`);
      await command(be.body, `/setblock ${wall[0]} ${wall[1] + 1} ${wall[2]} minecraft:stone`);
      await command(be.body, `/setblock ${target[0]} ${target[1]} ${target[2]} minecraft:stone`);
      const r = await be.body.hand.mine(target, 'south');
      expect(r.accepted).toBe(false);
      expect(r.code).toBe('blocked_by');
      expect((await blockAt(be.world, wall))?.id).toBe('minecraft:stone');
      expect((await blockAt(be.world, target))?.id).toBe('minecraft:stone');
    }, 30000);

    it(`${backend} C2_abort_preemption`, async () => {
      const be = b();
      const [x, y, z] = await resetArena(be);
      const walking = be.body.motion.walk([x + 5, y, z], { range: 1, thinkTimeoutMs: 500 });
      await sleep(200);
      const t0 = Date.now();
      await be.body.motion.stop();
      const stopMs = Date.now() - t0;
      const r = await walking;
      await sleep(300);
      const after = await selfFact(be.world);
      expect(stopMs).toBeLessThan(1500);
      expect(r.code).toBe('cancelled');
      expect(Math.hypot(after.vel[0], after.vel[1], after.vel[2])).toBeLessThan(0.1);
      expect((await blockAt(be.world, [x, y - 1, z]))?.id).toBe('minecraft:stone');
    }, 30000);


    it(`${backend} C2b_track_stop`, async () => {
      const be = b();
      const [x, y, z] = await resetArena(be);
      const before = new Set(await entityIds(be.world));
      const tag = `mcagent_conformance_${backend.replace('-', '_')}`;
      try {
        await command(be.body, `/summon minecraft:zombie ${x + 3} ${y} ${z} {NoAI:1b,Tags:["${tag}"]}`);
        const id = await waitFor(async () => (await entityIds(be.world)).find((id) => !before.has(id)), 3000);
        assert(id !== undefined, 'zombie not observed');
        const tracking = be.body.motion.track(id, 100);
        await sleep(100);
        const t0 = Date.now();
        await be.body.motion.stop();
        const stopMs = Date.now() - t0;
        const r = await tracking;
        await sleep(300);
        const after = await selfFact(be.world);
        expect(stopMs).toBeLessThan(1500);
        expect(r.code).toBe('cancelled');
        expect(Math.hypot(after.vel[0], after.vel[1], after.vel[2])).toBeLessThan(0.1);
      } finally {
        await command(be.body, `/kill @e[type=minecraft:zombie,tag=${tag}]`);
      }
    }, 30000);
    it(`${backend} C3_precision_slab`, async () => {
      const be = b();
      const [x, y, z] = await resetArena(be);
      await command(be.body, `/clear @s`);
      await command(be.body, `/item replace entity @s hotbar.0 with minecraft:stone_slab 4`);
      const wall: Vec3 = [x, y, z + 2];
      await command(be.body, `/setblock ${wall[0]} ${wall[1]} ${wall[2]} minecraft:stone`);
      await be.body.hand.select(0);
      const top = await be.body.hand.useBlock(wall, 'north', { hitUv: [0.5, 0.8] });
      expect(top.accepted).toBe(true);
      const slabTop = await waitFor(async () => {
        const block = await blockAt(be.world, [wall[0], wall[1], wall[2] - 1]);
        return block?.id.includes('slab') ? block : undefined;
      }, 3000);
      assert(slabTop, 'no slab placed');
      expect(slabTop.props?.type).toBe('top');

      const bottomWall: Vec3 = [x + 2, y, z + 2];
      await command(be.body, `/setblock ${bottomWall[0]} ${bottomWall[1]} ${bottomWall[2]} minecraft:stone`);
      const bottom = await be.body.hand.useBlock(bottomWall, 'north', { hitUv: [0.5, 0.2] });
      expect(bottom.accepted).toBe(true);
      const slabBottom = await waitFor(async () => {
        const block = await blockAt(be.world, [bottomWall[0], bottomWall[1], bottomWall[2] - 1]);
        return block?.id.includes('slab') ? block : undefined;
      }, 3000);
      assert(slabBottom, 'no bottom slab placed');
      expect(slabBottom.props?.type).toBe('bottom');
    }, 40000);

    it(`${backend} C4_pure_walk_no_dig`, async () => {
      const be = b();
      const [x, y, z] = await resetArena(be);
      await command(be.body, `/fill ${x - 1} ${y} ${z - 1} ${x + 1} ${y + 2} ${z - 1} minecraft:dirt`);
      await command(be.body, `/fill ${x - 1} ${y} ${z + 1} ${x + 1} ${y + 2} ${z + 1} minecraft:dirt`);
      await command(be.body, `/fill ${x - 1} ${y} ${z} ${x - 1} ${y + 2} ${z} minecraft:dirt`);
      await command(be.body, `/fill ${x + 1} ${y} ${z} ${x + 1} ${y + 2} ${z} minecraft:dirt`);
      const walls: Vec3[] = [[x, y, z - 1], [x, y, z + 1], [x - 1, y, z], [x + 1, y, z]];
      const fixture = await waitFor(async () => {
        const observed = await Promise.all(walls.map((p) => blockAt(be.world, p)));
        const here = await selfPos(be.world);
        const inside = Math.abs(here[0] - (x + 0.5)) < 0.6 && Math.abs(here[2] - (z + 0.5)) < 0.6;
        return observed.every((b) => b?.id === 'minecraft:dirt') && inside ? observed : undefined;
      }, 3000);
      assert(fixture, 'enclosure or player position not observed before walk');
      const t0 = Date.now();
      const r = await be.body.motion.walk([x + 4, y, z], { range: 0, thinkTimeoutMs: 300 });
      expect(Date.now() - t0).toBeLessThan(2000);
      expect(r.code).toBe('no_path');
      const after = await Promise.all(walls.map((p) => blockAt(be.world, p)));
      expect(after).toEqual(fixture);
      const here = await selfPos(be.world);
      expect(Math.abs(here[0] - (x + 0.5))).toBeLessThan(0.75);
      expect(Math.abs(here[2] - (z + 0.5))).toBeLessThan(0.75);
    }, 30000);

    it(`${backend} C5_window_precision`, async () => {
      const be = b();
      await resetArena(be);
      await command(be.body, `/clear @s`);
      await command(be.body, `/give @s minecraft:stone 64`);
      await sleep(400);
      const invBefore = await inventory(be.world);
      const stack = invBefore.find((s) => s.item === 'minecraft:stone' && s.count === 64);
      assert(stack, 'stone not in inventory');
      const empty = [9, 10, 11].filter((slot) => !invBefore.some((s) => s.invSlot === slot));
      assert(empty.length === 3, 'need three empty main-inventory slots');
      const menuSlot = (invSlot: number) => (invSlot < 9 ? 36 + invSlot : invSlot);
      const pick = await be.body.window.click(menuSlot(stack.invSlot), 'left');
      expect(pick.accepted).toBe(true);
      for (const slot of empty) {
        const r = await be.body.window.click(menuSlot(slot), 'right');
        expect(r.accepted).toBe(true);
      }
      const back = await be.body.window.click(menuSlot(stack.invSlot), 'left');
      expect(back.accepted).toBe(true);
      const invAfter = await waitFor(async () => {
        const inv = await inventory(be.world);
        const counts = [stack.invSlot, ...empty].map((slot) => inv.find((s) => s.invSlot === slot)?.count ?? 0);
        return counts[0] === 61 && counts.slice(1).every((c) => c === 1) ? inv : undefined;
      }, 3000);
      assert(invAfter, 'inventory did not settle to 61/1/1/1');
      const win = await be.world.snapshot({ scope: { kind: 'egocentric', radius: 0 }, want: ['window'] });
      assert(!isUnknown(win), 'window observation unknown');
      assert(win.value.window !== undefined, 'window not observed');
      expect(win.value.window?.carried ?? null).toBeNull();
    }, 40000);
  }
});
