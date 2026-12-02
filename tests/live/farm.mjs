import assert from 'node:assert/strict';
import { at, isCell, pos, resultIs, set, until } from './arena.mjs';

const soil = pos(0, -1, 2);
const crop = pos(0, 0, 2);
const farmland = 'minecraft:farmland';
const wheat = 'minecraft:wheat';
const seeds = 'minecraft:wheat_seeds';
const air = 'minecraft:air';
const call = (a, op, target, args) => a.call('act__farm', op, { target: at(target), ...args });
const plant = (a, args) => call(a, 'plant', soil, { seed: seeds, ...args });
const cropState = (age) => `${wheat}[age=${age}]`;
const plot = (a, ...commands) => a.commands(set(soil, farmland), ...commands);

export const farm = [
  { id: 'ENT-01', title: 'Each hoe tier tills grass and dirt without changing the neighboring cell', async run(a) {
    for (const tier of ['wooden', 'stone', 'iron', 'golden', 'diamond', 'netherite']) {
      const hoe = `minecraft:${tier}_hoe`;
      await a.commands(a.equip('hotbar.4', hoe));
      for (const id of ['minecraft:grass_block', 'minecraft:dirt']) {
        await a.commands(set(soil, id));
        resultIs(await call(a, 'till', soil), 'pass');
        await a.verifyBlock(soil, farmland);
        assert.equal(a.store.self.value.mainHand?.item, hoe);
      }
      await a.verifyBlock(pos(1, -1, 2), 'minecraft:stone');
    }
  } },
  { id: 'ENT-02', title: 'Tilling rejects stone and soil obstructed from above without spending durability', async run(a) {
    const hoe = 'minecraft:iron_hoe';
    await a.commands(a.equip('hotbar.0', hoe));
    for (const [id, above] of [['minecraft:stone', air], ['minecraft:dirt', 'minecraft:stone']]) {
      await a.commands(set(soil, id), set(crop, above));
      const result = await call(a, 'till', soil);
      assert.notEqual(result.effectStatus, 'pass', JSON.stringify(result).slice(0, 1700));
      await a.verifyBlock(soil, id);
      await a.verifyBlock(crop, above);
      assert.equal(a.store.inventory.value.find(({ item }) => item === hoe)?.meta?.damage ?? 0, 0);
    }
  } },
  { id: 'ENT-03', title: 'Four survival crops attribute planting to the player and spend one item each', async run(a) {
    for (const [item, id] of [
      [seeds, wheat], ['minecraft:carrot', 'minecraft:carrots'],
      ['minecraft:potato', 'minecraft:potatoes'], ['minecraft:beetroot_seeds', 'minecraft:beetroots'],
    ]) {
      await plot(a, set(crop, air), a.equip('hotbar.0', item, 2));
      await a.watchBlocks(async (events) => {
        resultIs(await plant(a, { seed: item, expectBlock: { id } }), 'pass');
        await a.verifyBlock(crop, `${id}[age=0]`);
        assert(events.some((e) => isCell(e.pos, crop) && e.before.id === air &&
          e.after.id === id && e.actor === a.username));
        assert.equal(a.count(item), 1);
      });
    }
  } },
  { id: 'ENT-05', title: 'Plant recognizes nether wart, side-mounted cocoa and saplings by observed effects', async run(a) {
    const log = pos(0, 0, 3);
    for (const [base, target, support, face, item, id] of [
      [soil, crop, 'minecraft:soul_sand', 'up', 'minecraft:nether_wart', 'minecraft:nether_wart'],
      [log, crop, 'minecraft:jungle_log', 'north', 'minecraft:cocoa_beans', 'minecraft:cocoa'],
      [soil, crop, 'minecraft:dirt', 'up', 'minecraft:oak_sapling', 'minecraft:oak_sapling'],
    ]) {
      await a.commands(set(target, air), set(base, support), a.equip('hotbar.0', item, 2));
      await a.watchBlocks(async (events) => {
        resultIs(await call(a, 'plant', base, { seed: item, face }), 'pass');
        await a.verifyBlock(target, id);
        assert(events.some((e) => isCell(e.pos, target) && e.after.id === id && e.actor === a.username));
        assert.equal(a.count(item), 1);
      });
    }
  } },
  { id: 'ENT-06', title: 'An expected crop ID mismatch reports the carrots actually planted', async run(a) {
    const carrot = 'minecraft:carrot';
    await plot(a, a.equip('hotbar.0', carrot, 2));
    const result = await plant(a, { seed: carrot, expectBlock: { id: wheat } });
    resultIs(result, 'fail', 'effect_not_observed');
    assert.equal(result.data.actual.id, 'minecraft:carrots');
    await a.verifyBlock(crop, 'minecraft:carrots[age=0]');
    assert.equal(a.count(carrot), 1);
  } },
  { id: 'ENT-08', title: 'Creative planting preserves seeds and adventure planting is refused without mutation', async run(a) {
    try {
      await plot(a, `gamemode creative ${a.username}`, a.equip('hotbar.0', seeds, 2));
      await a.watchBlocks(async (events) => {
        resultIs(await plant(a), 'pass');
        await a.verifyBlock(crop, cropState(0));
        assert(events.some((e) => isCell(e.pos, crop) && e.after.id === wheat && e.actor === a.username));
        assert.equal(a.count(seeds), 2);
      });
      await a.commands(set(crop, air), `gamemode adventure ${a.username}`);
      await until(() => a.store.self.value.gameMode === 'adventure', 'adventure mode');
      resultIs(await plant(a), 'unobservable', 'insufficient_evidence');
      await a.verifyBlock(crop, air);
      assert.equal(a.count(seeds), 2);
    } finally {
      await a.commands(`gamemode survival ${a.username}`);
    }
  } },
  { id: 'FARM-01', title: 'Till equips the tagged hoe and converts exposed soil', async run(a) {
    const hoe = 'minecraft:iron_hoe';
    for (const block of ['minecraft:dirt', 'minecraft:grass_block']) {
      await a.commands(set(soil, block), a.equip('hotbar.0', 'minecraft:iron_shovel'), a.equip('hotbar.3', hoe));
      await a.watchBlocks(async (events) => {
        resultIs(await call(a, 'till', soil), 'pass');
        await a.verifyBlock(soil, farmland);
        assert(events.some((e) => isCell(e.pos, soil) && e.before.id === block && e.after.id === farmland));
        assert.equal(a.store.self.value.mainHand?.item, hoe);
      });
    }
  } },
  { id: 'FARM-02', title: 'Tilling existing farmland is a no-op even without a hoe', async run(a) {
    await plot(a);
    await a.watchBlocks(async (events) => {
      resultIs(await call(a, 'till', soil), 'no_op');
      await a.verifyBlock(soil, farmland);
      assert(!events.some((e) => isCell(e.pos, soil)));
    });
  } },
  { id: 'FARM-03', title: 'Survival planting attributes the crop and consumes one seed', async run(a) {
    for (const [support, item, block] of [
      [farmland, seeds, wheat],
      ['minecraft:soul_sand', 'minecraft:nether_wart', 'minecraft:nether_wart'],
    ]) {
      await a.commands(set(crop, air), set(soil, support), a.equip('hotbar.2', item, 2));
      await a.watchBlocks(async (events) => {
        resultIs(await plant(a, { seed: item, face: 'up', expectBlock: { id: block, props: { age: '0' } } }), 'pass');
        await a.verifyBlock(crop, `${block}[age=0]`);
        assert(events.some((e) => isCell(e.pos, crop) && e.before.id === air && e.after.id === block && e.actor === a.username));
        assert.equal(a.count(item), 1);
      });
    }
  } },
  { id: 'FARM-04', title: 'Creative planting attributes the crop without consuming seeds', async run(a) {
    try {
      await plot(a, `gamemode creative ${a.username}`, a.equip('hotbar.0', seeds, 2));
      await until(() => a.store.self.value.gameMode === 'creative' && a.count(seeds) === 2, 'creative player with seeds');
      const result = await plant(a);
      resultIs(result, 'pass');
      assert.equal(result.data.gameMode, 'creative');
      await a.verifyBlock(crop, cropState(0));
      assert.equal(a.count(seeds), 2);
    } finally {
      await a.commands(`gamemode survival ${a.username}`);
    }
  } },
  { id: 'FARM-05', title: 'Planting never reports success on blocked crops or unsuitable soil', async run(a) {
    await plot(a, set(crop, cropState(3)), a.equip('hotbar.0', seeds, 2));
    resultIs(await plant(a), 'unobservable', 'precondition_failed');
    await a.verifyBlock(crop, cropState(3));
    await a.commands(set(crop, air), set(soil, 'minecraft:stone'));
    const rejected = await plant(a);
    assert.notEqual(rejected.effectStatus, 'pass', JSON.stringify(rejected));
    await a.verifyBlock(crop, air);
    assert.equal(a.count(seeds), 2);
  } },
  { id: 'FARM-06', title: 'An expectBlock mismatch reports the actual planted crop and seed cost', async run(a) {
    await plot(a, a.equip('hotbar.0', seeds, 2));
    const result = await plant(a, { expectBlock: { id: wheat, props: { age: '7' } } });
    resultIs(result, 'fail', 'effect_not_observed');
    assert.equal(result.data.actual.props.age, '0');
    await a.verifyBlock(crop, cropState(0));
    assert.equal(a.count(seeds), 1);
  } },
  { id: 'FARM-07', title: 'Harvest preserves immature crops and mature cocoa yields produce', async run(a) {
    const pod = crop;
    const cocoa = 'minecraft:cocoa';
    const beans = 'minecraft:cocoa_beans';
    try {
      await plot(a, set(crop, cropState(6)));
      resultIs(await call(a, 'harvest', crop), 'unobservable', 'precondition_failed');
      await a.verifyBlock(crop, cropState(6));
      await a.commands(set(crop, air), set(pos(0, 0, 3), 'minecraft:jungle_log'),
        set(pod, `${cocoa}[age=1,facing=south]`), `tp ${a.username} 0.5 180 -0.5 0 0`);
      resultIs(await call(a, 'harvest', pod), 'unobservable', 'precondition_failed');
      await a.verifyBlock(pod, `${cocoa}[age=1,facing=south]`);
      await a.commands(set(pod, `${cocoa}[age=2,facing=south]`));
      await a.watchBlocks(async (events) => {
        resultIs(await call(a, 'harvest', pod), 'pass');
        await a.verifyBlock(pod, air);
        assert(events.some((e) => isCell(e.pos, pod) && e.before.id === cocoa && e.after.id === air && e.actor === a.username));
      });
      const drop = await until(() => a.store.entityList().find((e) =>
        e.itemDrop?.item === beans && Math.floor(e.pos[1]) === pod[1]), 'cocoa drop in the walkable layer');
      assert.equal(drop.itemDrop.count, 3);
      assert.equal(a.count(beans), 0);
      resultIs(await a.call('act__inv', 'collect', { filter: beans, radius: 4 }), 'pass');
      assert.equal(a.count(beans), 3);
    } finally {
      await a.commands(set(crop, air), 'kill @e[type=minecraft:item,x=-2,y=179,z=1,dx=4,dy=3,dz=3]');
    }
  } },
];
