#!/usr/bin/env node
// Live observer smoke test. Requires a running Fabric dev server with the mcagent mod
// (tools/server-up.sh) and the ops entry for username "Agent" (already in run/ops.json).
//
//   node tests/integration/observer-live.smoke.mjs
//
// Covers: /health, /snapshot (pos + spec.props on a top slab), /raycast (hit, face,
// out-of-range), /recipes (crafting + fuel ticks), /stream (self_tick, inventory_changed,
// block_changed furnace lit true->false, entity_delta spawn).

import { createRequire } from 'node:module';
import { SseDecoder } from '../../packages/foundation/dist/index.js';

const require = createRequire(import.meta.url);
const mineflayer = require('../../packages/adapters/mineflayer/node_modules/mineflayer');

const BASE = process.env.MCAGENT_OBSERVER ?? 'http://127.0.0.1:8765';
const HOST = process.env.MCAGENT_HOST ?? '127.0.0.1';
const PORT = Number(process.env.MCAGENT_PORT ?? 25565);
const USER = process.env.MCAGENT_USER ?? 'Agent';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function fail(msg, extra) {
  console.error(`FAIL ${msg}${extra === undefined ? '' : ' :: ' + JSON.stringify(extra)}`);
  // Open bot/socket handles would otherwise keep the process alive until the outer timeout.
  process.exit(1);
}

function ok(msg) {
  console.log(`ok   ${msg}`);
}

async function get(path) {
  const res = await fetch(BASE + path);
  if (!res.ok) fail(`GET ${path} -> ${res.status}`);
  return res.json();
}

async function post(path, body) {
  const res = await fetch(BASE + path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!res.ok) fail(`POST ${path} -> ${res.status}`);
  return res.json();
}

async function waitHealth(timeoutMs = 180_000) {
  const deadline = Date.now() + timeoutMs;
  let last = '';
  while (Date.now() < deadline) {
    try {
      const h = await get('/health');
      if (h.ok) return h;
      last = JSON.stringify(h);
    } catch (e) {
      last = String(e?.message ?? e);
    }
    await sleep(1000);
  }
  fail('observer did not come up', last);
}

