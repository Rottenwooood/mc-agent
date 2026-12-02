import assert from 'node:assert/strict';
import { at, pos, resultIs, set, until } from './arena.mjs';

const stone = 'minecraft:stone';
const slot = (a, index) => a.store.inventory.value.find((s) => s.invSlot === index);
const evenLayout = Array.from({ length: 36 }, (_, index) => ({ slot: index, count: index < 28 ? 2 : 1 }));
const distribute = (a, layout, clearOthers) => a.call('act__inv', 'distribute', {
  item: stone, layout, ...(clearOthers === undefined ? {} : { clearOthers }),
});
const chest = pos(0, 0, 2);
const fillPack = (a, item = 'minecraft:cobblestone') => `give ${a.username} ${item} 2304`;
const chestItem = (index, item, count = 1) => `item replace block ${chest.join(' ')} container.${index} with ${item} ${count}`;
const transfer = (a, direction, items, target = chest) => a.call('act__inv', 'transfer', { target: at(target), direction, items });
const windowClosed = (a) => {
  assert.equal(a.store.window?.value.windowId, 0);
  assert.equal(a.store.window?.value.carried, null);
};
async function checkChest(a, check, target = chest) {
  resultIs(await a.call('body__hand', 'use_block', { pos: target }), 'pass');
  try {
    const slots = a.store.window?.value.slots.filter((s) => s.section === 'container');
    assert.equal(slots?.length, 27);
    check(slots.map((s) => s.stack));
  } finally {
    resultIs(await a.call('body__window', 'close'), 'pass');
  }
}
const checkLayout = (a, layout) => {
  for (const entry of layout) {
    const item = slot(a, entry.slot);
    assert.equal(item?.item, stone, `slot ${entry.slot} item`);
    assert.equal(item.count, entry.count, `slot ${entry.slot} count`);
  }
  assert.equal(a.count(stone), 64);
  assert.equal(a.store.window?.value.carried, null);
};

async function withDrops(a, drops, check) {
  try {
    await a.commands(...drops.map(([x, z, item, n]) =>
      `summon minecraft:item ${x} 180.1 ${z} {Tags:["fixture_collect"],PickupDelay:0s,Item:{id:"minecraft:${item}",Count:${n}b}}`));
    await until(() => drops.every(([, , item]) =>
      a.store.entityList().some((entity) => entity.itemDrop?.item === `minecraft:${item}`)), 'fixture drops');
    await check();
  } finally {
    await a.commands('kill @e[tag=fixture_collect]');
  }
}

