import assert from 'node:assert/strict';
import { at, isCell, pos, resultIs, set, until } from './arena.mjs';

const go = (a, target, args = {}) => a.call('act__nav', null, { target: at(target), range: 0, ...args });

const corridor = [
  'fill -1 180 -1 -1 185 5 minecraft:stone', 'fill 1 180 -1 1 185 5 minecraft:stone',
  'fill 0 180 -1 0 185 -1 minecraft:stone', 'fill 0 180 5 0 185 5 minecraft:stone',
];
const bridgeMaterial = 'minecraft:netherrack';
async function bridgeLane(a, width) {
  const gap = Array.from({ length: width }, (_, i) => pos(0, 1, i + 1));
  const landing = width + 1;
  await a.commands(...corridor,
    'setblock 0 181 0 minecraft:stone',
    `fill 0 181 ${landing} 0 181 4 minecraft:stone`,
    `tp ${a.username} 0.5 182 0.5 0 0`);
  await until(() => a.store.self?.value.onGround && a.store.self.value.feetCell[1] === 182, 'settled at bridge approach');
  return { gap, target: pos(0, 2, landing), profile: { maxDrop: 0 } };
}

async function verifyBridge(a, gap, block) {
  for (const p of gap) await a.verifyBlock(p, block);
}

async function verifyHeadroom(a, target, ceiling, args) {
  await a.commands(set(ceiling, 'minecraft:stone'));
  const refused = await go(a, target, args);
  assert.equal(refused.reason, 'no_path', JSON.stringify(refused).slice(0, 1800));
  assert.equal(refused.delta?.blocks.changes.length ?? 0, 0);
  assert.equal(a.block(ceiling)?.id, 'minecraft:stone');
  await a.commands(set(ceiling, 'minecraft:air'));
  resultIs(await go(a, target, args), 'pass');
  await until(() => a.store.self.value.onGround, 'landed after removing ceiling');
  assert.deepEqual(a.store.self.value.feetCell, target);
}

