#!/usr/bin/env node
// Stage A live probes (requires the Fabric dev server + observer mod + the real client).
//
//   MCAGENT_CONFORMANCE=1 node tests/integration/stageA-probes.mjs
//
// Covers the four live probes that the body-port conformance suite does not:
//   a) WorldStore.toolCapability over real blocks/tools + act.block.mine refusing an
//      unqualified tool with precondition_failed and no block damage;
//   b) MineflayerBodyAdapter.strictMovements wading through placed water with every
//      bot.blockAt call receiving a real Vec3 (no "point.floored is not a function");
//   c) sneak placement on an interactive block (crafting table) without opening its GUI;
//   d) client-mod Nav/WalkTask rejecting a 1-block-high gap with no_path and sprinting a
//      clear runway without stalls.
//
// The script rebuilds its own arena with server commands; it never fabricates observations
// and reads every verdict back through ObserverWorldPort.

import { cpSync, mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MineflayerBodyAdapter } from '../../packages/adapters/mineflayer/dist/index.js';
import { ClientModBodyAdapter } from '../../packages/adapters/client-mod/dist/index.js';
import { ObserverWorldPort } from '../../packages/adapters/observer/dist/index.js';
import { ResidentRuntime } from '../../apps/agent/dist/runtime.js';

const ENABLED = process.env.MCAGENT_CONFORMANCE === '1';
const BOT = process.env.MCAGENT_CONFORMANCE_BOT ?? 'ConBot';
const CLIENT = process.env.MCAGENT_CONFORMANCE_CLIENT ?? process.env.MC_USER ?? 'Agent';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function ok(name, detail = '') {
  console.log(`ok   ${name}${detail ? ` :: ${detail}` : ''}`);
}

async function waitFor(fn, ms, label) {
  const end = Date.now() + ms;
  let last;
  while (Date.now() < end) {
    last = await fn();
    if (last) return last;
    await sleep(100);
  }
  throw new Error(`timeout waiting for ${label}`);
}

const world = (player) => new ObserverWorldPort({ player });

async function snapshot(port, scope, want) {
  const s = await port.snapshot({ scope, want, exposedOnly: false, includeProps: true });
  if (s && s.unknown) throw new Error(s.reason);
  return s.value;
}

async function selfPos(port) {
  const v = await snapshot(port, { kind: 'egocentric', radius: 0 }, ['self']);
  return v.self.feetCell;
}

async function blockAt(port, pos) {
  const v = await snapshot(port, { kind: 'box', min: pos, max: pos }, ['blocks']);
  return v.blocks?.[0]?.spec ?? null;
}

async function inventory(port) {
  const v = await snapshot(port, { kind: 'egocentric', radius: 0 }, ['inventory']);
  return v.inventory ?? [];
}

async function command(body, cmd, pauseMs = 1050) {
  const r = await body.session.command(cmd);
  if (!r.accepted) throw new Error(`command rejected: ${cmd}: ${r.detail ?? r.code}`);
  await sleep(pauseMs);
}

async function waitStore(runtime, fn, ms, label) {
  return waitFor(fn, ms, label);
}