export const inv = [
  { id: 'INV-01', title: 'Distribute a full stack across all 36 inventory slots', async run(a) {
    await a.commands(a.equip('hotbar.0', stone, 64));
    resultIs(await distribute(a, evenLayout), 'pass');
    checkLayout(a, evenLayout);
  } },
  { id: 'INV-02', title: 'Distribute uneven counts across hotbar and main slots without losing surplus', async run(a) {
    const layout = [0, 2, 4, 6, 8, 9, 12, 14, 18, 23, 27, 35].map((slot, i) => ({ slot, count: 1 + i % 4 }));
    await a.commands(a.equip('hotbar.0', stone, 64));
    resultIs(await distribute(a, layout), 'pass');
    checkLayout(a, layout);
    const targets = new Set(layout.map((entry) => entry.slot));
    const surplus = a.store.inventory.value.filter((s) => !targets.has(s.invSlot));
    assert.equal(surplus.reduce((n, s) => n + s.count, 0), 34);
  } },
  { id: 'INV-03', title: 'An already satisfied layout is a no-op', async run(a) {
    const layout = [{ slot: 0, count: 5 }, { slot: 9, count: 7 }];
    await a.commands(a.equip('hotbar.0', stone, 5), a.equip('inventory.0', stone, 7), a.equip('inventory.1', stone, 52));
    const before = structuredClone(a.store.inventory.value);
    const result = await distribute(a, layout);
    resultIs(result, 'no_op');
    assert.deepEqual(a.store.inventory.value, before);
    assert.equal(result.delta?.inventory.slotDiffs.length ?? 0, 0);
    checkLayout(a, layout);
  } },
  { id: 'INV-04', title: 'Distribution only moves foreign contents when explicitly allowed', async run(a) {
    const apple = 'minecraft:apple';
    const layout = [{ slot: 9, count: 7 }];
    await a.commands(a.equip('hotbar.0', stone, 64), a.equip('inventory.0', apple, 3));
    const before = structuredClone(a.store.inventory.value);
    const refused = await distribute(a, layout, false);
    assert.equal(refused.reason, 'precondition_failed', JSON.stringify(refused));
    assert.deepEqual(a.store.inventory.value, before);
    resultIs(await distribute(a, layout, true), 'pass');
    checkLayout(a, layout);
    assert.equal(a.count(apple), 3);
  } },
  { id: 'INV-05', title: 'A full pack refuses distribution when a foreign stack cannot be parked', async run(a) {
    await a.commands(fillPack(a), a.equip('hotbar.0', stone, 64));
    const before = structuredClone(a.store.inventory.value);
    assert.equal(before.length, 36);
    const result = await distribute(a, [{ slot: 9, count: 3 }], true);
    assert.equal(result.reason, 'precondition_failed', JSON.stringify(result));
    assert.match(result.reasonDetail, /no empty slot/);
    assert.deepEqual(a.store.inventory.value, before);
    windowClosed(a);
  } },
  { id: 'INV-06', title: 'Distribution draws from four independent source stacks', async run(a) {
    await a.commands(...[10, 20, 14, 20].map((n, i) => a.equip(`inventory.${i}`, stone, n)));
    const layout = [{ slot: 5, count: 32 }, { slot: 35, count: 32 }];
    resultIs(await distribute(a, layout), 'pass');
    checkLayout(a, layout);
    assert.equal(a.store.inventory.value.length, 2);
  } },
  { id: 'INV-07', title: 'Stopping distribution returns the carried stack without loss', async run(a) {
    await a.commands(a.equip('hotbar.0', stone, 64));
    const pending = distribute(a, evenLayout);
    let stop;
    try {
      await until(() => a.store.window?.value.carried?.item === stone, 'distribution with items on cursor');
    } finally {
      [stop] = await Promise.all([a.call('body__motion', 'stop'), pending]);
    }
    resultIs(stop, 'pass');
    const result = await pending;
    assert.equal(result.reason, 'cancelled', JSON.stringify(result));
    assert.equal(a.count(stone), 64);
    windowClosed(a);
    resultIs(await distribute(a, evenLayout), 'pass');
    checkLayout(a, evenLayout);
  } },
  { id: 'INV-08', title: 'Equip accepts item, tool capability, and slot selectors separately', async run(a) {
    const target = pos(0, 0, 2);
    const axe = 'minecraft:iron_axe';
    const pick = 'minecraft:iron_pickaxe';
    await a.commands(set(target, stone), a.equip('hotbar.1', axe), a.equip('hotbar.2', pick));
    for (const [args, expected] of [[{ item: axe }, axe], [{ bestFor: at(target) }, pick], [{ invSlot: 1 }, axe]]) {
      resultIs(await a.call('act__inv', 'equip', args), 'pass');
      assert.equal(a.store.self.value.mainHand?.item, expected);
    }
    assert.equal((await a.call('act__inv', 'equip')).reason, 'precondition_failed');
  } },
  { id: 'INV-09', title: 'Equip four pieces into the authoritative armor slots', async run(a) {
    const armor = [
      ['head', 'helmet', 39], ['chest', 'chestplate', 38], ['legs', 'leggings', 37], ['feet', 'boots', 36],
    ];
    await a.commands(...armor.map(([, name], i) => a.equip(`inventory.${i}`, `minecraft:iron_${name}`)));
    for (const [dest, name, index] of armor) {
      const item = `minecraft:iron_${name}`;
      resultIs(await a.call('act__inv', 'equip', { item, dest }), 'pass');
      assert.equal(slot(a, index)?.item, item);
      windowClosed(a);
    }
  } },
  { id: 'INV-10', title: 'Equip swaps the old offhand item back into the source slot', async run(a) {
    const off = 'minecraft:torch';
    for (const item of ['minecraft:shield', 'minecraft:totem_of_undying', 'minecraft:bread']) {
      await a.commands(a.equip('inventory.0', item), a.equip('weapon.offhand', off));
      resultIs(await a.call('act__inv', 'equip', { invSlot: 9, dest: 'offhand' }), 'pass');
      assert.equal(a.store.self.value.offHand?.item, item);
      assert.equal(slot(a, 9)?.item, off);
      assert.equal(a.store.window?.value.carried, null);
    }
  } },
  { id: 'INV-11', title: 'A full pack can exchange offhand and equipped chestplates', async run(a) {
    await a.commands(fillPack(a), a.equip('armor.chest', 'minecraft:iron_chestplate'), a.equip('weapon.offhand', 'minecraft:diamond_chestplate'));
    resultIs(await a.call('act__inv', 'equip', { invSlot: 40, dest: 'chest' }), 'pass');
    assert.equal(slot(a, 38)?.item, 'minecraft:diamond_chestplate');
    assert.equal(a.store.self.value.offHand?.item, 'minecraft:iron_chestplate');
    assert.equal(a.count('minecraft:cobblestone'), 2304);
    windowClosed(a);
  } },
  { id: 'INV-12', title: 'Armor-to-hand exchange with no empty slot leaves inventory unchanged', async run(a) {
    await a.commands(fillPack(a), a.equip('armor.chest', 'minecraft:iron_chestplate'));
    const before = structuredClone(a.store.inventory.value);
    assert.equal(before.length, 37);
    const replied = await a.call('act__inv', 'equip', { invSlot: 38, dest: 'hand' });
    assert.equal(replied.reason, 'precondition_failed', JSON.stringify(replied));
    assert.match(replied.reasonDetail, /inventory full/);
    assert.deepEqual(a.store.inventory.value, before);
    windowClosed(a);
  } },
  { id: 'INV-13', title: 'Explicit equip chooses the requested durability even when the held item ID matches', async run(a) {
    const item = 'minecraft:iron_pickaxe';
    await a.commands(a.equip('hotbar.0', `${item}{Damage:200}`), a.equip('inventory.0', item));
    resultIs(await a.call('body__hand', 'select', { slot: 0 }), 'pass');
    await until(() => a.store.self.value.mainHand?.meta?.damage === 200, 'worn pickaxe held');
    resultIs(await a.call('act__inv', 'equip', { invSlot: 9, dest: 'hand' }), 'pass');
    assert.equal(a.store.self.value.mainHand?.item, item);
    assert.equal(a.store.self.value.mainHand?.meta?.damage ?? 0, 0);
    assert.equal(slot(a, 9)?.meta?.damage, 200);
    assert.equal(a.store.window?.value.carried, null);
  } },
  { id: 'INV-14', title: 'Equipping from main inventory closes a container without changing contents', async run(a) {
    const item = 'minecraft:iron_axe';
    await a.commands(set(chest, 'minecraft:chest'), chestItem(0, 'minecraft:diamond', 3), a.equip('inventory.0', item));
    resultIs(await a.call('body__hand', 'use_block', { pos: chest }), 'pass');
    assert(a.store.window?.value.windowId > 0);
    resultIs(await a.call('act__inv', 'equip', { invSlot: 9 }), 'pass');
    windowClosed(a);
    assert.equal(a.store.self.value.mainHand?.item, item);
    await checkChest(a, (slots) => {
      assert.equal(slots[0]?.item, 'minecraft:diamond');
      assert.equal(slots[0]?.count, 3);
    });
  } },
  { id: 'INV-15', title: 'Collect visits and picks up five distinct off-center drops', async run(a) {
    const drops = [
      [0.5, 2.5, 'feather', 2], [-2.5, 0.5, 'flint', 3], [4.5, 0.5, 'paper', 4],
      [0.5, -4.5, 'string', 5], [0.5, 6.5, 'stick', 6],
    ];
    await withDrops(a, drops, async () => {
      const result = await a.call('act__inv', 'collect', { radius: 7 });
      resultIs(result, 'pass');
      for (const [, , item, n] of drops) assert.equal(a.count(`minecraft:${item}`), n, item);
      await until(() => a.store.entityList().every((entity) =>
        !drops.some(([, , item]) => entity.itemDrop?.item === `minecraft:${item}`)), 'all five drops collected');
    });
  } },
  { id: 'INV-16', title: 'Collect only visits drops matching the item filter', async run(a) {
    const diamond = 'minecraft:diamond';
    const other = 'minecraft:cobblestone';
    await withDrops(a, [[0.5, 4.5, 'diamond', 2], [3.5, 0.5, 'cobblestone', 4]], async () => {
      resultIs(await a.call('act__inv', 'collect', { radius: 6, filter: diamond }), 'pass');
      assert.equal(a.count(diamond), 2);
      assert.equal(a.count(other), 0);
      assert(a.store.entityList().some((e) => e.itemDrop?.item === other && e.itemDrop.count === 4));
    });
  } },
  { id: 'INV-17', title: 'Collect skips enclosed drops and still picks up reachable ones', async run(a) {
    await a.commands('fill 1 180 -1 3 184 2 minecraft:stone', 'fill 2 180 0 2 182 1 minecraft:air');
    await withDrops(a, [[2.5, 0.5, 'flint', 3], [2.5, 1.5, 'stick', 4], [0.5, 4.5, 'paper', 2], [0.5, 6.5, 'string', 5]], async () => {
      const result = await a.call('act__inv', 'collect', { radius: 7 });
      resultIs(result, 'pass');
      assert.deepEqual(result.data.unreachableDrops.map((e) => e.item).sort(), ['minecraft:flint', 'minecraft:stick']);
      assert.equal(a.count('minecraft:paper'), 2);
      assert.equal(a.count('minecraft:string'), 5);
      assert.equal(a.count('minecraft:flint'), 0);
      assert.equal(a.count('minecraft:stick'), 0);
    });
  } },
  { id: 'INV-18', title: 'Collect is a no-op without any nearby items', async run(a) {
    const before = a.store.self.value.pos;
    assert(!a.store.entityList().some((entity) => entity.itemDrop));
    resultIs(await a.call('act__inv', 'collect', { radius: 8 }), 'no_op');
    assert.deepEqual(a.store.self.value.pos, before);
    assert.equal(a.store.inventory.value.length, 0);
  } },
  { id: 'INV-19', title: 'Deposit exactly 17 items in single and double chests and a barrel', async run(a) {
    const container = pos(0, 0, 2);
    const other = pos(1, 0, 2);
    const item = 'minecraft:cobblestone';
    for (const type of ['chest', 'double_chest', 'barrel']) {
      await a.commands(set(container, 'minecraft:air'), set(other, 'minecraft:air'),
        ...(type === 'double_chest'
          ? [set(container, 'minecraft:chest[facing=north,type=left]'), set(other, 'minecraft:chest[facing=north,type=right]')]
          : [set(container, `minecraft:${type}`)]),
        a.equip('hotbar.0', item, 64));
      resultIs(await a.call('act__inv', 'transfer', {
        target: at(container), direction: 'deposit', items: [{ item, count: 17 }],
      }), 'pass');
      assert.equal(a.count(item), 47);
      assert.equal(a.store.window?.value.windowId, 0);
      assert.equal(a.store.window?.value.carried, null);
      resultIs(await a.call('body__hand', 'use_block', { pos: container }), 'pass');
      const slots = await until(() => {
        const window = a.store.window?.value;
        return window?.windowId > 0 && window.slots.filter((s) => s.section === 'container');
      }, `${type} contents`);
      assert.equal(slots.length, type === 'double_chest' ? 54 : 27);
      assert.equal(slots.reduce((n, s) => n + (s.stack?.item === item ? s.stack.count : 0), 0), 17);
      resultIs(await a.call('body__window', 'close'), 'pass');
    }
  } },
  { id: 'INV-20', title: 'Withdraw filters enchanted tools and tools with zero damage', async run(a) {
    const item = 'minecraft:diamond_pickaxe';
    const enchanted = `${item}{Damage:90,Enchantments:[{id:"minecraft:efficiency",lvl:1s}]}`;
    await a.commands(set(chest, 'minecraft:chest'), chestItem(0, `${item}{Damage:120}`), chestItem(1, enchanted), chestItem(2, item));
    resultIs(await transfer(a, 'withdraw', [{ item, count: 1, metaFilter: { enchanted: true } }]), 'pass');
    assert.equal(a.count(item), 1);
    assert(a.store.inventory.value.some((s) => s.item === item && s.meta?.enchants?.['minecraft:efficiency'] === 1));
    resultIs(await transfer(a, 'withdraw', [{ item, count: 1, metaFilter: { maxDamage: 0 } }]), 'pass');
    assert.equal(a.count(item), 2);
    assert(a.store.inventory.value.some((s) => s.item === item && (s.meta?.damage ?? 0) === 0));
    windowClosed(a);
    await checkChest(a, (slots) => {
      assert.deepEqual(slots.filter(Boolean).map((s) => [s.item, s.meta?.damage]), [[item, 120]]);
    });
  } },
  { id: 'INV-21', title: 'Transfer respects 16-item stacks and unstackable tools', async run(a) {
    const pearl = 'minecraft:ender_pearl';
    const tool = 'minecraft:iron_shovel';
    await a.commands(set(chest, 'minecraft:chest'), chestItem(0, pearl, 16), chestItem(1, tool),
      a.equip('hotbar.0', pearl, 2), a.equip('hotbar.1', tool));
    const items = [{ item: pearl, count: 2 }, { item: tool, count: 1 }];
    resultIs(await transfer(a, 'deposit', items), 'pass');
    windowClosed(a);
    assert.equal(a.count(pearl), 0);
    assert.equal(a.count(tool), 0);
    await checkChest(a, (slots) => {
      assert.equal(slots[0]?.count, 16);
      const pearls = slots.filter((s) => s?.item === pearl);
      assert(pearls.every((s) => s.count <= 16));
      assert.equal(pearls.reduce((n, s) => n + s.count, 0), 18);
      assert.deepEqual(slots.filter((s) => s?.item === tool).map((s) => s.count), [1, 1]);
    });
    resultIs(await transfer(a, 'withdraw', items), 'pass');
    windowClosed(a);
    assert.equal(a.count(pearl), 2);
    assert.equal(a.count(tool), 1);
    await a.commands(chestItem(0, pearl, 14),
      ...Array.from({ length: 26 }, (_, i) => chestItem(i + 1, 'minecraft:cobblestone', 64)));
    resultIs(await transfer(a, 'deposit', [{ item: pearl, count: 2 }]), 'pass');
    windowClosed(a);
    await checkChest(a, (slots) => {
      assert.equal(slots[0]?.item, pearl);
      assert.equal(slots[0]?.count, 16);
    });
    assert.equal(a.count(pearl), 0);
  } },
  { id: 'INV-22', title: 'Full destination in either direction fails with a clean cursor and inventory', async run(a) {
    const item = 'minecraft:diamond';
    const full = 'minecraft:cobblestone';
    await a.commands(set(chest, 'minecraft:chest'), ...Array.from({ length: 27 }, (_, i) => chestItem(i, full, 64)),
      a.equip('hotbar.0', item, 2));
    const refusedDeposit = await transfer(a, 'deposit', [{ item, count: 2 }]);
    assert.equal(refusedDeposit.reason, 'precondition_failed', JSON.stringify(refusedDeposit));
    assert.equal(a.count(item), 2);
    windowClosed(a);
    await checkChest(a, (slots) => assert(slots.every((s) => s?.item === full && s.count === 64)));
    await a.commands(`clear ${a.username}`, fillPack(a, full), chestItem(0, item, 2));
    const before = structuredClone(a.store.inventory.value);
    assert.equal(before.length, 36);
    const refusedWithdrawal = await transfer(a, 'withdraw', [{ item, count: 2 }]);
    assert.equal(refusedWithdrawal.reason, 'precondition_failed', JSON.stringify(refusedWithdrawal));
    assert.deepEqual(a.store.inventory.value, before);
    windowClosed(a);
    await checkChest(a, (slots) => {
      assert.equal(slots[0]?.item, item);
      assert.equal(slots[0]?.count, 2);
    });
  } },
  { id: 'INV-23', title: 'Transfer approaches a chest outside interaction reach', async run(a) {
    const far = pos(0, 0, 7);
    const item = 'minecraft:cobblestone';
    await a.commands(set(far, 'minecraft:chest'), a.equip('hotbar.0', item, 3));
    resultIs(await transfer(a, 'deposit', [{ item, count: 2 }], far), 'pass');
    assert(a.store.self.value.pos[2] > 3.5, 'did not approach chest');
    assert.equal(a.count(item), 1);
    windowClosed(a);
    await checkChest(a, (slots) => {
      assert.equal(slots.filter((s) => s?.item === item).reduce((n, s) => n + s.count, 0), 2);
    }, far);
  } },
  { id: 'INV-24', title: 'Drop-one and drop-stack remove the exact hotbar counts', async run(a) {
    const item = 'minecraft:feather';
    await a.commands(a.equip('hotbar.0', item, 5));
    try {
      for (const [mode, left] of [['drop_one', 4], ['drop_stack', 0]]) {
        const result = await a.call('body__window', 'click', { menuSlot: 36, mode });
        assert.equal(result.controlStatus, 'completed', JSON.stringify(result));
        await until(() => a.count(item) === left && a.store.entityList()
          .filter((e) => e.itemDrop?.item === item).reduce((n, e) => n + e.itemDrop.count, 0) === 5 - left, mode);
        windowClosed(a);
      }
    } finally {
      await a.commands(`kill @e[type=minecraft:item,x=0.5,y=180,z=0.5,distance=..8,nbt={Item:{id:"${item}"}}]`);
    }
  } },
];