async function main() {
  const health = await waitHealth();
  ok(`health server_tick=${health.server_tick} epoch=${health.event_epoch}`);

  const bot = mineflayer.createBot({ host: HOST, port: PORT, username: USER, auth: 'offline', version: '1.20.1' });
  bot.on('error', (e) => console.error('bot error:', e?.message ?? e));
  bot.on('kicked', (r) => console.error('bot kicked:', JSON.stringify(r)));
  await new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('bot spawn timeout')), 90_000);
    bot.once('spawn', () => {
      clearTimeout(t);
      resolve();
    });
  });
  await sleep(1500);
  const p = bot.entity.position.floored();
  ok(`bot spawned at ${p.x},${p.y},${p.z}`);

  // Regression: non-block frames consume seq, so a gap before the first block change must
  // not be reported as an expired cursor while nothing has been evicted yet.
  bot.chat(`/give ${USER} minecraft:stone 1`);
  await sleep(500);
  const gap = [p.x - 3, p.y + 2, p.z];
  // Force a known state first: setblock on an already-stone cell is a no-op and emits nothing.
  bot.chat(`/setblock ${gap[0]} ${gap[1]} ${gap[2]} minecraft:air`);
  await sleep(300);
  bot.chat(`/setblock ${gap[0]} ${gap[1]} ${gap[2]} minecraft:stone`);
  await sleep(500);
  const ev = await get(`/events?epoch=${health.event_epoch}&seq=0&max=2048`);
  if (ev.reset_required !== false) fail('/events reported reset for a seq gap with no eviction', ev);
  if (!Array.isArray(ev.events) || ev.events.length === 0) fail('/events returned no block change after the gap', ev);
  if (!(ev.events[0].seq > 1)) fail('no seq gap before the first block change; regression not exercised', ev.events[0]);
  if (ev.has_more !== false) fail('/events has_more should ignore non-block seq numbers', ev);
  ok(`events: gap before first block change (block seq ${ev.events[0].seq}) is not a reset`);
  const aheadEvents = await get(`/events?epoch=${health.event_epoch}&seq=999999`);
  if (aheadEvents.reset_required !== true) fail('/events accepted a future cursor', aheadEvents);
  ok('events: future cursor is rejected like /stream');

  // Clear a box above the feet so the raycast scene is deterministic, then place the slab.
  const [sx, sy, sz] = [p.x + 3, p.y, p.z];
  const [fx, fy, fz] = [p.x + 5, p.y, p.z];
  bot.chat(`/fill ${p.x - 1} ${p.y} ${p.z - 1} ${p.x + 7} ${p.y + 4} ${p.z + 3} minecraft:air`);
  await sleep(400);
  bot.chat(`/setblock ${sx} ${sy} ${sz} minecraft:oak_slab[type=bottom]`);
  await sleep(400);

  const snap = await post('/snapshot', {
    player: USER,
    scope: { kind: 'box', min: [sx, sy, sz], max: [sx, sy, sz] },
    want: ['self', 'blocks'],
    include_props: true,
  });
  if (!snap.self || !Array.isArray(snap.self.pos) || !Array.isArray(snap.self.feet_cell)) {
    fail('snapshot self missing pos/feet_cell', snap.self);
  }
  if (typeof snap.self.block_light !== 'number' || typeof snap.self.sky_light !== 'number') {
    fail('snapshot self missing light layers', snap.self);
  }
  const slab = (snap.blocks ?? []).find((b) => b.pos?.[0] === sx && b.pos?.[1] === sy && b.pos?.[2] === sz);
  if (!slab) fail('snapshot did not return the slab block', snap.blocks);
  if (slab.spec?.id !== 'minecraft:oak_slab') fail('slab id mismatch', slab);
  if (slab.spec?.props?.type !== 'bottom') fail('slab props.type !== bottom (props missing or wrong)', slab);
  ok('snapshot blocks carry pos + spec.props (bottom slab)');

  // Raycast: centre hit, then the same target with the reported face, then an out-of-range target.
  const hit1 = await post('/raycast', { player: USER, target_pos: [sx, sy, sz], max_distance: 8 });
  if (!hit1.block || hit1.block.pos?.[0] !== sx || hit1.clear_to_target !== true) {
    fail('raycast centre hit failed', hit1);
  }
  const face = hit1.block.face;
  const hit2 = await post('/raycast', { player: USER, target_pos: [sx, sy, sz], face, max_distance: 8 });
  if (hit2.clear_to_target !== true || hit2.block?.face !== face) {
    fail('raycast face check failed', { face, hit2 });
  }
  const hitUp = await post('/raycast', { player: USER, target_pos: [sx, sy, sz], face: 'up', max_distance: 8 });
  if (hitUp.block?.face !== 'up' || hitUp.clear_to_target !== true) {
    fail('raycast missed the top face of a bottom slab (real shape not used)', hitUp);
  }
  const far = await post('/raycast', { player: USER, target_pos: [p.x + 40, p.y, p.z], max_distance: 8 });
  if (far.clear_to_target !== false) fail('raycast out-of-range target reported clear', far);
  ok('raycast: hit, face match, bottom-slab up face, out-of-range rejected');

  const recipes = await post('/recipes', { item: 'minecraft:crafting_table', include_smelting: true });
  if (!Array.isArray(recipes.recipes) || recipes.recipes.length === 0) fail('no crafting_table recipes', recipes);
  if (recipes.fuel_ticks['minecraft:coal'] !== 1600) fail('coal fuel ticks wrong', recipes.fuel_ticks['minecraft:coal']);
  if (recipes.fuel_ticks['minecraft:oak_sapling'] !== 100) fail('sapling fuel ticks wrong', recipes.fuel_ticks['minecraft:oak_sapling']);
  const smelt = recipes.recipes.find((r) => r.kind === 'smelting');
  if (recipes.recipes.some((r) => r.requires_table === undefined)) fail('recipe missing requires_table');
  ok(`recipes: ${recipes.recipes.length} entries, fuel table ok${smelt ? ', smelting present' : ''}`);

  const tags = await get('/tags');
  if (!tags.items || !Array.isArray(tags.items['minecraft:logs'])) fail('tags missing item tag table', Object.keys(tags));
  ok('tags: blocks/entities/items present');

  // Hard invariant (spec §1.1): the authoritative observer never reveals buried blocks,
  // even when `exposed_only` is omitted or `block_ids` is supplied as an x-ray attempt.
  const [ex, ey, ez] = [p.x + 12, p.y + 5, p.z + 6];
  bot.chat(`/fill ${ex - 1} ${ey - 2} ${ez - 1} ${ex + 3} ${ey + 3} ${ez + 3} minecraft:air`);
  await sleep(500);
  // Take the cursor after clearing, so only the cube fill is under test (the clear of a
  // previous run's cube is itself a legitimate surface change).
  const beforeFill = await get(`/events?epoch=${health.event_epoch}&seq=0&max=2048`);
  const fillCursor = beforeFill.cursor.seq;
  bot.chat(`/fill ${ex} ${ey} ${ez} ${ex + 2} ${ey + 2} ${ez + 2} minecraft:stone`);
  await sleep(500);
  const center = [ex + 1, ey + 1, ez + 1];
  const buried = await post('/snapshot', {
    player: USER,
    scope: { kind: 'box', min: center, max: center },
    want: ['blocks'],
  });
  if ((buried.blocks ?? []).length !== 0) fail('snapshot leaked a buried block without exposed_only', buried.blocks);
  const buriedById = await post('/snapshot', {
    player: USER,
    scope: { kind: 'box', min: center, max: center },
    want: ['blocks'],
    filters: { block_ids: ['minecraft:stone'] },
  });
  if ((buriedById.blocks ?? []).length !== 0) fail('block_ids bypassed the surface filter', buriedById.blocks);
  const cube = await post('/snapshot', {
    player: USER,
    scope: { kind: 'box', min: [ex, ey, ez], max: [ex + 2, ey + 2, ez + 2] },
    want: ['blocks'],
  });
  const shell = (cube.blocks ?? []).filter((b) => b.spec?.id === 'minecraft:stone');
  const leakedCenter = shell.find((b) => b.pos?.[0] === center[0] && b.pos?.[1] === center[1] && b.pos?.[2] === center[2]);
  if (leakedCenter) fail('snapshot leaked the buried cube centre', leakedCenter);
  if (shell.length !== 26) fail(`expected 26 exposed cells of a 3x3x3 shell, got ${shell.length}`, shell.length);
  if (!shell.every((b) => b.exposed === true)) fail('snapshot returned a cell without exposed=true', shell.find((b) => b.exposed !== true));
  // The event stream is an observation too: the buried centre's coordinates must not leak.
  const fillEvents = await get(`/events?epoch=${health.event_epoch}&seq=${fillCursor}&max=2048`);
  const atCenter = (e) => e.pos?.[0] === center[0] && e.pos?.[1] === center[1] && e.pos?.[2] === center[2];
  if ((fillEvents.events ?? []).some(atCenter)) fail('event log leaked the buried cube centre', fillEvents.events.find(atCenter));
  if (!(fillEvents.events ?? []).some((e) => e.pos?.[0] >= ex && e.pos?.[0] <= ex + 2 && e.pos?.[1] >= ey && e.pos?.[2] >= ez && e.pos?.[2] <= ez + 2)) {
    fail('event log omitted the exposed shell changes; leak assertion would be vacuous');
  }
  // A far-away box must report unloaded coverage instead of forcing chunk generation.
  const farMin = [p.x + 20000, p.y, p.z + 20000];
  const farBox = await post('/snapshot', {
    player: USER,
    scope: { kind: 'box', min: farMin, max: [farMin[0] + 2, farMin[1] + 2, farMin[2] + 2] },
    want: ['self', 'blocks'],
  });
  if (farBox.coverage?.loaded !== false) fail('far unloaded box reported coverage.loaded != false', farBox.coverage);
  if ((farBox.blocks ?? []).length !== 0) fail('far unloaded box returned blocks', farBox.blocks?.length);
  ok('snapshot: buried centre hidden (default and block_ids); shell events only; unloaded box not scanned');

  // Subscribe once; every frame below is asserted against this stream.
  const ac = new AbortController();
  const res = await fetch(`${BASE}/stream?player=${encodeURIComponent(USER)}`, { signal: ac.signal });
  if (!res.ok || !res.body) fail(`stream -> ${res.status}`);
  const frames = [];
  const decoder = new SseDecoder();
  const reader = res.body.getReader();
  const pump = (async () => {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return;
      for (const ev of decoder.push(Buffer.from(value).toString('utf8'))) frames.push(ev);
    }
  })();
  await sleep(600);

  // Player routing: a second bot must not leak its self_tick into Agent's stream.
  const bot2 = mineflayer.createBot({ host: HOST, port: PORT, username: 'Setup', auth: 'offline', version: '1.20.1' });
  await new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('second bot spawn timeout')), 60_000);
    bot2.once('spawn', () => {
      clearTimeout(t);
      resolve();
    });
  });
  bot.chat(`/tp Setup ${p.x + 20} ${p.y} ${p.z}`);
  bot.chat('/give Setup minecraft:dirt 1');
  const gaveUp = Date.now() + 4000;
  let setupHasDirt = false;
  while (Date.now() < gaveUp) {
    if (bot2.inventory.items().some((i) => i.name === 'dirt')) {
      setupHasDirt = true;
      break;
    }
    await sleep(150);
  }
  if (!setupHasDirt) fail('give Setup dirt did not take effect; isolation assertion would be vacuous');
  await sleep(800);
  const mark = frames.length;
  await sleep(1200);
  const agentPos = bot.entity.position;
  const leaked = frames
    .slice(mark)
    .filter((f) => f.event === 'self_tick')
    .map((f) => JSON.parse(f.data))
    .filter((d) => Math.hypot(d.self.pos[0] - agentPos.x, d.self.pos[2] - agentPos.z) > 8);
  if (leaked.length > 0) fail('stream leaked another player\'s self_tick', leaked[0].self.pos);
  const dirtLeak = frames
    .filter((f) => f.event === 'inventory_changed')
    .map((f) => JSON.parse(f.data))
    .filter((d) => JSON.stringify(d.slot_diffs ?? []).includes('minecraft:dirt'));
  if (dirtLeak.length > 0) fail('stream leaked another player\'s inventory_changed', dirtLeak[0]);
  ok('stream: player routing isolates self_tick and inventory_changed');

  // Structural surface invalidation: a sealed 1-cell cavity changes the exposure of six
  // neighbours without changing any of them. The server must signal it without leaking
  // the buried cell's spec, and a fresh snapshot must converge the shell.
  const [qx, qy, qz] = [p.x + 26, p.y + 6, p.z + 10];
  bot.chat(`/fill ${qx - 1} ${qy - 1} ${qz - 1} ${qx + 5} ${qy + 5} ${qz + 5} minecraft:air`);
  await sleep(400);
  bot.chat(`/fill ${qx} ${qy} ${qz} ${qx + 4} ${qy + 4} ${qz + 4} minecraft:stone`);
  await sleep(600);
  const cavity = [qx + 2, qy + 2, qz + 2];
  const six = [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]]
    .map(([dx, dy, dz]) => [cavity[0] + dx, cavity[1] + dy, cavity[2] + dz]);
  const cavitySnapshot = () => post('/snapshot', {
    player: USER,
    scope: {
      kind: 'box',
      min: [cavity[0] - 1, cavity[1] - 1, cavity[2] - 1],
      max: [cavity[0] + 1, cavity[1] + 1, cavity[2] + 1],
    },
    want: ['blocks'],
  });
  const beforeDig = await cavitySnapshot();
  if ((beforeDig.blocks ?? []).length !== 0) fail('sealed cavity neighbours exposed before digging', beforeDig.blocks);
  const markDig = frames.length;
  bot.chat(`/setblock ${cavity[0]} ${cavity[1]} ${cavity[2]} minecraft:air`);
  await sleep(700);
  const dirtyDig = frames.slice(markDig).find((f) => f.event === 'stream_reset' && JSON.parse(f.data).reason === 'surface_dirty');
  if (!dirtyDig) fail('digging a sealed cavity emitted no surface_dirty signal', frames.slice(markDig).map((f) => f.event));
  const afterDig = await cavitySnapshot();
  const dug = new Set((afterDig.blocks ?? []).map((b) => b.pos.join(',')));
  for (const n of six) if (!dug.has(n.join(','))) fail('snapshot did not expose a cavity neighbour after digging', { n, count: afterDig.blocks?.length });
  const markFill = frames.length;
  bot.chat(`/setblock ${cavity[0]} ${cavity[1]} ${cavity[2]} minecraft:stone`);
  await sleep(700);
  const dirtyFill = frames.slice(markFill).find((f) => f.event === 'stream_reset' && JSON.parse(f.data).reason === 'surface_dirty');
  if (!dirtyFill) fail('filling a sealed cavity emitted no surface_dirty signal', frames.slice(markFill).map((f) => f.event));
  const afterFill = await cavitySnapshot();
  if ((afterFill.blocks ?? []).length !== 0) fail('cavity neighbours still exposed after refilling', afterFill.blocks);
  ok('stream: sealed cavity dig/fill emits surface_dirty and the shell snapshot converges');

  // Same-tick batch: a hidden diamond removed together with its neighbours must not leak
  // its old spec through /events or the SSE stream, yet the newly exposed shell must update.
  const [bx, by, bz] = [qx + 12, qy, qz];
  const bc = [bx + 3, by + 3, bz + 3];
  const bwall = [bx + 1, by + 3, bz + 3];
  bot.chat(`/fill ${bx - 1} ${by - 1} ${bz - 1} ${bx + 7} ${by + 7} ${bz + 7} minecraft:air`);
  await sleep(400);
  bot.chat(`/fill ${bx} ${by} ${bz} ${bx + 6} ${by + 6} ${bz + 6} minecraft:stone`);
  await sleep(700);
  const wallBefore = await post('/snapshot', {
    player: USER,
    scope: { kind: 'box', min: bwall, max: bwall },
    want: ['blocks'],
  });
  if ((wallBefore.blocks ?? []).length !== 0) fail('batch cavity wall exposed before excavation', wallBefore.blocks);
  const batchCursor = await get(`/events?epoch=${health.event_epoch}&seq=0&max=2048`);
  bot.chat(`/setblock ${bc[0]} ${bc[1]} ${bc[2]} minecraft:diamond_ore`);
  await sleep(300);
  const markBatch = frames.length;
  bot.chat(`/fill ${bc[0] - 1} ${bc[1] - 1} ${bc[2] - 1} ${bc[0] + 1} ${bc[1] + 1} ${bc[2] + 1} minecraft:air`);
  await sleep(800);
  const dirtyBatch = frames.slice(markBatch).find((f) => f.event === 'stream_reset' && JSON.parse(f.data).reason === 'surface_dirty');
  if (!dirtyBatch) fail('same-tick batch excavation emitted no surface_dirty signal', frames.slice(markBatch).map((f) => f.event));
  const batchEvents = await get(`/events?epoch=${health.event_epoch}&seq=${batchCursor.cursor.seq}&max=2048`);
  const leakedOre = (batchEvents.events ?? []).find((e) => e.before?.id === 'minecraft:diamond_ore' || e.after?.id === 'minecraft:diamond_ore');
  if (leakedOre) fail('batch excavation leaked the buried diamond spec', leakedOre);
  const wallAfter = await post('/snapshot', {
    player: USER,
    scope: { kind: 'box', min: bwall, max: bwall },
    want: ['blocks'],
  });
  if (!(wallAfter.blocks ?? []).some((b) => b.pos.join(',') === bwall.join(','))) {
    fail('snapshot did not expose the new cavity wall after the batch', wallAfter.blocks);
  }
  ok('stream: same-tick buried batch emits surface_dirty; no old spec leaks, shell converges');

  // Submit a furnace that will light and burn out (sapling: 100 ticks).
  bot.chat(`/setblock ${fx} ${fy} ${fz} minecraft:furnace`);
  await sleep(400);
  bot.chat(`/item replace block ${fx} ${fy} ${fz} container.0 with minecraft:raw_iron 1`);
  bot.chat(`/item replace block ${fx} ${fy} ${fz} container.1 with minecraft:oak_sapling 1`);
  bot.chat(`/give ${USER} minecraft:stone 1`);
  bot.chat(`/summon minecraft:pig ${p.x + 6} ${p.y} ${p.z + 2}`);

  const deadline = Date.now() + 14_000;
  const has = (pred) => frames.some(pred);
  while (Date.now() < deadline) {
    const litFlip = has((f) => {
      if (f.event !== 'block_changed') return false;
      try {
        const d = JSON.parse(f.data);
        return d.pos?.[0] === fx && d.pos?.[1] === fy && d.pos?.[2] === fz
          && d.before?.props?.lit === 'true' && d.after?.props?.lit === 'false';
      } catch {
        return false;
      }
    });
    const pig = has((f) => {
      if (f.event !== 'entity_delta') return false;
      try {
        const d = JSON.parse(f.data);
        return (d.spawned ?? []).some((e) => e.type === 'minecraft:pig');
      } catch {
        return false;
      }
    });
    if (litFlip && pig && has((f) => f.event === 'self_tick') && has((f) => f.event === 'inventory_changed')) break;
    await sleep(250);
  }

  const kinds = new Set(frames.map((f) => f.event));
  if (!kinds.has('self_tick')) fail('no self_tick frame', [...kinds]);
  if (!kinds.has('inventory_changed')) fail('no inventory_changed frame', [...kinds]);
  if (!kinds.has('entity_delta')) fail('no entity_delta frame', [...kinds]);
  if (!kinds.has('block_changed')) fail('no block_changed frame', [...kinds]);
  const lit = frames
    .filter((f) => f.event === 'block_changed')
    .map((f) => JSON.parse(f.data))
    .find((d) => d.pos?.[0] === fx && d.before?.props?.lit === 'true' && d.after?.props?.lit === 'false');
  if (!lit) fail('furnace lit true->false frame missing', [...kinds]);
  if (!lit.dimension) fail('block_changed frame missing dimension', lit);
  const selfTick = JSON.parse(frames.find((f) => f.event === 'self_tick').data);
  if (!selfTick.self?.pos || typeof selfTick.self?.air_pct !== 'number') fail('self_tick payload incomplete', selfTick);
  const seqs = frames
    .map((f) => {
      try {
        return JSON.parse(f.data).seq;
      } catch {
        return undefined;
      }
    })
    .filter((v) => typeof v === 'number');
  for (let i = 1; i < seqs.length; i++) {
    if (seqs[i] <= seqs[i - 1]) fail('stream seq is not strictly increasing', { prev: seqs[i - 1], cur: seqs[i] });
  }
  ok(`stream: ${frames.length} frames, seq ${seqs[0]}..${seqs[seqs.length - 1]} strictly increasing`);
  ok('stream: furnace lit true->false, entity_delta, inventory_changed');

  // Reconnect with the last block seq minus one: the server must replay the missed frame
  // before live frames, so a dropped connection cannot silently forget block changes.
  const lastBlockSeq = frames
    .filter((f) => f.event === 'block_changed')
    .map((f) => JSON.parse(f.data).seq)
    .pop();
  const replayAc = new AbortController();
  const replayRes = await fetch(
    `${BASE}/stream?player=${encodeURIComponent(USER)}&epoch=${health.event_epoch}&seq=${lastBlockSeq - 1}`,
    { signal: replayAc.signal },
  );
  if (!replayRes.ok || !replayRes.body) fail(`replay stream -> ${replayRes.status}`);
  const replayFrames = [];
  const replayDecoder = new SseDecoder();
  const replayReader = replayRes.body.getReader();
  const replayPump = (async () => {
    for (;;) {
      const { value, done } = await replayReader.read();
      if (done) return;
      for (const ev of replayDecoder.push(Buffer.from(value).toString('utf8'))) replayFrames.push(ev);
    }
  })();
  await sleep(1500);
  replayAc.abort();
  await replayPump.catch(() => {});
  const replayed = replayFrames
    .filter((f) => f.event === 'block_changed')
    .map((f) => JSON.parse(f.data))
    .find((d) => d.seq === lastBlockSeq);
  if (!replayed) fail('reconnect with (epoch, seq) did not replay the missed block frame', replayFrames.slice(0, 8).map((f) => f.event));
  ok(`stream: reconnect from seq ${lastBlockSeq - 1} replayed the missed block frame`);

  // Default dimension must come from the player, not a hard-coded overworld.
  bot.chat('/execute in minecraft:the_nether run tp Agent 0 100 0');
  await sleep(2500);
  const dimSnap = await post('/snapshot', { player: USER, want: ['self'] });
  if (dimSnap.self?.dimension !== 'minecraft:the_nether') {
    fail('snapshot default dimension is not the player dimension', dimSnap.self?.dimension);
  }
  ok('snapshot: default dimension follows the player');
  bot.chat(`/execute in minecraft:overworld run tp Agent ${p.x} ${p.y} ${p.z}`);
  await sleep(1500);

  ac.abort();
  await pump.catch(() => {});
  bot2.quit();
  bot.quit();
  await sleep(300);
  console.log('SMOKE PASS');
}

main().catch((e) => {
  console.error(e?.stack ?? e);
  process.exit(1);
});
