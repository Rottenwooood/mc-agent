// world-v2 integration smoke: a fake observer speaks the real wire protocol, while the
// real adapter + EventBus + WorldStore + StateDiffEngine + ObservationProjector run.
//
//   npx tsc -b && node tests/integration/world-v2.smoke.mjs

import http from 'node:http';
import { ObserverWorldPort } from '../../packages/adapters/observer/dist/index.js';
import {
  EventBus,
  ObservationProjector,
  StateDiffEngine,
  WorldStore,
} from '../../packages/world/dist/v2/index.js';
import { isUnknown } from '../../packages/schema/dist/index.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const BASE = 'http://127.0.0.1';

function fail(message, extra) {
  console.error(`FAIL ${message}${extra === undefined ? '' : ' :: ' + JSON.stringify(extra)}`);
  process.exit(1);
}
function ok(message) {
  console.log(`ok   ${message}`);
}

const wireSelf = (over = {}) => ({
  pos: [0.5, 64, 0.5],
  feet_cell: [0, 64, 0],
  eye_height: 1.62,
  vel: [0, 0, 0],
  yaw: 0,
  pitch: 0,
  facing: 'south',
  dimension: 'minecraft:overworld',
  biome: 'minecraft:plains',
  day_time: 6000,
  weather: 'clear',
  hp: 20,
  max_hp: 20,
  food: 20,
  air: 300,
  max_air: 300,
  air_pct: 100,
  block_light: 0,
  sky_light: 15,
  light: 15,
  on_ground: true,
  in_lava: false,
  in_water: false,
  sneaking: false,
  game_mode: 'survival',
  attack_cooldown: 1,
  window_id: 0,
  window_type: 'minecraft:inventory',
  main_hand: { item: 'minecraft:iron_pickaxe', count: 1, damage: 10, max_damage: 250 },
  off_hand: null,
  effects: [],
  ...over,
});

const removed = new Set();
const removedKey = (p) => p.join(',');

function floorCells() {
  const cells = [];
  for (let x = -30; x <= 30; x++) {
    for (let z = -30; z <= 30; z++) {
      if (removed.has(removedKey([x, 64, z]))) continue;
      cells.push({ pos: [x, 64, z], spec: { id: 'minecraft:stone' }, exposed: true });
    }
  }
  for (const extra of [
    { pos: [3, 64, 0], spec: { id: 'minecraft:diamond_ore' } },
    { pos: [-3, 64, -1], spec: { id: 'minecraft:oak_log' } },
    { pos: [0, 64, 3], spec: { id: 'minecraft:water', fluid: { amount: 8, falling: false, source: true } } },
    { pos: [2, 64, -2], spec: { id: 'minecraft:crafting_table' } },
  ]) {
    if (!removed.has(removedKey(extra.pos))) cells.push({ ...extra, exposed: true });
  }
  return cells;
}

const server = http.createServer((req, res) => {
  const url = req.url ?? '/';
  const send = (body) => {
    const bytes = Buffer.from(JSON.stringify(body));
    res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': String(bytes.length) });
    res.end(bytes);
  };
  if (url === '/health') {
    send({ ok: true, server_tick: 100, mc: '1.20.1', mod_version: 'smoke', event_epoch: 1, event_seq: 0 });
    return;
  }
  if (url === '/tags') {
    send({
      ok: true,
      server_tick: 100,
      blocks: {
        'minecraft:fire': ['minecraft:fire'],
        'minecraft:campfires': ['minecraft:campfire'],
        'minecraft:wither_immune': ['minecraft:bedrock'],
      },
      entities: {},
      items: { 'minecraft:logs': ['minecraft:oak_log'] },
    });
    return;
  }
  if (url === '/snapshot') {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      const tick = 100;
      if ((body.want ?? []).includes('blocks')) {
        const scope = body.scope ?? {};
        const min = scope.kind === 'box' ? scope.min : [-24, 48, -24];
        const max = scope.kind === 'box' ? scope.max : [24, 80, 24];
        const blocks = floorCells().filter(
          (c) => c.pos[0] >= min[0] && c.pos[0] <= max[0] && c.pos[1] >= min[1] && c.pos[1] <= max[1] && c.pos[2] >= min[2] && c.pos[2] <= max[2],
        );
        send({
          ok: true,
          snapshot_seq: 1,
          server_tick: tick,
          dimension: 'minecraft:overworld',
          revision: 0,
          coverage: { loaded: true, truncated: false, boxes: [min, max] },
          blocks,
          block_count: blocks.length,
        });
        return;
      }
      send({
        ok: true,
        snapshot_seq: 1,
        server_tick: tick,
        dimension: 'minecraft:overworld',
        revision: 0,
        coverage: { loaded: true, truncated: false, boxes: [[0, 64, 0], [0, 64, 0]] },
        self: wireSelf(),
        inventory: [
          { inv_slot: 0, item: 'minecraft:iron_pickaxe', count: 1, damage: 10, max_damage: 250 },
          { inv_slot: 9, item: 'minecraft:stone', count: 24 },
        ],
        window: { window_id: 0, type: 'minecraft:inventory', carried: null, slots: [] },
        entities: [
          { id: 7, type: 'minecraft:zombie', pos: [3, 64, 0], vel: [0, 0, 0], yaw: 0, pitch: 0, hp: 20, max_hp: 20, hostile: true, projectile: false, on_ground: true },
          { id: 8, type: 'minecraft:item', pos: [1, 64, 1], vel: [0, 0, 0], yaw: 0, pitch: 0, hostile: false, projectile: false, on_ground: true, item_drop: { item: 'minecraft:dirt', count: 2 } },
        ],
      });
    });
    return;
  }
  if (url.startsWith('/stream')) {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
    const sse = (event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    sse('stream_reset', { epoch: 1, seq: 0, reason: 'subscribed' });
    sse('self_tick', { tick: 101, dimension: 'minecraft:overworld', self: wireSelf({ pos: [0.5, 64, 0.5] }) });
    removed.add(removedKey([0, 64, 0]));
    sse('block_changed', { seq: 1, tick: 101, dimension: 'minecraft:overworld', pos: [0, 64, 0], before: { id: 'minecraft:stone' }, after: { id: 'minecraft:air' }, actor: 'Agent' });
    sse('inventory_changed', { seq: 2, tick: 101, slot_diffs: [{ inv_slot: 9, before: { item: 'minecraft:stone', count: 24 }, after: { item: 'minecraft:stone', count: 23 } }] });
    sse('window_changed', { seq: 3, tick: 101, window: { window_id: 3, type: 'minecraft:furnace', carried: null, slots: [], furnace: { lit_time: 100, lit_duration: 200, cooking_progress: 40, cooking_total_time: 200 } } });
    sse('entity_delta', { seq: 4, tick: 101, dimension: 'minecraft:overworld', spawned: [], updated: [], removed: [8] });
    let liveTick = 101;
    const heartbeat = setInterval(() => {
      liveTick += 1;
      sse('self_tick', { tick: liveTick, dimension: 'minecraft:overworld', self: wireSelf() });
    }, 50);
    req.on('close', () => clearInterval(heartbeat));
    setTimeout(() => {
      removed.add(removedKey([1, 64, 0]));
      sse('block_changed', { seq: 5, tick: 102, dimension: 'minecraft:overworld', pos: [1, 64, 0], before: { id: 'minecraft:stone' }, after: { id: 'minecraft:air' }, actor: 'Agent' });
    }, 300);
    // Keep the stream open; the adapter closes it on abort.
    req.on('close', () => {});
    return;
  }
  res.writeHead(404).end();
});

