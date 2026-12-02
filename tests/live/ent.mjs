import assert from 'node:assert/strict';
import { isCell, pos, resultIs, set, until } from './arena.mjs';

export async function withTaggedEntities(a, tag, summons, run) {
  try {
    await a.commands(...summons.map(([type, x, y, z, nbt]) =>
      `summon minecraft:${type} ${x} ${y} ${z} {Tags:["${tag}"],${nbt}}`));
    return await run();
  } finally {
    await a.commands(`kill @e[tag=${tag}]`);
  }
}

const stationary = 'NoAI:1b,NoGravity:1b,PersistenceRequired:1b';
const meleeTarget = (maxHealth) => {
  const attrs = [['knockback_resistance', 1], ['armor', 0]];
  if (maxHealth !== undefined) attrs.push(['max_health', maxHealth]);
  return `NoAI:1b,Attributes:[${attrs.map(([name, base]) =>
    `{Name:"minecraft:generic.${name}",Base:${base}d}`).join(',')}]`;
};
const sword = 'minecraft:diamond_sword';
const bats = (filter) => ({ query: { kind: 'entities', filter: { type: 'minecraft:bat', ...filter }, sortBy: 'angle' } });
const batTrack = (a, entityId, ticks) => a.call('body__motion', 'track', { entityId, ticks });

function completed(result) {
  const detail = JSON.stringify(result).slice(0, 1800);
  assert.equal(result.controlStatus, 'completed', detail);
  assert.equal(result.data?.accepted, true, detail);
}

const readyToSwing = (a) => until(() => {
  const self = a.store.self.value;
  return self.onGround && self.attackCooldown === 1 && self.mainHand?.item === sword;
}, 'grounded player with a fully charged diamond sword attack');
const attack = (a, entityId) => a.call('body__hand', 'attack', { entityId });
const damaged = (frames, id, hp) => frames.some(({ updated }) =>
  updated.some((e) => e.id === id && e.hp === hp));

