import assert from 'node:assert/strict';
import { at, pos, resultIs, set, until } from './arena.mjs';

const target = pos(0, 0, 2);
const craft = (a, item, count = 1, options = {}) => a.call('act__work', 'craft', { item, count, ...options });
const load = (a, options) => a.call('act__work', 'smelt_load', { target: at(target), ...options });
const stack = (item, count = 1) => ({ item: `minecraft:${item}`, count });

async function workstation(a, type, ...stock) {
  await a.commands(set(target, `minecraft:${type}`), ...stock.map(({ item, count }, i) => a.equip(`hotbar.${i}`, item, count)));
  await until(() => a.block(target)?.id === `minecraft:${type}` &&
    stock.every(({ item, count }) => a.count(item) === count), `${type} with stock`);
}

async function readFurnace(a, check) {
  resultIs(await a.call('body__hand', 'use_block', { pos: target }), 'pass');
  try {
    const win = await until(() => a.store.window?.value.furnace && a.store.window.value, 'furnace window');
    check(win.slots);
  } finally {
    resultIs(await a.call('body__window', 'close'), 'pass');
  }
}

async function enchantFixture(a, lapis) {
  await workstation(a, 'enchanting_table', stack('iron_pickaxe'), ...(lapis ? [stack('lapis_lazuli', lapis)] : []));
  await a.commands(`experience set ${a.username} 30 levels`,
    'fill -2 180 4 2 180 4 minecraft:bookshelf',
    'fill -2 180 0 -2 181 4 minecraft:bookshelf',
    'fill 2 180 0 2 181 4 minecraft:bookshelf');
}

const enchant = (a, option) => a.call('act__work', 'enchant', {
  target: at(target), item: 'minecraft:iron_pickaxe', lapis: 'minecraft:lapis_lazuli', option,
});

async function withMerchant(a, uses, maxUses, emeralds, check) {
  const type = 'minecraft:villager';
  const recipe = `{buy:{id:"minecraft:emerald",Count:3b},buyB:{id:"minecraft:book",Count:1b},sell:{id:"minecraft:bookshelf",Count:1b},uses:${uses},maxUses:${maxUses},rewardExp:0b}`;
  try {
    await a.commands(`summon ${type} 0.5 180 5.5 {Tags:["fixture_merchant"],NoAI:1b,VillagerData:{profession:"minecraft:librarian",level:1}}`,
      `data merge entity @e[tag=fixture_merchant,limit=1] {Offers:{Recipes:[${recipe}]}}`,
      a.equip('hotbar.0', 'minecraft:emerald', emeralds), a.equip('hotbar.1', 'minecraft:book', 2));
    const merchant = await until(() => a.store.entityList().find((e) => e.type === type), 'merchant');
    await check(merchant, (selector) => a.call('act__work', 'trade', { ...selector, index: 0 }));
  } finally {
    await a.commands('kill @e[tag=fixture_merchant]');
  }
}

