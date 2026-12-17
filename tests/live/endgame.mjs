import assert from 'node:assert/strict';
import { at, pos, resultIs, set, until } from './arena.mjs';

const act = (a, tool, op, args) => a.call(tool, op, args);

export const endgame = [
  {
    id: 'END-01',
    title: 'Build obsidian Nether portal, light with flint_and_steel, and cross into minecraft:the_nether cleanly',
    async run(a) {
      // Build 4x5 obsidian portal frame centered at x=0..3, y=180..184, z=3 (interior air x=1..2, y=181..183)
      const cmds = [];
      for (let x = 0; x <= 3; x++) {
        cmds.push(set(pos(x, 0, 3), 'minecraft:obsidian'));
        cmds.push(set(pos(x, 4, 3), 'minecraft:obsidian'));
      }
      for (let y = 1; y <= 3; y++) {
        cmds.push(set(pos(0, y, 3), 'minecraft:obsidian'));
        cmds.push(set(pos(3, y, 3), 'minecraft:obsidian'));
        cmds.push(set(pos(1, y, 3), 'minecraft:air'));
        cmds.push(set(pos(2, y, 3), 'minecraft:air'));
      }
      // Step-up stone in front of portal so walking into portal interior is effortless
      cmds.push(set(pos(1, 0, 2), 'minecraft:stone'));
      cmds.push(set(pos(2, 0, 2), 'minecraft:stone'));
      cmds.push(a.equip('hotbar.0', 'minecraft:flint_and_steel', 1));
      await a.commands(...cmds);

      // Light portal via act.block.use on inner floor obsidian top face
      const lit = await act(a, 'act__block', 'use', {
        target: at(pos(1, 0, 3)),
        face: 'up',
        item: 'minecraft:flint_and_steel',
      });
      resultIs(lit, 'pass');
      await a.verifyBlock(pos(1, 1, 3), 'minecraft:nether_portal');

      // Walk into portal interior and wait for cross-dimension transfer to minecraft:the_nether
      // Note: survival Nether portal takes 80 ticks (4s) standing inside; walk inside then await dimension change.
      const entered = await a.call('act__nav', null, { target: at(pos(1, 1, 3)), range: 0.4 });
      assert(entered.effectStatus === 'pass' || entered.controlStatus === 'completed', JSON.stringify(entered));
      await until(() => a.store.self?.value.dimension === 'minecraft:the_nether', 'dimension switch to minecraft:the_nether', 12000);
      assert.equal(a.store.self.value.dimension, 'minecraft:the_nether');
      // Verify active SurfaceShell serves blocks in the Nether without stale overworld state
      await until(() => a.store.activeShell?.dimension === 'minecraft:the_nether' && a.store.activeShell?.ready, 'Nether SurfaceShell ready', 8000);
    },
  },
  {
    id: 'END-02',
    title: 'Nether Bastion survival: gold helmet pacifies Piglin, drop gold barters, loot chest, eliminate Piglin Brute',
    async run(a) {
      // Build safe arena enclosure + chest + gold helmet + gold ingots + sword/armor
      const chest = pos(-2, 0, 2);
      await a.commands(
        // Keep Piglin from wandering off the floating arena while still fully reachable & visible
        'fill -2 180 1 2 181 5 minecraft:glass',
        'fill -1 180 2 1 181 4 minecraft:air',
        'fill 0 180 1 0 181 1 minecraft:air',
        set(chest, 'minecraft:chest'),
        `item replace block ${chest.join(' ')} container.0 with minecraft:ender_pearl 4`,
        `item replace block ${chest.join(' ')} container.1 with minecraft:obsidian 6`,
        a.equip('inventory.0', 'minecraft:golden_helmet', 1),
        a.equip('hotbar.0', 'minecraft:gold_ingot', 4),
        a.equip('hotbar.1', 'minecraft:diamond_sword', 1),
        a.equip('armor.chest', 'minecraft:diamond_chestplate', 1),
        a.equip('armor.legs', 'minecraft:diamond_leggings', 1),
        a.equip('armor.feet', 'minecraft:diamond_boots', 1),
        // Summon adult piglin with IsImmuneToZombification so it works cleanly in test arena
        'summon minecraft:piglin 0.5 180 3.5 {IsImmuneToZombification:1b,NoAI:0b,Tags:["end_piglin"]}',
      );
      await until(() => a.store.entityList().some((e) => e.type === 'minecraft:piglin'), 'piglin observed');
      const pigBefore = a.store.entityList().find((e) => e.type === 'minecraft:piglin');
      assert.equal(pigBefore.hostile, true, 'unarmored player must see adult piglin as hostile');

      // Equip golden helmet via generic dest:"auto" (server Equipable) -> piglin becomes neutral!
      const eq = await act(a, 'act__inv', 'equip', { item: 'minecraft:golden_helmet', dest: 'auto' });
      resultIs(eq, 'pass');
      await until(() => {
        const p = a.store.entityList().find((e) => e.type === 'minecraft:piglin');
        return p && p.hostile === false;
      }, 'piglin becomes non-hostile when wearing golden helmet', 5000);

      // Loot Bastion chest via act.inv.transfer
      const looted = await act(a, 'act__inv', 'transfer', {
        target: at(chest),
        direction: 'withdraw',
        items: [{ item: 'minecraft:ender_pearl', count: 4 }],
      });
      resultIs(looted, 'pass');
      assert.equal(a.count('minecraft:ender_pearl'), 4);

      // Drop gold ingot near Piglin for bartering
      const barterBefore = new Map(a.store.inventory.value.map((s) => [s.item, a.count(s.item)]));
      await a.call('act__nav', null, { target: at(pos(0, 0, 2)), range: 0.6 });
      await a.call('body__motion', 'aim', { target: { kind: 'entity', type: 'minecraft:piglin', radius: 10 } });
      const dropped = await act(a, 'act__inv', 'drop', { item: 'minecraft:gold_ingot', count: 1 });
      resultIs(dropped, 'pass');
      assert.equal(a.count('minecraft:gold_ingot'), 3);

      // Wait for piglin to admire and toss back a barter item (~6s = 120 ticks); piglins throw directly toward the player
      // so the item may either spawn as a nearby drop or land straight in inventory.
      const gotBarterInInv = () => a.store.inventory.value.some((s) =>
        s.item !== 'minecraft:gold_ingot' && a.count(s.item) > (barterBefore.get(s.item) ?? 0));
      await until(() =>
        gotBarterInInv() || a.store.entityList().some((e) => e.itemDrop && e.itemDrop.item !== 'minecraft:gold_ingot'),
      'piglin barter item spawned or received', 15000);
      if (!gotBarterInInv()) {
        // Give tossed barter item ~400ms to finish its arc onto the floor before collecting.
        const settleTick = a.store.serverTick + 8;
        await until(() => a.store.serverTick >= settleTick || gotBarterInInv(), 'barter drop settle', 1500);
        if (!gotBarterInInv()) await act(a, 'act__inv', 'collect', { radius: 10 });
      }
      assert(gotBarterInInv(), `expected piglin barter item in inventory, got ${JSON.stringify(a.store.inventory.value.map((s) => s.item))}`);

      // Clean up piglin, summon a Piglin Brute and defeat it with combat action
      await a.commands(
        'kill @e[tag=end_piglin]',
        'summon minecraft:piglin_brute 0.5 180 3.5 {IsImmuneToZombification:1b,Health:14f,Tags:["end_brute"]}',
      );
      await until(() => a.store.entityList().some((e) => e.type === 'minecraft:piglin_brute'), 'piglin brute observed');
      const bruteFight = await act(a, 'act__entity', 'combat', {
        target: { kind: 'entity', type: 'minecraft:piglin_brute', radius: 12 },
        mode: 'melee',
        maxAttacks: 12,
      });
      resultIs(bruteFight, 'pass');
      assert.equal(bruteFight.data.outcome, 'target_eliminated');
    },
  },
  {
    id: 'END-03',
    title: 'Nether Fortress combat gauntlet: Blaze, Ghast (ranged bow), Wither Skeleton (shield melee), and Enderman',
    async run(a) {
      await a.commands(
        a.equip('hotbar.0', 'minecraft:diamond_sword', 1),
        a.equip('hotbar.1', 'minecraft:bow', 1),
        a.equip('hotbar.2', 'minecraft:arrow', 64),
        a.equip('weapon.offhand', 'minecraft:shield', 1),
        a.equip('armor.head', 'minecraft:diamond_helmet', 1),
        a.equip('armor.chest', 'minecraft:diamond_chestplate', 1),
        a.equip('armor.legs', 'minecraft:diamond_leggings', 1),
        a.equip('armor.feet', 'minecraft:diamond_boots', 1),
      );

      // 1) Wither Skeleton (shield melee)
      await a.commands('summon minecraft:wither_skeleton 0.5 180 3.5 {Health:14f,Tags:["end_mob"]}');
      await until(() => a.store.entityList().some((e) => e.type === 'minecraft:wither_skeleton'), 'wither skeleton observed');
      const ws = await act(a, 'act__entity', 'combat', {
        target: { kind: 'entity', type: 'minecraft:wither_skeleton', radius: 12 },
        mode: 'melee', useShield: true, maxAttacks: 10,
      });
      resultIs(ws, 'pass');
      assert.equal(ws.data.outcome, 'target_eliminated');

      // 2) Blaze (ranged bow)
      await a.commands('effect clear LiveBot', 'summon minecraft:blaze 0.5 182 9.5 {Health:10f,NoAI:1b,Tags:["end_mob"]}');
      await until(() => a.store.entityList().some((e) => e.type === 'minecraft:blaze'), 'blaze observed');
      const blaze = await act(a, 'act__entity', 'combat', {
        target: { kind: 'entity', type: 'minecraft:blaze', radius: 20 },
        mode: 'ranged', minRange: 4, maxRange: 20, maxAttacks: 6,
      });
      resultIs(blaze, 'pass');
      assert.equal(blaze.data.outcome, 'target_eliminated');

      // 3) Ghast (large 4x4 hovering mob, ranged bow)
      await a.commands('summon minecraft:ghast 0.5 186 14.5 {Health:10f,NoAI:1b,Tags:["end_mob"]}');
      await until(() => a.store.entityList().some((e) => e.type === 'minecraft:ghast'), 'ghast observed');
      const ghast = await act(a, 'act__entity', 'combat', {
        target: { kind: 'entity', type: 'minecraft:ghast', radius: 30 },
        mode: 'ranged', minRange: 5, maxRange: 30, strafe: 'none', maxAttacks: 8,
      });
      resultIs(ghast, 'pass');
      assert.equal(ghast.data.outcome, 'target_eliminated');

      // 4) Enderman (melee)
      await a.commands('summon minecraft:enderman 0.5 180 3.5 {Health:14f,NoAI:1b,Tags:["end_mob"]}');
      await until(() => a.store.entityList().some((e) => e.type === 'minecraft:enderman'), 'enderman observed');
      const eman = await act(a, 'act__entity', 'combat', {
        target: { kind: 'entity', type: 'minecraft:enderman', radius: 12 },
        mode: 'melee', maxAttacks: 8,
      });
      resultIs(eman, 'pass');
      assert.equal(eman.data.outcome, 'target_eliminated');
    },
  },
  {
    id: 'END-04',
    title: 'Insert final Eye of Ender into End Portal Frame and enter minecraft:the_end cleanly',
    async run(a) {
      // Build a complete 12-frame End Portal centered at x=0..4, z=2..6 with 11 eyes filled and 1 empty at (2, 0, 2)
      const cmds = [
        // North side (z=2, facing=south): x=1,2,3 (leave x=2 eye=false)
        set(pos(1, 0, 2), 'minecraft:end_portal_frame[facing=south,eye=true]'),
        set(pos(2, 0, 2), 'minecraft:end_portal_frame[facing=south,eye=false]'),
        set(pos(3, 0, 2), 'minecraft:end_portal_frame[facing=south,eye=true]'),
        // South side (z=6, facing=north): x=1,2,3
        set(pos(1, 0, 6), 'minecraft:end_portal_frame[facing=north,eye=true]'),
        set(pos(2, 0, 6), 'minecraft:end_portal_frame[facing=north,eye=true]'),
        set(pos(3, 0, 6), 'minecraft:end_portal_frame[facing=north,eye=true]'),
        // West side (x=0, facing=east): z=3,4,5
        set(pos(0, 0, 3), 'minecraft:end_portal_frame[facing=east,eye=true]'),
        set(pos(0, 0, 4), 'minecraft:end_portal_frame[facing=east,eye=true]'),
        set(pos(0, 0, 5), 'minecraft:end_portal_frame[facing=east,eye=true]'),
        // East side (x=4, facing=west): z=3,4,5
        set(pos(4, 0, 3), 'minecraft:end_portal_frame[facing=west,eye=true]'),
        set(pos(4, 0, 4), 'minecraft:end_portal_frame[facing=west,eye=true]'),
        set(pos(4, 0, 5), 'minecraft:end_portal_frame[facing=west,eye=true]'),
        a.equip('hotbar.0', 'minecraft:ender_eye', 2),
      ];
      await a.commands(...cmds);
      await until(() => a.block(pos(2, 0, 2))?.id === 'minecraft:end_portal_frame', 'end portal frame synced in shell', 5000);

      const placedEye = await act(a, 'act__block', 'use', {
        target: at(pos(2, 0, 2)),
        face: 'up',
        item: 'minecraft:ender_eye',
      });
      resultIs(placedEye, 'pass');
      await a.verifyBlock(pos(2, 0, 2), 'minecraft:end_portal_frame[eye=true]');
      await a.verifyBlock(pos(2, 0, 4), 'minecraft:end_portal');

      // Step into active End Portal -> instant transfer to minecraft:the_end
      await a.call('act__nav', null, { target: at(pos(2, 0, 4)), range: 0.8 });
      await until(() => a.store.self?.value.dimension === 'minecraft:the_end', 'dimension switch to minecraft:the_end', 10000);
      assert.equal(a.store.self.value.dimension, 'minecraft:the_end');
      await until(() => a.store.activeShell?.dimension === 'minecraft:the_end' && a.store.activeShell?.ready, 'End SurfaceShell ready', 8000);
    },
  },
  {
    id: 'END-05',
    title: 'MLG water-bucket guard (fall_distance >= 3) triggers lib.std.mlg_water on 22-block drop with 0 fall damage',
    async run(a) {
      await a.commands(
        a.equip('hotbar.0', 'minecraft:water_bucket', 1),
        'effect give LiveBot minecraft:instant_health 1 10',
      );
      const watchId = 'endgame-mlg-water';
      try {
        const added = await act(a, 'watch', 'add', {
          id: watchId,
          spec: {
            kind: 'session',
            description: 'MLG water bucket fall arrest',
            when: {
              op: 'and',
              args: [
                { op: '>=', args: [{ query: { kind: 'self', field: 'fall_distance' } }, 2.5] },
                { op: '==', args: [{ query: { kind: 'self', field: 'on_ground' } }, false] },
                { op: '==', args: [{ query: { kind: 'self', field: 'in_water' } }, false] },
              ],
            },
            repeat: 'once',
            onTrigger: 'runFlow',
            flow: 'lib.std.mlg_water',
            params: { pickupAfter: true },
            ifBusy: 'interruptNow',
          },
        });
        resultIs(added, 'pass');
        const hpBefore = a.store.self.value.hp;

        // Drop player from Y=202 (22 blocks above stone floor Y=179 — fatal ~19 damage without MLG water!)
        await a.commands('tp LiveBot 0.5 202 0.5 0 90');
        await until(() => a.store.self.value.pos[1] <= 181.5 && (a.store.self.value.onGround || a.store.self.value.inWater), 'player landed after 22-block drop', 6000);
        // Wait 10 ticks for any post-landing damage or pickup to settle
        const settleTick = a.store.serverTick + 10;
        await until(() => a.store.serverTick >= settleTick, 'post-landing settle', 3000);

        const hpAfter = a.store.self.value.hp;
        assert.equal(hpAfter, hpBefore, `expected 0 fall damage with MLG water, hp dropped ${hpBefore} -> ${hpAfter}`);
      } finally {
        await act(a, 'watch', 'remove', { id: watchId });
        await until(() => !a.activeStep(), 'mlg reflex finished cleanly', 5000).catch(() => {});
        await a.call('obs__look', null, { detail: 'brief' });
      }
    },
  },
  {
    id: 'END-06',
    title: 'End Battle: shoot exposed End Crystal, pillar+break iron-caged Crystal, shoot & melee Ender Dragon (multi-part)',
    async run(a) {
      await a.commands(
        a.equip('hotbar.0', 'minecraft:diamond_sword', 1),
        a.equip('hotbar.1', 'minecraft:bow', 1),
        a.equip('hotbar.2', 'minecraft:arrow', 64),
        a.equip('hotbar.3', 'minecraft:iron_pickaxe', 1),
        a.equip('hotbar.4', 'minecraft:cobblestone', 32),
        a.equip('weapon.offhand', 'minecraft:shield', 1),
        a.equip('armor.head', 'minecraft:diamond_helmet', 1),
        a.equip('armor.chest', 'minecraft:diamond_chestplate', 1),
        a.equip('armor.legs', 'minecraft:diamond_leggings', 1),
        a.equip('armor.feet', 'minecraft:diamond_boots', 1),
      );

      // 1) Shoot an exposed End Crystal perched on a 6-block obsidian pillar 12 blocks away
      await a.commands(
        'fill 0 180 12 0 185 12 minecraft:obsidian',
        'summon minecraft:end_crystal 0.5 186 12.5 {ShowBottom:1b,Tags:["end_crystal_1"]}',
      );
      await until(() => a.store.entityList().some((e) => e.type === 'minecraft:end_crystal'), 'exposed end crystal observed');
      const shotCrystal = await act(a, 'act__entity', 'combat', {
        target: { kind: 'entity', type: 'minecraft:end_crystal', radius: 32 },
        mode: 'ranged', minRange: 4, maxRange: 25, maxAttacks: 4,
      });
      resultIs(shotCrystal, 'pass');
      assert.equal(shotCrystal.data.outcome, 'target_eliminated');

      // 2) Iron-bars caged crystal on a 3-block pillar: pillar up with stackUp, break iron_bars, then step back & shoot crystal safely
      await a.commands(
        'fill 4 180 0 4 182 0 minecraft:obsidian',
        'fill 3 183 -1 5 185 1 minecraft:iron_bars',
        'fill 4 183 0 4 184 0 minecraft:air',
        'summon minecraft:end_crystal 4.5 183 0.5 {ShowBottom:1b,Tags:["end_crystal_2"]}',
      );
      // Pillar up 3 blocks at (0, 180, 0) -> Y=183, then mine the facing iron bar (3, 183, 0) and shoot crystal
      const pillared = await a.call('flow__run', null, { name: 'lib.std.stackUp', params: { steps: 3, block: 'minecraft:cobblestone' } });
      resultIs(pillared, 'pass');
      const brokeBar = await act(a, 'act__block', 'mine', { target: at(pos(3, 3, 0)), autoApproach: false, breakThrough: true });
      resultIs(brokeBar, 'pass');
      await until(() => a.store.entityList().some((e) => e.type === 'minecraft:end_crystal'), 'caged crystal visible through gap', 5000);
      const brokeCaged = await act(a, 'act__entity', 'combat', {
        target: { kind: 'entity', type: 'minecraft:end_crystal', radius: 12 },
        mode: 'ranged', minRange: 2, maxRange: 12, maxAttacks: 4,
      });
      resultIs(brokeCaged, 'pass');

      // 3) Ender Dragon multi-part entity on dragon-immune end_stone arena (just like The End island!)
      try {
        await a.commands(
          'fill -8 179 -8 8 179 14 minecraft:end_stone',
          'tp LiveBot 0.5 180 0.5 0 0',
          'effect give LiveBot minecraft:instant_health 1 10',
          'fill -1 180 -1 5 186 2 minecraft:air',
          a.equip('hotbar.0', 'minecraft:diamond_sword', 1),
          a.equip('hotbar.1', 'minecraft:bow', 1),
          a.equip('hotbar.2', 'minecraft:arrow', 64),
          // DragonPhase:7 = SITTING_SCANNING (perched in place; real aiStep() positions all 8 EnderDragonParts!)
          'summon minecraft:ender_dragon 0.5 180.0 3.5 {DragonPhase:7,Tags:["end_dragon"]}',
        );
        await until(() => {
          const d = a.store.entityList().find((e) => e.type === 'minecraft:ender_dragon');
          return d && Array.isArray(d.aimPos) && typeof d.partEntityId === 'number';
        }, 'living ender dragon with live sub-part aimPos observed', 5000);
        const dragonBefore = a.store.entityList().find((e) => e.type === 'minecraft:ender_dragon');
        assert(dragonBefore.bbWidth >= 8, `expected EnderDragon bbWidth >= 8, got ${dragonBefore.bbWidth}`);
        assert(Array.isArray(dragonBefore.aimPos), `expected EnderDragon aimPos sub-part coords, got ${JSON.stringify(dragonBefore)}`);
        const hp0 = dragonBefore.hp;

        // Melee strike on perched EnderDragon (must route to EnderDragonPart and deal real HP damage!)
        const meleeDragon = await act(a, 'act__entity', 'combat', {
          entityId: dragonBefore.id,
          mode: 'melee',
          maxRange: 5.0,
          maxAttacks: 3,
        });
        assert(meleeDragon.data?.attacks >= 1, JSON.stringify(meleeDragon));
        await until(() => {
          const d = a.store.entityList().find((e) => e.id === dragonBefore.id);
          return d && d.hp < hp0;
        }, `ender dragon HP dropped below ${hp0} after melee`, 4000);
        const hpAfterMelee = a.store.entityList().find((e) => e.id === dragonBefore.id)?.hp;
        assert(hpAfterMelee < hp0, `expected dragon melee damage: ${hp0} -> ${hpAfterMelee}`);

        // Switch Dragon to DragonPhase:0 (flying/non-perched — arrows now damage it in vanilla!) and shoot with bow
        await a.commands(
          'data merge entity @e[tag=end_dragon,limit=1] {DragonPhase:0}',
          'tp @e[tag=end_dragon,limit=1] 0.5 183 12.5',
          'tp LiveBot 0.5 180 0.5 0 0',
        );
        const shotDragon = await act(a, 'act__entity', 'combat', {
          entityId: dragonBefore.id,
          mode: 'ranged',
          minRange: 4,
          maxRange: 64,
          strafe: 'none',
          maxAttacks: 5,
        });
        assert(shotDragon.data?.attacks >= 1, JSON.stringify(shotDragon));
        await until(() => {
          const d = a.store.entityList().find((e) => e.id === dragonBefore.id);
          return d && d.hp < hpAfterMelee;
        }, `ender dragon HP dropped below ${hpAfterMelee} after bow shot`, 5000);
      } finally {
        await a.commands('kill @e[tag=end_dragon]');
      }
    },
  },
];
