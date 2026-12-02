import assert from 'node:assert/strict';
import { at, isCell, pos, resultIs, set, until } from './arena.mjs';

const target = pos(0, 0, 2);
const mineTarget = (a) => a.call('act__block', 'mine', { target: at(target), autoApproach: false });

export const mine = [
  { id: 'MINE-21', title: 'Inventory changes during each live tool evaluation refuse mining without a slot switch', async run(a) {
    const stone = 'minecraft:stone';
    await a.commands(set(target, stone), a.equip('hotbar.0', 'minecraft:stick'),
      a.equip('hotbar.1', 'minecraft:diamond_pickaxe'));
    resultIs(await a.call('body__hand', 'select', { slot: 0 }), 'pass');
    const toolEval = a.world.toolEval;
    let evaluations = 0;
    a.world.toolEval = async (...args) => {
      const result = await toolEval.apply(a.world, args);
      assert(result.value?.targets.some((entry) => isCell(entry.pos, target)));
      await a.commands(a.equip('hotbar.3', 'minecraft:dirt', ++evaluations));
      assert.equal(a.count('minecraft:dirt'), evaluations);
      return result;
    };
    try {
      await a.watchEvents('self_tick', async (frames) => {
        const result = await mineTarget(a);
        resultIs(result, 'unobservable', 'insufficient_evidence');
        assert.match(result.reasonDetail, /inventory changed during tool_eval/);
        assert(evaluations > 1 && frames.length > 0);
        assert(frames.every(({ self }) => self.mainHand?.item === 'minecraft:stick'));
        await a.verifyBlock(target, stone);
        assert.equal(a.store.self.value.mainHand?.item, 'minecraft:stick');
      });
    } finally {
      a.world.toolEval = toolEval;
    }
  } },
  { id: 'MINE-01', title: 'An empty hand harvests oak log, dirt and leaves', async run(a) {
    for (const block of ['oak_log', 'dirt', 'oak_leaves[persistent=true]']) {
      const id = `minecraft:${block.split('[')[0]}`;
      await a.commands('kill @e[type=minecraft:item,x=0,y=180,z=2,distance=..4]', `clear ${a.username}`,
        set(target, `minecraft:${block}`));
      await until(() => a.block(target)?.id === id && a.store.self?.value.mainHand === null, `empty hand and ${id}`);
      resultIs(await mineTarget(a), 'pass');
      assert.equal(a.block(target)?.id, 'minecraft:air');
    }
  } },
  { id: 'MINE-02', title: 'Empty inventory cannot harvest stone or iron ore', async run(a) {
    for (const id of ['minecraft:stone', 'minecraft:iron_ore']) {
      await a.commands(set(target, id));
      await until(() => a.block(target)?.id === id, id);
      const receipt = await mineTarget(a);
      assert.equal(receipt.reason, 'precondition_failed', JSON.stringify(receipt));
      assert.match(JSON.stringify(receipt), /no qualified tool/i);
      assert.equal((await a.snapshot(target)).value?.blocks?.[0]?.spec.id, id);
    }
  } },
  { id: 'MINE-03', title: 'Wooden pickaxe cannot harvest iron or diamond ore', async run(a) {
    await a.commands(a.equip('hotbar.0', 'minecraft:wooden_pickaxe'));
    await until(() => a.count('minecraft:wooden_pickaxe') === 1, 'wooden pickaxe');
    for (const id of ['minecraft:iron_ore', 'minecraft:diamond_ore']) {
      await a.commands(set(target, id));
      await until(() => a.block(target)?.id === id, id);
      const receipt = await mineTarget(a);
      assert.equal(receipt.reason, 'precondition_failed', JSON.stringify(receipt).slice(0, 1600));
      assert.match(JSON.stringify(receipt), /no qualified tool/i);
      assert.equal((await a.snapshot(target)).value?.blocks?.[0]?.spec.id, id);
    }
  } },
  { id: 'MINE-04', title: 'Tool evaluation selects the fastest qualified pickaxe', async run(a) {
    const picks = ['wooden', 'stone', 'iron', 'diamond'].map((tier) => `minecraft:${tier}_pickaxe`);
    await a.commands(...picks.map((pick, i) => a.equip(`hotbar.${i}`, pick)));
    await until(() => picks.every((pick) => a.count(pick) === 1), 'four pickaxes');
    for (const id of ['minecraft:stone', 'minecraft:diamond_ore']) {
      await a.commands(set(target, id));
      await until(() => a.block(target)?.id === id, id);
      resultIs(await a.call('body__hand', 'select', { slot: 0 }), 'pass');
      resultIs(await mineTarget(a), 'pass');
      assert.equal(a.store.self?.value.mainHand?.item, 'minecraft:diamond_pickaxe');
      assert.equal(a.block(target)?.id, 'minecraft:air');
    }
  } },
  { id: 'MINE-06', title: 'Only qualified pickaxe can be swapped in from offhand', async run(a) {
    await a.commands(set(target, 'minecraft:diamond_ore'), a.equip('weapon.offhand', 'minecraft:diamond_pickaxe'),
      a.equip('hotbar.0', 'minecraft:cobblestone'));
    resultIs(await a.call('body__hand', 'select', { slot: 0 }), 'pass');
    await until(() => a.store.self?.value.offHand?.item === 'minecraft:diamond_pickaxe' &&
      a.store.self.value.mainHand?.item === 'minecraft:cobblestone' && a.block(target)?.id === 'minecraft:diamond_ore', 'offhand mining fixture');
    resultIs(await mineTarget(a), 'pass');
    assert.equal(a.store.self?.value.mainHand?.item, 'minecraft:diamond_pickaxe');
    assert.equal(a.count('minecraft:cobblestone'), 1);
    assert.equal(a.store.window?.value.carried ?? null, null);
    assert.equal(a.block(target)?.id, 'minecraft:air');
  } },
  { id: 'MINE-07', title: 'Tool evaluation excludes equipment and mining leaves armor equipped', async run(a) {
    const armor = [
      [36, 'feet', 'boots'], [37, 'legs', 'leggings'], [38, 'chest', 'chestplate'], [39, 'head', 'helmet'],
    ].map(([index, slot, type]) => [index, slot, `minecraft:iron_${type}`]);
    const pickaxe = 'minecraft:iron_pickaxe';
    const stillEquipped = () => armor.every(([index, , id]) => a.store.inventory?.value.some(
      (item) => item.invSlot === index && item.item === id && (item.meta?.damage ?? 0) === 0));
    await a.commands(set(target, 'minecraft:stone'), a.equip('hotbar.1', pickaxe),
      ...armor.map(([, slot, id]) => a.equip(`armor.${slot}`, id)));
    await until(() => stillEquipped() && a.count(pickaxe) === 1 && a.block(target)?.id === 'minecraft:stone', 'armor and tool');
    const capability = await a.store.toolCapability([{ pos: target, expected: a.block(target) }]);
    const tools = capability.value?.targets[0]?.tools;
    assert(tools?.some((candidate) => candidate.invSlot === 1 && candidate.correctForDrops), JSON.stringify(capability));
    assert(!tools.some((candidate) => candidate.invSlot >= 36 && candidate.invSlot <= 39));
    resultIs(await mineTarget(a), 'pass');
    assert(stillEquipped());
    assert.equal(a.store.self.value.mainHand?.item, pickaxe);
    assert.equal(a.block(target)?.id, 'minecraft:air');
  } },
  { id: 'MINE-08', title: 'Long obsidian and underwater stone digs finish without a false stall', async run(a) {
    await a.commands(set(target, 'minecraft:obsidian'), a.equip('hotbar.0', 'minecraft:diamond_pickaxe'));
    const startTick = a.store.serverTick;
    resultIs(await mineTarget(a), 'pass');
    assert(a.store.serverTick - startTick > 60, 'obsidian dig must exercise the long-mining window');
    await a.verifyBlock(target, 'minecraft:air');

    await a.commands('fill -1 180 -1 -1 182 3 minecraft:glass', 'fill 1 180 -1 1 182 3 minecraft:glass',
      'fill 0 180 -1 0 182 -1 minecraft:glass', 'fill 0 180 3 0 182 3 minecraft:glass',
      'fill 0 181 0 0 181 2 minecraft:water', set(target, 'minecraft:stone'));
    await a.verifyBlock(target, 'minecraft:stone');
    await until(() => a.store.self?.value.inWater && a.store.self.value.airPct < 100, 'player underwater');
    const mined = await mineTarget(a);
    resultIs(mined, 'pass');
    assert(mined.delta?.blocks.changes.some(({ pos: p, actor }) => isCell(p, target) && actor === a.username));
    const block = a.block(target);
    assert(['minecraft:air', 'minecraft:water'].includes(block?.id), JSON.stringify(block));
  } },
  { id: 'MINE-09', title: 'Mining known air is a no-op with no block delta', async run(a) {
    await until(() => a.block(target)?.id === 'minecraft:air', 'known air');
    const result = await a.call('act__block', 'mine', { target: at(target) });
    resultIs(result, 'no_op');
    assert.equal(result.delta?.blocks.changes.length ?? 0, 0);
  } },
  { id: 'MINE-10', title: 'Out-of-reach mining only walks toward the target with autoApproach', async run(a) {
    const distant = pos(0, 0, 8);
    await a.commands(set(distant, 'minecraft:stone'), a.equip('hotbar.0', 'minecraft:iron_pickaxe'));
    const mine = (autoApproach) => a.call('act__block', 'mine', { target: at(distant), autoApproach });
    const refused = await mine(false);
    assert.equal(refused.reason, 'out_of_reach', JSON.stringify(refused).slice(0, 1800));
    assert.deepEqual(a.store.self.value.feetCell, pos(0, 0, 0));
    await a.verifyBlock(distant, 'minecraft:stone');
    resultIs(await mine(true), 'pass');
    assert.notDeepEqual(a.store.self.value.feetCell, pos(0, 0, 0));
    await a.verifyBlock(distant, 'minecraft:air');
  } },
  { id: 'MINE-11', title: 'Breakthrough must be explicitly enabled before clearing an occluding block', async run(a) {
    const behind = pos(0, 0, 3);
    const head = pos(0, 1, 2);
    await a.commands(set(target, 'minecraft:cobblestone'), set(head, 'minecraft:cobblestone'),
      set(behind, 'minecraft:stone'), a.equip('hotbar.0', 'minecraft:iron_pickaxe'));
    await until(() => a.block(behind)?.id === 'minecraft:stone' && a.block(head)?.id === 'minecraft:cobblestone' &&
      a.count('minecraft:iron_pickaxe') === 1, 'visible target and occluders');
    const mine = (breakThrough) => a.call('act__block', 'mine', { target: at(behind), autoApproach: false, breakThrough });
    const refused = await mine(false);
    assert.equal(refused.reason, 'blocked_by_obstacle', JSON.stringify(refused));
    assert.equal(a.block(behind)?.id, 'minecraft:stone');
    assert.equal(a.block(target)?.id, 'minecraft:cobblestone');
    resultIs(await mine(true), 'pass');
    assert.equal(a.block(behind)?.id, 'minecraft:air');
    assert([target, head].some((p) => a.block(p)?.id === 'minecraft:air'));
  } },
  { id: 'MINE-12', title: 'Breakthrough cannot clear bedrock shielding a mining target', async run(a) {
    const blocker = pos(0, 1, 2);
    const behind = pos(0, 1, 3);
    await a.commands(set(blocker, 'minecraft:bedrock'), set(behind, 'minecraft:stone'),
      a.equip('hotbar.0', 'minecraft:diamond_pickaxe'));
    const result = await a.call('act__block', 'mine', { target: at(behind), autoApproach: false, breakThrough: true });
    assert.equal(result.reason, 'blocked_by_obstacle', JSON.stringify(result).slice(0, 1800));
    await a.verifyBlock(blocker, 'minecraft:bedrock');
    await a.verifyBlock(behind, 'minecraft:stone');
    assert(!a.activeStep());
  } },
  { id: 'MINE-18', title: 'Explicitly preserving the held Silk Touch pickaxe leaves faster tools untouched', async run(a) {
    const pick = 'minecraft:wooden_pickaxe';
    await a.commands(set(target, 'minecraft:glass'),
      a.equip('hotbar.0', `${pick}{Enchantments:[{id:"minecraft:silk_touch",lvl:1s}]}`),
      a.equip('hotbar.1', 'minecraft:netherite_pickaxe'));
    resultIs(await a.call('body__hand', 'select', { slot: 0 }), 'pass');
    const result = await a.call('act__block', 'mine', { target: at(target), autoApproach: false, equipBest: false });
    resultIs(result, 'pass');
    await a.verifyBlock(target, 'minecraft:air');
    assert.equal(a.store.self.value.mainHand.item, pick);
    assert.equal(a.store.self.value.mainHand.meta.damage, 1);
    assert.equal(a.store.inventory.value.find((slot) => slot.invSlot === 1).meta?.damage ?? 0, 0);
    assert(result.data.drops.some((drop) => drop.item === 'minecraft:glass'), JSON.stringify(result.data));
  } },
  { id: 'MINE-20', title: 'Mining reports the spawned drop without walking over to collect it', async run(a) {
    const p = pos(0, 0, 3);
    const stone = 'minecraft:stone';
    const drop = 'minecraft:cobblestone';
    await a.commands(set(p, stone), a.equip('hotbar.0', 'minecraft:iron_pickaxe'));
    const initial = a.store.self.value.pos;
    const result = await a.call('act__block', 'mine', { target: at(p), autoApproach: false });
    resultIs(result, 'pass');
    assert(result.data.drops.some((entry) => entry.item === drop && entry.count === 1), JSON.stringify(result.data));
    assert.equal(a.count(drop), 0);
    assert.deepEqual(a.store.self.value.pos, initial);
    await a.verify(`entity @e[type=minecraft:item,x=0,y=180,z=3,distance=..2,nbt={Item:{id:"${drop}",Count:1b}}]`);
  } },
  { id: 'MINE-22', title: 'Mining hits the underside of a block four air cells above the player', async run(a) {
    const p = pos(0, 5, 0);
    await a.commands(set(p, 'minecraft:stone'), a.equip('hotbar.0', 'minecraft:iron_pickaxe'));
    const ray = await a.world.raycast({ targetPos: p, maxDistance: 4.5 });
    assert.equal(ray.value?.block?.face, 'down');
    assert.deepEqual(ray.value?.block?.pos, p);
    resultIs(await a.call('act__block', 'mine', { target: at(p), autoApproach: false }), 'pass');
    await a.verifyBlock(p, 'minecraft:air');
  } },
  { id: 'MINE-13', title: 'Mining refuses to break an exposed wall directly beside lava', async run(a) {
    const lava = pos(0, 0, 3);
    await a.commands(set(target, 'minecraft:stone'), set(lava, 'minecraft:lava'),
      set(pos(-1, 0, 3), 'minecraft:stone'), set(pos(1, 0, 3), 'minecraft:stone'),
      set(pos(0, 0, 4), 'minecraft:stone'), a.equip('hotbar.0', 'minecraft:iron_pickaxe'));
    await until(() => a.block(target)?.id === 'minecraft:stone' && a.block(lava)?.fluid?.kind === 'lava', 'contained lava and wall');
    const result = await mineTarget(a);
    resultIs(result, 'unobservable', 'blocked_by_obstacle');
    assert.match(result.reasonDetail, /adjacent to hazard.*lava/);
    assert.equal(a.block(target)?.id, 'minecraft:stone');
  } },
  { id: 'MINE-14', title: 'A falling sand refill observed before the mining receipt cannot count as an empty cell', async run(a) {
    const upper = pos(0, 1, 2);
    const sand = 'minecraft:sand';
    await a.commands(set(target, 'minecraft:stone'), set(upper, sand), a.equip('hotbar.0', 'minecraft:iron_pickaxe'));
    const mine = a.body.hand.mine;
    a.body.hand.mine = async (...args) => {
      const receipt = await mine(...args);
      if (receipt.accepted) await until(() => a.block(target)?.id === sand, 'sand refills mined cell');
      return receipt;
    };
    try {
      await a.watchBlocks(async (events) => {
        const result = await mineTarget(a);
        assert.notEqual(result.effectStatus, 'pass', JSON.stringify(result).slice(0, 2200));
        assert(events.some((e) => isCell(e.pos, target) && e.after.id === 'minecraft:air' && e.actor === a.username));
        assert(events.some((e) => isCell(e.pos, target) && e.after.id === sand && e.actor === 'world'));
        await a.verifyBlock(target, sand);
      });
    } finally {
      a.body.hand.mine = mine;
    }
  } },
  { id: 'MINE-17', title: 'A second player breaking an active mining target is not credited to the agent', async run(a) {
    const block = 'minecraft:obsidian';
    try {
      await a.commands(set(target, block), a.equip('hotbar.0', 'minecraft:diamond_pickaxe'),
        'gamemode creative LiveSetup', 'tp LiveSetup 0.5 180 4.5 180 0');
      await a.watchBlocks(async (events) => {
        const mine = a.body.hand.mine;
        let startedAt;
        a.body.hand.mine = (...args) => {
          startedAt = a.store.serverTick;
          return mine(...args);
        };
        const pending = mineTarget(a);
        try {
          await until(() => startedAt !== undefined && a.store.serverTick >= startedAt + 4, 'agent starts mining obsidian');
          const broken = await a.operator.hand.mine(target, 'up');
          assert(broken.accepted, JSON.stringify(broken));
          const result = await pending;
          assert.notEqual(result.effectStatus, 'pass', JSON.stringify(result).slice(0, 2200));
          await a.verifyBlock(target, 'minecraft:air');
          assert(events.some((e) => isCell(e.pos, target) && e.before.id === block &&
            e.after.id === 'minecraft:air' && e.actor === 'LiveSetup'), JSON.stringify(events));
        } finally {
          a.body.hand.mine = mine;
          await pending;
        }
      });
    } finally {
      await a.commands('tp LiveSetup 10.5 -60 10.5', 'gamemode survival LiveSetup');
    }
  } },
  { id: 'MINE-19', title: 'A broken pickaxe is removed and cannot qualify for the next cell', async run(a) {
    const next = pos(1, 0, 2);
    await a.commands(set(target, 'minecraft:stone'), set(next, 'minecraft:stone'),
      a.equip('hotbar.0', 'minecraft:iron_pickaxe{Damage:249}'));
    await until(() => a.store.inventory?.value.some((item) => item.item === 'minecraft:iron_pickaxe' && item.meta?.damage === 249) &&
      a.block(target)?.id === 'minecraft:stone' && a.block(next)?.id === 'minecraft:stone', 'one-use pickaxe and two stone cells');
    resultIs(await mineTarget(a), 'pass');
    await until(() => a.count('minecraft:iron_pickaxe') === 0, 'broken pickaxe removed');
    const blocked = await a.call('act__block', 'mine', { target: at(next), autoApproach: false });
    assert.equal(blocked.reason, 'precondition_failed', JSON.stringify(blocked));
    assert.match(blocked.reasonDetail, /no qualified tool/);
    assert.equal(a.block(next)?.id, 'minecraft:stone');
  } },
];