export const work = [
  { id: 'WORK-01', title: 'Craft planks, sticks and a crafting table in the player grid', async run(a) {
    await a.commands(a.equip('hotbar.0', 'minecraft:oak_log', 3));
    await until(() => a.count('minecraft:oak_log') === 3, 'three oak logs');
    for (const [item, count] of [['minecraft:oak_planks', 12], ['minecraft:stick', 4], ['minecraft:crafting_table', 1]]) {
      resultIs(await a.call('act__work', 'craft', { item, count }), 'pass');
      assert.equal(a.count(item), count);
      assert.equal(a.store.window?.value.windowId ?? 0, 0);
      assert.equal(a.store.window?.value.carried ?? null, null);
    }
    assert.equal(a.count('minecraft:oak_log'), 0);
    assert.equal(a.count('minecraft:oak_planks'), 6);
  } },
  { id: 'WORK-02', title: 'Craft ordered recipes at a real table and restore the player window', async run(a) {
    await a.commands(set(target, 'minecraft:crafting_table'), a.equip('hotbar.0', 'minecraft:oak_planks', 3),
      a.equip('hotbar.1', 'minecraft:stick', 6), a.equip('hotbar.2', 'minecraft:cobblestone', 11),
      a.equip('hotbar.3', 'minecraft:iron_ingot', 6));
    await until(() => a.block(target)?.id === 'minecraft:crafting_table' && a.count('minecraft:iron_ingot') === 6, 'table stock');
    for (const item of ['wooden_pickaxe', 'stone_pickaxe', 'iron_pickaxe', 'furnace', 'bucket']) {
      const id = `minecraft:${item}`;
      resultIs(await a.call('act__work', 'craft', { item: id, count: 1 }), 'pass');
      assert.equal(a.count(id), 1);
      assert.equal(a.store.window?.value.windowId ?? 0, 0);
      assert.equal(a.store.window?.value.carried ?? null, null);
    }
  } },
  { id: 'WORK-03', title: 'Shapeless crafting keeps mixed inputs in separate slots', async run(a) {
    await workstation(a, 'crafting_table', stack('iron_ingot'), stack('flint'), stack('brown_mushroom'),
      stack('red_mushroom'), stack('bowl'));
    for (const output of ['flint_and_steel', 'mushroom_stew']) {
      resultIs(await craft(a, `minecraft:${output}`), 'pass');
      assert.equal(a.count(`minecraft:${output}`), 1);
    }
    for (const input of ['iron_ingot', 'flint', 'brown_mushroom', 'red_mushroom', 'bowl']) {
      assert.equal(a.count(`minecraft:${input}`), 0);
    }
  } },
  { id: 'WORK-04', title: 'Craft with materials distributed across two slots', async run(a) {
    await a.commands(a.equip('hotbar.0', 'minecraft:oak_planks', 2), a.equip('hotbar.2', 'minecraft:oak_planks', 2));
    await until(() => a.count('minecraft:oak_planks') === 4, 'split planks');
    resultIs(await a.call('act__work', 'craft', { item: 'minecraft:crafting_table', count: 1 }), 'pass');
    assert.equal(a.count('minecraft:crafting_table'), 1);
    assert.equal(a.count('minecraft:oak_planks'), 0);
  } },
  { id: 'WORK-05', title: 'Repeated batch crafting spends exactly one full stack of planks', async run(a) {
    const planks = 'minecraft:oak_planks';
    const sticks = 'minecraft:stick';
    await a.commands(a.equip('hotbar.0', planks, 64));
    for (const [remaining, crafted] of [[24, 80], [0, 128]]) {
      resultIs(await craft(a, sticks, 2 * (a.count(planks) - remaining)), 'pass');
      assert.equal(a.count(planks), remaining);
      assert.equal(a.count(sticks), crafted);
      assert.equal(a.store.window.value.windowId, 0);
      assert.equal(a.store.window.value.carried, null);
    }
  } },
  { id: 'WORK-06', title: 'Auto-place a table before a 3x3 craft', async run(a) {
    await a.commands(a.equip('hotbar.0', 'minecraft:crafting_table'), a.equip('hotbar.1', 'minecraft:cobblestone', 8));
    await until(() => a.count('minecraft:crafting_table') === 1 && a.count('minecraft:cobblestone') === 8, 'table and cobblestone');
    await a.watchBlocks(async (events) => {
      resultIs(await craft(a, 'minecraft:furnace', 1, { autoPlaceTable: true }), 'pass');
      assert(events.some((event) => event.after.id === 'minecraft:crafting_table' && event.actor === a.username));
    });
    assert.equal(a.count('minecraft:crafting_table'), 0);
    assert.equal(a.count('minecraft:furnace'), 1);
    assert.equal(a.store.window?.value.windowId ?? 0, 0);
  } },
  { id: 'WORK-07', title: 'Preferred material wins when multiple valid stacks exist', async run(a) {
    await a.commands(a.equip('hotbar.0', 'minecraft:oak_planks', 4), a.equip('hotbar.1', 'minecraft:birch_planks', 4));
    await until(() => a.count('minecraft:oak_planks') === 4 && a.count('minecraft:birch_planks') === 4, 'mixed planks');
    resultIs(await craft(a, 'minecraft:stick', 4, { preferIngredients: ['minecraft:birch_planks'] }), 'pass');
    assert.equal(a.count('minecraft:oak_planks'), 4);
    assert.equal(a.count('minecraft:birch_planks'), 2);
    assert.equal(a.count('minecraft:stick'), 4);
  } },
  { id: 'WORK-08', title: 'Explicit recipe index is honored and invalid index never crafts', async run(a) {
    await a.commands(a.equip('hotbar.0', 'minecraft:oak_planks', 4), a.equip('hotbar.1', 'minecraft:bamboo', 4));
    await until(() => a.count('minecraft:oak_planks') === 4 && a.count('minecraft:bamboo') === 4, 'both stick ingredients');
    const recipe = await a.call('obs__query', 'recipes', { item: 'minecraft:stick' });
    resultIs(recipe, 'pass');
    const index = recipe.data.recipes.findIndex((entry) => entry.id === 'minecraft:stick_from_bamboo_item');
    assert(index >= 0);
    resultIs(await craft(a, 'minecraft:stick', 1, { recipeIndex: index }), 'pass');
    assert.equal(a.count('minecraft:bamboo'), 2);
    assert.equal(a.count('minecraft:oak_planks'), 4);
    const invalid = await craft(a, 'minecraft:stick', 1, { recipeIndex: recipe.data.recipes.length });
    assert.equal(invalid.reason, 'precondition_failed', JSON.stringify(invalid));
    assert.equal(a.count('minecraft:bamboo'), 2);
    assert.equal(a.count('minecraft:stick'), 1);
  } },
  { id: 'WORK-09', title: 'Missing stick rejects an otherwise craftable wooden pickaxe before opening a window', async run(a) {
    await a.commands(set(target, 'minecraft:crafting_table'), a.equip('hotbar.0', 'minecraft:oak_planks', 3),
      a.equip('hotbar.1', 'minecraft:stick'));
    await until(() => a.count('minecraft:stick') === 1 && a.count('minecraft:oak_planks') === 3, 'short recipe stock');
    const result = await a.call('act__work', 'craft', { item: 'minecraft:wooden_pickaxe', count: 1, table: at(target) });
    assert.equal(result.reason, 'precondition_failed', JSON.stringify(result));
    assert.match(JSON.stringify(result), /missing|insufficient/i);
    assert.equal(a.count('minecraft:stick'), 1);
    assert.equal(a.count('minecraft:oak_planks'), 3);
    assert.equal(a.store.window?.value.windowId ?? 0, 0);
  } },
  { id: 'WORK-10', title: 'Compact crafting keeps success compact and exposes failed phase and trace', async run(a) {
    await a.commands(a.equip('hotbar.0', 'minecraft:oak_log'));
    await until(() => a.count('minecraft:oak_log') === 1, 'one log');
    const run = () => a.call('act__work', 'craft', { item: 'minecraft:oak_planks', count: 4 }, 'compact');
    const worked = await run();
    resultIs(worked, 'pass');
    assert.equal(worked.reportMode, 'compact');
    const failed = await run();
    resultIs(failed, 'unobservable', 'precondition_failed');
    assert.equal(failed.reportMode, 'detail');
    assert.equal(failed.escalatedFrom, 'compact');
    assert.equal(failed.failedPhase, 'plan_recipe');
    assert(failed.trace?.length > 0);
    assert.equal(a.count('minecraft:oak_planks'), 4);
  } },
  { id: 'WORK-11', title: 'Single coal starts four iron smelts and registers a watcher', async run(a) {
    const watch = { id: 'fixture-work-11' };
    await workstation(a, 'furnace', stack('raw_iron', 4), stack('coal'));
    try {
      const started = performance.now();
      const result = await load(a, { input: stack('raw_iron', 4), fuel: stack('coal'), watch });
      const elapsed = performance.now() - started;
      resultIs(result, 'pass');
      assert(elapsed < 2000, `smelt_load returned in ${elapsed.toFixed(0)}ms`);
      assert.equal(result.data.watchRegistered, true);
      assert.equal(result.data.expectedTicks, 800);
      assert.equal(result.data.watchId, watch.id);
      assert.equal(a.store.window?.value.windowId ?? 0, 0);
      await until(() => a.block(target)?.props?.lit === 'true', 'furnace burning asynchronously');
      await readFurnace(a, (slots) => assert.equal(slots.find((slot) => slot.section === 'input')?.stack?.count, 4));
      const watches = await a.call('watch', 'list');
      assert(watches.data.some((entry) => entry.id === watch.id));
    } finally {
      await a.call('watch', 'remove', watch);
    }
  } },
  { id: 'WORK-12', title: 'Fuel exhaustion is reported before the cook timer and only once', async run(a) {
    const watch = { id: 'fixture-work-12' };
    await workstation(a, 'furnace', stack('raw_iron', 2), stack('stick'));
    try {
      const result = await load(a, { input: stack('raw_iron', 2), fuel: stack('stick'), watch });
      resultIs(result, 'pass');
      assert.equal(result.data.expectedTicks, 400);
      await until(() => a.block(target)?.props?.lit === 'true', 'furnace lit before exhaustion');
      await until(() => a.block(target)?.props?.lit === 'false', 'short fuel expires', 9000);
      const alerted = (reply) => reply.hud.alerts?.some((entry) => entry.watchId === watch.id);
      await until(async () => alerted(await a.call('obs__query', 'inventory')), 'furnace watcher alert');
      assert(!alerted(await a.call('obs__query', 'inventory')), 'one-shot alert reappeared');
      assert.equal(a.count('minecraft:iron_ingot'), 0);
    } finally {
      await a.call('watch', 'remove', watch);
    }
  } },
  { id: 'WORK-13', title: 'Add and ensure-at-least load different quantities into a stocked furnace', async run(a) {
    await workstation(a, 'furnace', stack('raw_iron', 8));
    await a.commands(`data merge block ${target.join(' ')} {Items:[{Slot:0b,id:"minecraft:raw_iron",Count:2b}]}`);
    for (const [mode, requested, expected] of [['add', 3, 5], ['ensure_at_least', 6, 6]]) {
      const receipt = await load(a, { input: stack('raw_iron', requested), mode, watch: false });
      resultIs(receipt, 'pass');
      await readFurnace(a, (slots) => assert.equal(slots.find((s) => s.section === 'input')?.stack?.count, expected));
    }
    assert.equal(a.count('minecraft:raw_iron'), 4);
  } },
  { id: 'WORK-14', title: 'A conflicting furnace input is not overwritten', async run(a) {
    await workstation(a, 'furnace', stack('raw_iron', 2));
    await a.commands(`data merge block ${target.join(' ')} {Items:[{Slot:0b,id:"minecraft:sand",Count:2b}]}`);
    const result = await load(a, { input: stack('raw_iron', 2), watch: false });
    assert.equal(result.reason, 'precondition_failed', JSON.stringify(result));
    assert.equal(a.count('minecraft:raw_iron'), 2);
    assert.equal(a.store.window?.value.windowId, 0);
    await readFurnace(a, (slots) => {
      const input = slots.find((slot) => slot.section === 'input')?.stack;
      assert.equal(input?.item, 'minecraft:sand');
      assert.equal(input.count, 2);
    });
  } },
  { id: 'WORK-15', title: 'Fuel-only load is confirmed without creating a watcher', async run(a) {
    await workstation(a, 'furnace', stack('coal', 2));
    const result = await load(a, { fuel: stack('coal', 2) });
    resultIs(result, 'pass');
    assert.equal(result.data.watchRegistered, false);
    await readFurnace(a, (slots) => assert.equal(slots.find((slot) => slot.section === 'fuel')?.stack?.count, 2));
  } },
  { id: 'WORK-17', title: 'Disabled smelt watches stay absent and an explicit watch preempts on fuel exhaustion', async run(a) {
    const input = stack('raw_iron', 2);
    const fuel = stack('stick');
    const watch = { id: 'fixture-work-17', policy: 'preempt' };
    const watches = async () => (await a.call('watch', 'list')).data;
    await workstation(a, 'furnace', input, fuel);
    try {
      const baseline = (await watches()).map(({ id }) => id);
      const silent = await load(a, { input, fuel, watch: false });
      resultIs(silent, 'pass');
      assert.equal(silent.data.watchRegistered, false);
      assert.deepEqual((await watches()).map(({ id }) => id), baseline);

      await a.commands(set(target, 'minecraft:air'));
      await workstation(a, 'furnace', input, fuel);
      const armed = await load(a, { input, fuel, watch });
      resultIs(armed, 'pass');
      assert.equal(armed.data.watchRegistered, true);
      assert.equal(armed.data.policy, 'preempt');
      assert.equal(a.block(target)?.props?.lit, 'true');
      const steering = a.call('body__motion', 'steer', {
        controls: { sneak: true },
        ticks: 140,
        budget: { stallTicks: 140, maxTicks: 160 },
      });
      try {
        await until(() => a.activeStep() === 'steer' && a.store.self.value.sneaking, 'active controls before fuel runs out');
      } finally {
        await steering;
      }
      const result = await steering;
      assert.equal(result.controlStatus, 'interrupted', JSON.stringify(result).slice(0, 1700));
      assert.equal(result.reason, 'watch_preempted');
      assert(result.hud.alerts?.some(({ watchId }) => watchId === watch.id), JSON.stringify(result.hud));
      await a.verifyBlock(target, 'minecraft:furnace[lit=false]');
      assert(!(await watches()).some(({ id }) => id === watch.id));
      await until(() => !a.store.self.value.sneaking, 'preempted controls released');
    } finally {
      await a.call('watch', 'remove', { id: watch.id });
    }
  } },
  { id: 'WORK-16', title: 'Blast furnace and smoker use 100-tick recipes', async run(a) {
    for (const [type, input] of [['blast_furnace', 'raw_iron'], ['smoker', 'beef']]) {
      const watch = { id: `fixture-${type}` };
      await workstation(a, type, stack(input, 2), stack('coal', 2));
      try {
        const result = await load(a, { input: stack(input, 2), fuel: stack('coal', 2), watch });
        resultIs(result, 'pass');
        assert.equal(result.data.cookingTicks, 100);
        assert.equal(result.data.expectedTicks, 200);
        assert.equal(result.data.watchRegistered, true);
      } finally {
        await a.call('watch', 'remove', watch);
      }
    }
  } },
  { id: 'WORK-18', title: 'Take output, input and fuel, then report no-op on the empty furnace', async run(a) {
    await workstation(a, 'furnace');
    await a.commands(`data merge block ${target.join(' ')} {Items:[{Slot:0b,id:"minecraft:dirt",Count:2b},{Slot:1b,id:"minecraft:coal",Count:3b},{Slot:2b,id:"minecraft:iron_ingot",Count:4b}]}`);
    const take = () => a.call('act__work', 'smelt_take', {
      target: at(target), takeOutput: true, takeInput: true, takeFuel: true,
    });
    resultIs(await take(), 'pass');
    for (const [id, count] of [['iron_ingot', 4], ['dirt', 2], ['coal', 3]]) assert.equal(a.count(`minecraft:${id}`), count);
    resultIs(await take(), 'no_op');
    assert.equal(a.store.window?.value.windowId, 0);
  } },
  { id: 'WORK-19', title: 'Enchanting consumes selected lapis and returns an enchanted pickaxe', async run(a) {
    await enchantFixture(a, 3);
    resultIs(await enchant(a, 2), 'pass');
    assert.equal(a.count('minecraft:lapis_lazuli'), 0);
    assert(a.store.inventory?.value.some((item) =>
      item.item === 'minecraft:iron_pickaxe' && Object.keys(item.meta?.enchants ?? {}).length > 0));
    assert.equal(a.store.window?.value.windowId, 0);
  } },
  { id: 'WORK-20', title: 'Missing lapis refuses enchanting and leaves the original tool intact', async run(a) {
    await enchantFixture(a, 0);
    const reply = await enchant(a, 0);
    assert.notEqual(reply.effectStatus, 'pass', JSON.stringify(reply));
    assert.match(reply.reasonDetail ?? '', /lapis/);
    assert.equal(a.count('minecraft:iron_pickaxe'), 1);
    assert(!a.store.inventory?.value.some((item) => Object.keys(item.meta?.enchants ?? {}).length > 0));
    assert.equal(a.store.window?.value.windowId, 0);
  } },
  { id: 'WORK-21', title: 'Anvil rename confirms custom item name in the real inventory', async run(a) {
    await workstation(a, 'anvil', stack('iron_pickaxe'));
    await a.commands(`experience set ${a.username} 10 levels`);
    const result = await a.call('act__work', 'anvil', { target: at(target), item: 'minecraft:iron_pickaxe', name: 'Fixture pickaxe' });
    resultIs(result, 'pass');
    assert(a.store.inventory?.value.some((item) => item.item === 'minecraft:iron_pickaxe' && item.meta?.customName === 'Fixture pickaxe'));
    assert.equal(a.store.window?.value.windowId, 0);
  } },
  { id: 'WORK-22', title: 'Anvil combines worn tools and applies an enchanted book', async run(a) {
    const item = 'minecraft:iron_pickaxe';
    const book = 'minecraft:enchanted_book';
    const combine = (material) => a.call('act__work', 'anvil', { target: at(target), item, material });
    await a.commands(set(target, 'minecraft:anvil'), a.equip('hotbar.0', `${item}{Damage:200}`),
      a.equip('hotbar.1', `${item}{Damage:200}`), `experience set ${a.username} 30 levels`);
    await until(() => a.count(item) === 2 && a.block(target)?.id === 'minecraft:anvil', 'two worn pickaxes and anvil');
    resultIs(await combine(item), 'pass');
    assert.equal(a.count(item), 1);
    assert(a.store.inventory.value.some((s) => s.item === item && s.meta?.damage > 0 && s.meta.damage < 200));
    await a.commands(a.equip('hotbar.1', `${book}{StoredEnchantments:[{id:"minecraft:efficiency",lvl:1s}]}`));
    await until(() => a.count(book) === 1, 'enchantment book');
    resultIs(await combine(book), 'pass');
    assert.equal(a.count(book), 0);
    assert.equal(a.count(item), 1);
    assert(a.store.inventory.value.some((s) => s.item === item && s.meta?.enchants?.['minecraft:efficiency'] === 1));
    assert.equal(a.store.window?.value.windowId, 0);
    assert.equal(a.store.window?.value.carried, null);
  } },
  { id: 'WORK-23', title: 'Trade approaches the merchant and spends both costs for either selector', run: (a) =>
    withMerchant(a, 0, 8, 6, async (merchant, trade) => {
      for (const [i, selector] of [{ entityId: merchant.id }, { target: { kind: 'entity', type: merchant.type } }].entries()) {
        resultIs(await trade(selector), 'pass');
        assert.equal(a.count('minecraft:bookshelf'), i + 1);
        assert.equal(a.count('minecraft:emerald'), 3 * (1 - i));
        assert.equal(a.count('minecraft:book'), 1 - i);
        assert.equal(a.store.window?.value.windowId, 0);
        assert.equal(a.store.window?.value.carried, null);
      }
      assert(a.store.self.value.pos[2] > 2, 'did not approach the merchant');
    }) },
  { id: 'WORK-24', title: 'Sold-out and unaffordable offers leave inventory and cursor intact', async run(a) {
    for (const [uses, emeralds] of [[1, 3], [0, 2]]) {
      await withMerchant(a, uses, 1, emeralds, async (merchant, trade) => {
        const reply = await trade({ entityId: merchant.id });
        assert.notEqual(reply.effectStatus, 'pass', JSON.stringify(reply));
        assert.equal(reply.reason, uses === 1 ? 'precondition_failed' : 'effect_not_observed', JSON.stringify(reply));
        assert.equal(a.count('minecraft:emerald'), emeralds);
        assert.equal(a.count('minecraft:book'), 2);
        assert.equal(a.count('minecraft:bookshelf'), 0);
        assert.equal(a.store.window?.value.windowId, 0);
        assert.equal(a.store.window?.value.carried, null);
      });
    }
  } },
  { id: 'WORK-25', title: 'Strip oak and spruce with iron, gold, and netherite axes', async run(a) {
    for (const [wood, axe] of [['oak', 'iron'], ['spruce', 'golden'], ['oak', 'netherite']]) {
      const input = `minecraft:${wood}_log`;
      const tool = `minecraft:${axe}_axe`;
      await a.commands(set(target, input), a.equip('hotbar.0', tool));
      await until(() => a.block(target)?.id === input && a.count(tool) === 1, 'raw log and axe');
      resultIs(await a.call('act__work', 'strip', { target: at(target), autoApproach: false }), 'pass');
      assert.equal((await a.snapshot(target)).value?.blocks?.[0]?.spec.id, `minecraft:stripped_${wood}_log`);
    }
  } },
  { id: 'WORK-26', title: 'Stripping rejects a log without an axe and never reports success on stone', async run(a) {
    const strip = () => a.call('act__work', 'strip', { target: at(target), autoApproach: false });
    await a.commands(set(target, 'minecraft:oak_log'));
    await until(() => a.block(target)?.id === 'minecraft:oak_log', 'oak log');
    const noAxe = await strip();
    assert.equal(noAxe.reason, 'precondition_failed', JSON.stringify(noAxe));
    assert.equal(a.block(target)?.id, 'minecraft:oak_log');
    await a.commands(set(target, 'minecraft:stone'), a.equip('hotbar.0', 'minecraft:iron_axe'));
    await until(() => a.block(target)?.id === 'minecraft:stone' && a.count('minecraft:iron_axe') === 1, 'stone and axe');
    const wrongBlock = await strip();
    assert.notEqual(wrongBlock.effectStatus, 'pass', JSON.stringify(wrongBlock));
    assert.equal(a.block(target)?.id, 'minecraft:stone');
  } },
];
