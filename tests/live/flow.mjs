import assert from 'node:assert/strict';
import { at, isCell, pos, resultIs, set, until } from './arena.mjs';
import { withTaggedEntities } from './ent.mjs';

const air = 'minecraft:air';
const dirt = 'minecraft:dirt';
const marker = pos(0, 0, 2);
const signal = pos(2, 0, 0);
const unknown = pos(0, 0, 1000);
const run = (a, steps, options = {}) => a.call('flow__run', null, { program: { steps, ...options } });
const action = (name, args) => ({ op: 'call', action: name, args });
const place = (p = marker) => action('act.block.place', { target: at(p), block: dirt, autoApproach: false });
const matches = (p, id = air) => ({ query: { kind: 'match_block', pos: p, expect: { id } } });
const check = (predicate) => ({ op: 'assert', predicate });
const wait = action('body.motion.steer', { controls: { sneak: true }, ticks: 80 });
const fillDirt = (a, count = 8) => a.commands(a.equip('hotbar.0', dirt, count));
const guard = (body, onTrip) => ({
  op: 'guard', invariants: [{ id: 'fixture.signal_clear', when: matches(signal) }], body, onTrip,
});
const named = (a, name, params) => a.call('flow__run', null, { name: `lib.std.${name}`, params });
const emptyLayer = () => Array.from({ length: 3 }, () => [null, null, null]);
const expr = (op, ...args) => ({ op, args });
const ref = (v) => ({ var: v });
const query = (kind, fields = {}) => ({ query: { kind, ...fields } });
const equal = (left, right) => ({ ...check(expr('==', left, right)), message: JSON.stringify(left) });

async function objectHandle(a, kind) {
  const observed = await a.call('obs__look', null, { detail: 'standard', radius: 5, height: 5 });
  resultIs(observed, 'pass');
  const handle = observed.data.text.match(new RegExp(`(?:^|\\n)- (obj:${kind}:[^\\s]+)`))?.[1];
  assert(handle, observed.data.text);
  return handle;
}

const logHandle = (a) => objectHandle(a, 'log');
const stone = 'minecraft:stone';
const stairFeet = (n, dy = 0) => pos(n - 4, dy - n, 0);
const stairColumn = (n) => [2, 1, 0].map((dy) => stairFeet(n, dy));
const fastPick = 'minecraft:diamond_pickaxe{Enchantments:[{id:"minecraft:efficiency",lvl:5s}]}';
const stairs = (a, count) => named(a, 'staircase_down', {
  facing: 'east', targetY: stairFeet(count)[1], maxSteps: count + 1, stopOnOre: false,
});
const actorChanges = (a, events) => events.filter((e) => e.actor === a.username)
  .map(({ pos: p, before, after }) => [p, before.id, after.id]);

async function withStaircase(a, count, setup, runFixture, { startX = -3.5, firstTop = stone } = {}) {
  const minY = stairFeet(count, -2)[1];
  const maxX = stairFeet(count + 1)[0];
  const park = `tp ${a.username} 0.5 180 -2.5 0 0`;
  try {
    // Suppress drops so the final collection action cannot walk back up the staircase.
    await a.commands(park, 'gamerule doTileDrops false', `fill -5 ${minY} -1 ${maxX} 183 1 ${stone}`,
      'fill -4 180 0 -4 182 0 minecraft:air', a.equip('hotbar.0', fastPick),
      `effect give ${a.username} minecraft:haste 45 1 true`,
      ...setup, `tp ${a.username} ${startX} 180 0.5 -90 0`);
    await until(() => isCell(stairFeet(0), a.store.self.value.feetCell) &&
      a.block(stairColumn(1)[0])?.id === firstTop && a.count('minecraft:diamond_pickaxe') === 1,
    'staircase entrance, first slice and pickaxe');
    await runFixture();
  } finally {
    await a.commands(park,
      `fill -5 ${minY} -1 ${maxX} 178 1 ${air}`, 'gamerule doTileDrops true',
      `effect clear ${a.username} minecraft:haste`);
    await a.reset();
  }
}

async function interruptSteer(a, program, interrupt) {
  let finished;
  const pending = run(a, program).then((result) => { finished = result; return result; });
  try {
    await until(() => a.store.self.value.sneaking || finished, 'Flow steer visible on the server');
    assert(!finished, `Flow completed before it could be interrupted: ${JSON.stringify(finished)}`);
    await interrupt();
  } finally {
    await pending;
  }
  return pending;
}

