import assert from 'node:assert/strict';
import { at, isCell, pos, resultIs, set, until } from './arena.mjs';
import { ObserverWorldPort } from '../../packages/adapters/observer/dist/index.js';

async function tool(a, ...blocks) {
  await a.commands(...blocks, a.equip('hotbar.0', 'minecraft:iron_pickaxe'));
  await until(() => a.count('minecraft:iron_pickaxe') === 1, 'fixture pickaxe');
}

async function stopTimed(a, action, ready) {
  try {
    await ready();
  } catch (error) {
    await Promise.allSettled([a.call('body__motion', 'stop'), action]);
    throw error;
  }
  const started = performance.now();
  const stopping = a.call('body__motion', 'stop');
  const [result, stopped] = await Promise.all([
    action.then((reply) => ({ reply, elapsed: performance.now() - started })),
    stopping,
  ]);
  assert.equal(stopped.controlStatus, 'completed', JSON.stringify(stopped));
  assert.equal(result.reply.controlStatus, 'cancelled', JSON.stringify(result.reply));
  assert(result.elapsed <= 150, `stop to cancelled: ${result.elapsed.toFixed(1)}ms`);
}

const horizontalFaces = [
  ['north', 0, -1], ['south', 0, 1], ['west', -1, 0], ['east', 1, 0],
];

async function sidePlacement(a, item, property, value, v) {
  const support = pos(3, 1, 3);
  await a.commands(set(support, 'minecraft:stone'), a.equip('hotbar.0', item, 4));
  resultIs(await a.call('body__hand', 'select', { slot: 0 }), 'pass');
  await until(() => a.store.self?.value.mainHand?.item === item && a.block(support)?.id === 'minecraft:stone', 'side placement fixture');
  for (const [face, dx, dz] of horizontalFaces) {
    const target = pos(support[0] + dx, 1, support[2] + dz);
    const x = support[0] + 0.5 + dx * 2;
    const z = support[2] + 0.5 + dz * 2;
    await a.commands(`tp ${a.username} ${x} 180 ${z}`);
    await until(() => Math.abs(a.store.self?.value.pos[0] - x) < 0.05 &&
      Math.abs(a.store.self?.value.pos[2] - z) < 0.05, `player facing ${face} side`);
    resultIs(await a.call('body__hand', 'use_block', { pos: support, face, hitUv: [0.5, v] }), 'pass');
    const spec = await until(() => a.block(target)?.id === item && a.block(target), `${face} ${item}`);
    assert.equal(spec.props?.[property], value, `${face}: ${JSON.stringify(spec)}`);
    await a.commands(set(target, 'minecraft:air'));
  }
  assert.equal(a.count(item), 0);
}

async function chestWith(a, items, ...commands) {
  const p = pos(0, 0, 2);
  const nbt = items.map(([slot, id, count]) => `{Slot:${slot}b,id:"minecraft:${id}",Count:${count}b}`).join(',');
  await a.commands(set(p, `minecraft:chest{Items:[${nbt}]}`), ...commands);
  resultIs(await a.call('body__hand', 'use_block', { pos: p }), 'pass');
  return until(() => a.store.window?.value.windowId > 0 && a.store.window.value, 'chest window');
}

