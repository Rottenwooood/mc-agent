import assert from 'node:assert/strict';
import { at, isCell, pos, resultIs, set, until } from './arena.mjs';

const target = pos(0, 0, 2);
const placeBlock = (a, block) => a.call('act__block', 'place', { target: at(target), block, autoApproach: false });

export const place = [
  { id: 'PLACE-20', title: 'Jump and place directly underfoot to climb a one-cell shaft', async run(a) {
    const p = pos(0, 0, 0);
    const support = pos(0, -1, 0);
    const stone = 'minecraft:stone';
    try {
      await a.commands(a.equip('hotbar.0', stone),
        ...[pos(-1, 0, 0), pos(1, 0, 0), pos(0, 0, -1), pos(0, 0, 1)].map(([x, y, z]) =>
          `fill ${x} ${y} ${z} ${x} ${y + 3} ${z} minecraft:glass`));
      resultIs(await a.call('body__hand', 'select', { slot: 0 }), 'pass');
      await a.watchEvents('self_tick', async (frames) => a.watchBlocks(async (events) => {
        const result = await a.call('flow__run', null, { program: { steps: [
          { op: 'call', action: 'body.motion.steer', args: { controls: { jump: true }, ticks: 12,
            until: { op: '>=', args: [
              { op: 'at', args: [{ query: { kind: 'self', field: 'pos' } }, 1] }, 181.1,
            ] } } },
          { op: 'call', action: 'body.hand.use_block', args: { pos: support, face: 'up' } },
        ] } });
        resultIs(result, 'pass');
        await a.verifyBlock(p, stone);
        await until(() => a.store.self.value.onGround && isCell(a.store.self.value.feetCell, pos(0, 1, 0)),
          'landed on the new pillar block');
        const placement = events.find(({ actor, pos: placed, after }) => actor === a.username && isCell(placed, p) && after.id === stone);
        assert(placement);
        assert(frames.some(({ tick, self }) => tick <= placement.tick && !self.onGround && self.pos[1] >= 181));
        assert.equal(a.count(stone), 0);
      }));
    } finally {
      await a.commands(`tp ${a.username} 0.5 180 -2.5 0 0`, 'fill -1 180 -1 1 183 1 minecraft:air');
    }
  } },
  { id: 'PLACE-21', title: 'Newly placed workstations can be opened immediately', async run(a) {
    const corner = pos(2, 0, 2);
    await a.commands(set(pos(2, 0, 3), 'minecraft:stone'), set(pos(3, 0, 2), 'minecraft:stone'));
    for (const [type, section] of [['crafting_table', 'craft_in'], ['furnace', 'input']]) {
      const block = `minecraft:${type}`;
      await a.commands(a.equip('hotbar.0', block), set(corner, 'minecraft:air'));
      resultIs(await a.call('act__block', 'place', { target: at(corner), block }), 'pass');
      resultIs(await a.call('body__hand', 'use_block', { pos: corner }), 'pass');
      assert.equal(a.block(corner)?.id, block);
      assert(a.store.window?.value.slots.some((slot) => slot.section === section), type);
      resultIs(await a.call('body__window', 'close'), 'pass');
    }
  } },
  { id: 'PLACE-01', title: 'Plain block ID and BlockSpec both place and consume a block', async run(a) {
    await a.commands(a.equip('hotbar.0', 'minecraft:stone', 2));
    await until(() => a.count('minecraft:stone') === 2, 'two fixture stones');
    for (const [i, block] of ['minecraft:stone', { id: 'minecraft:stone' }].entries()) {
      if (i) {
        await a.commands(set(target, 'minecraft:air'));
        await until(() => a.block(target)?.id === 'minecraft:air', 'cleared target');
      }
      const result = await placeBlock(a, block);
      resultIs(result, 'pass');
      assert.equal((await a.snapshot(target)).value?.blocks?.[0]?.spec.id, 'minecraft:stone');
      assert.equal(a.count('minecraft:stone'), 1 - i);
    }
  } },
  { id: 'PLACE-02', title: 'Identical target block is a no-op', async run(a) {
    await a.commands(set(target, 'minecraft:stone'));
    await until(() => a.block(target)?.id === 'minecraft:stone', 'existing stone');
    resultIs(await placeBlock(a, 'minecraft:stone'), 'no_op');
    assert.equal((await a.snapshot(target)).value?.blocks?.[0]?.spec.id, 'minecraft:stone');
  } },
  { id: 'PLACE-03', title: 'Replacing an occupied cell requires explicit permission and proves a mine then a place', async run(a) {
    const stone = 'minecraft:stone';
    const cobble = 'minecraft:cobblestone';
    await a.commands(set(target, cobble), a.equip('hotbar.0', 'minecraft:diamond_pickaxe{Enchantments:[{id:"minecraft:efficiency",lvl:5s}]}'),
      a.equip('hotbar.1', stone, 2));
    const place = (replaceExisting) => a.call('act__block', 'place', { target: at(target), block: stone, replaceExisting, autoApproach: false });
    resultIs(await place(false), 'unobservable', 'precondition_failed');
    await a.verifyBlock(target, cobble);
    assert.equal(a.count(stone), 2);
    await a.watchBlocks(async (events) => {
      resultIs(await place(true), 'pass');
      await a.verifyBlock(target, stone);
      assert.deepEqual(events.filter((e) => e.actor === a.username && isCell(e.pos, target))
        .map(({ after }) => after.id), ['minecraft:air', stone]);
    });
    assert.equal(a.count(stone), 1);
  } },
  { id: 'PLACE-04', title: 'Place top and bottom slabs with exact server state', async run(a) {
    const support = pos(0, 0, 3);
    await a.commands(set(support, 'minecraft:stone'), a.equip('hotbar.0', 'minecraft:stone_slab', 2));
    await until(() => a.block(support)?.id === 'minecraft:stone' && a.count('minecraft:stone_slab') === 2, 'slab fixture');
    for (const type of ['top', 'bottom']) {
      resultIs(await placeBlock(a, { id: 'minecraft:stone_slab', props: { type } }), 'pass');
      const spec = (await a.snapshot(target)).value?.blocks?.[0]?.spec;
      assert.equal(spec?.id, 'minecraft:stone_slab');
      assert.equal(spec.props?.type, type);
      await a.commands(set(target, 'minecraft:air'));
      await until(() => a.block(target)?.id === 'minecraft:air', 'cleared slab');
    }
  } },
  { id: 'PLACE-05', title: 'Place stairs in four directions, upright and upside down', async run(a) {
    const id = 'minecraft:oak_stairs';
    await a.commands(a.equip('hotbar.0', id, 8));
    for (const [facing, dx, dz, yaw] of [
      ['north', 0, -1, 180], ['south', 0, 1, 0], ['east', 1, 0, -90], ['west', -1, 0, 90],
    ]) {
      const support = pos(dx, 0, 2 + dz);
      await a.commands(set(support, 'minecraft:stone'));
      for (const half of ['bottom', 'top']) {
        await a.commands(`tp ${a.username} ${0.5 - dx} 180 ${2.5 - dz} ${yaw} 0`);
        resultIs(await placeBlock(a, { id, props: { facing, half } }), 'pass');
        await a.verifyBlock(target, `${id}[facing=${facing},half=${half}]`);
        assert.deepEqual(a.store.self.value.feetCell, pos(0 - dx, 0, 2 - dz));
        await a.commands(set(target, 'minecraft:air'));
      }
      await a.commands(set(support, 'minecraft:air'));
    }
    assert.equal(a.count(id), 0);
  } },
  { id: 'PLACE-AUTH', title: 'Evaluate elevated placement and opposite vanilla facings before use', async run(a) {
    const elevated = pos(0, 1, 2);
    try {
      await a.commands(set(target, 'minecraft:stone'));
      for (const [id, startZ, wantedZ] of [
        ['minecraft:oak_stairs', 0.5, 2],
        ['minecraft:furnace', 4.5, -1],
        ['minecraft:chest', 4.5, -1],
      ]) {
        await a.commands(`tp ${a.username} 0.5 180 ${startZ}`, a.equip('hotbar.0', id));
        const expected = { id, props: { facing: 'north' } };
        const evaluation = await a.world.placeEval({
          dimension: 'minecraft:overworld', pos: elevated, expected,
          current: { id: 'minecraft:air' }, clearTarget: false, allowMove: true, sneak: true,
        });
        assert(evaluation.value?.plans.length, JSON.stringify(evaluation));
        assert(evaluation.value.plans.some((p) => p.standAt?.[1] === 180));
        assert.equal(a.block(elevated)?.id, 'minecraft:air');
        assert.equal(a.count(id), 1);

        resultIs(await a.call('act__block', 'place', { target: at(elevated), block: expected }), 'pass');
        await a.verifyBlock(elevated, `${id}[facing=north]`);
        const feet = a.store.self.value.feetCell;
        assert.equal(feet[1], 180);
        assert(wantedZ > 0 ? feet[2] >= wantedZ : feet[2] < 2);
        assert.equal(a.count(id), 0);
        await a.commands(set(elevated, 'minecraft:air'));
      }

      const furnace = 'minecraft:furnace';
      await a.commands(a.equip('hotbar.0', furnace));
      resultIs(await a.call('act__block', 'place', {
        target: at(elevated), block: { id: furnace, props: { facing: 'up' } },
      }), 'unobservable', 'precondition_failed');
      assert.equal(a.count(furnace), 1);
      await a.verifyBlock(elevated, 'minecraft:air');
    } finally {
      await a.commands(set(elevated, 'minecraft:air'), set(target, 'minecraft:air'));
    }
  } },
  { id: 'PLACE-06', title: 'Matching halves merge into one double slab and spend only two items', async run(a) {
    const slab = 'minecraft:stone_slab';
    await a.commands(a.equip('hotbar.0', slab, 3));
    resultIs(await placeBlock(a, { id: slab, props: { type: 'bottom' } }), 'pass');
    await a.verifyBlock(target, `${slab}[type=bottom]`);
    resultIs(await a.call('body__hand', 'use_block', { pos: target, face: 'up' }), 'pass');
    await a.verifyBlock(target, `${slab}[type=double]`);
    assert.equal(a.count(slab), 1);
    await a.verifyBlock(pos(0, 1, 2), 'minecraft:air');
  } },
  { id: 'PLACE-07', title: 'Default placement on a container face does not open it', async run(a) {
    const p = pos(0, 1, 2);
    const support = pos(0, 1, 3);
    await a.commands(set(support, 'minecraft:chest'), a.equip('hotbar.0', 'minecraft:stone'));
    await until(() => a.block(support)?.id === 'minecraft:chest' && a.count('minecraft:stone') === 1, 'floating chest fixture');
    resultIs(await a.call('act__block', 'place', { target: at(p), block: 'minecraft:stone', autoApproach: false }), 'pass');
    assert.equal((await a.snapshot(p)).value?.blocks?.[0]?.spec.id, 'minecraft:stone');
    assert.equal(a.store.window?.value.windowId ?? 0, 0);
    assert.equal(a.count('minecraft:stone'), 0);
    await until(() => a.store.self?.value.sneaking === false, 'released temporary sneak');
    await a.commands(a.equip('hotbar.0', 'minecraft:stone'));
    await until(() => a.store.self?.value.mainHand?.item === 'minecraft:stone', 'held block for normal use');
    resultIs(await a.call('body__hand', 'use_block', { pos: support, face: 'up', sneak: false }), 'pass');
    await until(() => a.store.window?.value.windowId > 0, 'container opens after normal use');
    assert.equal(a.count('minecraft:stone'), 1);
  } },
  { id: 'PLACE-09', title: 'Retreat clears the occupied cell before placement', async run(a) {
    await a.commands(a.equip('hotbar.0', 'minecraft:stone'));
    await until(() => a.store.self?.value.onGround && a.count('minecraft:stone') === 1, 'player with placement item');
    const feet = a.store.self.value.feetCell;
    const result = await a.call('act__block', 'place', {
      target: at(feet), block: 'minecraft:stone', autoApproach: false, selfOverlap: 'retreat',
    });
    resultIs(result, 'pass');
    assert.notDeepEqual(a.store.self.value.feetCell, feet);
    assert.equal(a.block(feet)?.id, 'minecraft:stone');
    assert.equal(a.count('minecraft:stone'), 0);
  } },
  { id: 'PLACE-08', title: 'An explicit non-sneaking placement stays upright and consumes one block', async run(a) {
    const stone = 'minecraft:stone';
    await a.commands(a.equip('hotbar.0', stone, 2));
    assert.equal(a.store.self.value.sneaking, false);
    await a.watchEvents('self_tick', async (frames) => {
      resultIs(await a.call('act__block', 'place', { target: at(target), block: stone, sneak: false }), 'pass');
      await a.verifyBlock(target, stone);
      assert(frames.length > 0);
      assert(frames.every(({ self }) => self.sneaking === false));
      assert.equal(a.count(stone), 1);
    });
  } },
  { id: 'PLACE-10', title: 'Self-overlap aborts without moving or using the item', async run(a) {
    await a.commands(a.equip('hotbar.0', 'minecraft:stone'));
    await until(() => a.store.self?.value.onGround && a.count('minecraft:stone') === 1, 'player on ground with a block');
    const before = a.store.self.value.pos;
    const feet = a.store.self.value.feetCell;
    const result = await a.call('act__block', 'place', {
      target: at(feet), block: 'minecraft:stone', autoApproach: false, selfOverlap: 'abort',
    });
    assert.equal(result.reason, 'precondition_failed', JSON.stringify(result));
    assert.deepEqual(a.store.self.value.pos, before);
    assert.equal(a.block(feet)?.id, 'minecraft:air');
    assert.equal(a.count('minecraft:stone'), 1);
  } },
  { id: 'PLACE-11', title: 'Place from main inventory and offhand with no stranded cursor', async run(a) {
    for (const slot of ['inventory.0', 'weapon.offhand']) {
      await a.commands(a.equip(slot, 'minecraft:stone'));
      await until(() => a.count('minecraft:stone') === 1, `stone in ${slot}`);
      resultIs(await placeBlock(a, 'minecraft:stone'), 'pass');
      assert.equal(a.block(target)?.id, 'minecraft:stone');
      assert.equal(a.count('minecraft:stone'), 0);
      assert.equal(a.store.window?.value.carried ?? null, null);
      await a.commands(set(target, 'minecraft:air'));
      await until(() => a.block(target)?.id === 'minecraft:air', 'cleared target');
    }
  } },
  { id: 'PLACE-12', title: 'Missing item rejects placement and leaves target empty', async run(a) {
    await until(() => a.block(target)?.id === 'minecraft:air', 'empty target');
    const result = await placeBlock(a, 'minecraft:stone');
    assert.equal(result.reason, 'precondition_failed', JSON.stringify(result));
    assert.equal(a.block(target)?.id, 'minecraft:air');
  } },
  { id: 'PLACE-13', title: 'A floating target without a reference face cannot be placed', async run(a) {
    const p = pos(0, 3, 2);
    await a.commands(a.equip('hotbar.0', 'minecraft:stone'));
    await until(() => a.count('minecraft:stone') === 1 && a.block(p)?.id === 'minecraft:air', 'empty floating cell and stone');
    const result = await a.call('act__block', 'place', { target: at(p), block: 'minecraft:stone', autoApproach: false });
    resultIs(result, 'unobservable', 'blocked_by_obstacle');
    assert.match(result.reasonDetail, /no reference face/);
    assert.equal(a.block(p)?.id, 'minecraft:air');
    assert.equal(a.count('minecraft:stone'), 1);
  } },
  { id: 'PLACE-14', title: 'Torch interaction distinguishes floor and wall placement states', async run(a) {
    const wall = pos(0, 1, 3);
    const floor = pos(2, -1, 2);
    await a.commands(set(wall, 'minecraft:stone'), a.equip('hotbar.0', 'minecraft:torch', 2));
    resultIs(await a.call('body__hand', 'select', { slot: 0 }), 'pass');
    await until(() => a.store.self?.value.mainHand?.item === 'minecraft:torch', 'held torches');
    for (const [support, face, p, expected] of [
      [floor, 'up', pos(2, 0, 2), 'minecraft:torch'],
      [wall, 'north', pos(0, 1, 2), 'minecraft:wall_torch'],
    ]) {
      resultIs(await a.call('body__hand', 'use_block', { pos: support, face }), 'pass');
      const block = await until(() => a.block(p)?.id === expected && a.block(p), expected);
      if (face === 'north') assert.equal(block.props?.facing, face);
    }
    assert.equal(a.count('minecraft:torch'), 0);
  } },
  { id: 'PLACE-15', title: 'Door and bed placements create both server-owned halves for one item each', async run(a) {
    for (const [id, second, firstProps, secondProps] of [
      ['minecraft:oak_door', pos(0, 1, 2), 'half=lower', 'half=upper'],
      ['minecraft:red_bed', pos(0, 0, 3), 'part=foot', 'part=head'],
    ]) {
      await a.commands(set(target, 'minecraft:air'), a.equip('hotbar.0', id));
      resultIs(await placeBlock(a, id), 'pass');
      await a.verifyBlock(target, `${id}[facing=south,${firstProps}]`);
      await a.verifyBlock(second, `${id}[facing=south,${secondProps}]`);
      assert.equal(a.count(id), 0);
    }
  } },
  { id: 'PLACE-16', title: 'Redstone components preserve floor, wall and directional placement state', async run(a) {
    const wall = pos(0, 0, 3);
    await a.commands(set(wall, 'minecraft:stone'));
    for (const [item, expected, face] of [
      ['repeater', 'repeater[facing=north,delay=1]', 'up'],
      ['comparator', 'comparator[facing=north,mode=compare]', 'up'],
      ['lever', 'lever[face=wall,facing=north,powered=false]', 'north'],
      ['stone_button', 'stone_button[face=wall,facing=north,powered=false]', 'north'],
      ['redstone', 'redstone_wire[power=0]', 'up'],
    ]) {
      const id = `minecraft:${item}`;
      await a.commands(a.equip('hotbar.0', id), set(target, 'minecraft:air'));
      resultIs(await a.call('body__hand', 'select', { slot: 0 }), 'pass');
      resultIs(await a.call('body__hand', 'use_block', { pos: face === 'up' ? pos(0, -1, 2) : wall, face }), 'pass');
      await a.verifyBlock(target, `minecraft:${expected}`);
      assert.equal(a.count(id), 0);
    }
  } },
  { id: 'PLACE-17', title: 'A sand block falling away is not a successful placement in the requested cell', async run(a) {
    const p = pos(0, 2, 3);
    const support = pos(0, 2, 4);
    const landing = pos(0, 0, 3);
    const sand = 'minecraft:sand';
    await a.commands(set(support, 'minecraft:stone'), a.equip('hotbar.0', sand));
    await a.watchBlocks(async (events) => {
      const result = await a.call('act__block', 'place', { target: at(p), block: sand, autoApproach: false });
      assert.notEqual(result.effectStatus, 'pass', JSON.stringify(result).slice(0, 2200));
      assert(events.some((e) => e.actor === a.username && e.after.id === sand));
      await a.verifyBlock(p, 'minecraft:air');
      await a.verifyBlock(landing, sand);
      assert.equal(a.count(sand), 0);
    });
  } },
  { id: 'PLACE-19', title: 'Out-of-reach placement only moves toward the target when autoApproach is enabled', async run(a) {
    const distant = pos(0, 0, 8);
    const stone = 'minecraft:stone';
    await a.commands(a.equip('hotbar.0', stone, 2));
    const place = (autoApproach) => a.call('act__block', 'place', { target: at(distant), block: stone, autoApproach });
    const refused = await place(false);
    assert.equal(refused.reason, 'out_of_reach', JSON.stringify(refused).slice(0, 1800));
    await a.verifyBlock(distant, 'minecraft:air');
    assert.deepEqual(a.store.self.value.feetCell, pos(0, 0, 0));
    assert.equal(a.count(stone), 2);
    resultIs(await place(true), 'pass');
    await a.verifyBlock(distant, stone);
    assert(a.store.self.value.feetCell[2] >= 4);
    assert.equal(a.count(stone), 1);
  } },
  { id: 'PLACE-18', title: 'Placing onto a submerged support replaces the source in that cell', async run(a) {
    const water = 'minecraft:water[level=0]';
    const stone = 'minecraft:stone';
    try {
      await a.commands(...[pos(0, 0, 1), pos(-1, 0, 2), pos(1, 0, 2), pos(0, 0, 3)].map((p) => set(p, stone)),
        set(target, water), a.equip('hotbar.0', stone, 2));
      await a.verifyBlock(target, water);
      assert.equal(a.block(target)?.fluid?.kind, 'water');
      resultIs(await a.call('body__hand', 'select', { slot: 0 }), 'pass');
      resultIs(await a.call('body__hand', 'use_block', { pos: pos(0, -1, 2), face: 'up' }), 'pass');
      await a.verifyBlock(target, stone);
      assert.equal(a.block(target)?.fluid, undefined);
      assert.equal(a.count(stone), 1);
    } finally {
      await a.commands(set(target, 'minecraft:air'));
    }
  } },
  { id: 'PLACE-22', title: 'Build a hollow 3x3x3 roof in support-first order without filling the interior', async run(a) {
    const stone = 'minecraft:stone';
    const origin = pos(-1, 0, 2);
    const solid = (x, y, z) => y === 2 || (z === 2 && x !== 1) || (z === 0 && x !== 1);
    const grid = Array.from({ length: 3 }, (_, y) => Array.from({ length: 3 }, (_, z) =>
      Array.from({ length: 3 }, (_, x) => solid(x, y, z) ? { id: stone } : null)));
    const access = [pos(-2, 0, 1), pos(-2, 0, 2), pos(-2, 0, 3), pos(-2, 0, 4)];
    try {
      // A walkable working ledge makes the first roof support's top face visible.
      await a.commands(...access.map((p) => set(p, 'minecraft:andesite')), a.equip('hotbar.0', stone, 17));
      await a.watchBlocks(async (events) => {
        resultIs(await a.call('flow__run', null, { name: 'lib.std.blueprint3d', params: { origin, grid } }), 'pass');
        const placements = events.filter(({ actor, after }) => actor === a.username && after.id === stone);
        assert.deepEqual(placements.map(({ pos: p }) => p[1]), [180, 180, 180, 180, 181, 181, 181, 181, ...Array(9).fill(182)]);
      });
    } finally {
      await a.commands(...access.map((p) => set(p, 'minecraft:air')));
    }
    for (const [y, layer] of grid.entries()) for (const [z, row] of layer.entries()) for (const [x, block] of row.entries()) {
      await a.verifyBlock(pos(x - 1, y, z + 2), block?.id ?? 'minecraft:air');
    }
    assert.equal(a.count(stone), 0);
  } },
];
