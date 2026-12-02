import assert from 'node:assert/strict';
import { at, isCell, pos, resultIs, set, until } from './arena.mjs';
import { withTaggedEntities } from './ent.mjs';

const center = pos(0, 2, 4);
const front = pos(0, 2, 3);
async function cube(a) {
  await a.commands('fill -1 181 3 1 183 5 minecraft:stone', set(center, 'minecraft:diamond_ore'));
  await until(() => a.block(front)?.id === 'minecraft:stone', 'outer stone');
}

export const obs = [
  { id: 'OBS-09', title: 'A same-tick TNT burst keeps block events unique and the shell current', async run(a) {
    const tag = 'mcagent_obs09';
    const dirt = 'minecraft:dirt';
    const air = 'minecraft:air';
    try {
      await a.commands(`tp ${a.username} 0.5 190 0.5 0 0`, 'setblock 0 189 0 minecraft:obsidian',
        'fill -8 180 -8 8 185 8 minecraft:dirt', 'gamerule doTileDrops false');
      await withTaggedEntities(a, tag, [[-5, -5], [-5, 5], [5, -5], [5, 5]].map(([x, z]) =>
        ['marker', x + 0.5, 183, z + 0.5, 'data:{}']), async () => {
        await a.watchBlocks(async (events) => {
          await a.commands(`execute as @e[type=minecraft:marker,tag=${tag}] at @s run summon minecraft:tnt ~ ~ ~ {Fuse:0s,Tags:["${tag}"]}`);
          const removed = events.filter(({ actor, before, after }) => actor === 'world' && before.id === dirt && after.id === air);
          const byTick = Map.groupBy(removed, (entry) => entry.tick);
          const burst = [...byTick.values()].sort((a, b) => b.length - a.length)[0] ?? [];
          assert(burst.length >= 100, `expected at least 100 dirt removals in one tick, observed ${burst.length}`);
          assert.equal(new Set(burst.map((entry) => entry.pos.join(','))).size, burst.length);
          for (const event of burst.filter((_, index) => index % 16 === 0)) {
            assert.equal(a.block(event.pos)?.id, air);
          }
          assert(a.store.isFresh());
        });
      });
    } finally {
      await a.commands('gamerule doTileDrops true', `tp ${a.username} 0.5 180 0.5 0 0`,
        'setblock 0 189 0 minecraft:air',
        'fill -8 180 -8 8 185 8 minecraft:air', 'fill -8 179 -8 8 179 8 minecraft:stone');
    }
  } },
  { id: 'OBS-07', title: 'Bone meal streams each real wheat age change and stops consuming at maturity', async run(a) {
    const crop = pos(0, 0, 2);
    const wheat = 'minecraft:wheat';
    const meal = 'minecraft:bone_meal';
    await a.commands(set(pos(0, -1, 2), 'minecraft:farmland'), set(crop, `${wheat}[age=0]`), a.equip('hotbar.0', meal, 5));
    resultIs(await a.call('body__hand', 'select', { slot: 0 }), 'pass');
    let age = 0;
    let remaining = 5;
    await a.watchBlocks(async (events) => {
      while (age < 7 && remaining > 0) {
        const eventIndex = events.length;
        const outcome = await a.call('body__hand', 'use_block', { pos: crop });
        resultIs(outcome, 'pass');
        const changed = await until(() => events.slice(eventIndex).find((e) =>
          isCell(e.pos, crop) && e.before.id === wheat && e.after.id === wheat), 'wheat age event');
        assert.equal(Number(changed.before.props?.age), age);
        const next = Number(changed.after.props?.age);
        assert(next > age && next <= 7);
        await until(() => a.block(crop)?.props?.age === String(next), 'surface shell age');
        age = next;
        remaining--;
      }
    });
    assert.equal(age, 7);
    await a.verifyBlock(crop, `${wheat}[age=7]`);
    assert.equal(a.count(meal), remaining);
    await a.call('body__hand', 'use_block', { pos: crop });
    await a.verifyBlock(crop, `${wheat}[age=7]`);
    assert.equal(a.count(meal), remaining);
  } },
  { id: 'OBS-01', title: 'Buried ore is hidden with and without an ID filter', async run(a) {
    await cube(a);
    const surface = await a.snapshot(pos(-1, 1, 3), pos(1, 3, 5), { exposedOnly: false });
    assert.equal(surface.value?.blocks?.filter((b) => b.spec.id === 'minecraft:stone').length, 26);
    for (const opts of [{}, { blockIds: ['minecraft:diamond_ore'] }]) {
      const result = await a.snapshot(center, center, opts);
      assert(result.value, JSON.stringify(result));
      assert.equal(result.value.blocks?.length ?? 0, 0);
    }
  } },
  { id: 'OBS-02', title: 'Mining exposes buried ore through SSE and SurfaceShell', async run(a) {
    await cube(a);
    await a.commands(a.equip('hotbar.0', 'minecraft:iron_pickaxe'));
    resultIs(await a.call('body__hand', 'select', { slot: 0 }), 'pass');
    await until(() => a.store.self?.value.mainHand?.item === 'minecraft:iron_pickaxe', 'held fixture pickaxe');
    assert.equal(a.block(center), undefined);
    await a.watchBlocks(async (events) => {
      const receipt = await a.call('body__hand', 'mine', { pos: front });
      assert.equal(receipt.effectStatus, 'pass', JSON.stringify(receipt));
      await until(() => a.block(center)?.id === 'minecraft:diamond_ore', 'newly exposed ore');
      assert(events.some((e) => isCell(e.pos, front) && e.before.id === 'minecraft:stone' && e.after.id === 'minecraft:air' &&
        e.actor === a.username), 'missing player-authored stone-to-air event');
    });
  } },
  { id: 'OBS-03', title: 'Sealing an exposed ore pocket revokes its cached block fact', async run(a) {
    await cube(a);
    await a.commands(set(front, 'minecraft:air'), a.equip('hotbar.0', 'minecraft:stone'));
    await until(() => a.block(center)?.id === 'minecraft:diamond_ore' && a.count('minecraft:stone') === 1, 'open ore pocket');
    await a.watchBlocks(async (events) => {
      const result = await a.call('act__block', 'place', { target: at(front), block: 'minecraft:stone', autoApproach: false });
      resultIs(result, 'pass');
      await until(() => a.block(front)?.id === 'minecraft:stone' && a.block(center) === undefined, 'sealed ore pocket');
      assert(events.some((e) => isCell(e.pos, front) && e.actor === a.username && e.after.id === 'minecraft:stone'));
      const snapshot = await a.snapshot(center);
      assert(snapshot.value, JSON.stringify(snapshot));
      assert.equal(snapshot.value.blocks?.length ?? 0, 0);
    });
  } },
  { id: 'OBS-04', title: 'Waterlogged stairs, slab and chest retain fluid and properties', async run(a) {
    const blocks = ['oak_stairs', 'oak_slab', 'chest'];
    await a.commands(...blocks.map((id, i) => set(pos(i - 1, 0, 2), `minecraft:${id}[waterlogged=true]`)));
    const snapshot = await a.snapshot(pos(-1, 0, 2), pos(1, 0, 2));
    for (const id of blocks) {
      const spec = snapshot.value?.blocks?.find((b) => b.spec.id === `minecraft:${id}`)?.spec;
      assert.equal(spec?.props?.waterlogged, 'true', JSON.stringify(snapshot));
      assert.equal(spec.fluid?.kind, 'water');
      assert.equal(spec.fluid?.source, true);
    }
  } },
  { id: 'OBS-05', title: 'Source, flowing and falling fluids retain distinct server facts', async run(a) {
    const water = pos(-4, 3, 3);
    const waterfall = pos(-4, 2, 3);
    const lava = pos(4, 0, 3);
    const lavaFlow = pos(4, 0, 4);
    const basins = [-4, 4].flatMap((x) => [
      `fill ${x - 2} 180 1 ${x + 2} 180 1 minecraft:stone`,
      `fill ${x - 2} 180 5 ${x + 2} 180 5 minecraft:stone`,
      `fill ${x - 2} 180 2 ${x - 2} 180 4 minecraft:stone`,
      `fill ${x + 2} 180 2 ${x + 2} 180 4 minecraft:stone`,
    ]);
    await a.commands(...basins, set(water, 'minecraft:water'), set(lava, 'minecraft:lava'));
    await until(() => a.block(waterfall)?.id === 'minecraft:water' &&
      a.block(lavaFlow)?.fluid?.kind === 'lava', 'flowing water and lava');
    const snapshot = await a.snapshot(pos(-4, 0, 3), pos(4, 3, 4));
    const fluid = (p) => snapshot.value?.blocks?.find((b) => isCell(b.pos, p))?.spec.fluid;
    assert.deepEqual(fluid(water), { kind: 'water', amount: 8, falling: false, source: true });
    assert.deepEqual(fluid(lava), { kind: 'lava', amount: 8, falling: false, source: true });
    assert.equal(fluid(waterfall)?.falling, true);
    assert.equal(fluid(waterfall)?.source, false);
    assert.equal(fluid(lavaFlow)?.falling, false);
    assert.equal(fluid(lavaFlow)?.source, false);
    assert(fluid(lavaFlow).amount > 0 && fluid(lavaFlow).amount < 8);
  } },
  { id: 'OBS-06', title: 'SSE records furnace lit changes without an ID change', async run(a) {
    const p = pos(0, 0, 2);
    await a.commands(set(p, 'minecraft:furnace[lit=true]'));
    await until(() => a.block(p)?.props?.lit === 'true', 'lit furnace');
    await a.watchBlocks(async (events) => {
      await a.commands(set(p, 'minecraft:furnace[lit=false]'));
      await until(() => a.block(p)?.props?.lit === 'false', 'unlit furnace');
      assert(events.some((e) => isCell(e.pos, p) && e.before.id === e.after.id &&
        e.before.props?.lit === 'true' && e.after.props?.lit === 'false'), 'missing lit-only frame');
    });
  } },
  { id: 'OBS-08', title: 'A falling block changes the surface shell with world attribution', async run(a) {
    const suspended = pos(0, 4, 3);
    const landed = pos(0, 0, 3);
    for (const id of ['minecraft:sand', 'minecraft:gravel']) {
      await a.watchBlocks(async (events) => {
        await a.commands(set(suspended, id));
        await until(() => a.block(landed)?.id === id, `${id} lands`);
        assert.equal(a.block(suspended)?.id, 'minecraft:air');
        assert(events.some((e) => isCell(e.pos, landed) && e.after.id === id && e.actor === 'world'));
      });
      await a.commands(set(landed, 'minecraft:air'));
    }
  } },
  { id: 'OBS-10', title: 'A nearby SSE block edit is observed but an edit 55 blocks away is not', async run(a) {
    const near = pos(0, 0, 2);
    const far = pos(0, 0, 55);
    await a.commands(set(far, 'minecraft:air'), set(near, 'minecraft:air'));
    await a.watchBlocks(async (events) => {
      await a.commands(set(far, 'minecraft:gold_block'), set(near, 'minecraft:gold_block'));
      await until(() => events.some((e) => isCell(e.pos, near) && e.after.id === 'minecraft:gold_block'), 'near control event');
      const tick = a.store.serverTick;
      await until(() => a.store.serverTick >= tick + 6, 'six live ticks after command');
      assert(!events.some((e) => isCell(e.pos, far)), 'far edit leaked into player SSE');
    });
    try {
      await a.verifyBlock(far, 'minecraft:gold_block');
    } finally {
      await a.commands(set(far, 'minecraft:air'));
    }
  } },
  { id: 'OBS-11', title: 'Walking four chunk boundaries and rising 20 blocks recenters the shell', async run(a) {
    const start = pos(1, 0, 1);
    const high = pos(1, 20, 65);
    const block = 'minecraft:gold_block';
    try {
      await a.commands('fill -1 179 9 1 179 67 minecraft:stone', set(start, block),
        'fill -1 199 64 1 199 66 minecraft:stone', set(high, block));
      await until(() => a.block(start)?.id === block, 'starting shell marker');
      for (const z of [8, 16, 24, 32, 40, 48, 56, 64]) {
        resultIs(await a.call('body__motion', 'walk', { target: at(pos(0, 0, z)), range: 0 }), 'pass');
        if (z % 16 === 0) {
          await until(() => Math.floor(a.store.activeShell?.center?.[2] / 16) === z / 16, `shell in chunk ${z / 16}`);
        }
      }
      assert.equal(a.block(start), undefined);
      await a.commands(`tp ${a.username} 0.5 200 65.5 0 0`);
      await until(() => a.block(high)?.id === block, 'upper shell marker');
      const snapshot = a.world.snapshot;
      let httpSnapshots = 0;
      a.world.snapshot = (...args) => { httpSnapshots++; return snapshot.apply(a.world, args); };
      try {
        for (const detail of ['brief', 'standard']) resultIs(await a.call('obs__look', null, { detail }), 'pass');
        assert.equal(httpSnapshots, 0);
      } finally { a.world.snapshot = snapshot; }
    } finally {
      await a.commands(`tp ${a.username} 0.5 180 0.5 0 0`, set(start, 'minecraft:air'), set(high, 'minecraft:air'),
        'fill -1 199 64 1 199 66 minecraft:air', 'fill -1 179 9 1 179 67 minecraft:air');
    }
  } },
  { id: 'OBS-12', title: 'Unloaded regions remain unknown', async run(a) {
    const p = pos(20000, 0, 20000);
    const fact = await a.snapshot(p);
    assert.equal(fact.value, undefined);
    assert.match(fact.reason, /not loaded/);
    assert.equal(a.block(p), undefined);
  } },
  { id: 'OBS-13', title: 'Inspect reads exterior state, not unopened container slots', async run(a) {
    const containers = ['chest', 'furnace', 'barrel'];
    for (const [i, id] of containers.entries()) {
      const p = pos(i - 1, 0, 2);
      await a.commands(set(p, `minecraft:${id}{Items:[{Slot:0b,id:"minecraft:diamond",Count:1b}]}`));
      await until(() => a.block(p)?.id === `minecraft:${id}`, id);
      const result = await a.call('obs__query', 'inspect', { target: at(p) });
      resultIs(result, 'pass');
      assert.deepEqual(result.data, { kind: 'block', pos: p, block: a.block(p) });
      assert(!JSON.stringify(result).includes('minecraft:diamond'), 'unopened container contents leaked');
    }
  } },
  { id: 'OBS-14', title: 'Inspect exposes native menu slots, cursor, and workstation-specific facts', async run(a) {
    const p = pos(0, 0, 2);
    const inspect = async () => {
      const reply = await a.call('obs__query', 'inspect', { target: { kind: 'open_window' } });
      resultIs(reply, 'pass');
      const win = reply.data.window;
      assert(win.windowId > 0);
      assert.deepEqual(win.slots.map((s) => s.menuSlot), win.slots.map((_, i) => i));
      assert.deepEqual(win.slots.filter((s) => s.invIndex !== undefined).map((s) => s.invIndex).sort((x, y) => x - y),
        Array.from({ length: 36 }, (_, i) => i));
      assert.equal(win.carried, null);
      return win;
    };
    const click = async (menuSlot) => {
      const reply = await a.call('body__window', 'click', { menuSlot, mode: 'left' });
      assert.equal(reply.controlStatus, 'completed', JSON.stringify(reply));
    };
    const close = () => a.call('body__window', 'close');
    for (const [id, sections] of [
      ['chest', ['container']],
      ['furnace', ['input', 'fuel', 'output']],
      ['blast_furnace', ['input', 'fuel', 'output']],
      ['smoker', ['input', 'fuel', 'output']],
      ['enchanting_table', ['enchant_item', 'enchant_lapis']],
      ['anvil', ['anvil_in1', 'anvil_in2', 'anvil_out']],
    ]) {
      const input = id === 'smoker' ? 'beef' : 'raw_iron';
      const state = id === 'chest' ? '{Items:[{Slot:0b,id:"minecraft:diamond",Count:2b}]}'
        : sections.includes('fuel')
          ? `[lit=true]{BurnTime:160s,CookTimeTotal:200s,Items:[{Slot:0b,id:"minecraft:${input}",Count:1b}]}`
          : '';
      await a.commands(set(p, `minecraft:${id}${state}`), a.equip('hotbar.0', 'minecraft:iron_pickaxe'));
      try {
        resultIs(await a.call('body__hand', 'use_block', { pos: p }), 'pass');
        await until(() => a.store.window?.value.windowId > 0, `${id} menu opened`);
        const win = await inspect();
        for (const section of sections) assert(win.slots.some((s) => s.section === section), `${id}: ${section}`);
        if (id === 'chest') {
          await click(0);
          await until(() => a.store.window?.value.carried?.count === 2, 'authoritative chest cursor');
          const cursor = await a.call('obs__query', 'inspect', { target: { kind: 'open_window' } });
          assert.equal(cursor.data.window.carried?.count, 2);
          await click(0);
          await until(() => a.store.window?.value.carried === null, 'cursor returned to chest');
        }
        if (sections.includes('fuel')) {
          assert(win.furnace.cookTotal > 0);
          assert(win.furnace.litTime > 0);
        }
        if (id === 'enchanting_table') {
          await click(win.slots.find((s) => s.invIndex === 0).menuSlot);
          await until(() => a.store.window?.value.carried?.item === 'minecraft:iron_pickaxe', 'pickaxe on cursor');
          await click(0);
          await until(() => a.store.window?.value.enchant?.options.some((o) => o.cost > 0), 'enchant options');
          assert.equal((await inspect()).enchant.options.length, 3);
        }
      } finally { if (a.store.window?.value.windowId > 0) resultIs(await close(), 'pass'); }
    }
    await a.commands(set(p, 'minecraft:air'));
    await withTaggedEntities(a, 'mcagent_obs14', [[
      'villager', 0.5, 180, 2.5, 'NoAI:1b,VillagerData:{profession:"minecraft:librarian",level:1},Offers:{Recipes:[{buy:{id:"minecraft:emerald",Count:2b},sell:{id:"minecraft:book",Count:1b},maxUses:7}]}',
    ]], async () => {
      try {
        const entity = await until(() => a.store.entityList().find((e) => e.type === 'minecraft:villager'), 'inspection merchant');
        const opened = await a.call('body__hand', 'use_entity', { entityId: entity.id });
        assert.equal(opened.controlStatus, 'completed', JSON.stringify(opened));
        await until(() => a.store.window?.value.merchant?.offers.length > 0, 'merchant offers');
        const win = await inspect();
        assert(win.slots.some((s) => s.section === 'trade_out'));
        assert.equal(win.merchant.offers[0].costA.count, 2);
        assert.equal(win.merchant.offers[0].result.item, 'minecraft:book');
      } finally { if (a.store.window?.value.windowId > 0) resultIs(await close(), 'pass'); }
    });
  } },
  { id: 'OBS-15', title: 'Live item metadata preserves full durability, damage, enchantment, name and potion', async run(a) {
    const pick = 'minecraft:iron_pickaxe';
    for (const [item, left, meta] of [
      [pick, 250, { maxDamage: 250 }],
      [`${pick}{Damage:37,Enchantments:[{id:"minecraft:efficiency",lvl:3s}],display:{Name:'{"text":"Fixture Pick"}'}}`,
        213, { maxDamage: 250, damage: 37, enchants: { 'minecraft:efficiency': 3 }, customName: 'Fixture Pick' }],
      ['minecraft:potion{Potion:"minecraft:long_swiftness"}', undefined, { potion: 'minecraft:long_swiftness' }],
    ]) {
      await a.commands(a.equip('hotbar.0', item));
      resultIs(await a.call('body__hand', 'select', { slot: 0 }), 'pass');
      const stack = await until(() => {
        const held = a.store.self.value.mainHand;
        return held && Object.entries(meta).every(([k, v]) => JSON.stringify(held.meta?.[k]) === JSON.stringify(v)) && held;
      }, `held ${item}`);
      assert.equal(stack.item, item.split('{')[0]);
      if (left === undefined) continue;
      assert.equal(stack.meta.damage ?? 0, 250 - left);
      const outcome = await a.call('flow__run', null, { program: { steps: [{
        op: 'assert', predicate: { op: '==', args: [{ query: { kind: 'self', field: 'held_durability_left' } }, left] },
      }] } });
      resultIs(outcome, 'no_op');
    }
  } },
  { id: 'OBS-16', title: 'A native item merge updates the surviving entity count and removes the other ID', async run(a) {
    const tag = 'mcagent_merge';
    const item = 'minecraft:gold_ingot';
    await withTaggedEntities(a, tag, [
      ['item', 0.5, 181, 3.5, `NoGravity:1b,Item:{id:"${item}",Count:2b}`],
      ['item', 2.5, 181, 3.5, `NoGravity:1b,Item:{id:"${item}",Count:3b}`],
    ], async () => {
      const both = await until(() => {
        const found = a.store.entityList().filter((e) => e.itemDrop?.item === item);
        return found.length === 2 && found;
      }, 'two unmerged item entities');
      await a.watchEvents('entity_delta', async (frames) => {
        await a.commands(`tp @e[tag=${tag},nbt={Item:{Count:3b}}] 0.5 181 3.5`);
        const stack = await until(() => a.store.entityList().find((e) => e.itemDrop?.item === item && e.itemDrop.count === 5),
          'merged item count');
        assert(both.some((e) => e.id === stack.id));
        const gone = both.find((e) => e.id !== stack.id);
        assert(frames.some((e) => e.updated.some((v) => v.id === stack.id && v.itemDrop?.count === 5)));
        assert(frames.some((e) => e.removed.includes(gone.id)));
      });
    });
  } },
  { id: 'OBS-17', title: 'Entity facts expose hostile, projectile and adult metadata and update after shearing', async run(a) {
    const tag = 'mcagent_entity_meta';
    await a.commands('fill -4 184 -1 4 184 7 minecraft:stone', a.equip('hotbar.0', 'minecraft:shears'));
    try {
      await withTaggedEntities(a, tag, [
        ['sheep', 0.5, 180, 2.5, 'NoAI:1b,Age:0'],
        ['cow', -2.5, 180, 4.5, 'NoAI:1b,Age:-24000'],
        ['zombie', 2.5, 180, 4.5, 'NoAI:1b,Health:18f'],
        ['arrow', 0.5, 183, 5.5, 'NoGravity:1b,Motion:[0.08d,0d,0d]'],
        ['villager', -2.5, 180, 6.5, 'NoAI:1b,VillagerData:{profession:"minecraft:farmer",level:2,type:"minecraft:plains"}'],
        ['villager', 2.5, 180, 6.5, 'NoAI:1b,VillagerData:{profession:"minecraft:librarian",level:2,type:"minecraft:plains"}'],
      ], async () => {
        const facts = await until(() => a.store.entityList().length >= 6 && a.store.entityList(), 'six real entities');
        const get = (type) => facts.find((e) => e.type === `minecraft:${type}`);
        assert.equal(get('zombie')?.hostile, true);
        assert.equal(get('zombie')?.hp, 18);
        assert.equal(get('arrow')?.projectile, true);
        assert(get('arrow')?.vel[0] > 0);
        assert.equal(get('cow')?.extra.baby, true);
        const sheep = get('sheep');
        assert.equal(sheep?.extra.baby, false);
        assert.equal(sheep?.extra.sheared, false);
        assert.deepEqual(facts.filter((e) => e.type === 'minecraft:villager').map((e) => e.extra.profession).sort(),
          ['minecraft:farmer', 'minecraft:librarian']);
        resultIs(await a.call('body__hand', 'select', { slot: 0 }), 'pass');
        resultIs(await a.call('body__hand', 'use_entity', { entityId: sheep.id }), 'pass');
        await until(() => a.store.entities.get(sheep.id)?.extra.sheared, 'same sheep marked sheared');
        await a.verify(`entity @e[type=minecraft:sheep,tag=${tag},nbt={Sheared:1b}]`);
      });
    } finally {
      await a.commands('kill @e[type=minecraft:item,x=0,y=180,z=2,distance=..4]');
    }
  } },
  { id: 'OBS-18', title: 'Raycasts use block outlines and include only entities in front of the first block', async run(a) {
    const back = pos(0, 1, 4);
    const front = pos(0, 1, 1);
    const sample = async () => {
      const reply = await a.call('obs__query', 'raycast', { maxDistance: 5 });
      resultIs(reply, 'pass');
      return reply.data;
    };
    await a.commands(set(back, 'minecraft:stone'), 'summon minecraft:armor_stand 0.5 180 2.5 {Tags:["fixture_ray"]}');
    try {
      const stand = await until(() => a.store.entityList().find((e) => e.type === 'minecraft:armor_stand'), 'raycast entity');
      const visible = await sample();
      assert.equal(visible.entity?.id, stand.id);
      assert.deepEqual(visible.block?.pos, back);
      assert.equal(visible.block.face, 'north');
      assert(Math.abs(visible.block.dist - 3.5) < 0.01);
      assert(visible.entity.dist > 1 && visible.entity.dist < visible.block.dist);
      await a.commands(set(front, 'minecraft:stone'));
      const blocked = await sample();
      assert.deepEqual(blocked.block?.pos, front);
      assert.equal(blocked.entity, undefined);
    } finally {
      await a.commands('kill @e[tag=fixture_ray]', set(front, 'minecraft:air'), set(back, 'minecraft:air'));
    }

    const low = pos(0, 0, 3);
    for (const [id, state] of [['stone_slab', '[type=bottom]'], ['grass', '']]) {
      await a.commands(set(low, `minecraft:${id}${state}`));
      const ray = (maxDistance) => a.world.raycast({ targetPos: low, maxDistance });
      const hit = (await ray(5)).value;
      assert.deepEqual(hit?.block?.pos, low);
      assert.equal(hit.block.block.id, `minecraft:${id}`);
      assert.equal(hit.clearToTarget, true);
      assert.equal((await ray(hit.block.dist - 0.05)).value?.clearToTarget, false);
      const barelyReachable = (await ray(hit.block.dist + 0.002)).value;
      assert.equal(barelyReachable?.clearToTarget, true);
    }
  } },
  { id: 'OBS-19', title: 'Recipe order is stable and furnace variants expose their own cook times', async run(a) {
    for (const item of ['minecraft:stick', 'minecraft:oak_planks', 'minecraft:cooked_beef', 'minecraft:iron_ingot']) {
      const result = await a.call('obs__query', 'recipes', { item, includeSmelting: true });
      resultIs(result, 'pass');
      const recipes = result.data.recipes;
      assert(recipes.length >= (item === 'minecraft:oak_planks' ? 1 : 2), `too few recipes for ${item}`);
      const ids = recipes.map((r) => r.id);
      assert(ids.every(Boolean));
      assert.deepEqual(ids, [...ids].sort());
      assert(!recipes.some((r) => r.id.includes('campfire') || r.cookingTicks === 600));
      const accelerated = { 'minecraft:cooked_beef': 'smoking', 'minecraft:iron_ingot': 'blasting' }[item];
      if (accelerated) {
        assert(recipes.some((r) => r.kind === 'smelting' && r.cookingTicks === 200));
        assert(recipes.some((r) => r.kind === accelerated && r.cookingTicks === 100));
      }
    }
  } },
  { id: 'OBS-20', title: 'Tool evaluation rejects out-of-scope, hidden, stale and oversized requests', async run(a) {
    await cube(a);
    const dimension = a.store.self.value.dimension;
    const entry = (p, id = 'stone') => ({ pos: p, expected: { id: `minecraft:${id}` } });
    const evalTargets = (targets) => a.world.toolEval({ dimension, targets });
    assert.equal((await evalTargets([entry(front)])).value?.targets[0]?.spec.id, 'minecraft:stone');
    const cases = [
      ['remote', [entry(pos(0, 0, 55))], /outside observer range/],
      ['unloaded remote', [entry(pos(20000, 0, 20000))], /outside observer range/],
      ['buried', [entry(center, 'diamond_ore')], /not exposed/],
      ['stale spec', [entry(front, 'dirt')], /state mismatch/],
      ['oversized', Array.from({ length: 65 }, () => entry(front)), /too many targets/],
    ];
    for (const [label, targets, reason] of cases) {
      const fact = await evalTargets(targets);
      assert.equal(fact.value, undefined, label);
      assert.match(fact.reason, reason, label);
    }
    assert.equal((await a.store.toolCapability([center])).value, undefined);
    assert.equal((await a.store.toolCapability([entry(front, 'dirt')])).value, undefined);
  } },
  { id: 'OBS-21', title: 'Tool capabilities invalidate on real block and inventory changes, including between batches', async run(a) {
    const p = pos(0, 0, 2);
    const item = 'minecraft:iron_pickaxe';
    await a.commands(set(p, 'minecraft:stone'), a.equip('hotbar.0', item));
    assert((await a.store.toolCapability([p])).value);
    assert(a.store.peekToolCapability(p));
    await a.commands(set(p, 'minecraft:dirt'));
    assert.equal(a.store.peekToolCapability(p), undefined);
    assert.equal((await a.store.toolCapability([p])).value?.targets[0]?.spec.id, 'minecraft:dirt');
    await a.commands(a.equip('hotbar.1', 'minecraft:diamond_pickaxe'));
    assert.equal(a.store.peekToolCapability(p), undefined);
    assert((await a.store.toolCapability([p])).value?.targets[0]?.tools.some((t) => t.invSlot === 1));

    const targets = Array.from({ length: 65 }, (_, i) => pos(i % 9 - 4, -1, Math.floor(i / 9) - 4));
    const toolEval = a.world.toolEval;
    let changes = 0;
    const sizes = [];
    // Keep both HTTP requests real; force an OP inventory write between them.
    a.world.toolEval = async (input) => {
      sizes.push(input.targets.length);
      if (input.targets.length === 1) {
        await a.commands(a.equip('hotbar.4', 'minecraft:stick', ++changes));
        await until(() => a.count('minecraft:stick') === changes, 'inventory change between evaluations');
      }
      return toolEval.call(a.world, input);
    };
    try {
      const fact = await a.store.toolCapability(targets);
      assert.equal(fact.value, undefined);
      assert.match(fact.reason, /inventory changed during tool_eval/);
      assert(changes >= 1 && sizes.includes(64));
    } finally {
      a.world.toolEval = toolEval;
    }
  } },
  { id: 'OBS-22', title: 'SSE reconnect sends the last cursor and restores missed live block changes', async run(a) {
    const p = pos(0, 0, 2);
    const next = 'minecraft:diamond_block';
    await a.commands(set(p, 'minecraft:stone'));
    const epoch = a.store.streamEpoch;
    const seq = a.store.eventSeq;
    const attempts = a.stream.attempts.length;
    await a.watchEvents('stream_reset', async (resets) => {
      a.stream.pause();
      try {
        assert((await a.operator.session.command(set(p, next))).accepted);
        await until(async () => (await a.snapshot(p)).value?.blocks?.[0]?.spec.id === next, 'server edit during SSE outage');
        const since = (await a.world.health()).serverTick;
        await until(async () => (await a.world.health()).serverTick >= since + 20, 'one second with SSE socket disconnected');
        assert.equal(a.store.isFresh(), false);
      } finally {
        a.stream.resume();
        await until(() => a.store.isFresh(), 'fresh SSE before releasing the fixture', 8000);
      }
      await until(() => a.store.isFresh() && a.block(p)?.id === next, 'SSE recovers the changed shell');
      assert.equal(Number(a.stream.attempts[attempts].epoch), epoch);
      assert(Number(a.stream.attempts[attempts].seq) >= seq);
      assert(resets.some((r) => r.epoch === epoch));
      await a.verifyBlock(p, next);
    });
  } },
  { id: 'OBS-24', title: 'The same coordinates retain independent shells across all three dimensions', async run(a) {
    const cell = pos(0, 0, 2);
    const dimensions = [
      ['minecraft:overworld', 'minecraft:gold_block'],
      ['minecraft:the_nether', 'minecraft:obsidian'],
      ['minecraft:the_end', 'minecraft:diamond_block'],
    ];
    try {
      for (const [dimension, block] of dimensions) {
        if (dimension !== 'minecraft:overworld') {
          await a.commands(`effect give ${a.username} minecraft:slow_falling 30 0 true`,
            `execute in ${dimension} run tp ${a.username} 0.5 180 0.5 0 0`);
          await until(() => a.store.self.value.dimension === dimension, `self in ${dimension}`, 10000);
          await a.commands(`execute in ${dimension} run forceload add -1 -1 1 3`,
            `execute in ${dimension} run fill -1 179 -1 1 179 3 minecraft:stone`,
            `execute in ${dimension} run tp ${a.username} 0.5 180 0.5 0 0`);
        }
        await a.commands(`execute in ${dimension} run ${set(cell, block)}`);
        await until(() => a.block(cell)?.id === block, `shell contains ${block}`);
        resultIs(await a.call('obs__look', null, { detail: 'brief' }), 'pass');
      }
      assert.equal(new Set(dimensions.map(([d]) => a.store.shells.get(d))).size, 3);
      for (const [dimension, block] of [...dimensions].reverse()) {
        await a.commands(`execute in ${dimension} run tp ${a.username} 0.5 180 0.5 0 0`);
        await until(() => a.store.self.value.dimension === dimension && a.block(cell)?.id === block, `restored ${dimension} shell`);
        assert.equal((await a.snapshot(cell)).value?.blocks?.[0]?.spec.id, block);
      }
    } finally {
      await a.commands('execute in minecraft:overworld run tp ' + a.username + ' 0.5 180 0.5 0 0',
        `effect clear ${a.username} minecraft:slow_falling`,
        ...dimensions.flatMap(([d]) => [
          `execute in ${d} run ${set(cell, 'minecraft:air')}`,
          ...(d === 'minecraft:overworld' ? [] : [`execute in ${d} run fill -1 179 -1 1 179 3 minecraft:air`,
            `execute in ${d} run forceload remove -1 -1 1 3`]),
        ]));
    }
  } },
];