export const nav = [
  { id: 'NAV-17', title: 'Navigation starts from a partial edge, supported water and a stair', async run(a) {
    const target = pos(0, 0, 6);
    try {
      for (const [setup, x, y, profile] of [
        [[set(pos(-1, -1, 0), 'minecraft:air')], 0.04, 180, {}],
        [[set(pos(0, 0, 0), 'minecraft:water')], 0.5, 180, { allowWater: true }],
        [[set(pos(0, 0, 0), 'minecraft:stone_stairs[facing=north]')], 0.5, 181, {}],
      ]) {
        await a.commands(...setup, `tp ${a.username} ${x} ${y} 0.5 0 0`);
        await until(() => Math.abs(a.store.self.value.pos[0] - x) < 0.01 && a.store.self.value.onGround,
          `grounded start at ${x}, ${y}`);
        resultIs(await go(a, target, { profile }), 'pass');
        assert.deepEqual(a.store.self.value.feetCell, target);
        await a.commands(set(pos(-1, -1, 0), 'minecraft:stone'),
          'fill -4 180 -4 4 180 7 minecraft:air');
      }
    } finally {
      await a.commands(set(pos(-1, -1, 0), 'minecraft:stone'), 'fill -8 180 -8 8 180 8 minecraft:air');
    }
  } },
  { id: 'NAV-19', title: 'A tiny planning budget refuses a long detour that a larger budget can traverse', async run(a) {
    const target = pos(0, 0, 25);
    // Keep both budgets discriminating despite different planner throughput.
    const [halfWidth, backward] = a.backend === 'client-mod' ? [67, 54] : [29, 3];
    const edge = halfWidth + 5;
    const floor = `fill ${-edge} 179 ${-backward} ${edge} 179 29`;
    const wall = `fill ${-halfWidth} 180 12 ${halfWidth} 182 12`;
    const home = `tp ${a.username} 0.5 180 0.5 0 0`;
    try {
      await a.commands(`${floor} minecraft:stone`, `${wall} minecraft:stone`, home);
      const started = performance.now();
      const refused = await go(a, target, { thinkTimeoutMs: 10 });
      assert(['no_path', 'budget_exceeded'].includes(refused.reason), JSON.stringify(refused).slice(0, 1600));
      assert(performance.now() - started < 1000, 'planner exceeded the bounded failure window');
      assert.deepEqual(a.store.self.value.feetCell, pos(0, 0, 0));
      assert.equal(refused.delta?.blocks.changes.length ?? 0, 0);
      resultIs(await go(a, target, { thinkTimeoutMs: 4000 }), 'pass');
      assert.deepEqual(a.store.self.value.feetCell, target);
    } finally {
      await a.commands(home, `${wall} minecraft:air`, `${floor} minecraft:air`,
        'fill -8 179 -8 8 179 8 minecraft:stone');
    }
  } },
  { id: 'NAV-23', title: 'Sneak backward to a platform edge and safely place against its side', async run(a) {
    const support = pos(0, 1, 0);
    const side = pos(1, 1, 1);
    const extension = pos(1, 1, 0);
    const netherrack = 'minecraft:netherrack';
    try {
      await a.commands(set(support, 'minecraft:stone'), set(side, 'minecraft:stone'),
        `tp ${a.username} 0.5 182 0.5 0 0`, a.equip('hotbar.0', netherrack));
      resultIs(await a.call('body__hand', 'select', { slot: 0 }), 'pass');
      await until(() => a.store.self.value.onGround && a.store.self.value.pos[1] === 182, 'bridge start');
      await a.watchEvents('self_tick', async (frames) => {
        resultIs(await a.call('body__motion', 'steer', {
          controls: { sneak: true, back: true }, ticks: 18,
          until: { op: '<', args: [{ op: 'at', args: [{ query: { kind: 'self', field: 'pos' } }, 2] }, 0.28] },
        }), 'pass');
        assert(a.store.self.value.pos[2] < 0.28, 'player stopped near the north edge');
        resultIs(await a.call('body__hand', 'use_block', { pos: side, face: 'north', sneak: true }), 'pass');
        await a.verifyBlock(extension, netherrack);
        assert(frames.some(({ self }) => self.sneaking && self.pos[2] < 0.28));
        assert(frames.every(({ self }) => self.pos[1] >= 182), 'player fell from the platform');
      });
      assert.equal(a.count(netherrack), 0);
    } finally {
      await a.commands(`tp ${a.username} 0.5 180 0.5 0 0`,
        ...[support, side, extension].map((p) => set(p, 'minecraft:air')));
    }
  } },
  { id: 'NAV-25', title: 'Climb both ladders and vines and step onto a raised platform', async run(a) {
    try {
      await a.commands('fill -1 180 1 1 184 2 minecraft:stone', 'fill -1 185 3 1 186 3 minecraft:stone');
      for (const block of ['ladder[facing=north]', 'vine[south=true]']) {
        await a.commands(`fill 0 180 0 0 184 0 minecraft:${block}`, `tp ${a.username} 0.5 180 0.5 0 0`);
        await a.watchEvents('self_tick', async (frames) => {
          resultIs(await a.call('body__motion', 'steer', { controls: { forward: true, jump: true }, ticks: 48 }), 'pass');
          try {
            await until(() => a.store.self.value.onGround && a.store.self.value.feetCell[1] === 185 &&
              a.store.self.value.feetCell[2] >= 1, `standing on the platform after ${block}`, 1500);
          } catch (error) {
            throw new Error(`${error.message}; end=${JSON.stringify(a.store.self.value.pos)}; peak=${
              Math.max(...frames.map(({ self }) => self.pos[1]))}`, { cause: error });
          }
        });
      }
    } finally {
      await a.commands(`tp ${a.username} 0.5 180 -0.5 0 0`, 'fill -1 180 0 1 186 3 minecraft:air');
    }
  } },
  { id: 'NAV-01', title: 'Flat navigation reaches 5, 20 and 45 blocks without modifying terrain', async run(a) {
    try {
      await a.commands('fill -2 179 9 2 179 46 minecraft:stone');
      for (const distance of [5, 20, 45]) {
        const target = pos(0, 0, distance);
        await a.commands(`tp ${a.username} 0.5 180 0.5 0 0`);
        const result = await go(a, target, { budget: { maxTicks: 300 } });
        resultIs(result, 'pass');
        assert.equal(result.data.mode, 'pure_walk');
        assert.equal(result.delta?.blocks.changes.length ?? 0, 0);
        await until(() => isCell(a.store.self.value.feetCell, target), `arrival at ${distance} blocks`);
      }
    } finally {
      await a.commands(`tp ${a.username} 0.5 180 0.5 0 0`, 'fill -2 179 9 2 179 46 minecraft:air');
    }
  } },
  { id: 'NAV-02', title: 'Climb five stair steps and descend three without modifying terrain', async run(a) {
    await a.commands('fill -1 180 1 1 180 7 minecraft:stone',
      'fill -1 181 2 1 181 7 minecraft:stone', 'fill -1 182 3 1 182 7 minecraft:stone',
      'fill -1 183 4 1 183 7 minecraft:stone', 'fill -1 184 5 1 184 7 minecraft:stone');
    for (const target of [pos(0, 5, 6), pos(0, 2, 2)]) {
      const result = await go(a, target);
      resultIs(result, 'pass');
      assert.equal(result.data.mode, 'pure_walk');
      assert.equal(result.delta?.blocks.changes.length ?? 0, 0);
      await until(() => a.store.self.value.onGround, 'landed after stair travel');
      assert.deepEqual(a.store.self.value.feetCell, target);
    }
  } },
  { id: 'NAV-03', title: 'An upward step is blocked by the ceiling over the departure cell', async run(a) {
    await a.commands(...corridor, 'fill 0 180 1 0 180 4 minecraft:stone');
    await verifyHeadroom(a, pos(0, 1, 3), pos(0, 2, 0), {});
  } },
  { id: 'NAV-04', title: 'A descent requires headroom in the landing column', async run(a) {
    await a.commands(...corridor);
    for (const drop of [1, 3]) {
      await a.commands(`fill 0 180 0 0 ${179 + drop} 1 minecraft:stone`,
        `tp ${a.username} 0.5 ${180 + drop} 0.5 0 0`);
      await until(() => a.store.self?.value.onGround && a.store.self.value.feetCell[1] === 180 + drop, `settled above drop ${drop}`);
      await verifyHeadroom(a, pos(0, 0, 4), pos(0, drop + 1, 2), { profile: { maxDrop: drop } });
    }
  } },
  { id: 'NAV-05', title: 'Walk a one-cell corridor around two right-angle corners', async run(a) {
    const target = pos(4, 0, 5);
    const passages = ['fill 0 180 0 0 182 2', 'fill 0 180 2 4 182 2', 'fill 4 180 2 4 182 5'];
    await a.commands(`tp ${a.username} -2.5 180 0.5 0 0`,
      'fill -1 180 -1 5 183 6 minecraft:stone',
      ...passages.map((passage) => `${passage} minecraft:air`),
      `tp ${a.username} 0.5 180 0.5 0 0`);
    const result = await go(a, target);
    resultIs(result, 'pass');
    assert.equal(result.data.mode, 'pure_walk');
    assert.equal(result.delta?.blocks.changes.length ?? 0, 0);
    assert.deepEqual(a.store.self.value.feetCell, target);
  } },
  { id: 'NAV-07', title: 'A two-cell-deep gap requires explicit permission to bridge', async run(a) {
    const { gap, target, profile } = await bridgeLane(a, 2);
    await a.commands(a.equip('hotbar.0', bridgeMaterial, 2));
    const args = { profile, bridgeBlocks: bridgeMaterial };
    const refused = await go(a, target, { ...args, allowBridge: false });
    assert.equal(refused.reason, 'no_path', JSON.stringify(refused).slice(0, 1800));
    assert.equal(a.count(bridgeMaterial), 2);
    await verifyBridge(a, gap, 'minecraft:air');
    const result = await go(a, target, { ...args, allowBridge: true });
    resultIs(result, 'pass');
    assert.equal(result.data.mode, 'terrain_nav');
    assert.deepEqual(a.store.self.value.feetCell, target);
    await verifyBridge(a, gap, bridgeMaterial);
    assert.equal(a.count(bridgeMaterial), 0);
  } },
  { id: 'NAV-08', title: 'Three-cell bridge preflights custom materials and consumes exactly three', async run(a) {
    const { gap, target, profile } = await bridgeLane(a, 3);
    const cobble = 'minecraft:cobblestone';
    await a.commands(a.equip('hotbar.0', cobble, 8), a.equip('hotbar.1', bridgeMaterial, 2));
    const args = { profile, allowBridge: true, bridgeBlocks: bridgeMaterial };
    const refused = await go(a, target, args);
    assert.equal(refused.reason, 'no_path', JSON.stringify(refused).slice(0, 1800));
    assert.match(refused.reasonDetail, /insufficient bridgeBlocks/);
    assert.equal(a.count(bridgeMaterial), 2);
    await verifyBridge(a, gap, 'minecraft:air');
    await a.commands(a.equip('hotbar.1', bridgeMaterial, 3));
    const result = await go(a, target, args);
    resultIs(result, 'pass');
    assert.equal(result.data.mode, 'terrain_nav');
    await verifyBridge(a, gap, bridgeMaterial);
    assert.deepEqual(a.store.self.value.feetCell, target);
    assert.equal(a.count(bridgeMaterial), 0);
    assert.equal(a.count(cobble), 8);
  } },
  { id: 'NAV-09', title: 'Terrain navigation clears a two-block-thick partition and can continue onto a bridge', async run(a) {
    const target = pos(0, 0, 4);
    const partition = [2, 3].flatMap((z) => [0, 1].map((y) => pos(0, y, z)));
    await a.commands(...corridor.map((line) => line.replace('minecraft:stone', 'minecraft:bedrock')),
      'fill 0 180 2 0 181 3 minecraft:stone',
      a.equip('hotbar.0', 'minecraft:diamond_pickaxe'));
    const refused = await go(a, target);
    assert.equal(refused.reason, 'no_path', JSON.stringify(refused).slice(0, 1800));
    const mined = await go(a, target, { allowMine: true });
    resultIs(mined, 'pass');
    assert.equal(mined.data.mode, 'terrain_nav');
    for (const p of partition) assert.equal(a.block(p)?.id, 'minecraft:air', p.join(','));
    assert.deepEqual(a.store.self.value.feetCell, target);

    const bridge = pos(0, 1, 3);
    const raisedGoal = pos(0, 2, 4);
    const obstruction = [pos(0, 3, 2), pos(0, 2, 2)];
    await a.commands('fill 0 181 0 0 181 2 minecraft:stone', set(pos(0, 1, 4), 'minecraft:stone'),
      ...obstruction.map((p) => set(p, 'minecraft:stone')), a.equip('hotbar.1', bridgeMaterial),
      `tp ${a.username} 0.5 182 0.5 0 0`);
    await until(() => a.store.self.value.onGround && isCell(a.store.self.value.feetCell, pos(0, 2, 0)), 'raised approach');
    await a.watchBlocks(async (events) => {
      const combined = await go(a, raisedGoal, {
        allowMine: true, allowBridge: true, bridgeBlocks: bridgeMaterial, profile: { maxDrop: 0 },
      });
      resultIs(combined, 'pass');
      assert.equal(combined.data.mode, 'terrain_nav');
      assert.deepEqual(events.filter((e) => e.actor === a.username &&
        [...obstruction, bridge].some((p) => isCell(p, e.pos))).map((e) => [e.pos, e.after.id]),
      [...obstruction.map((p) => [p, 'minecraft:air']), [bridge, bridgeMaterial]]);
    });
    await a.verifyBlock(bridge, bridgeMaterial);
    assert.equal(a.count(bridgeMaterial), 0);
    assert.deepEqual(a.store.self.value.feetCell, raisedGoal);
  } },
  { id: 'NAV-10', title: 'Mining permission does not allow opening a wall next to lava', async run(a) {
    const wall = pos(0, 0, 2);
    const lava = pos(0, 0, 3);
    const target = pos(0, 0, 4);
    await a.commands(...corridor.map((line) => line.replace('minecraft:stone', 'minecraft:bedrock')),
      'fill 0 182 0 0 182 4 minecraft:bedrock', 'fill 0 180 2 0 181 2 minecraft:stone',
      `setblock ${lava.join(' ')} minecraft:lava`, 'setblock 0 180 4 minecraft:stone',
      a.equip('hotbar.0', 'minecraft:diamond_pickaxe'));
    const result = await go(a, target, { allowMine: true });
    assert(['no_path', 'blocked_by_obstacle'].includes(result.reason), JSON.stringify(result).slice(0, 1800));
    await a.verifyBlock(wall, 'minecraft:stone');
    await a.verifyBlock(lava, 'minecraft:lava');
    assert.equal(a.store.self.value.inLava, false);
    assert(a.store.self.value.feetCell[2] < 2);
  } },
  { id: 'NAV-11', title: 'A goal in a one-block-high recess is reachable only with interaction range', async run(a) {
    const target = pos(0, 0, 4);
    await a.commands(...corridor, set(pos(0, 1, 4), 'minecraft:stone'));
    const refused = await go(a, target);
    assert.equal(refused.reason, 'no_path', JSON.stringify(refused).slice(0, 1800));
    const result = await go(a, target, { range: 1.5 });
    resultIs(result, 'pass');
    assert.deepEqual(a.store.self.value.feetCell, pos(0, 0, 3));
    await a.verifyBlock(pos(0, 1, 4), 'minecraft:stone');
  } },
  { id: 'NAV-12', title: 'An isolated floating island has no unassisted walking path', async run(a) {
    const island = pos(0, 14, 0);
    try {
      await a.commands(set(island, 'minecraft:stone'));
      const result = await go(a, pos(0, 15, 0), { thinkTimeoutMs: 250 });
      assert.equal(result.reason, 'no_path', JSON.stringify(result).slice(0, 1800));
      assert.equal(result.delta?.self.movedTo, undefined);
      assert.deepEqual(a.store.self.value.feetCell, pos(0, 0, 0));
      await a.verifyBlock(island, 'minecraft:stone');
    } finally {
      await a.commands(set(island, 'minecraft:air'));
    }
  } },
  { id: 'NAV-15', title: 'Walk around a low leaf canopy instead of forcing passage underneath', async run(a) {
    const target = pos(0, 0, 5);
    const leaves = 'minecraft:oak_leaves[persistent=true]';
    await a.commands('fill 0 181 1 0 181 4 ' + leaves, 'setblock 1 180 2 minecraft:oak_log');
    const result = await go(a, target);
    resultIs(result, 'pass');
    assert.equal(result.data.mode, 'pure_walk');
    assert.equal(result.delta?.blocks.changes.length ?? 0, 0);
    assert.deepEqual(a.store.self.value.feetCell, target);
    await a.verifyBlock(pos(0, 1, 2), leaves);
  } },
  { id: 'NAV-18', title: 'Interaction range stops short while range zero reaches the target cell', async run(a) {
    const target = pos(0, 0, 8);
    await until(() => a.store.self.value.onGround, 'standing at the starting goal');
    const stationary = await go(a, pos(0, 0, 0));
    resultIs(stationary, 'no_op');
    assert.equal(stationary.delta?.self.movedTo, undefined);
    resultIs(await go(a, target, { range: 3.5 }), 'pass');
    await until(() => Math.hypot(...a.store.self.value.feetCell.map((v, i) => v - target[i])) <= 3.5,
      'server-observed arrival inside interaction range', 500);
    const cell = a.store.self.value.feetCell;
    assert.notDeepEqual(cell, target);
    resultIs(await go(a, target), 'pass');
    assert.deepEqual(a.store.self.value.feetCell, target);
  } },
  { id: 'NAV-20', title: 'An explicit tick budget stops a long walk and allows a larger-budget retry', async run(a) {
    const target = pos(0, 0, 8);
    const result = await go(a, target, { budget: { maxTicks: 8 } });
    assert.equal(result.reason, 'budget_exceeded', JSON.stringify(result).slice(0, 1800));
    assert(a.store.self.value.pos[2] < 8);
    resultIs(await go(a, target, { budget: { maxTicks: 300, stallTicks: 250 } }), 'pass');
    assert.deepEqual(a.store.self.value.feetCell, target);
  } },
  { id: 'NAV-21', title: 'Invalid walk profile and budgets are rejected before movement', async run(a) {
    const invalid = [
      [{ profile: { maxDrop: -1 } }, /profile\.maxDrop/],
      [{ budget: { maxTicks: 0 } }, /budget\.maxTicks/],
      [{ budget: { maxTicks: NaN } }, /budget\.maxTicks/],
    ];
    const before = a.store.self.value.pos;
    for (const [args, field] of invalid) {
      const result = await go(a, pos(0, 0, 5), args);
      assert.equal(result.reason, 'precondition_failed', JSON.stringify(result));
      assert.match(result.reasonDetail, field);
      assert.equal(result.delta?.self.movedTo, undefined);
      assert.equal(a.activeStep(), undefined);
      assert.deepEqual(a.store.self.value.pos, before);
    }
  } },
  { id: 'NAV-22', title: 'A newly placed wall forces an active walk to fail without mining through it', async run(a) {
    const target = pos(0, 0, 8);
    const wall = pos(0, 0, 4);
    await a.commands('fill -1 180 -1 -1 184 8 minecraft:stone', 'fill 1 180 -1 1 184 8 minecraft:stone',
      'fill 0 180 -1 0 184 -1 minecraft:stone');
    let finished;
    const walking = go(a, target, { budget: { maxTicks: 100, stallTicks: 20 }, profile: { allowSprint: false } })
      .then((result) => { finished = result; return result; });
    try {
      await until(() => finished || a.store.self.value.pos[2] > 1, 'moving toward the destination');
      if (finished) assert.fail(`walk ended before obstacle: ${JSON.stringify(finished).slice(0, 1800)}`);
      await a.commands('fill 0 180 4 0 184 4 minecraft:stone');
      const result = await walking;
      assert(['stalled', 'no_path', 'blocked_by_obstacle'].includes(result.reason), JSON.stringify(result).slice(0, 2200));
      assert(result.reasonDetail, 'navigation explains the interruption');
      assert(a.store.self.value.pos[2] < 4, 'did not pass through the new wall');
      await a.verifyBlock(wall, 'minecraft:stone');
      assert(!result.delta?.blocks.changes.some((event) => event.actor === a.username));
    } finally {
      await walking;
    }
  } },
  { id: 'NAV-26', title: 'Jumping out of water stops on full air without terminating the enclosing Flow', async run(a) {
    try {
      await a.commands(
        'fill -1 180 0 -1 182 2 minecraft:glass', 'fill 1 180 0 1 182 2 minecraft:glass',
        'fill 0 180 0 0 182 0 minecraft:glass', 'fill 0 180 2 0 182 2 minecraft:glass',
        'fill 0 180 1 0 182 1 minecraft:water', `tp ${a.username} 0.5 180 1.5 0 0`,
      );
      await until(() => a.store.self.value.inWater && a.store.self.value.airPct < 95, 'player has used some air');
      const result = await a.call('flow__run', null, { program: { steps: [
        { op: 'call', action: 'body.motion.steer', args: {
          controls: { jump: true }, ticks: 100,
          until: { op: '==', args: [{ query: { kind: 'self', field: 'air_pct' } }, 100] },
        } },
        { op: 'assert', predicate: { op: '==', args: [{ query: { kind: 'self', field: 'air_pct' } }, 100] },
          message: 'the parent Flow observed full air' },
      ] } });
      assert.equal(result.controlStatus, 'completed', JSON.stringify(result).slice(0, 1800));
      assert(result.trace.some((phase) => phase.action === 'body.motion.steer' && phase.status === 'pass'));
      assert.equal(a.store.self.value.airPct, 100);
      assert.equal(a.activeStep(), undefined);
    } finally {
      await a.commands(`tp ${a.username} 0.5 180 -0.5 0 0`, 'fill 0 180 1 0 182 1 minecraft:air');
    }
  } },
];