export const ent = [
  { id: 'ENT-10', title: 'Bone meal grows a real sapling and streams the new trunk into the shell', async run(a) {
    const sapling = pos(0, 0, 3);
    const meal = 'minecraft:bone_meal';
    const trunk = 'minecraft:oak_log';
    try {
      await a.commands(set(pos(0, -1, 3), 'minecraft:dirt'), set(sapling, 'minecraft:oak_sapling'),
        a.equip('hotbar.0', meal, 32));
      resultIs(await a.call('body__hand', 'select', { slot: 0 }), 'pass');
      await a.watchBlocks(async (events) => {
        for (let i = 0; i < 32 && a.block(sapling)?.id !== trunk; i++) {
          resultIs(await a.call('body__hand', 'use_block', { pos: sapling, face: 'up' }), 'pass');
        }
        await a.verifyBlock(sapling, trunk);
        assert.equal(a.block(sapling)?.id, trunk);
        assert(events.some((e) => isCell(e.pos, sapling) && e.after.id === trunk));
        assert(a.count(meal) < 32);
      });
    } finally {
      await a.commands('fill -7 180 -4 7 199 10 minecraft:air');
    }
  } },
  { id: 'ENT-12', title: 'Native block interactions change open, powered, delay and bed spawn state', async run(a) {
    const p = pos(0, 0, 2);
    const upper = pos(0, 1, 2);
    const head = pos(0, 0, 3);
    const use = () => a.call('body__hand', 'use_block', { pos: p, face: 'north' });
    try {
      for (const [block, initial, key, value, extra] of [
        ['oak_door', 'half=lower,facing=north,open=false', 'open', 'true',
          set(upper, 'minecraft:oak_door[half=upper,facing=north]')],
        ['oak_trapdoor', 'facing=north,open=false', 'open', 'true'],
        ['oak_fence_gate', 'facing=north,open=false', 'open', 'true'],
        ['lever', 'face=floor,powered=false', 'powered', 'true'],
        ['oak_button', 'face=floor,powered=false', 'powered', 'true'],
        ['repeater', 'facing=north,delay=1', 'delay', '2'],
      ]) {
        await a.commands(set(upper, 'minecraft:air'), ...(extra ? [extra] : []), set(p, `minecraft:${block}[${initial}]`));
        await a.watchBlocks(async (events) => {
          resultIs(await use(), 'pass');
          assert(events.some((e) => isCell(e.pos, p) && e.after.id === `minecraft:${block}` &&
            e.after.props?.[key] === value), `no ${block} ${key}=${value} event`);
        });
      }
      await a.commands('time set 18000', set(head, 'minecraft:red_bed[part=head,facing=south]'),
        set(p, 'minecraft:red_bed[part=foot,facing=south]'));
      resultIs(await use(), 'pass');
      await a.verify(`entity @a[name=${a.username},nbt={SpawnX:0,SpawnY:180,SpawnZ:3}]`);
    } finally {
      await a.commands('time set day', `tp ${a.username} 0.5 180 0.5 0 0`,
        `spawnpoint ${a.username} 0 180 0`, set(head, 'minecraft:air'), set(p, 'minecraft:air'), set(upper, 'minecraft:air'));
    }
  } },
  { id: 'ENT-17', title: 'A 22-tick aimed bow draw strikes its target and consumes one arrow', async run(a) {
    await a.commands(a.equip('hotbar.0', 'minecraft:bow'), a.equip('hotbar.1', 'minecraft:arrow', 2),
      'fill -2 180 7 2 183 7 minecraft:stone');
    try {
      await withTaggedEntities(a, 'mcagent_ent17', [
        ['pig', 0.5, 181, 6.5, `${stationary},Attributes:[{Name:"minecraft:generic.max_health",Base:30.0d}],Health:30.0f`],
      ], async () => {
        const pig = await until(() => a.store.entityList().find(({ type }) => type === 'minecraft:pig'), 'bow target');
        resultIs(await a.call('body__hand', 'select', { slot: 0 }), 'pass');
        resultIs(await a.call('body__motion', 'aim', { target: [0.5, 181.4, 6.5] }), 'pass');
        await a.watchEvents('entity_delta', async (frames) => {
          const fired = await a.call('body__hand', 'hold', { hand: 'main', ticks: 22 });
          assert.equal(fired.controlStatus, 'completed', JSON.stringify(fired).slice(0, 1400));
          await until(() => frames.some(({ updated }) => updated.some(({ id, hp }) =>
            id === pig.id && hp > 0 && hp < pig.hp)), 'arrow damages the target');
          assert(frames.some(({ spawned, updated }) => [...spawned, ...updated].some((e) =>
            e.type === 'minecraft:arrow' && Math.hypot(...e.vel) > 2)), 'observer saw the charged projectile');
        });
        assert.equal(a.count('minecraft:arrow'), 1);
      });
    } finally {
      await a.commands('kill @e[type=minecraft:arrow,x=-4,y=179,z=0,dx=8,dy=8,dz=10]');
    }
  } },
  { id: 'ENT-13', title: 'Feeding breeds cattle, shearing changes the sheep, and milking fills the bucket', async run(a) {
    const tag = 'mcagent_ent13';
    const cows = () => a.store.entityList().filter(({ type }) => type === 'minecraft:cow');
    const use = (entityId) => a.call('body__hand', 'use_entity', { entityId });
    try {
      await a.commands(a.equip('hotbar.0', 'minecraft:wheat', 2),
        a.equip('hotbar.1', 'minecraft:shears'), a.equip('hotbar.2', 'minecraft:bucket'));
      await withTaggedEntities(a, tag, [
        ['cow', -0.5, 180, 2.5, 'Age:0'], ['cow', -1.5, 180, 2.5, 'Age:0'],
        ['sheep', 1.5, 180, 2.5, 'NoAI:1b,Age:0'],
      ], async () => {
        const adults = await until(() => cows().length === 2 && cows(), 'both adult cows');
        const sheep = await until(() => a.store.entityList().find(({ type }) => type === 'minecraft:sheep'), 'unsheared sheep');
        resultIs(await a.call('body__hand', 'select', { slot: 0 }), 'pass');
        for (const cow of adults) resultIs(await use(cow.id), 'pass');
        await until(() => cows().some((cow) => cow.extra?.baby), 'an observed calf', 12000);
        assert.equal(a.count('minecraft:wheat'), 0);

        resultIs(await a.call('body__hand', 'select', { slot: 1 }), 'pass');
        resultIs(await use(sheep.id), 'pass');
        await until(() => a.store.entities.get(sheep.id)?.extra.sheared, 'server-reported shearing');
        await a.verify(`entity @e[tag=${tag},type=minecraft:sheep,nbt={Sheared:1b}]`);
        assert.equal(a.store.self.value.mainHand?.meta?.damage, 1);

        await a.commands(`tp @e[tag=${tag},type=minecraft:cow,sort=nearest,limit=1] 0.5 180 2.5`);
        resultIs(await a.call('body__hand', 'select', { slot: 2 }), 'pass');
        const adult = await until(() => cows().find((cow) => !cow.extra?.baby &&
          Math.abs(cow.pos[0] - 0.5) < 0.5), 'adult cow within milking reach');
        resultIs(await use(adult.id), 'pass');
        await until(() => a.count('minecraft:milk_bucket') === 1 && a.count('minecraft:bucket') === 0, 'bucket replaced with milk');
      });
    } finally {
      await a.commands('kill @e[type=minecraft:cow,x=-8,y=179,z=-8,dx=16,dy=8,dz=16]',
        'kill @e[type=minecraft:item,x=-2,y=179,z=1,dx=5,dy=4,dz=3]');
    }
  } },
  { id: 'ENT-14', title: 'Fully charged near melee kills a pig and a zombie with damage and removal on SSE', async run(a) {
    const tag = 'mcagent_ent14';
    const roof = 'fill -1 184 1 1 184 3';
    const targets = [
      ['pig', 'live_ent14_pig', [10, 3, 0], 'Age:0'],
      ['zombie', 'live_ent14_zom', [20, 13, 6, 0],
        'IsBaby:0b,ArmorItems:[{},{},{},{}]'],
    ];
    try {
      await a.commands(`${roof} minecraft:stone`, a.equip('hotbar.0', sword),
        ...targets.flatMap(([type, objective]) => [
          `scoreboard objectives add ${objective} minecraft.killed:minecraft.${type}`,
          `scoreboard players set ${a.username} ${objective} 0`,
        ]));
      resultIs(await a.call('body__hand', 'select', { slot: 0 }), 'pass');
      for (const [type, objective, [initial, ...remaining], nbt] of targets) {
        await withTaggedEntities(a, tag, [[type, 0.5, 180, 2.5, `${meleeTarget()},${nbt}`]], async () => {
          const mob = await until(() => a.store.entityList().find((e) => e.type === `minecraft:${type}`), `${type} target`);
          assert.equal(mob.hp, initial);
          await a.watchEvents('entity_delta', async (frames) => {
            for (const hp of remaining) {
              await readyToSwing(a);
              const strikeFrames = frames.length;
              completed(await attack(a, mob.id));
              if (hp > 0) {
                await until(() => damaged(frames.slice(strikeFrames), mob.id, hp), `${type} took damage to ${hp} HP`);
              } else {
                await until(() => frames.slice(strikeFrames).some(({ removed }) => removed.includes(mob.id)),
                  `${type} removed from SSE`);
                assert(!a.store.entities.has(mob.id));
              }
            }
          });
          await a.verify(`score ${a.username} ${objective} matches 1`);
        });
      }
    } finally {
      await a.commands(`${roof} minecraft:air`, a.equip('hotbar.0', 'minecraft:air'),
        ...targets.map(([, objective]) => `scoreboard objectives remove ${objective}`),
        ...['item', 'experience_orb'].map((type) =>
          `kill @e[type=minecraft:${type},x=0,y=180,z=2,distance=..3]`));
    }
  } },
  { id: 'ENT-15', title: 'Jumping then attacking on the descent deals critical melee damage', async run(a) {
    const tag = 'mcagent_ent15';
    try {
      await a.commands(a.equip('hotbar.0', sword));
      resultIs(await a.call('body__hand', 'select', { slot: 0 }), 'pass');
      await withTaggedEntities(a, tag, [['pig', 0.5, 180, 2.5, `${meleeTarget(20)},Age:0,Health:20.0f`]], async () => {
        const pig = await until(() => a.store.entityList().find((e) => e.type === 'minecraft:pig'), 'critical-hit target');
        assert.equal(pig.hp, 20);
        await a.watchEvents('entity_delta', async (hits) => {
          await readyToSwing(a);
          completed(await attack(a, pig.id));
          await until(() => damaged(hits, pig.id, 13), 'grounded swing dealt seven damage');
          await readyToSwing(a);

          await a.watchEvents('self_tick', async (frames) => {
            resultIs(await a.call('body__motion', 'steer', { controls: { jump: true }, ticks: 4 }), 'pass');
            // Server movement packets advance position without setting the player's motion vector.
            await until(() => {
              const current = frames.at(-1);
              const prev = frames.at(-2);
              if (!current || !prev) return false;
              const { self, tick } = current;
              if (self.onGround || prev.self.onGround || tick !== prev.tick + 1 || self.pos[1] < 180.3) return false;
              return self.pos[1] - prev.self.pos[1] < -0.02 &&
                frames.some((f) => f.self.pos[1] > 180.5 && !f.self.onGround);
            }, 'negative vertical velocity during the jump');
            assert.equal(a.store.self.value.attackCooldown, 1);
            const firstCriticalFrame = hits.length;
            completed(await attack(a, pig.id));
            await until(() => damaged(hits.slice(firstCriticalFrame), pig.id, 2.5), 'falling swing dealt 10.5 critical damage');
          });
        });
      });
    } finally {
      await a.commands(a.equip('hotbar.0', 'minecraft:air'));
    }
  } },
  { id: 'ENT-18', title: 'Eating steak until full releases the hand and consumes exactly one steak', async run(a) {
    const steak = 'minecraft:cooked_beef';
    try {
      await a.commands(`effect give ${a.username} minecraft:hunger 8 255 true`, a.equip('hotbar.0', steak, 2));
      await until(() => a.store.self.value.food <= 15, 'hunger before eating steak', 7500);
      await a.commands(`effect clear ${a.username} minecraft:hunger`);
      assert(a.store.self.value.food >= 12);
      resultIs(await a.call('body__hand', 'select', { slot: 0 }), 'pass');
      const result = await a.call('body__hand', 'hold', { hand: 'main', ticks: 80,
        until: { op: '>=', args: [{ query: { kind: 'self', field: 'food' } }, 20] } });
      resultIs(result, 'pass');
      assert.equal(a.store.self.value.food, 20);
      assert.equal(a.count(steak), 1);
      assert.equal(a.activeStep(), undefined);
    } finally {
      await a.commands(`effect clear ${a.username} minecraft:hunger`,
        `effect give ${a.username} minecraft:saturation 1 1 true`);
    }
  } },
  { id: 'ENT-19', title: 'Bounded tracking reacquires a moving bat and releases control after removal', async run(a) {
    const tag = 'mcagent_ent19';
    await withTaggedEntities(a, tag, [['bat', 0.5, 181, 3.5, stationary]], async () => {
      const bat = await until(() => a.store.entityList().find((e) => e.type === 'minecraft:bat'), 'tracked bat');
      const aligned = async () => (await a.world.raycast({ maxDistance: 8 })).value?.entity?.id === bat.id;
      const tracked = batTrack(a, bat.id, 20);
      try {
        await until(aligned, 'initial crosshair lock', 400);
        await a.commands(`tp @e[tag=${tag}] 2.5 182 3.5`);
        await until(aligned, 'crosshair lock after target movement', 650);
        const result = await tracked;
        assert.equal(result.controlStatus, 'completed', JSON.stringify(result).slice(0, 1600));
        assert(await aligned());
      } finally { await tracked; }

      const removed = batTrack(a, bat.id, 80);
      try {
        await until(() => a.activeStep() === 'track', 'active tracking before removal');
        await a.commands(`kill @e[tag=${tag}]`);
        await until(() => !a.activeStep(), 'released tracking after removal', 1200);
        assert.notEqual((await removed).controlStatus, 'completed');
        await until(() => !a.store.entityList().some((e) => e.id === bat.id), 'bat removed');
      } finally { await removed; }
      assert.equal(a.activeStep(), undefined);
    });
  } },
  { id: 'ENT-20', title: 'Entity query filters type, radius and front-facing cone before sorting by angle', async run(a) {
    const placements = [
      ['bat', 0.5, 181, 5.5, stationary],
      ['bat', 2.5, 181, 3.5, stationary],
      ['bat', 0.5, 181, -1.5, stationary],
      ['bat', 0.5, 181, 18.5, stationary],
      ['pig', 0.5, 181, 2.5, stationary],
    ];
    await withTaggedEntities(a, 'mcagent_ent20', placements, async () => {
      const [aligned, angled] = await until(() => {
        const nearby = a.store.entityList();
        const found = placements.slice(0, 4).map(([, x, , z]) => nearby.find((e) =>
          e.type === 'minecraft:bat' && Math.abs(e.pos[0] - x) < 0.1 && Math.abs(e.pos[2] - z) < 0.1));
        const pig = nearby.some((e) => e.type === 'minecraft:pig');
        return found.every(Boolean) && pig && found;
      }, 'four stationary bats and a pig');
      const result = await a.call('flow__run', null, { program: { steps: [
        { op: 'let', name: 'bats', value: bats({ radius: 16, inFovDeg: 90 }) },
        { op: 'assert', predicate: { op: '==', args: [
          { op: 'map', source: { var: 'bats' }, as: 'bat', expr: { var: 'bat.id' } }, [aligned.id, angled.id],
        ] } },
      ] } });
      resultIs(result, 'no_op');
    });
  } },
  { id: 'ENT-21', title: 'A bounded Flow selects and tracks three distinct visible bats', async run(a) {
    const placements = [[0.5, 181, 5.5], [3.5, 181, 4.5], [-2.5, 181, 4.5]];
    await withTaggedEntities(a, 'mcagent_ent21', placements.map((xyz) => ['bat', ...xyz, stationary]), async () => {
      const observed = await until(() => {
        const found = a.store.entityList().filter((entity) => entity.type === 'minecraft:bat');
        return found.length === 3 && found;
      }, 'three visible bats');
      const key = (id) => ({ op: 'concat', args: ['|', id, '|'] });
      const different = { op: 'not', args: [{ op: 'contains', args: [{ var: 'seen' }, key({ var: 'bat.id' })] }] };
      const program = { steps: [
        { op: 'let', name: 'initial', value: bats({ radius: 16, inFovDeg: 90 }) },
        { op: 'let', name: 'seen', value: '' },
        { op: 'let', name: 'count', value: 0 },
        { op: 'loop', maxIters: 8, until: { op: '==', args: [{ var: 'count' }, 3] }, body: [
          { op: 'let', name: 'remaining', value: { op: 'filter', source: { var: 'initial' }, as: 'bat', expr: different } },
          { op: 'let', name: 'next', value: { op: 'at', args: [{ var: 'remaining' }, 0] } },
          { op: 'call', action: 'body.motion.track', args: { entityId: { var: 'next.id' }, ticks: 20 } },
          { op: 'let', name: 'seen', value: { op: 'concat', args: [{ var: 'seen' }, key({ var: 'next.id' })] } },
          { op: 'let', name: 'count', value: { op: '+', args: [{ var: 'count' }, 1] } },
        ] },
        ...observed.map(({ id }) => ({ op: 'assert', predicate: { op: 'contains', args: [{ var: 'seen' }, key(id)] } })),
      ] };
      const result = await a.call('flow__run', null, { program });
      assert.equal(result.controlStatus, 'completed', JSON.stringify(result).slice(0, 2200));
      assert.equal(result.reason, undefined);
      const tracks = result.trace.filter((step) => step.action === 'body.motion.track');
      assert.equal(tracks.length, 3);
      assert(tracks.every((step) => step.control === 'completed'));
      await a.verify('entity @e[tag=mcagent_ent21]');
    });
  } },
  { id: 'ENT-22', title: 'Placing a torch increases authoritative block light in a dark shelter', async run(a) {
    const torch = pos(0, 0, 2);
    await a.commands('fill -2 182 -2 2 182 4 minecraft:stone',
      'fill -2 180 -2 -2 181 4 minecraft:stone', 'fill 2 180 -2 2 181 4 minecraft:stone',
      'fill -1 180 -2 1 181 -2 minecraft:stone', 'fill -1 180 4 1 181 4 minecraft:stone',
      a.equip('hotbar.0', 'minecraft:torch'));
    await until(() => a.store.self.value.blockLight === 0 && a.store.self.value.skyLight === 0, 'dark shelter');
    resultIs(await a.call('body__hand', 'use_block', { pos: pos(0, -1, 2), face: 'up' }), 'pass');
    await a.verifyBlock(torch, 'minecraft:torch');
    await until(() => a.store.self.value.blockLight >= 10, 'torch light at feet');
    assert.equal(a.store.self.value.skyLight, 0);
  } },
];