export const conf = [
  { id: 'CONF-01', title: 'Driver cannot mine through a solid wall', async run(a) {
    const target = pos(0, 0, 3);
    const wall = pos(0, 1, 2);
    await tool(a, set(wall, 'minecraft:stone'), set(pos(0, 0, 2), 'minecraft:stone'), set(target, 'minecraft:stone'));
    const before = await a.snapshot(wall, wall);
    assert.equal(before.value?.blocks?.[0]?.spec.id, 'minecraft:stone');
    const receipt = await a.body.hand.mine(target, 'north');
    assert.equal(receipt.accepted, false, JSON.stringify(receipt));
    assert.equal(receipt.code, 'blocked_by');
    for (const p of [wall, target]) assert.equal((await a.snapshot(p)).value?.blocks?.[0]?.spec.id, 'minecraft:stone');
  } },
  { id: 'CONF-02', title: 'Glass, fence and vertical trapdoor block a mining ray', async run(a) {
    for (const [height, state] of [
      [1, 'minecraft:glass'],
      [0, 'minecraft:oak_fence'],
      [1, 'minecraft:oak_trapdoor[facing=north,half=top,open=true]'],
    ]) {
      const wall = pos(0, height, 2);
      const p = pos(0, height, 3);
      await tool(a, set(wall, state), set(p, 'minecraft:stone'));
      const ray = await a.world.raycast({ targetPos: p, maxDistance: 4.5 });
      assert.deepEqual(ray.value?.block?.pos, wall, state);
      const result = await a.call('body__hand', 'mine', { pos: p });
      resultIs(result, 'unobservable', 'blocked_by_obstacle');
      await a.verifyBlock(wall, state);
      await a.verifyBlock(p, 'minecraft:stone');
      await a.commands(set(wall, 'minecraft:air'), set(p, 'minecraft:air'));
    }
  } },
  { id: 'CONF-03', title: 'Reach is bounded by the distance to the actual block face', async run(a) {
    const target = pos(0, 1, 5);
    await tool(a, set(target, 'minecraft:stone'));
    await a.commands(`tp ${a.username} 0.5 180 0.3 0 0`);
    await until(() => Math.abs(a.store.self?.value.pos[2] - 0.3) < 0.01, 'fixture eye at 4.7 blocks');
    const seen = await a.world.raycast({ targetPos: target, maxDistance: 6 });
    assert(seen.value?.block?.dist > 4.5 && seen.value.block.dist < 4.8, JSON.stringify(seen));
    const result = await a.call('body__hand', 'mine', { pos: target });
    assert.equal(result.reason, 'out_of_reach', JSON.stringify(result));
    assert.equal((await a.snapshot(target)).value?.blocks?.[0]?.spec.id, 'minecraft:stone');
  } },
  { id: 'CONF-04', title: 'An oblique mining ray accepts the exposed face and rejects the back face', async run(a) {
    const target = pos(0, 1, 3);
    const side = pos(-1, 1, 3);
    const back = pos(0, 1, 4);
    await tool(a, ...[target, side, back].map((p) => set(p, 'minecraft:stone')));
    await a.commands(`tp ${a.username} 0.9 180 0.5 0 0`);
    const mine = (face) => a.call('body__hand', 'mine', { pos: target, face });
    resultIs(await mine('south'), 'unobservable', 'blocked_by_obstacle');
    await a.verifyBlock(target, 'minecraft:stone');
    await a.watchEvents('self_tick', async (frames) => {
      resultIs(await mine('north'), 'pass');
      const aimed = ({ self }) => Math.abs(self.pitch - 2.7) < 2 && Math.abs(self.yaw - 9.1) < 2;
      const first = frames.findIndex(aimed);
      assert(first >= 0 && frames.length - first >= 2 && frames.slice(first).every(aimed),
        'mining aim did not stay on the exposed face across server ticks');
    });
    await a.verifyBlock(target, 'minecraft:air');
    for (const p of [side, back]) await a.verifyBlock(p, 'minecraft:stone');
  } },
  { id: 'CONF-05', title: 'Explicit stop cancels real obsidian mining within 150 ms', async run(a) {
    const target = pos(0, 0, 2);
    await a.commands(set(target, 'minecraft:obsidian'), a.equip('hotbar.0', 'minecraft:diamond_pickaxe'));
    assert.equal((await a.call('body__hand', 'select', { slot: 0 })).effectStatus, 'pass');
    await until(() => a.store.self?.value.mainHand?.item === 'minecraft:diamond_pickaxe', 'selected diamond pickaxe');
    const mining = a.call('body__hand', 'mine', { pos: target });
    await stopTimed(a, mining, async () => {
      await until(() => a.activeStep() === 'mine', 'active mining lease');
      const tick = a.store.serverTick;
      await until(() => a.store.serverTick >= tick + 4, 'four ticks of mining');
    });
    assert.equal((await a.snapshot(target)).value?.blocks?.[0]?.spec.id, 'minecraft:obsidian');
  } },
  { id: 'CONF-06', title: 'Explicit stop cancels walking within 150 ms and stops movement', async run(a) {
    const walking = a.call('body__motion', 'walk', { target: at(pos(0, 0, 8)), range: 0 });
    await stopTimed(a, walking, () => until(
      () => a.activeStep() === 'walk' && a.store.self?.value.pos[2] > 1, 'active walking with observed movement',
    ));
    const settledAfter = a.store.serverTick + 10;
    await until(() => a.store.serverTick >= settledAfter, 'ten ticks of deceleration after stop');
    const before = a.store.self.value.pos;
    const tick = a.store.serverTick;
    await until(() => a.store.serverTick >= tick + 6, 'six ticks after stop');
    const drift = Math.hypot(...a.store.self.value.pos.map((v, i) => v - before[i]));
    assert(drift < 0.1, `continued movement after stop: ${drift.toFixed(3)} blocks`);
  } },
  { id: 'CONF-07', title: 'Track follows a moving entity and cancels within 150 ms', async run(a) {
    await a.commands('summon minecraft:bat 0.5 183 3.5 {NoAI:1b,NoGravity:1b,BatFlags:0b}');
    const bat = await until(() => a.store.entityList().find((e) => e.type === 'minecraft:bat'), 'fixture bat');
    const tracked = a.call('body__motion', 'track', { entityId: bat.id, ticks: 100 });
    await stopTimed(a, tracked, async () => {
      const yaw = () => a.store.self?.value.yaw;
      const initial = yaw();
      await until(() => a.activeStep() === 'track', 'tracking step');
      await a.commands('tp @e[type=minecraft:bat,limit=1,sort=nearest] 3.5 183 0.5');
      await until(() => Math.abs(((yaw() - initial + 540) % 360) - 180) > 50, 'yaw follows moving target');
      await until(async () => (await a.world.raycast({ maxDistance: 8 })).value?.entity?.id === bat.id, 'crosshair reaches target');
    });
  } },
  { id: 'CONF-08', title: 'Aim preserves explicit angles, fractional coordinates and cell-center semantics', async run(a) {
    const aims = [
      [{ yaw: 43, pitch: -15 }, [43, -15]],
      [[2.2, 181.3, 3.9], [2.2, 181.3, 3.9]],
      [at(pos(-2, 2, 3)), [-1.5, 182.5, 3.5]],
    ];
    const difference = (x, y) => Math.abs(((x - y + 540) % 360) - 180);
    for (const [target, expected] of aims) {
      const { pos: [x, y, z], eyeHeight } = a.store.self.value;
      const rad = 180 / Math.PI;
      const [yaw, pitch] = expected.length === 2 ? expected : [
        Math.atan2(x - expected[0], expected[2] - z) * rad,
        Math.atan2(y + eyeHeight - expected[1], Math.hypot(x - expected[0], z - expected[2])) * rad,
      ];
      const receipt = await a.call('body__motion', 'aim', { target });
      assert.equal(receipt.controlStatus, 'completed', JSON.stringify(receipt).slice(0, 1600));
      await until(() => difference(a.store.self.value.yaw, yaw) < 2 &&
        difference(a.store.self.value.pitch, pitch) < 2, `server aim at ${JSON.stringify(target)}`);
    }
  } },
  { id: 'CONF-10', title: 'An enclosed cell has no walking path and is rejected within 500 ms', async run(a) {
    const target = pos(0, 0, 5);
    await a.commands('fill -1 180 4 1 182 6 minecraft:dirt', set(target, 'minecraft:air'),
      set(pos(0, 1, 5), 'minecraft:air'));
    await a.watchBlocks(async (events) => {
      const start = performance.now();
      const result = await a.call('body__motion', 'walk', { target: at(target), range: 0 });
      const elapsed = performance.now() - start;
      assert.equal(result.reason, 'no_path', JSON.stringify(result).slice(0, 1800));
      assert(elapsed <= 500, `enclosed-cell no_path took ${elapsed.toFixed(0)} ms`);
      assert.deepEqual(a.store.self.value.feetCell, pos(0, 0, 0));
      assert.equal(events.length, 0);
    });
  } },
  { id: 'CONF-09', title: 'Steer sprints, jumps and sneaks backward without stepping off a platform', async run(a) {
    const objective = 'live_conf09_run';
    const start = (y) => `tp ${a.username} 0.5 ${y} 0.5 0 0`;
    const steer = (controls, ticks) => a.call('body__motion', 'steer', { controls, ticks });
    try {
      await a.commands(`scoreboard objectives add ${objective} minecraft.custom:minecraft.sprint_one_cm`,
        `scoreboard players set ${a.username} ${objective} 0`);
      resultIs(await steer({ forward: true, sprint: true }, 12), 'pass');
      await a.verify(`score ${a.username} ${objective} matches 50..`);
      await a.commands(start(180));
      await a.watchEvents('self_tick', async (frames) => {
        resultIs(await steer({ forward: true, jump: true }, 8), 'pass');
        assert(frames.some(({ self }) => self.pos[1] > 180.5 && self.pos[2] > 0.8 && !self.onGround));
      });
      await a.commands('fill -1 180 -1 1 180 1 minecraft:stone', start(181));
      await until(() => a.store.self.value.onGround, 'grounded on sneak platform');
      await a.watchEvents('self_tick', async (frames) => {
        resultIs(await steer({ sneak: true, back: true }, 36), 'pass');
        assert(frames.some(({ self }) => self.sneaking && self.pos[2] < -0.8));
        assert(frames.every(({ self }) => self.pos[1] >= 181));
      });
      await until(() => !a.store.self.value.sneaking, 'sneak released');
    } finally {
      await a.commands(start(180), 'fill -1 180 -1 1 180 1 minecraft:air', `scoreboard objectives remove ${objective}`);
    }
  } },
  { id: 'CONF-11', title: 'Only the water-enabled walk profile crosses a shallow channel', async run(a) {
    const target = pos(0, 0, 6);
    const channel = pos(0, 0, 3);
    await a.commands('fill -1 180 -1 -1 184 7 minecraft:stone', 'fill 1 180 -1 1 184 7 minecraft:stone',
      'fill 0 180 -1 0 184 -1 minecraft:stone', 'fill 0 180 7 0 184 7 minecraft:stone',
      'fill 0 183 0 0 183 6 minecraft:stone',
      set(pos(0, 0, 1), 'minecraft:stone'), set(pos(0, 0, 5), 'minecraft:stone'),
      'fill 0 180 2 0 180 4 minecraft:water');
    await until(() => a.block(channel)?.fluid?.kind === 'water', 'shallow channel');
    const walk = (allowWater) => a.call('body__motion', 'walk', { target: at(target), range: 0, profile: { allowWater } });
    const refused = await walk(false);
    assert.equal(refused.reason, 'no_path', JSON.stringify(refused).slice(0, 2000));
    assert(a.store.self?.value.pos[2] < 2);
    resultIs(await walk(true), 'pass');
    assert.deepEqual(a.store.self.value.feetCell, target);
    assert.equal(a.block(channel)?.fluid?.kind, 'water');
  } },
  { id: 'CONF-12', title: 'Walk can cross supported two-deep water but cannot swim across a deep shaft', async run(a) {
    const target = pos(0, 0, 6);
    const walk = () => a.call('body__motion', 'walk', {
      target: at(target), range: 0, profile: { allowWater: true },
    });
    try {
      await a.commands('fill -1 174 -1 -1 184 7 minecraft:stone', 'fill 1 174 -1 1 184 7 minecraft:stone',
        'fill 0 180 -1 0 184 -1 minecraft:stone', 'fill 0 180 7 0 184 7 minecraft:stone',
        'fill 0 183 0 0 183 6 minecraft:stone',
        'fill 0 182 2 0 182 4 minecraft:stone',
        'fill 0 180 1 0 181 1 minecraft:oak_wall_sign[facing=east]',
        'fill 0 180 5 0 181 5 minecraft:oak_wall_sign[facing=east]',
        'fill 0 180 2 0 181 4 minecraft:water');
      for (const y of [0, 1]) await a.verifyBlock(pos(0, y, 3), 'minecraft:water');
      resultIs(await walk(), 'pass');
      assert.deepEqual(a.store.self.value.feetCell, target);
      await a.commands(`tp ${a.username} 0.5 180 0.5 0 0`, 'fill 0 178 2 0 179 4 minecraft:water',
        'fill 0 174 2 0 177 4 minecraft:water', 'fill 0 173 2 0 173 4 minecraft:stone');
      await a.verifyBlock(pos(0, -1, 3), 'minecraft:water');
      const refused = await walk();
      assert.equal(refused.reason, 'no_path', JSON.stringify(refused).slice(0, 2000));
      assert(a.store.self.value.pos[2] < 2);
      assert.equal(a.store.self.value.inWater, false);
    } finally {
      await a.commands('fill 0 174 2 0 181 4 minecraft:air', 'fill 0 179 2 0 179 4 minecraft:stone',
        'fill 0 173 2 0 173 4 minecraft:air', 'fill -1 174 -1 -1 178 7 minecraft:air',
        'fill 1 174 -1 1 178 7 minecraft:air');
    }
  } },
  { id: 'CONF-13', title: 'Lava remains uncrossable even when water travel is allowed', async run(a) {
    await a.commands('fill -1 180 -1 -1 182 7 minecraft:stone', 'fill 1 180 -1 1 182 7 minecraft:stone',
      'fill 0 180 -1 0 182 -1 minecraft:stone', 'fill 0 180 2 0 180 4 minecraft:lava',
      'fill 0 180 1 0 180 1 minecraft:stone', 'fill 0 180 5 0 180 5 minecraft:stone',
      'fill 0 181 0 0 181 0 minecraft:air', 'fill 0 182 0 0 182 7 minecraft:stone');
    await until(() => a.block(pos(0, 0, 3))?.fluid?.kind === 'lava', 'lava trench');
    const result = await a.call('body__motion', 'walk', {
      target: at(pos(0, 0, 6)), range: 0, profile: { allowWater: true },
    });
    assert.equal(result.reason, 'no_path', JSON.stringify(result).slice(0, 2000));
    assert(a.store.self?.value.pos[2] < 2);
    assert.equal(a.store.self.value.inLava, false);
  } },
  { id: 'CONF-14', title: 'Walk respects drop limits and never sprints when disabled', async run(a) {
    const objective = 'fixture_sprint';
    const target = pos(0, 0, 7);
    const walk = (maxDrop) => a.call('body__motion', 'walk', {
      target: at(target), range: 0, profile: { maxDrop, allowSprint: false },
    });
    const stand = (y) => until(() => a.store.self?.value.onGround && isCell(a.store.self.value.feetCell, pos(0, y, 0)),
      `settled above ${y}-block drop`);
    const rejectDrop = async (drop, maxDrop) => {
      const refused = await walk(maxDrop);
      assert.equal(refused.reason, 'no_path', JSON.stringify(refused).slice(0, 2000));
      assert.deepEqual(a.store.self.value.feetCell, pos(0, drop, 0));
    };
    try {
      // Open platform edges include diagonal descents.
      await a.commands('fill -2 180 -2 2 180 1 minecraft:stone', `tp ${a.username} 0.5 181 0.5 0 0`);
      await stand(1);
      await rejectDrop(1, 0);
      await a.commands('fill -2 180 -2 2 180 1 minecraft:air',
        `scoreboard objectives add ${objective} minecraft.custom:minecraft.sprint_one_cm`,
        'fill -1 180 -1 -1 185 8 minecraft:stone', 'fill 1 180 -1 1 185 8 minecraft:stone',
        'fill 0 180 -1 0 185 -1 minecraft:stone', 'fill 0 180 8 0 185 8 minecraft:stone');
      for (const drop of [1, 3, 4]) {
        await a.commands(`fill 0 180 0 0 ${179 + drop} 1 minecraft:stone`,
          `tp ${a.username} 0.5 ${180 + drop} 0.5 0 0`,
          `scoreboard players set ${a.username} ${objective} 0`);
        await stand(drop);
        await rejectDrop(drop, drop - 1);
        resultIs(await walk(drop), 'pass');
        assert.deepEqual(a.store.self.value.feetCell, target);
        await a.verify(`score ${a.username} ${objective} matches 0`);
      }
    } finally {
      await a.commands(`scoreboard objectives remove ${objective}`, `effect give ${a.username} minecraft:instant_health 1 2 true`);
    }
  } },
  { id: 'CONF-15', title: 'High hit UV makes top slabs on all four horizontal faces', run: (a) =>
    sidePlacement(a, 'minecraft:stone_slab', 'type', 'top', 0.8) },
  { id: 'CONF-16', title: 'Low hit UV makes bottom slabs and stairs on all four faces', async run(a) {
    await sidePlacement(a, 'minecraft:stone_slab', 'type', 'bottom', 0.2);
    await sidePlacement(a, 'minecraft:oak_stairs', 'half', 'bottom', 0.2);
  } },
  { id: 'CONF-17', title: 'Sneaking against five workstations places blocks without opening their menus', async run(a) {
    const base = pos(0, 0, 3);
    const p = pos(0, 0, 2);
    const containers = ['chest', 'furnace', 'barrel', 'hopper', 'crafting_table'];
    const stone = 'minecraft:stone';
    await a.commands(a.equip('hotbar.0', stone, containers.length));
    resultIs(await a.call('body__hand', 'select', { slot: 0 }), 'pass');
    for (const [i, type] of containers.entries()) {
      await a.commands(set(base, `minecraft:${type}`), set(p, 'minecraft:air'));
      await a.watchEvents('window_changed', async (events) => {
        resultIs(await a.call('body__hand', 'use_block', { pos: base, face: 'north', sneak: true }), 'pass');
        await a.verifyBlock(p, stone);
        assert.equal(a.store.window.value.windowId, 0);
        assert(!events.some(({ window }) => window.windowId > 0));
      });
      assert.equal(a.count(stone), containers.length - i - 1);
      await until(() => !a.store.self.value.sneaking, 'temporary sneak released');
    }
  } },
  { id: 'CONF-18', title: 'Non-sneaking use opens a chest window', async run(a) {
    const target = pos(0, 0, 2);
    await a.commands(set(target, 'minecraft:chest'));
    await until(() => a.block(target)?.id === 'minecraft:chest', 'chest');
    resultIs(await a.call('body__hand', 'use_block', { pos: target, sneak: false }), 'pass');
    await until(() => a.store.window?.value.windowId > 0, 'live chest window');
    const result = await a.call('obs__query', 'inspect', { target: { kind: 'open_window' } });
    resultIs(result, 'pass');
    assert.equal(result.data.window.windowId, a.store.window.value.windowId);
    assert(result.data.window.slots.some((slot) => slot.section === 'container'));
  } },
  { id: 'CONF-19', title: 'Offhand use places a torch and preserves main-hand stack', async run(a) {
    const base = pos(0, -1, 2);
    const target = pos(0, 0, 2);
    await a.commands(a.equip('weapon.offhand', 'minecraft:torch', 2), a.equip('hotbar.0', 'minecraft:stone', 3));
    resultIs(await a.call('body__hand', 'select', { slot: 0 }), 'pass');
    await until(() => a.store.self?.value.offHand?.item === 'minecraft:torch' &&
      a.store.self.value.mainHand?.item === 'minecraft:stone', 'distinct items in both hands');
    resultIs(await a.call('body__hand', 'use_block', { pos: base, face: 'up', hand: 'off' }), 'pass');
    await until(() => a.block(target)?.id === 'minecraft:torch' && a.count('minecraft:torch') === 1, 'offhand placement');
    assert.equal(a.count('minecraft:stone'), 3);
  } },
  { id: 'CONF-20', title: 'Hold eats bread, raises and releases a shield, and fires a drawn bow', async run(a) {
    const witness = new ObserverWorldPort({ player: 'LiveSetup' });
    const player = async () => (await witness.snapshot({
      scope: { kind: 'egocentric', radius: 8 }, want: ['entities'],
    })).value?.entities?.find((e) => e.type === 'minecraft:player');
    const hold = (args) => a.call('body__hand', 'hold', args);
    const select = () => a.call('body__hand', 'select', { slot: 0 });
    try {
      await a.commands(`effect give ${a.username} minecraft:hunger 8 255 true`, a.equip('hotbar.0', 'minecraft:bread', 2));
      await until(() => a.store.self.value.food <= 16, 'hunger before eating', 7500);
      await a.commands(`effect clear ${a.username} minecraft:hunger`);
      assert(a.store.self.value.food >= 15);
      resultIs(await select(), 'pass');
      resultIs(await hold({ ticks: 65, until: { op: '>=', args: [{ query: { kind: 'self', field: 'food' } }, 20] } }), 'pass');
      assert.equal(a.store.self.value.food, 20);
      assert.equal(a.count('minecraft:bread'), 1);

      await a.commands(a.equip('hotbar.0', 'minecraft:shield'), 'tp LiveSetup 3.5 180 0.5');
      resultIs(await select(), 'pass');
      await stopTimed(a, hold({ ticks: 80 }), () => until(async () => (await player())?.usingItem, 'server sees raised shield'));
      await until(async () => (await player())?.usingItem === false, 'server sees shield release');

      await a.commands(a.equip('hotbar.0', 'minecraft:bow'), a.equip('hotbar.1', 'minecraft:arrow', 2),
        'fill -2 180 5 2 183 5 minecraft:stone', `tp ${a.username} 0.5 180 0.5 0 0`);
      resultIs(await select(), 'pass');
      await a.watchEvents('entity_delta', async (frames) => {
        const fired = await hold({ ticks: 25 });
        assert.equal(fired.controlStatus, 'completed', JSON.stringify(fired).slice(0, 2000));
        assert.equal(fired.data?.accepted, true);
        const arrow = await until(() => frames.flatMap((f) => [...f.spawned, ...f.updated]).find((e) =>
          e.type === 'minecraft:arrow' && Math.hypot(...e.vel) > 2), 'server sees a charged arrow');
        assert(arrow.projectile);
        await until(() => a.count('minecraft:arrow') === 1, 'bow consumes one arrow');
      });
    } finally {
      await a.commands('tp LiveSetup 10.5 -60 10.5', `effect clear ${a.username} minecraft:hunger`,
        `effect give ${a.username} minecraft:saturation 1 1 true`,
        'kill @e[type=minecraft:arrow,x=0,y=180,z=2,distance=..8]');
    }
  } },
  { id: 'CONF-21', title: 'All hotbar slots select; invalid index is rejected without changing slot', async run(a) {
    const items = ['stone', 'dirt', 'apple', 'stick', 'bread', 'coal', 'feather', 'flint', 'paper']
      .map((id) => `minecraft:${id}`);
    await a.commands(...items.map((id, i) => a.equip(`hotbar.${i}`, id)));
    await until(() => items.every((id) => a.count(id) === 1), 'nine distinct hotbar items');
    for (const slot of [1, 2, 3, 4, 5, 6, 7, 8, 0]) {
      const receipt = await a.call('body__hand', 'select', { slot });
      assert.equal(receipt.effectStatus, 'pass', JSON.stringify(receipt));
      await until(() => a.store.self?.value.mainHand?.item === items[slot], `selected slot ${slot}`);
    }
    const invalid = await a.call('body__hand', 'select', { slot: 9 });
    assert.equal(invalid.reason, 'precondition_failed', JSON.stringify(invalid));
    assert.equal(a.store.self?.value.mainHand?.item, items[0]);
  } },
  { id: 'CONF-22', title: 'All seven click modes produce the expected live menu or inventory state', async run(a) {
    const win = await chestWith(a, [[0, 'stone', 4], [2, 'dirt', 3], [3, 'sand', 2]], a.equip('hotbar.0', 'minecraft:apple', 2));
    assert.equal(win.slots.find((s) => s.menuSlot === 0)?.stack?.count, 4);
    const click = async (menuSlot, mode, fields = {}) => {
      const result = await a.call('body__window', 'click', { menuSlot, mode, ...fields });
      assert.equal(result.controlStatus, 'completed', JSON.stringify(result));
    };
    const cell = (i) => a.store.window?.value.slots.find((s) => s.menuSlot === i)?.stack;
    const carried = () => a.store.window?.value.carried;
    await click(0, 'right');
    await until(() => carried()?.count === 2 && cell(0)?.count === 2, 'right click splits the stack');
    await click(1, 'left');
    await until(() => carried() === null && cell(1)?.count === 2, 'left click places the stack');
    await click(2, 'shift_left');
    await until(() => cell(2) === null && a.count('minecraft:dirt') === 3, 'shift-left transfers dirt');
    await click(3, 'shift_right');
    await until(() => cell(3) === null && a.count('minecraft:sand') === 2, 'shift-right transfers sand');
    await click(1, 'swap_hotbar', { hotbar: 0 });
    await until(() => cell(1)?.item === 'minecraft:apple' && a.count('minecraft:stone') === 2, 'hotbar swap');
    await click(1, 'drop_one');
    await until(() => cell(1)?.count === 1, 'drop one');
    await click(1, 'drop_stack');
    await until(() => cell(1) === null && carried() === null, 'drop remaining stack');
  } },
  { id: 'CONF-23', title: 'Window rename and enchant buttons update server-owned output', async run(a) {
    const station = pos(0, 0, 2);
    const section = (name) => a.store.window?.value.slots.find((s) => s.section === name)?.stack;
    async function open(type, commands) {
      await a.commands(set(station, `minecraft:${type}`), ...commands);
      resultIs(await a.call('body__hand', 'use_block', { pos: station }), 'pass');
      await until(() => a.store.window?.value.windowId > 0, `${type} window`);
    }
    async function shiftItem(index, destination, item) {
      const slot = a.store.window.value.slots.find((s) => s.invIndex === index);
      assert.equal(slot?.stack?.item, item);
      const reply = await a.call('body__window', 'click', { menuSlot: slot.menuSlot, mode: 'shift_left' });
      assert.equal(reply.controlStatus, 'completed', JSON.stringify(reply));
      await until(() => section(destination)?.item === item, `item in ${destination}`);
    }
    const pickaxe = 'minecraft:iron_pickaxe';
    await open('anvil', [a.equip('hotbar.0', pickaxe), `experience set ${a.username} 30 levels`]);
    await shiftItem(0, 'anvil_in1', pickaxe);
    const text = 'Protocol fixture';
    const renamed = await a.call('body__window', 'rename', { text });
    assert.equal(renamed.controlStatus, 'completed', JSON.stringify(renamed));
    await until(() => section('anvil_out')?.meta?.customName === text, 'renamed anvil output');
    resultIs(await a.call('body__window', 'close'), 'pass');
    const lapis = 'minecraft:lapis_lazuli';
    await open('enchanting_table', [`clear ${a.username}`, a.equip('hotbar.0', pickaxe), a.equip('hotbar.1', lapis)]);
    await shiftItem(0, 'enchant_item', pickaxe);
    await shiftItem(1, 'enchant_lapis', lapis);
    await until(() => a.store.window?.value.enchant?.options[0]?.cost > 0, 'first enchantment available');
    const pressed = await a.call('body__window', 'button', { buttonId: 0 });
    assert.equal(pressed.controlStatus, 'completed', JSON.stringify(pressed));
    await until(() => Object.keys(section('enchant_item')?.meta?.enchants ?? {}).length > 0
      && section('enchant_lapis') == null, 'enchanted pickaxe and consumed lapis');
  } },
  { id: 'CONF-24', title: 'Close abort preserves the full cursor; drop releases it and closes', async run(a) {
    const win = await chestWith(a, [[0, 'diamond', 1]], `give ${a.username} minecraft:cobblestone 2304`);
    assert.equal(a.count('minecraft:cobblestone'), 2304);
    const pickup = await a.call('body__window', 'click', { menuSlot: 0, mode: 'left' });
    assert.equal(pickup.controlStatus, 'completed', JSON.stringify(pickup));
    await until(() => a.store.window?.value.carried?.item === 'minecraft:diamond', 'diamond carried with full pack');
    const aborted = await a.call('body__window', 'close', { onCursorFull: 'abort' });
    assert.equal(aborted.reason, 'precondition_failed', JSON.stringify(aborted));
    assert.equal(a.store.window.value.windowId, win.windowId);
    assert.equal(a.store.window.value.carried?.item, 'minecraft:diamond');
    resultIs(await a.call('body__window', 'close', { onCursorFull: 'drop' }), 'pass');
    await until(() => a.store.window?.value.windowId === 0 &&
      a.store.entityList().some((e) => e.itemDrop?.item === 'minecraft:diamond'), 'closed window and dropped diamond');
    assert.equal(a.store.window.value.carried, null);
    assert.equal(a.count('minecraft:cobblestone'), 2304);
  } },
];
