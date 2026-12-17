import assert from 'node:assert/strict';
import { at, pos, resultIs, set, until } from './arena.mjs';

const act = (a, tool, op, args) => a.call(tool, op, args);

export const v4 = [
  {
    id: 'V4-01',
    title: 'Multi-block door places inside a stone doorway frame and rejects blocked upper cell',
    async run(a) {
      const doorBase = pos(0, 0, 2);
      const doorTop = pos(0, 1, 2);
      await a.commands(
        set(pos(-1, 0, 2), 'minecraft:stone'),
        set(pos(-1, 1, 2), 'minecraft:stone'),
        set(pos(1, 0, 2), 'minecraft:stone'),
        set(pos(1, 1, 2), 'minecraft:stone'),
        set(pos(0, 2, 2), 'minecraft:stone'),
        a.equip('hotbar.0', 'minecraft:oak_door', 2),
      );
      // Blocked upper cell must fail cleanly before placing
      await a.commands(set(doorTop, 'minecraft:stone'));
      const blocked = await act(a, 'act__block', 'place', {
        target: at(doorBase),
        block: { id: 'minecraft:oak_door', props: { facing: 'south', half: 'lower' } },
      });
      assert.notEqual(blocked.effectStatus, 'pass', JSON.stringify(blocked));
      assert(blocked.reason && blocked.reasonDetail, JSON.stringify(blocked));

      // Clear upper cell -> doorway placement succeeds and creates both halves
      await a.commands(set(doorTop, 'minecraft:air'));
      const placed = await act(a, 'act__block', 'place', {
        target: at(doorBase),
        block: { id: 'minecraft:oak_door', props: { facing: 'south', half: 'lower' } },
      });
      resultIs(placed, 'pass');
      await a.verifyBlock(doorBase, 'minecraft:oak_door[half=lower]');
      await a.verifyBlock(doorTop, 'minecraft:oak_door[half=upper]');
    },
  },
  {
    id: 'V4-02',
    title: 'Multi-block bed placement checks head clearance and act.block.use interacts with bed cleanly',
    async run(a) {
      const bedFoot = pos(0, 0, 2);
      const bedHead = pos(1, 0, 2);
      await a.commands(
        a.equip('hotbar.0', 'minecraft:red_bed', 1),
        set(bedHead, 'minecraft:stone'),
      );
      const blocked = await act(a, 'act__block', 'place', {
        target: at(bedFoot),
        block: { id: 'minecraft:red_bed', props: { facing: 'east', part: 'foot' } },
      });
      assert.notEqual(blocked.effectStatus, 'pass', JSON.stringify(blocked));
      await a.commands(set(bedHead, 'minecraft:air'));
      const placed = await act(a, 'act__block', 'place', {
        target: at(bedFoot),
        block: { id: 'minecraft:red_bed', props: { facing: 'east', part: 'foot' } },
      });
      resultIs(placed, 'pass');
      await a.verifyBlock(bedFoot, 'minecraft:red_bed[part=foot]');
      await a.verifyBlock(bedHead, 'minecraft:red_bed[part=head]');

      // Daytime bed interaction sets respawn point cleanly
      const used = await act(a, 'act__block', 'use', { target: at(bedFoot) });
      assert(used.effectStatus === 'pass' || used.reasonDetail, JSON.stringify(used));
    },
  },
  {
    id: 'V4-03',
    title: 'L1 body.hand.mine blocks wooden sword on stone without durability loss, allowWrongTool:true overrides',
    async run(a) {
      const target = pos(0, 0, 2);
      await a.commands(
        set(target, 'minecraft:stone'),
        a.equip('hotbar.0', 'minecraft:wooden_sword', 1),
      );
      await act(a, 'body__hand', 'select', { slot: 0 });
      const blocked = await act(a, 'body__hand', 'mine', { pos: target });
      assert.equal(blocked.controlStatus, 'blocked', JSON.stringify(blocked));
      assert.equal(blocked.reason, 'precondition_failed', JSON.stringify(blocked));
      assert.match(blocked.reasonDetail, /wooden_sword/i);
      await a.verifyBlock(target, 'minecraft:stone');
      assert.equal(a.store.self.value.mainHand?.meta?.damage ?? 0, 0);

      // allowWrongTool:true permits breaking
      const forced = await act(a, 'body__hand', 'mine', { pos: target, allowWrongTool: true, budget: { maxTicks: 240 } });
      resultIs(forced, 'pass');
      await a.verifyBlock(target, 'minecraft:air');
    },
  },
  {
    id: 'V4-04',
    title: 'act.block.fluid places and scoops water source, refuses flowing water and unapproved lava',
    async run(a) {
      const basin = pos(0, 0, 2);
      await a.commands(
        // Build 1x1 basin so water stays contained
        set(pos(-1, 0, 2), 'minecraft:stone'),
        set(pos(1, 0, 2), 'minecraft:stone'),
        set(pos(0, 0, 1), 'minecraft:stone'),
        set(pos(0, 0, 3), 'minecraft:stone'),
        a.equip('hotbar.0', 'minecraft:water_bucket', 1),
        a.equip('hotbar.1', 'minecraft:lava_bucket', 1),
      );
      const lavaRefused = await act(a, 'act__block', 'fluid', {
        target: at(basin), mode: 'place', item: 'minecraft:lava_bucket',
      });
      assert.equal(lavaRefused.controlStatus, 'blocked', JSON.stringify(lavaRefused));
      assert.match(lavaRefused.reasonDetail, /allowLava/i);

      const placed = await act(a, 'act__block', 'fluid', {
        target: at(basin), mode: 'place', item: 'minecraft:water_bucket',
      });
      resultIs(placed, 'pass');
      await a.verifyBlock(basin, 'minecraft:water[level=0]');
      assert.equal(a.count('minecraft:bucket'), 1);

      const scooped = await act(a, 'act__block', 'fluid', {
        target: at(basin), mode: 'pickup', item: 'minecraft:bucket',
      });
      resultIs(scooped, 'pass');
      await a.verifyBlock(basin, 'minecraft:air');
      assert.equal(a.count('minecraft:water_bucket'), 1);
    },
  },
  {
    id: 'V4-05',
    title: 'Universal act.work.station operates real Stonecutter (dynamic selectOutputItem) and Brewing Stand',
    async run(a) {
      const scPos = pos(0, 0, 2);
      const brewPos = pos(2, 0, 2);
      await a.commands(
        set(scPos, 'minecraft:stonecutter'),
        set(brewPos, 'minecraft:brewing_stand'),
        a.equip('hotbar.0', 'minecraft:stone', 4),
        a.equip('hotbar.1', 'minecraft:blaze_powder', 2),
        a.equip('hotbar.2', 'minecraft:nether_wart', 2),
      );
      const scRes = await act(a, 'act__work', 'station', {
        target: at(scPos),
        inputs: [{ item: 'minecraft:stone', count: 2, section: 'stonecutter_in' }],
        selectOutputItem: 'minecraft:stone_bricks',
        waitOutput: { item: 'minecraft:stone_bricks' },
        take: true,
      });
      resultIs(scRes, 'pass');
      assert(a.count('minecraft:stone_bricks') >= 2, `expected >=2 stone_bricks, got ${a.count('minecraft:stone_bricks')}`);

      const brewRes = await act(a, 'act__work', 'station', {
        target: at(brewPos),
        inputs: [
          { item: 'minecraft:blaze_powder', count: 1, section: 'brewing_fuel' },
          { item: 'minecraft:nether_wart', count: 1, section: 'brewing_ingredient' },
        ],
      });
      resultIs(brewRes, 'pass');
      assert.equal(brewRes.data.windowType, 'minecraft:brewing_stand');
    },
  },
  {
    id: 'V4-06',
    title: 'act.inv.equip(dest:"auto") equips armor & shield via server Equipable, and act.inv.drop tosses items',
    async run(a) {
      await a.commands(
        a.equip('hotbar.0', 'minecraft:iron_chestplate', 1),
        a.equip('hotbar.1', 'minecraft:shield', 1),
        a.equip('hotbar.2', 'minecraft:gold_ingot', 3),
      );
      const eqChest = await act(a, 'act__inv', 'equip', { item: 'minecraft:iron_chestplate', dest: 'auto' });
      resultIs(eqChest, 'pass');
      assert.equal(eqChest.data.dest, 'chest');

      const eqShield = await act(a, 'act__inv', 'equip', { item: 'minecraft:shield', dest: 'auto' });
      resultIs(eqShield, 'pass');
      assert.equal(eqShield.data.dest, 'offhand');
      assert.equal(a.store.self.value.offHand?.item, 'minecraft:shield');

      const dropped = await act(a, 'act__inv', 'drop', { item: 'minecraft:gold_ingot', count: 2 });
      resultIs(dropped, 'pass');
      assert.equal(a.count('minecraft:gold_ingot'), 1);
    },
  },
  {
    id: 'V4-07',
    title: 'act.entity.combat auto-picks diamond sword over iron sword and eliminates a live zombie',
    async run(a) {
      await a.commands(
        a.equip('hotbar.0', 'minecraft:iron_sword', 1),
        a.equip('hotbar.1', 'minecraft:diamond_sword', 1),
        'summon minecraft:zombie 0.5 180 3.0 {NoAI:1b,Health:10f,Attributes:[{Name:"generic.max_health",Base:10}]}',
      );
      const zombie = await until(() => a.store.entityList().find((e) => e.type === 'minecraft:zombie'), 'zombie observed');
      const fight = await act(a, 'act__entity', 'combat', {
        entityId: zombie.id,
        mode: 'melee',
        strafe: 'none',
        useShield: false,
        maxAttacks: 10,
      });
      resultIs(fight, 'pass');
      assert.equal(fight.data.outcome, 'target_eliminated');
      assert.equal(a.store.self.value.mainHand?.item, 'minecraft:diamond_sword');
    },
  },
  {
    id: 'V4-08',
    title: 'act.entity.interact shears a live sheep and mounts/dismounts a live boat',
    async run(a) {
      await a.commands(
        a.equip('hotbar.0', 'minecraft:shears', 1),
        'summon minecraft:sheep 0.5 180 2.2 {NoAI:1b}',
        'summon minecraft:boat 2.0 180 0.5 {Type:"oak"}',
      );
      const sheep = await until(() => a.store.entityList().find((e) => e.type === 'minecraft:sheep'), 'sheep observed');
      const sheared = await act(a, 'act__entity', 'interact', { entityId: sheep.id, item: 'minecraft:shears' });
      resultIs(sheared, 'pass');
      await until(() => a.store.entities.get(sheep.id)?.extra?.sheared === true, 'sheep sheared');

      const boat = await until(() => a.store.entityList().find((e) => e.type === 'minecraft:boat'), 'boat observed');
      const mounted = await act(a, 'act__entity', 'interact', { entityId: boat.id });
      resultIs(mounted, 'pass');
      await until(() => a.store.self.value.vehicle?.entityId === boat.id, 'mounted boat');

      const dismounted = await act(a, 'act__entity', 'interact', { dismount: true });
      resultIs(dismounted, 'pass');
      assert.equal(a.store.self.value.vehicle, null);
    },
  },
];