await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const port = server.address().port;
const worldPort = new ObserverWorldPort({ config: { baseUrl: `${BASE}:${port}`, timeoutMs: 2000 } });
const bus = new EventBus(worldPort, { retryMs: 50 });
const store = new WorldStore(worldPort, bus);
const diff = new StateDiffEngine(store);
const projector = new ObservationProjector(store);

try {
  await store.bootstrap();
  if (!store.self) fail('bootstrap produced no self');
  if (store.inventory?.value.find((s) => s.invSlot === 9)?.count !== 24) fail('bootstrap inventory mismatch');
  ok('bootstrap: self/inventory/window/entities/tags + shell');

  bus.start();
  await sleep(250);
  if (store.inventory?.value.find((s) => s.invSlot === 9)?.count !== 23) fail('inventory_changed not applied');
  if (store.entities.has(8)) fail('entity_delta removal not applied');
  if (store.window?.value.windowId !== 3) fail('window_changed not applied');
  if (store.activeShell?.get([0, 64, 0])) fail('shell did not remove the mined cell');
  ok('stream: self/inventory/window/entity/shell updated');

  const checkpoint = diff.checkpoint();
  await sleep(450);
  const delta = diff.diff(checkpoint);
  if (!delta.blocks.changes.some((c) => c.pos[0] === 1 && c.pos[1] === 64 && c.pos[2] === 0)) {
    fail('diff missed the delayed block change', delta.blocks.changes);
  }
  ok(`diff: ${delta.blocks.changes.length} block change(s), span ${delta.span.fromTick}..${delta.span.toTick}`);

  const hud = projector.buildHud();
  if (JSON.stringify(hud).length > 600) fail('HUD exceeds 600 chars');
  if (hud.threats[0]?.id !== 7) fail('HUD threat missing', hud.threats);
  ok(`hud: ${JSON.stringify(hud).length} chars, threat=${hud.threats[0]?.type}`);

  const brief = await projector.projectLook({ detail: 'brief' });
  if (isUnknown(brief)) fail('brief look unknown', brief);
  if (brief.value.extended) fail('brief look should read memory');
  if (brief.value.text.length > 1200) fail('brief text over budget');
  ok(`look brief: ${brief.value.cells} cells, ${brief.value.text.length} chars`);

  const standard = await projector.projectLook();
  if (isUnknown(standard)) fail('standard look unknown', standard);
  if (standard.value.text.length > 3200) fail('standard text over budget');
  if (!standard.value.text.includes('diamond_ore')) fail('standard look missed the ore', standard.value.text);
  if (!standard.value.text.includes('tool=unknown')) fail('standard look missed unknown tool affordance before tool_eval');
  ok(`look standard: ${standard.value.text.length} chars`);

  const voxel = await projector.projectLook({ detail: 'voxel' });
  if (isUnknown(voxel)) fail('voxel look unknown', voxel);
  if (voxel.value.text.split('\n').filter((line) => line.startsWith('y=')).length !== 3) fail('voxel layer count');
  if (!voxel.value.text.includes('legend:')) fail('voxel legend missing');
  ok('look voxel: 3 layers');

  const inv = projector.projectInventory();
  if (isUnknown(inv) || inv.value.detail !== 'summary') fail('inventory summary missing');
  ok(`inventory: total=${inv.value.summary.totalItems} tools=${inv.value.summary.tools.length}`);

  const extended = await projector.projectLook({ detail: 'brief', radius: 32 });
  if (isUnknown(extended) || !extended.value.extended) fail('radius 32 should extend beyond the shell');
  ok('read boundary: radius 32 marked extended');

  console.log('WORLD-V2 PASS');
} finally {
  bus.stop();
  store.stop();
  server.closeAllConnections();
  server.close();
}