export const flow = [
  { id: 'FLOW-20', title: 'Eight nested flows can place a block; depth nine and mutual recursion are rejected', async run(a) {
    const baseline = a.flowEvaluator.list().map((name) => a.flowEvaluator.get(name));
    const name = (n) => `lib.agent.fixture_depth_${n}`;
    const program = (n, steps) => ({ name: name(n), steps });
    await fillDirt(a, 1);
    try {
      a.flowEvaluator.define(program(0, [place()]));
      for (let n = 1; n < 8; n++) a.flowEvaluator.define(program(n, [action(name(n - 1), {})]));
      const rejected = await run(a, [{ op: 'seq', steps: [action(name(7), {})] }]);
      resultIs(rejected, 'unobservable', 'precondition_failed');
      assert.match(rejected.reasonDetail, /nesting depth exceeds 8/);
      assert.throws(() => a.flowEvaluator.validateFlows([
        program(0, [action(name(1), {})]), program(1, [action(name(0), {})]),
      ]), /cyclic flow call/);
      await a.verifyBlock(marker, air);
      assert.equal(a.count(dirt), 1);
      resultIs(await run(a, [action(name(7), {})]), 'pass');
      await a.verifyBlock(marker, dirt);
      assert.equal(a.count(dirt), 0);
    } finally {
      a.flowEvaluator.replaceFlows(baseline);
    }
  } },
  { id: 'FLOW-03', title: 'Flow carves alternating halves of a real 6 by 6 wall using parity and basis', async run(a) {
    const origin = pos(-2, 0, 3);
    const all = [0, 3].flatMap((u0) => Array.from({ length: 18 }, (_, i) =>
      pos(i % 3 + u0 - 2, Math.floor(i / 3), 3)));
    const parityAt = ([x, y]) => (x + y) % 2;
    await a.commands('fill -2 180 3 3 185 3 minecraft:dirt', 'fill -2 180 0 3 180 0 minecraft:stone',
      `tp ${a.username} -0.5 181 0.5 0 0`,
      a.equip('hotbar.0', 'minecraft:diamond_shovel{Enchantments:[{id:"minecraft:efficiency",lvl:5s}]}'));
    for (const parity of [0, 1]) {
      const coordinate = expr('vec_add', origin, expr('vec_add',
        expr('vec_scale', ref('frame.right'), ref('u')), expr('vec_scale', [0, 1, 0], ref('v'))));
      await a.watchBlocks(async (events) => {
        resultIs(await run(a, [
          { op: 'let', name: 'frame', value: expr('basis', 'north') },
          { op: 'for_each', source: [0, 3], as: 'lane', body: [
            action('body.motion.walk', { target: at(expr('vec_add', pos(-1, 1, 0), expr('vec_scale', [1, 0, 0], ref('lane')))), range: 0 }),
            { op: 'for_each', source: expr('range', 0, 6), as: 'v', body: [
              { op: 'for_each', source: expr('range', ref('lane'), expr('+', ref('lane'), 3)), as: 'u', body: [
                { op: 'branch', cond: expr('==', expr('%', expr('+', ref('u'), ref('v')), 2), parity), then: [
                  action('act.block.mine', { target: at(coordinate), autoApproach: false }),
                ] },
              ] },
            ] },
          ] },
        ]), 'pass');
        const demolished = events.filter((e) => e.actor === a.username && e.before.id === dirt && e.after.id === air);
        assert.deepEqual(demolished.map(({ pos: p }) => p), all.filter((p) => parityAt(p) === parity));
      });
      const shell = (await a.snapshot(origin, pos(3, 5, 3))).value.blocks;
      const remaining = shell.filter(({ spec }) => spec.id === dirt).map(({ pos: p }) => p.join(',')).sort();
      assert.deepEqual(remaining, parity === 0 ? all.filter((p) => parityAt(p) === 1).map((p) => p.join(',')).sort() : []);
    }
  } },
  { id: 'FLOW-11', title: 'The built-in wood-strip Flow transforms all five cells of a live log handle', async run(a) {
    await a.commands('fill 0 180 2 0 184 2 minecraft:spruce_log', 'setblock 0 180 -1 minecraft:stone',
      `tp ${a.username} 0.5 181 -0.5 0 0`, a.equip('hotbar.0', 'minecraft:iron_axe'));
    const handle = await logHandle(a);
    const result = await named(a, 'wood_strip', { handle });
    resultIs(result, 'pass');
    assert.equal(result.trace.filter((step) => step.action === 'act.work.strip' && step.status === 'pass').length, 5);
    for (let y = 0; y < 5; y++) await a.verifyBlock(pos(0, y, 2), 'minecraft:stripped_spruce_log[axis=y]');
  } },
  { id: 'FLOW-25', title: 'Flow expressions evaluate arithmetic, lists, vectors and three-valued observations', async run(a) {
    const n = ref('n');
    const collection = (op, source, body) => ({ op, source, as: 'n', expr: body });
    const hidden = query('block_prop', { pos: unknown, prop: 'is_air' });
    const odd = expr('==', expr('%', n, 2), 1);
    const samples = [
      [expr('+', 3, 4), 7], [expr('-', 3, 4), -1], [expr('*', 3, 4), 12], [expr('/', 3, 4), 0.75], [expr('%', 7, 3), 1],
      [expr('floor', -0.2), -1], [expr('ceil', -0.2), 0], [expr('abs', -3), 3],
      [expr('min', 2, -3, 1), -3], [expr('max', 2, -3, 1), 2],
      [expr('range', 3), [0, 1, 2]], [expr('range', 2, 5), [2, 3, 4]],
      [collection('map', [1, 2, 3], expr('*', n, 2)), [2, 4, 6]],
      [collection('filter', [0, 1, 2, 3], odd), [1, 3]],
      [collection('sort_by', [3, -1, 2], expr('abs', n)), [-1, 2, 3]],
      [collection('any', [0, 1, 2], odd), true], [collection('every', [1, 3, 4], odd), false],
      [expr('sum', [1, 2, 3]), 6], [expr('len', [1, 2, 3]), 3], [expr('at', [1, 2, 3], 1), 2],
      [expr('contains', [[1, 2], [3, 4]], [1, 2]), true], [expr('concat', 'slot:', 3), 'slot:3'],
      [expr('vec_add', [1, 2, 3], [3, 2, 1]), [4, 4, 4]], [expr('vec_sub', [3, 2, 1], [1, 2, 3]), [2, 0, -2]],
      [expr('vec_scale', [1, 2, -3], 2), [2, 4, -6]], [expr('dist', [0, 0, 0], [3, 4, 0]), 5],
      [expr('offset', marker, [1, 0, 0]), pos(1, 0, 2)], [expr('at', expr('basis', 'north'), 'right'), [1, 0, 0]],
      [expr('and', hidden, false), false], [expr('or', hidden, true), true], [expr('not', false), true],
      [expr('coalesce', null, hidden, 7), 7], [expr('coalesce', false, true), false],
      ...[expr('+', hidden, 1), expr('vec_scale', [1, 0, 0], hidden), expr('and', hidden, true), expr('or', hidden, false)]
        .map((value) => [expr('coalesce', value, 'missing'), 'missing']),
    ];
    await fillDirt(a, 1);
    resultIs(await run(a, [...samples.map(([left, right]) => equal(left, right)), place()]), 'pass');
    await a.verifyBlock(marker, dirt);
  } },
  { id: 'FLOW-26', title: 'Live Flow queries agree with inventory, windows, geometry, entities and second-day time', async run(a) {
    const ore = pos(0, 1, 2);
    const chest = pos(1, 0, 2);
    const pick = 'minecraft:iron_pickaxe';
    const diamond = 'minecraft:diamond';
    try {
      await a.commands('time set 38000', set(ore, 'minecraft:iron_ore'), set(pos(-2, 0, 1), 'minecraft:oak_log'),
        set(chest, 'minecraft:chest{Items:[{Slot:0b,id:"minecraft:diamond",Count:3b}]}'),
        a.equip('hotbar.0', pick), a.equip('inventory.0', diamond));
      const handle = await logHandle(a);
      resultIs(await a.call('body__hand', 'select', { slot: 0 }), 'pass');
      resultIs(await a.call('body__motion', 'aim', { target: at(ore) }), 'pass');
      await until(() => Math.abs(a.store.self.value.yaw) < 2 && Math.abs(a.store.self.value.pitch - 3.43) < 2, 'ore aim settled');
      resultIs(await a.call('obs__query', 'raycast', { maxDistance: 5 }), 'pass');
      await withTaggedEntities(a, 'mcagent_flow26', [['zombie', -2.5, 180, 3.5, 'NoAI:1b,PersistenceRequired:1b']], async () => {
        const zombie = await until(() => a.store.entityList().find(({ type }) => type === 'minecraft:zombie'), 'hostile query target');
        const slot = (scope, fields) => query('find_slot', { scope, ...fields });
        const head = (value) => expr('at', value, 0);
        const prop = (value, name) => expr('at', value, name);
        const checks = [
          [query('self', { field: 'time_of_day' }), 'night'],
          [query('self', { field: 'held_durability_left' }), 250],
          [prop(query('crosshair', { maxDist: 5 }), 'pos'), ore],
          [query('crosshair', { maxDist: 1 }), null],
          [prop(query('block', { pos: ore }), 'id'), 'minecraft:iron_ore'],
          [query('block_prop', { pos: ore, prop: 'is_ore' }), true],
          [matches(ore, 'minecraft:iron_ore'), true],
          [query('inv_count', { item: diamond }), 1],
          [prop(query('inv_slot', { invSlot: 0 }), 'item'), pick],
          [slot('inv', { empty: true, exclude: [0, 1] }), 2],
          [expr('len', query('object_cells', { handle })), 1],
          [prop(head(query('area_cells', { anchor: ore, size: [1, 1, 1] })), 'pos'), ore],
          [prop(head(query('exposed_blocks', { match: { id: 'minecraft:iron_ore' }, radius: 5 })), 'pos'), ore],
          [prop(head(query('entities', { filter: { hostile: true, radius: 5 } })), 'id'), zombie.id],
          [expr('<', query('nearest_hostile_dist'), 5), true],
          [query('hazard_adjacent', { kindFilter: 'lava' }), false],
          [query('entity_alive', { entityId: zombie.id }), true],
        ];
        resultIs(await run(a, checks.map(([left, right]) => equal(left, right))), 'no_op');
        resultIs(await a.call('body__hand', 'use_block', { pos: chest }), 'pass');
        resultIs(await run(a, [
          equal(prop(query('window_slot', { menuSlot: 0 }), 'count'), 3),
          equal(query('cursor'), null),
          equal(slot('window_container', { item: diamond }), 0),
          equal(slot('window_container', { empty: true, exclude: [0, 1] }), 2),
          equal(slot('window_player', { item: diamond }), 27),
        ]), 'no_op');
      });
    } finally {
      if (a.store.window.value.windowId > 0) await a.call('body__window', 'close');
      await a.commands('time set day');
    }
  } },
  { id: 'FLOW-01', title: 'Sparse 3D blueprint builds supports before the upper layer and preserves block properties', async run(a) {
    const origin = pos(-1, 0, 2);
    const stair = { id: 'minecraft:oak_stairs', props: { facing: 'south', half: 'bottom' } };
    const slab = { id: 'minecraft:stone_slab', props: { type: 'top' } };
    const grid = [emptyLayer(), emptyLayer(), emptyLayer()];
    grid[0][0] = [{ id: dirt }, stair, { id: dirt }];
    grid[1][0][0] = { id: dirt };
    grid[1][0][1] = slab;
    grid[2][0][0] = { id: dirt };
    await fillDirt(a, 4);
    await a.commands(a.equip('hotbar.1', stair.id), a.equip('hotbar.2', slab.id));
    await a.watchBlocks(async (events) => {
      resultIs(await named(a, 'blueprint3d', { origin, grid }), 'pass');
      const placements = events.filter((e) => e.actor === a.username && e.before.id === air);
      assert.equal(placements.length, 6);
      assert.deepEqual(placements.map((e) => e.pos[1]), [180, 180, 180, 181, 181, 182]);
    });
    for (const [y, layer] of grid.entries()) {
      for (const [z, row] of layer.entries()) {
        for (const [x, spec] of row.entries()) {
          const props = Object.entries(spec?.props ?? {}).map(([key, value]) => `${key}=${value}`);
          await a.verifyBlock(pos(x - 1, y, z + 2), `${spec?.id ?? air}${props.length ? `[${props.join(',')}]` : ''}`);
        }
      }
    }
    for (const id of [dirt, stair.id, slab.id]) assert.equal(a.count(id), 0);
  } },
  { id: 'FLOW-02', title: 'An interrupted blueprint resumes without replacing confirmed blocks and becomes a no-op', async run(a) {
    const cells = [pos(0, 0, 2), pos(1, 0, 2), pos(2, 0, 2)];
    const params = { origin: cells[0], grid: [[[...cells.map(() => ({ id: dirt }))]]],
      extraGuards: [{ id: 'fixture.partial_build', when: { op: 'or', args: [
        matches(cells[0]), matches(signal, dirt),
      ] } }] };
    await fillDirt(a, cells.length);
    try {
      const first = await named(a, 'blueprint3d', params);
      assert.equal(first.controlStatus, 'interrupted', JSON.stringify(first).slice(0, 2200));
      assert.equal(first.reason, 'guard_tripped');
      await a.verifyBlock(cells[0], dirt);
      for (const cell of cells.slice(1)) await a.verifyBlock(cell, air);
      assert.equal(a.count(dirt), cells.length - 1);
      await a.commands(set(signal, dirt));
      await a.watchBlocks(async (events) => {
        resultIs(await named(a, 'blueprint3d', params), 'pass');
        assert.deepEqual(events.filter((e) => e.actor === a.username).map((e) => e.pos), cells.slice(1));
      });
      for (const cell of cells) await a.verifyBlock(cell, dirt);
      assert.equal(a.count(dirt), 0);
      resultIs(await named(a, 'blueprint3d', params), 'no_op');
    } finally {
      await a.commands(set(signal, air));
    }
  } },
  { id: 'FLOW-04', title: 'Numeric grid order determines the authoritative order of nine block removals', async run(a) {
    const pattern = [[1, 2, 3], [8, 9, 4], [7, 6, 5]];
    const expected = [];
    pattern.forEach((row, y) => row.forEach((n, x) => { expected[n - 1] = pos(x - 1, y, 3); }));
    await a.commands('fill -1 180 3 1 182 3 minecraft:dirt', a.equip('hotbar.0', 'minecraft:wooden_shovel'));
    await a.watchBlocks(async (events) => {
      resultIs(await run(a, [
        { op: 'let', name: 'grid', value: { op: 'grid2d_expand', origin: pos(-1, 0, 3), facing: 'north', pattern, order: 'numeric' } },
        { op: 'for_each', source: { var: 'grid' }, as: 'cell', body: [
          action('act.block.mine', { target: at({ var: 'cell.pos' }), autoApproach: false }),
        ] },
      ]), 'pass');
      assert.deepEqual(events.filter((e) => e.actor === a.username && e.after.id === air &&
        expected.some((p) => isCell(p, e.pos))).map((e) => e.pos), expected);
    });
    await a.verify('blocks -1 180 3 1 182 3 -1 180 4 all');
  } },
  { id: 'FLOW-05', title: 'Cardinal bases and asymmetric grid offsets agree with the real fixture in every direction', async run(a) {
    const directions = [
      ['north', pos(-4, 0, -4), [1, 0, 0]],
      ['east', pos(4, 0, -4), [0, 0, 1]],
      ['south', pos(4, 0, 4), [-1, 0, 0]],
      ['west', pos(-4, 0, 4), [0, 0, -1]],
    ];
    const steps = [];
    for (const [facing, origin, right] of directions) {
      const target = origin.map((v, i) => v + right[i] * 2 + Number(i === 1));
      await a.commands(set(origin, 'minecraft:stone'), set(target, dirt));
      steps.push(
        { op: 'let', name: 'frame', value: { op: 'basis', args: [facing] } },
        check({ op: '==', args: [{ var: 'frame.right' }, right] }),
        { op: 'let', name: 'pattern', value: { op: 'grid2d_expand', origin, facing, pattern: [[1, 0, 0], [0, 0, 2]] } },
        { op: 'for_each', source: { var: 'pattern' }, as: 'cell', body: [
          { op: 'branch', cond: { op: '==', args: [{ var: 'cell.value' }, 1] },
            then: [check(matches({ var: 'cell.pos' }, 'minecraft:stone'))],
            else: [check(matches({ var: 'cell.pos' }, dirt))] },
        ] },
      );
    }
    resultIs(await run(a, steps), 'no_op');
    const rejected = await a.call('flow__run', null, {
      program: { params: { facing: { kind: 'cardinal_dir', required: true } }, steps: [check(true)] },
      params: { facing: 'north-east' },
    });
    resultIs(rejected, 'unobservable', 'precondition_failed');
  } },
  { id: 'FLOW-06', title: 'Built-in staircase mines ten 1x3 slices top down and walks to targetY', async run(a) {
    const count = 10;
    const steps = Array.from({ length: count }, (_, i) => i + 1);
    await withStaircase(a, count, [], async () => {
      await a.watchEvents('self_tick', async (frames) => a.watchBlocks(async (events) => {
        const result = await stairs(a, count);
        resultIs(result, 'pass');
        assert.equal(result.controlStatus, 'completed');
        assert.deepEqual(actorChanges(a, events), steps.flatMap(stairColumn).map((p) => [p, stone, air]));
        const walks = result.trace.filter((step) => step.action === 'body.motion.walk');
        assert.equal(walks.length, count);
        assert(walks.every(({ status, control }) => status === 'pass' && control === 'completed'));
        await until(() => frames.some(({ self }) => self.onGround && isCell(self.feetCell, stairFeet(count))),
          'grounded at targetY');
        const grounded = frames.filter(({ self }) => self.onGround).map(({ self }) => self.feetCell);
        let previous = -1;
        for (const n of steps) {
          previous = grounded.findIndex((p, i) => i > previous && isCell(p, stairFeet(n)));
          assert.notEqual(previous, -1, `no grounded entry for stair ${n}`);
        }
        assert.deepEqual(a.store.self.value.feetCell, stairFeet(count));
      }));
      for (const n of steps) {
        for (const p of stairColumn(n)) await a.verifyBlock(p, air);
        await a.verifyBlock(stairFeet(n, -1), stone);
      }
      await a.verifyBlock(stairColumn(count + 1)[0], stone);
    });
  } },
  { id: 'FLOW-07', title: 'Built-in staircase repairs a hollow floor before stepping on it', async run(a) {
    const floor = stairFeet(1, -1);
    const repair = 'minecraft:cobblestone';
    await withStaircase(a, 1, [set(floor, air), a.equip('hotbar.1', repair)], async () => {
      await a.verifyBlock(floor, air);
      assert.equal(a.count(repair), 1);
      await a.watchEvents('self_tick', async (frames) => a.watchBlocks(async (events) => {
        const result = await stairs(a, 1);
        resultIs(result, 'pass');
        assert.equal(result.controlStatus, 'completed');
        assert.deepEqual(actorChanges(a, events), [...stairColumn(1).map((p) => [p, stone, air]), [floor, air, repair]]);
        const placement = events.find((e) => e.actor === a.username && isCell(e.pos, floor));
        const entry = frames.find(({ self }) => self.feetCell[0] >= stairFeet(1)[0]);
        assert(entry, 'expected a server-observed entry into the repaired step');
        assert(placement.tick < entry.tick, `repair tick ${placement.tick}, entry tick ${entry.tick}`);
        assert.deepEqual(a.store.self.value.feetCell, stairFeet(1));
      }));
      assert.equal(a.count(repair), 0);
      await a.verifyBlock(floor, repair);
    }, { startX: -3.2 });
  } },
  { id: 'FLOW-08', title: 'Built-in staircase detects water and lava and stops before entering either', async run(a) {
    const slice = stairColumn(1);
    for (const kind of ['water', 'lava']) {
      const water = kind === 'water';
      const fluid = slice[water ? 2 : 1];
      const id = `minecraft:${kind}`;
      // Water is exposed by mining above its basin. For lava, the sign contains
      // the source next to the player while air above exposes it to the observer.
      const containment = water ? [] : [set(slice[0], air), set(stairFeet(0), 'minecraft:oak_sign')];
      await withStaircase(a, 1, [...containment, set(fluid, id)], async () => {
        await a.verifyBlock(fluid, `${id}[level=0]`);
        if (!water) await until(() => a.block(fluid)?.fluid?.kind === kind, 'adjacent lava source');
        await a.watchEvents('self_tick', async (frames) => a.watchBlocks(async (events) => {
          const result = await stairs(a, 1);
          if (water) {
            resultIs(result, 'fail', 'effect_not_observed');
            assert.equal(result.controlStatus, 'completed');
          } else {
            assert.equal(result.reason, 'guard_tripped', JSON.stringify(result).slice(0, 2400));
            assert.equal(result.controlStatus, 'interrupted');
          }
          assert.deepEqual(actorChanges(a, events), water ? slice.slice(0, 2).map((p) => [p, stone, air]) : []);
          assert(!result.trace.some(({ action: name }) => name === 'body.motion.walk'));
          const stoppedAt = a.store.serverTick;
          await until(() => frames.at(-1)?.tick > stoppedAt, 'server tick after fluid stop');
          assert(frames.every(({ self }) =>
            isCell(self.feetCell, stairFeet(0)) && !self.inWater && !self.inLava));
        }));
        await a.verifyBlock(fluid, `${id}[level=0]`);
        await a.verifyBlock(stairFeet(2), stone);
      }, { firstTop: water ? stone : air });
    }
  } },
  { id: 'FLOW-09', title: 'Built-in mine cluster harvests and collects connected spruce and coal', async run(a) {
    const spruce = 'minecraft:spruce_log';
    const coal = 'minecraft:coal';
    const clusters = [
      ['log', spruce, spruce, -2, 'minecraft:iron_axe'],
      ['ore', 'minecraft:coal_ore', coal, 2, 'minecraft:iron_pickaxe'],
    ];
    const keys = (cells) => cells.map((p) => p.join(',')).sort();
    try {
      for (const [kind, block, drop, x, tool] of clusters) {
        const cells = [pos(x, 0, 2), pos(x, 1, 2), pos(x, 0, 3)];
        await a.commands(`tp ${a.username} 0.5 180 0.5 0 0`, ...cells.map((p) => set(p, block)),
          a.equip('hotbar.0', tool));
        const handle = await objectHandle(a, kind);
        assert.deepEqual(keys(a.store.objectCells(handle).map(({ pos: p }) => p)), keys(cells));
        assert.equal(a.count(drop), 0);
        await a.watchBlocks(async (events) => {
          const result = await named(a, 'mine_cluster', { handle });
          resultIs(result, 'pass');
          assert.equal(result.controlStatus, 'completed');
          const changes = actorChanges(a, events);
          assert(changes.every(([, before, after]) => before === block && after === air), JSON.stringify(changes));
          assert.deepEqual(keys(changes.map(([p]) => p)), keys(cells));
          assert(result.trace.some((step) => step.action === 'act.inv.collect' &&
            step.control === 'completed' && ['pass', 'no_op'].includes(step.status)));
        });
        for (const p of cells) await a.verifyBlock(p, air);
        await until(() => a.count(drop) === cells.length, `${cells.length} collected ${drop}`);
      }
      for (const drop of [spruce, coal]) assert.equal(a.count(drop), 3);
    } finally {
      await a.reset();
    }
  } },
  { id: 'FLOW-13', title: 'Built-in melee Flow waits for cooldown and exits after a real zombie kill', async run(a) {
    const objective = 'live_flow13_kill';
    await a.commands('fill -2 184 0 2 184 7 minecraft:stone', 'fill -1 180 6 1 182 6 minecraft:stone',
      a.equip('hotbar.0', 'minecraft:diamond_sword'));
    try {
      await a.commands(`scoreboard objectives add ${objective} minecraft.killed:minecraft.zombie`,
        `scoreboard players set ${a.username} ${objective} 0`);
      await withTaggedEntities(a, 'mcagent_flow13', [
        ['zombie', 0.5, 180, 3.5, 'NoAI:1b,PersistenceRequired:1b,IsBaby:0b,CanPickUpLoot:0b'],
      ], async () => {
        const zombie = await until(() => a.store.entityList().find((e) => e.type === 'minecraft:zombie'), 'zombie on observer stream');
        await a.watchEvents('entity_delta', async (frames) => {
          const result = await a.call('flow__run', null, { name: 'lib.std.combat_melee', params: { entityId: zombie.id } });
          resultIs(result, 'pass');
          assert(result.trace.some((step) => step.action === 'watch.await' && step.status === 'pass'));
          assert(result.trace.filter((step) => step.action === 'body.hand.attack').length >= 2);
          await until(() => frames.some((frame) => frame.removed.includes(zombie.id)), 'zombie removed after melee');
          const hp = frames.flatMap((frame) => frame.updated).filter((entity) => entity.id === zombie.id).map((entity) => entity.hp);
          assert(hp.some((value) => value > 0 && value < zombie.hp), JSON.stringify(hp));
        });
        await a.verify(`score ${a.username} ${objective} matches 1`);
      });
    } finally {
      await a.commands(`scoreboard objectives remove ${objective}`);
    }
  } },
  { id: 'FLOW-12', title: 'Built-in smelt pipeline shards stock across three lit furnaces with active watches', async run(a) {
    const furnaces = [-1, 0, 1].map((x) => pos(x, 0, 2));
    const input = 'minecraft:raw_iron';
    const fuel = 'minecraft:coal';
    const watchIds = [];
    await a.commands(...furnaces.map((p) => set(p, 'minecraft:furnace')),
      a.equip('hotbar.0', input, 7), a.equip('hotbar.1', fuel, 4));
    try {
      const result = await named(a, 'smelt_pipeline', { furnaces, input, fuel });
      const watches = (await a.call('watch', 'list')).data;
      for (const { id } of watches) if (furnaces.some((p) => id.startsWith(`smelt:${p.join(',')}:`))) watchIds.push(id);
      resultIs(result, 'pass');
      assert.equal(watchIds.length, 3);
      assert.equal(a.count(input), 0);
      assert.equal(a.count(fuel), 0);
      assert.equal(a.count('minecraft:iron_ingot'), 0);
      assert.equal(a.store.window.value.windowId, 0);
      for (const [i, p] of furnaces.entries()) {
        await a.verifyBlock(p, 'minecraft:furnace[lit=true]');
        await a.verify(`data block ${p.join(' ')} Items[{Slot:0b,id:"${input}",Count:${i === 0 ? 3 : 2}b}]`);
      }
      await a.verify(`data block ${furnaces[0].join(' ')} Items[{Slot:1b,id:"${fuel}",Count:1b}]`);
    } finally {
      for (const id of watchIds) await a.call('watch', 'remove', { id });
    }
  } },
  { id: 'FLOW-14', title: 'Known and unknown branch predicates select only their permitted world effects', async run(a) {
    await fillDirt(a);
    const other = pos(0, 0, 3);
    for (const [p, onUnknown, expected, effect, reason] of [
      [signal, 'abort', marker, 'pass'],
      [pos(0, -1, 0), 'abort', other, 'pass'],
      [unknown, 'abort', null, 'unobservable', 'insufficient_evidence'],
      [unknown, 'skip', null, 'no_op'],
      [unknown, 'else', other, 'pass'],
    ]) {
      await a.commands(set(marker, air), set(other, air));
      resultIs(await run(a, [{ op: 'branch', cond: matches(p), onUnknown, then: [place()], else: [place(other)] }]), effect, reason);
      for (const cell of [marker, other]) await a.verifyBlock(cell, cell === expected ? dirt : air);
    }
    assert.equal(a.count(dirt), 5);
  } },
  { id: 'FLOW-15', title: 'Assert recovery rechecks the original world predicate before continuing', async run(a) {
    await fillDirt(a);
    const followup = pos(0, 0, 3);
    for (const [predicate, effect, reason] of [
      [matches(marker, dirt), 'pass'],
      [matches(marker, 'minecraft:stone'), 'fail', 'effect_not_observed'],
      [matches(unknown, dirt), 'unobservable', 'insufficient_evidence'],
    ]) {
      await a.commands(set(marker, air), set(followup, air));
      resultIs(await run(a, [
        { op: 'assert', predicate, retries: 1, onFail: 'recover', recover: [place()] }, place(followup),
      ]), effect, reason);
      await a.verifyBlock(marker, dirt);
      await a.verifyBlock(followup, effect === 'pass' ? dirt : air);
    }
  } },
  { id: 'FLOW-16', title: 'For-each continue cannot swallow guard trips, timeouts or cancellation', async run(a) {
    await fillDirt(a);
    const loop = (first) => [{ op: 'for_each', source: [1, 2], as: 'item', onItemFail: 'continue', body: [
      { op: 'branch', cond: { op: '==', args: [{ var: 'item' }, 1] }, then: [first], else: [place()] },
    ] }];
    const guardResult = await interruptSteer(a, loop(guard([wait])), () => a.commands(set(signal, dirt)));
    assert.equal(guardResult.controlStatus, 'interrupted', JSON.stringify(guardResult));
    assert.equal(guardResult.reason, 'guard_tripped');
    await a.verifyBlock(marker, air);
    await a.commands(set(signal, air));
    const timeout = await run(a, loop(action('watch.await', { until: matches(signal, dirt), maxTicks: 5 })));
    assert.equal(timeout.controlStatus, 'interrupted', JSON.stringify(timeout));
    assert.equal(timeout.reason, 'budget_exceeded');
    await a.verifyBlock(marker, air);
    const stopped = await interruptSteer(a, loop(wait), async () => resultIs(await a.call('body__motion', 'stop'), 'pass'));
    assert.equal(stopped.controlStatus, 'interrupted', JSON.stringify(stopped));
    assert.equal(stopped.reason, 'cancelled');
    await a.verifyBlock(marker, air);
  } },
  { id: 'FLOW-17', title: 'For-each retries a transient occupied target and continues to another cell', async run(a) {
    const later = pos(0, 0, 3);
    const loop = (maxRetries) => ({ op: 'for_each', source: [marker, later], as: 'cell', onItemFail: 'retry', maxRetries,
      body: [
        { op: 'try', body: [place({ var: 'cell' })], catch: [
          action('act.block.mine', { target: at({ var: 'cell' }), autoApproach: false }),
          check(false),
        ] },
      ] });
    await a.commands(set(marker, 'minecraft:stone'), a.equip('hotbar.1', 'minecraft:iron_pickaxe'));
    await fillDirt(a, 2);
    resultIs(await run(a, [loop(4)]), 'unobservable', 'precondition_failed');
    await a.verifyBlock(marker, 'minecraft:stone');
    const result = await run(a, [loop(2)]);
    resultIs(result, 'pass');
    assert.deepEqual(result.trace.filter((step) => step.action === 'act.block.place').map((step) => step.status),
      ['unobservable', 'pass', 'pass']);
    for (const p of [marker, later]) await a.verifyBlock(p, dirt);
    assert.equal(a.count(dirt), 0);
  } },
  { id: 'FLOW-18', title: 'Try/finally returns the live cursor and closes its container on interruption', async run(a) {
    const chest = pos(0, 0, 2);
    await a.commands(set(chest, 'minecraft:chest{Items:[{Slot:0b,id:"minecraft:diamond",Count:3b}]}'));
    try {
      const result = await interruptSteer(a, [{ op: 'try', body: [
        action('body.hand.use_block', { pos: chest }),
        action('body.window.click', { menuSlot: 0, mode: 'left' }),
        { ...check({ op: '!=', args: [{ query: { kind: 'cursor' } }, null] }), retries: 3 },
        wait,
      ], finally: [action('body.window.close', { onCursorFull: 'abort' })] }], async () => {
        assert.equal(a.store.window.value.carried?.count, 3);
        resultIs(await a.call('body__motion', 'stop'), 'pass');
      });
      assert.equal(result.controlStatus, 'interrupted', JSON.stringify(result));
      assert.equal(result.reason, 'cancelled');
      assert.equal(a.store.window.value.windowId, 0);
      assert.equal(a.store.window.value.carried, null);
      assert.equal(a.count('minecraft:diamond'), 3);
    } finally {
      if (a.store.window.value.windowId > 0) await a.call('body__window', 'close', { onCursorFull: 'drop' });
    }
  } },
  { id: 'FLOW-19', title: 'On-trip rescue places a block after releasing its own unsafe scope', async run(a) {
    await fillDirt(a, 1);
    const result = await interruptSteer(a, [guard([wait], [place()])], () => a.commands(set(signal, dirt)));
    assert.equal(result.controlStatus, 'interrupted', JSON.stringify(result));
    assert.equal(result.reason, 'guard_tripped');
    await a.verifyBlock(signal, dirt);
    await a.verifyBlock(marker, dirt);
    assert.equal(a.count(dirt), 0);
  } },
  { id: 'FLOW-21', title: 'Step, tick and wall budgets independently stop Flow execution after partial progress', async run(a) {
    await fillDirt(a);
    const later = pos(0, 0, 3);
    for (const [budget, inner] of [
      [{ maxSteps: 1 }, check(true)],
      [{ maxTicks: 20 }, wait],
      [{ maxWallMs: 1000 }, wait],
    ]) {
      await a.commands(set(marker, air), set(later, air));
      const result = await run(a, [place(), inner, place(later)], { budget });
      assert.equal(result.controlStatus, 'interrupted', JSON.stringify(result));
      assert.equal(result.reason, 'budget_exceeded');
      await a.verifyBlock(marker, dirt);
      await a.verifyBlock(later, air);
    }
  } },
  { id: 'FLOW-23', title: 'Read-only and already-satisfied programs finish without claiming an effect', async run(a) {
    await a.commands(set(marker, dirt));
    for (const steps of [[check(matches(marker, dirt))], [place()]]) {
      const result = await run(a, steps);
      resultIs(result, 'no_op');
      assert.equal(result.delta?.blocks.changes.length, 0);
      await a.verifyBlock(marker, dirt);
    }
  } },
  { id: 'FLOW-24', title: 'Bare object parameters are evaluated and mixed reserved keys fail before world effects', async run(a) {
    await fillDirt(a, 1);
    resultIs(await run(a, [action('act.block.place', {
      target: at(marker), block: { var: 'block', id: dirt }, autoApproach: false,
    })]), 'unobservable', 'precondition_failed');
    await a.verifyBlock(marker, air);
    resultIs(await run(a, [
      { op: 'let', name: 'block', value: { id: dirt } },
      action('act.block.place', { target: at(marker), block: { var: 'block' }, autoApproach: false }),
    ]), 'pass');
    await a.verifyBlock(marker, dirt);
  } },
];