async function main() {
  const seed = process.env.MCAGENT_SEED ?? 'unknown';
  console.log(`stageA-probes: seed=${seed} bot=${BOT} client=${CLIENT}`);

  const tmp = mkdtempSync(path.join(os.tmpdir(), 'mcagent-stageA-'));
  const actionsPath = path.join(tmp, 'actions.json');
  const skillsPath = path.join(tmp, 'skills.json');
  cpSync(path.resolve('scenarios/actions.seed.json'), actionsPath);
  cpSync(path.resolve('scenarios/skills.seed.json'), skillsPath);

  const mfWorld = world(BOT);
  const mf = new MineflayerBodyAdapter({ username: BOT });
  const runtime = new ResidentRuntime(mfWorld, mf, {
    username: BOT,
    actionsPath,
    skillsPath,
    freshnessMs: 60000,
    shellRadius: 8,
    shellHalfHeight: 4,
  });

  let client;
  try {
    await runtime.start();
    await waitFor(async () => {
      try {
        return (await selfPos(mfWorld)).length === 3;
      } catch {
        return false;
      }
    }, 30000, 'mineflayer self observation');
    // Fixed high-altitude arena: no terrain, water or mob interference inside the fixture.
    const ox = 200;
    const oy = 100;
    const oz = 200;
    const at = (dx, dy, dz) => [ox + dx, oy + dy, oz + dz];
    ok('body joined', `${BOT} in world; arena=${ox},${oy},${oz}`);
    await command(mf, `/clear ${BOT}`);
    await command(mf, `/fill ${ox - 20} ${oy - 1} ${oz - 20} ${ox + 20} ${oy + 6} ${oz + 20} minecraft:air`);
    await command(mf, `/fill ${ox - 20} ${oy - 1} ${oz - 20} ${ox + 20} ${oy - 1} ${oz + 20} minecraft:stone`);
    await command(mf, `/tp ${BOT} ${ox + 0.5} ${oy} ${oz + 0.5}`);
    await waitFor(async () => {
      const p = await selfPos(mfWorld);
      return Math.abs(p[0] - ox) <= 1 && Math.abs(p[1] - oy) <= 1 && Math.abs(p[2] - oz) <= 1;
    }, 15000, 'teleport into arena');

    // ---------------------------------------------------------------- (a) tool capability
    const ore = at(0, 0, -3);
    const stone = at(-2, 0, -3);
    const log = at(2, 0, -3);
    await command(mf, `/setblock ${ore.join(' ')} minecraft:diamond_ore`);
    await command(mf, `/setblock ${stone.join(' ')} minecraft:stone`);
    await command(mf, `/setblock ${log.join(' ')} minecraft:oak_log`);
    await command(mf, `/give ${BOT} minecraft:wooden_pickaxe 1`);

    const store = runtime.worldStore;
    await waitStore(runtime, () => {
      const a = store.blockAt(ore);
      const b = store.blockAt(stone);
      const c = store.blockAt(log);
      const inv = store.inventory?.value ?? [];
      return !a?.unknown && a?.value?.id === 'minecraft:diamond_ore'
        && !b?.unknown && b?.value?.id === 'minecraft:stone'
        && !c?.unknown && c?.value?.id === 'minecraft:oak_log'
        && inv.some((s) => s.item === 'minecraft:wooden_pickaxe');
    }, 15000, 'arena + wooden pickaxe observation');

    const caps = await store.toolCapability([ore, stone, log]);
    assert(!caps.unknown && caps.value, `toolCapability unknown: ${JSON.stringify(caps)}`);
    const capOre = caps.value.targets[0];
    const capStone = caps.value.targets[1];
    const capLog = caps.value.targets[2];
    const woodOnOre = capOre.tools.find((t) => t.invSlot !== null && t.baseDestroySpeed > 1);
    const woodOnStone = capStone.tools.find((t) => t.invSlot !== null && t.baseDestroySpeed > 1);
    assert(capOre.requiresCorrectToolForDrops === true, 'diamond_ore must require a correct tool');
    assert(woodOnOre && woodOnOre.correctForDrops === false, 'wooden pickaxe must not qualify for diamond_ore');
    assert(woodOnStone && woodOnStone.correctForDrops === true, 'wooden pickaxe must qualify for stone');
    assert(capLog.requiresCorrectToolForDrops === false, 'oak_log must not require a correct tool');
    assert(capOre.tools.some((t) => t.invSlot === null && t.baseDestroySpeed === 1), 'empty-hand candidate missing');
    ok('a.tool_capability', `diamond_ore needTool=${capOre.requiresCorrectToolForDrops} wooden.correct=${woodOnOre.correctForDrops} stones=${capOre.spec.id}`);

    const refused = await runtime.call('act__block', { op: 'mine', args: { target: { kind: 'cell', pos: ore } } });
    assert(refused.controlStatus === 'blocked', `expected blocked, got ${JSON.stringify(refused)}`);
    assert(refused.reason === 'precondition_failed', `expected precondition_failed, got ${refused.reason}`);
    assert(String(refused.reasonDetail ?? '').includes('no qualified tool'), `unexpected detail: ${refused.reasonDetail}`);
    const oreAfterRefusal = await blockAt(mfWorld, ore);
    assert(oreAfterRefusal?.id === 'minecraft:diamond_ore', `refused mine damaged the block: ${JSON.stringify(oreAfterRefusal)}`);
    ok('a.unqualified_refusal', `${refused.reason} :: ${refused.reasonDetail}`);

    await command(mf, `/give ${BOT} minecraft:iron_pickaxe 1`);
    await waitStore(runtime, () => (store.inventory?.value ?? []).some((s) => s.item === 'minecraft:iron_pickaxe'), 10000, 'iron pickaxe observation');
    const caps2 = await store.toolCapability([ore]);
    assert(!caps2.unknown, 'second toolCapability unknown');
    const ironOnOre = caps2.value.targets[0].tools.find((t) => t.invSlot !== null && t.correctForDrops === true);
    assert(ironOnOre, 'iron pickaxe must qualify for diamond_ore');
    const mined = await runtime.call('act__block', { op: 'mine', args: { target: { kind: 'cell', pos: ore } } });
    assert(mined.effectStatus === 'pass', `qualified mine failed: ${JSON.stringify(mined)}`);
    const oreGone = await blockAt(mfWorld, ore);
    assert(oreGone === null || oreGone.id === 'minecraft:air', `ore still present: ${JSON.stringify(oreGone)}`);
    const collected = await runtime.call('act__inv', { op: 'collect', args: { filter: 'minecraft:diamond', radius: 8 } });
    assert(collected.effectStatus === 'pass' || collected.controlStatus === 'completed', `collect failed: ${JSON.stringify(collected)}`);
    await waitFor(async () => (await inventory(mfWorld)).some((s) => s.item === 'minecraft:diamond'), 15000, 'diamond drop');
    ok('a.qualified_mine', 'diamond_ore -> air, dropped diamond collected');

    // ---------------------------------------------------------------- (b) water wading
    const wz = oz + 8;
    await command(mf, `/fill ${ox - 15} ${oy - 1} ${wz - 3} ${ox + 15} ${oy + 5} ${wz + 3} minecraft:air`);
    await command(mf, `/fill ${ox - 15} ${oy - 1} ${wz - 3} ${ox + 15} ${oy - 1} ${wz + 3} minecraft:stone`);
    // Sealed 1-wide corridor: the only route from west to east is the water trench, so the
    // pathfinder cannot satisfy the goal with a dry detour around the walls.
    await command(mf, `/fill ${ox - 12} ${oy} ${wz - 1} ${ox + 12} ${oy + 2} ${wz - 1} minecraft:stone`);
    await command(mf, `/fill ${ox - 12} ${oy} ${wz + 1} ${ox + 12} ${oy + 2} ${wz + 1} minecraft:stone`);
    await command(mf, `/fill ${ox - 12} ${oy} ${wz - 1} ${ox - 12} ${oy + 2} ${wz + 1} minecraft:stone`);
    await command(mf, `/fill ${ox + 12} ${oy} ${wz - 1} ${ox + 12} ${oy + 2} ${wz + 1} minecraft:stone`);
    await command(mf, `/fill ${ox - 2} ${oy} ${wz} ${ox + 2} ${oy} ${wz} minecraft:water`);
    await command(mf, `/tp ${BOT} ${ox - 9.5} ${oy} ${wz + 0.5}`);

    const bot = mf.bot;
    let blockAtCalls = 0;
    let badArgs = 0;
    let flooredErrors = 0;
    const originalBlockAt = bot.blockAt.bind(bot);
    bot.blockAt = (point, ...rest) => {
      blockAtCalls++;
      if (!point || typeof point.floored !== 'function') badArgs++;
      try {
        return originalBlockAt(point, ...rest);
      } catch (e) {
        if (String(e?.message ?? e).includes('floored')) flooredErrors++;
        throw e;
      }
    };
    const samples = [];
    const walkPromise = mf.motion.walk([ox + 6, oy, wz], { range: 1, thinkTimeoutMs: 5000, profile: { allowWater: true } });
    const sampler = (async () => {
      while (true) {
        const done = await Promise.race([walkPromise.then(() => true), sleep(60).then(() => false)]);
        try {
          samples.push(await selfPos(mfWorld));
        } catch {
          /* transient */
        }
        if (done) return;
      }
    })();
    const walked = await walkPromise;
    await sampler;
    bot.blockAt = originalBlockAt;
    assert(walked.accepted, `water walk failed: ${JSON.stringify(walked)}`);
    assert(blockAtCalls > 0, 'walk never queried bot.blockAt (pathfinder not exercised)');
    assert(badArgs === 0, `${badArgs} bot.blockAt calls received a non-Vec3 argument`);
    assert(flooredErrors === 0, `${flooredErrors} TypeError: point.floored is not a function`);
    const inWater = samples.filter((p) => p[0] >= ox - 2 && p[0] <= ox + 2 && Math.floor(p[2]) === wz);
    assert(inWater.length > 0, `path never crossed the water cells; samples=${JSON.stringify(samples.slice(0, 8))}`);
    const wp = await selfPos(mfWorld);
    assert(Math.abs(wp[0] - (ox + 6)) <= 1.6, `did not cross the channel: ${wp}`);
    ok('b.water_wading', `blockAt=${blockAtCalls} waterSamples=${inWater.length} end=${wp}`);

    // ---------------------------------------------------------------- (c) sneak placement
    const table = at(3, 0, -3);
    const above = at(3, 1, -3);
    await command(mf, `/setblock ${table.join(' ')} minecraft:crafting_table`);
    await command(mf, `/give ${BOT} minecraft:stone 8`);
    await command(mf, `/tp ${BOT} ${ox + 2.5} ${oy} ${oz - 2.5}`);
    await waitStore(runtime, () => {
      const t = store.blockAt(table);
      return !t?.unknown && t?.value?.id === 'minecraft:crafting_table'
        && (store.inventory?.value ?? []).some((s) => s.item === 'minecraft:stone');
    }, 15000, 'crafting table + stone observation');
    const placed = await runtime.call('act__block', {
      op: 'place',
      args: { target: { kind: 'cell', pos: above }, block: 'minecraft:stone', sneak: true },
    });
    assert(placed.effectStatus === 'pass', `sneak place failed: ${JSON.stringify(placed)}`);
    const aboveNow = await blockAt(mfWorld, above);
    assert(aboveNow?.id === 'minecraft:stone', `block not placed above table: ${JSON.stringify(aboveNow)}`);
    await sleep(600);
    const win = store.window?.value;
    assert(win && win.windowId === 0, `sneak placement opened a window: ${JSON.stringify(win)}`);
    ok('c.sneak_place', `placed on crafting_table, windowId=${win.windowId}`);

    await mf.session.leave();
    await runtime.stop();

    // ---------------------------------------------------------------- (d) client-mod nav
    client = new ClientModBodyAdapter();
    const cw = world(CLIENT);
    const cstate = await client.session.state();
    assert(cstate.connected, 'client-mod not connected');
    const cx = 260;
    const cy = 100;
    const cz = 200;

    await command(client, `/fill ${cx - 20} ${cy - 1} ${cz - 15} ${cx + 20} ${cy + 6} ${cz + 20} minecraft:air`);
    await command(client, `/fill ${cx - 20} ${cy - 1} ${cz - 15} ${cx + 20} ${cy - 1} ${cz + 20} minecraft:stone`);
    // Sealed 3x3 room; the only opening is a one-block-high gap in the +x wall.
    await command(client, `/fill ${cx - 1} ${cy} ${cz - 1} ${cx - 1} ${cy + 2} ${cz + 1} minecraft:stone`);
    await command(client, `/fill ${cx} ${cy} ${cz - 1} ${cx} ${cy + 2} ${cz - 1} minecraft:stone`);
    await command(client, `/fill ${cx} ${cy} ${cz + 1} ${cx} ${cy + 2} ${cz + 1} minecraft:stone`);
    await command(client, `/fill ${cx} ${cy + 1} ${cz} ${cx + 6} ${cy + 2} ${cz} minecraft:stone`);
    await command(client, `/fill ${cx} ${cy} ${cz - 1} ${cx + 6} ${cy + 2} ${cz - 1} minecraft:stone`);
    await command(client, `/fill ${cx} ${cy + 1} ${cz + 1} ${cx + 6} ${cy + 2} ${cz + 1} minecraft:stone`);
    await command(client, `/tp ${CLIENT} ${cx + 0.5} ${cy} ${cz + 0.5}`);
    await sleep(500);
    const blocked = await client.motion.walk([cx + 5, cy, cz], { range: 1, thinkTimeoutMs: 3000 });
    assert(!blocked.accepted, `1-high gap should be rejected: ${JSON.stringify(blocked)}`);
    assert(blocked.code === 'no_path', `expected no_path, got ${blocked.code}: ${blocked.detail}`);
    const stuck = await selfPos(cw);
    assert(Math.abs(stuck[0] - (cx + 0.5)) < 2 && Math.abs(stuck[2] - (cz + 0.5)) < 2, `body left the sealed room: ${stuck}`);
    ok('d.clearance_reject', `no_path :: ${blocked.detail}`);

    const rz = cz + 10;
    await command(client, `/fill ${cx - 6} ${cy - 1} ${rz - 2} ${cx + 21} ${cy + 4} ${rz + 2} minecraft:air`);
    await command(client, `/fill ${cx - 6} ${cy - 1} ${rz - 2} ${cx + 21} ${cy - 1} ${rz + 2} minecraft:stone`);
    // Seal the runway corridor so neighbouring water cannot flow back into the path.
    await command(client, `/fill ${cx - 6} ${cy} ${rz - 1} ${cx + 21} ${cy + 2} ${rz - 1} minecraft:stone`);
    await command(client, `/fill ${cx - 6} ${cy} ${rz + 1} ${cx + 21} ${cy + 2} ${rz + 1} minecraft:stone`);
    await command(client, `/effect give ${CLIENT} minecraft:saturation 100 10 true`);
    await command(client, `/tp ${CLIENT} ${cx - 5.5} ${cy} ${rz + 0.5}`);
    await sleep(500);
    const runway = [];
    const sprintPromise = client.motion.walk([cx + 17, cy, rz], { range: 1, thinkTimeoutMs: 3000, profile: { allowSprint: true, maxDrop: 1 } });
    const sprintSampler = (async () => {
      while (true) {
        const done = await Promise.race([sprintPromise.then(() => true), sleep(100).then(() => false)]);
        try {
          runway.push({ t: Date.now(), p: await selfPos(cw) });
        } catch {
          /* transient */
        }
        if (done) return;
      }
    })();
    const sprinted = await sprintPromise;
    await sprintSampler;
    assert(sprinted.accepted, `runway walk failed: ${JSON.stringify(sprinted)}`);
    const end = runway[runway.length - 1];
    assert(end && Math.abs(end.p[0] - (cx + 17)) <= 1.6, `runway target not reached: ${JSON.stringify(end)}`);
    let maxStall = 0;
    let maxSpeed = 0;
    for (let i = 1; i < runway.length; i++) {
      const dt = runway[i].t - runway[i - 1].t;
      const d = Math.hypot(runway[i].p[0] - runway[i - 1].p[0], runway[i].p[2] - runway[i - 1].p[2]);
      if (dt > 0) maxSpeed = Math.max(maxSpeed, (d / dt) * 1000);
      if (d < 0.05 && i < runway.length - 1) maxStall = Math.max(maxStall, dt);
    }
    assert(maxStall < 600, `walk stalled for ${maxStall}ms on a clear runway`);
    assert(maxSpeed > 4.0, `did not sprint (max ${maxSpeed.toFixed(2)} blocks/s)`);
    ok('d.sprint_runway', `samples=${runway.length} maxSpeed=${maxSpeed.toFixed(2)}b/s maxStall=${maxStall}ms`);

    console.log('STAGE A PROBES PASS');
  } finally {
    try {
      await client?.close();
    } catch {
      /* ignore */
    }
    try {
      await runtime.stop();
    } catch {
      /* ignore */
    }
    rmSync(tmp, { recursive: true, force: true });
  }
}

if (!ENABLED) {
  console.error('stageA-probes: set MCAGENT_CONFORMANCE=1 with the server and client running');
  process.exit(2);
}

main().catch((e) => {
  console.error('FAIL', e?.stack ?? String(e));
  process.exit(1);
});
