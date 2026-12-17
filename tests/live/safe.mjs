import assert from 'node:assert/strict';
import { at, pos, resultIs, set, until } from './arena.mjs';
import { withTaggedEntities } from './ent.mjs';

const signal = pos(2, 0, 1);
const marker = pos(0, 0, 2);
const pocket = pos(0, 0, 5);
const air = 'minecraft:air';
const stone = 'minecraft:stone';
const self = (field) => ({ query: { kind: 'self', field } });
const matches = (p, id) => ({ query: { kind: 'match_block', pos: p, expect: { id } } });
const predicate = (expr) => ({ kind: 'predicate', predicate: expr });
const timer = (afterTicks) => ({ kind: 'timer', afterTicks });
const watch = (a, op, args) => a.call('watch', op, args);
const add = async (a, id, spec, options) => resultIs(await watch(a, 'add', { id, spec, ...options }), 'pass');
const list = async (a) => (await watch(a, 'list')).data;
const look = (a) => a.call('obs__look', null, { detail: 'brief' });
const alerts = (result, id) => result.hud.alerts.filter((entry) => entry.watchId === id);
const steer = (a, controls, ticks, until) => a.call('body__motion', 'steer', { controls, ticks, ...(until ? { until } : {}) });
const sneak = (a) => steer(a, { sneak: true }, 80);
const steerStep = { op: 'call', action: 'body.motion.steer', args: { controls: { sneak: true }, ticks: 80 } };
const flow = (a, steps) => a.call('flow__run', null, { program: { steps } });
const tp = (a, x, z) => `tp ${a.username} ${x} 180 ${z} 0 0`;
const ticks = async (a, count) => {
  const end = a.store.serverTick + count;
  await until(() => a.store.serverTick >= end, `${count} live ticks`);
};

async function whileSteering(a, pending, change) {
  let finished;
  const completion = pending.then((result) => { finished = result; return result; });
  try {
    await until(() => a.store.self.value.sneaking || finished, 'server-observed active steer');
    assert(!finished, `steer ended before transition: ${JSON.stringify(finished)}`);
    await change();
  } finally {
    await completion;
  }
  return completion;
}

async function lavaPocket(a) {
  await a.commands(
    ...[pos(-1, 0, 5), pos(1, 0, 5), pos(0, 0, 4), pos(0, 0, 6)].map((p) => set(p, stone)),
    set(pocket, 'minecraft:lava'), `effect give ${a.username} minecraft:fire_resistance 30 0 true`,
  );
}

async function heal(a) {
  await a.commands(`effect give ${a.username} minecraft:regeneration 3 5 true`);
  await until(() => a.store.self.value.hp === a.store.self.value.maxHp, 'full health');
  await a.commands(`effect clear ${a.username} minecraft:regeneration`);
  await ticks(a, 12);
}

async function withLowHealth(a, run) {
  try {
    await a.commands('gamerule naturalRegeneration false');
    await heal(a);
    const intervene = async () => {
      await a.commands(`damage ${a.username} 17 minecraft:generic`);
      await until(() => a.store.self.value.hp === 3, 'authoritative low health');
      await ticks(a, 8);
    };
    await run(intervene);
  } finally {
    await a.commands('gamerule naturalRegeneration true');
    await heal(a);
    await look(a);
  }
}

export const safe = [
  { id: 'SAFE-10', title: 'An external body action cannot dispatch during an active P0 shield reflex', async run(a) {
    await a.commands(a.equip('weapon.offhand', 'minecraft:shield'), a.equip('hotbar.1', 'minecraft:stick'));
    resultIs(await a.call('body__hand', 'select', { slot: 0 }), 'pass');
    await look(a);
    await withTaggedEntities(a, 'mcagent_safe10', [
      ['creeper', 0.5, 180, 3.5, 'NoAI:1b'],
    ], async () => {
      await until(() => a.lease.info?.priority === 0, 'live P0 reflex lease', 1000);
      const refused = await a.call('body__hand', 'select', { slot: 1 });
      resultIs(refused, 'unobservable', 'precondition_failed');
      assert.equal(refused.controlStatus, 'blocked');
      assert.match(refused.reasonDetail, /body busy: reflex/);
      await until(() => a.lease.idle, 'shield reflex finished');
      assert.equal(a.store.self.value.mainHand, null);
      await look(a);
      resultIs(await a.call('body__hand', 'select', { slot: 1 }), 'pass');
      await until(() => a.store.self.value.mainHand?.item === 'minecraft:stick', 'selection after reflex');
    });
  } },
  { id: 'SAFE-11', title: 'The real motion lease respects the P0-P3 takeover matrix and same-priority exclusion', async run(a) {
    for (let held = 0; held <= 3; held++) {
      for (let next = 0; next <= 3; next++) {
        const ready = Promise.withResolvers();
        let released = false;
        const owner = a.lease.acquire(held, 'fixture:holder', async (signal) => {
          ready.resolve(signal);
          try {
            return await a.body.motion.steer({ sneak: true }, 80, { signal });
          } finally {
            released = true;
          }
        });
        try {
          const signal = await Promise.race([ready.promise, owner.then(() => assert.fail('holder never dispatched'))]);
          await until(() => a.store.self.value.sneaking, 'server-observed lease holder');
          const take = () => a.lease.acquire(next, 'fixture:contender', async () => {
            assert(signal.aborted);
            assert(released, 'the displaced driver must finish before the contender dispatches');
            assert.equal(a.lease.info?.priority, next);
            return true;
          });
          if (next < held) {
            assert.equal(await take(), true, `P${next} preempts P${held}`);
            assert.equal(a.lease.lastPreempt.priority, next);
            assert.equal(a.lease.lastPreempt.held.priority, held);
          } else {
            await assert.rejects(take, { name: 'LeaseBusyError' }, `P${next} cannot claim P${held}`);
            assert.equal(signal.aborted, false);
            assert.equal(a.lease.info?.priority, held);
          }
        } finally {
          if (!a.lease.idle) await a.lease.stop();
          await owner;
          await until(() => !a.store.self.value.sneaking, 'controls released after arbitration');
        }
      }
    }
  } },
  { id: 'SAFE-23', title: 'A failed physical stop blocks dispatch until a real retry is acknowledged', async run(a) {
    const realStop = a.body.motion.stop;
    const confirmation = Promise.withResolvers();
    let requests = 0;
    let next;
    await a.commands(a.equip('hotbar.1', 'minecraft:stick'));
    resultIs(await a.call('body__hand', 'select', { slot: 0 }), 'pass');
    a.body.motion.stop = async (...args) => {
      if (++requests <= 2) throw new Error('fixture physical stop failure');
      await confirmation.promise;
      return realStop.apply(a.body.motion, args);
    };
    try {
      const select = () => a.call('body__hand', 'select', { slot: 1 });
      const stop = await a.call('body__motion', 'stop');
      assert.equal(stop.reason, 'backend_error');
      const refused = await select();
      assert.equal(refused.reason, 'backend_error');
      assert.equal(requests, 2);
      next = select();
      await until(() => requests >= 3, 'physical stop retry reached the adapter');
      await ticks(a, 3);
      assert.equal(a.store.self.value.mainHand, null);
      assert(a.lease.idle);
      confirmation.resolve();
      resultIs(await next, 'pass');
      await until(() => a.store.self.value.mainHand?.item === 'minecraft:stick', 'dispatch after confirmed stop');
    } finally {
      confirmation.resolve();
      await next;
      a.body.motion.stop = realStop;
      await a.call('body__motion', 'stop');
    }
  } },
  { id: 'SAFE-02', title: 'Entering lava preempts old controls and allows a subsequent escape', async run(a) {
    await lavaPocket(a);
    try {
      const interrupted = await whileSteering(a, sneak(a), () => a.commands(tp(a, 0.5, 5.5)));
      assert.equal(interrupted.reason, 'guard_tripped', JSON.stringify(interrupted));
      assert.equal(alerts(interrupted, 'sys.lava').length, 1);
      assert(a.store.self.value.inLava);
      const escape = await steer(a, { forward: true, jump: true }, 50, {
        op: 'and', args: [
          { op: 'not', args: [self('in_lava')] },
          { op: '>=', args: [{ op: 'at', args: [self('pos'), 2] }, 6] },
        ],
      });
      resultIs(escape, 'pass');
      assert.equal(a.store.self.value.inLava, false);
      assert(a.store.self.value.pos[2] >= 6);
    } finally {
      await a.commands(tp(a, 0.5, 0.5), set(pocket, air), `effect clear ${a.username} minecraft:fire_resistance`);
    }
  } },
  { id: 'SAFE-03', title: 'Low-health and lava session rules latch once and rearm after recovery', async run(a) {
    await lavaPocket(a);
    try {
      await a.commands('gamerule naturalRegeneration false');
      await heal(a);
      for (const [id, trigger, recover, dangerous] of [
        ['sys.low_hp', `damage ${a.username} 17 minecraft:generic`, () => heal(a), () => a.store.self.value.hp <= 4],
        ['sys.lava', tp(a, 0.5, 5.5), () => a.commands(tp(a, 0.5, 0.5)), () => a.store.self.value.inLava],
      ]) {
        for (let repeat = 1; repeat <= 2; repeat++) {
          await a.commands(trigger);
          await until(dangerous, `${id} transition ${repeat} (initial hp ${a.store.self.value.hp})`);
          await ticks(a, 5);
          assert.equal(alerts(await look(a), id).length, 1);
          assert((await list(a)).find((w) => w.id === id)?.latched);
          await ticks(a, 4);
          assert.equal(alerts(await look(a), id).length, 0);
          await recover();
          await until(() => !dangerous(), `${id} recovered`);
          assert.equal((await list(a)).find((w) => w.id === id)?.latched, false);
        }
      }
    } finally {
      await a.commands('gamerule naturalRegeneration true', tp(a, 0.5, 0.5), set(pocket, air),
        `effect clear ${a.username} minecraft:fire_resistance`);
      await heal(a);
    }
  } },
  { id: 'SAFE-04', title: 'Removing the lava rule allows a protected operation to finish in lava', async run(a) {
    await lavaPocket(a);
    const original = (await list(a)).find((w) => w.id === 'sys.lava');
    assert(original);
    resultIs(await watch(a, 'remove', { id: original.id }), 'pass');
    try {
      const pending = await whileSteering(a, sneak(a), () => a.commands(tp(a, 0.5, 5.5)));
      assert.equal(pending.controlStatus, 'completed', JSON.stringify(pending));
      assert.equal(alerts(pending, original.id).length, 0);
      assert(a.store.self.value.inLava);
      assert(!(await list(a)).some((w) => w.id === original.id));
    } finally {
      await a.commands(tp(a, 0.5, 0.5), set(pocket, air), `effect clear ${a.username} minecraft:fire_resistance`);
      await add(a, original.id, original.spec);
    }
  } },
  { id: 'SAFE-05', title: 'Naturally falling air preempts an underwater action and allows surfacing', async run(a) {
    const id = 'sys.low_air';
    try {
      await a.commands(
        'fill -1 180 -1 -1 183 1 minecraft:glass', 'fill 1 180 -1 1 183 1 minecraft:glass',
        'fill 0 180 -1 0 183 -1 minecraft:glass', 'fill 0 180 1 0 183 1 minecraft:glass',
        'fill 0 180 0 0 183 0 minecraft:water', tp(a, 0.5, 0.5),
      );
      await until(() => a.store.self.value.inWater && a.store.self.value.airPct <= 30, 'low air in pool', 16000);
      const interrupted = await sneak(a);
      assert.equal(interrupted.reason, 'guard_tripped', JSON.stringify(interrupted).slice(0, 1800));
      assert.equal(alerts(interrupted, id).length, 1);
      assert(a.store.self.value.airPct <= 20);
      await a.watchEvents('self_tick', async (frames) => {
        const surfaced = await steer(a, { jump: true }, 120, { op: '==', args: [self('air_pct'), 100] });
        resultIs(surfaced, 'pass');
        const peakAir = Math.max(0, ...frames.map((frame) => frame.self.airPct));
        assert.equal(peakAir, 100, 'peak authoritative air percentage while surfacing');
      });
      assert.equal((await list(a)).find((w) => w.id === id)?.latched, false);
    } finally {
      await a.commands(tp(a, 0.5, 3.5), 'fill 0 180 0 0 183 0 minecraft:air');
    }
  } },
  { id: 'SAFE-08', title: 'An idle low-health intervention blocks exactly one stale mining intent', async run(a) {
    await withLowHealth(a, async (intervene) => {
      await a.commands(set(signal, 'minecraft:dirt'));
      const before = await look(a);
      await intervene();
      const mine = () => a.call('act__block', 'mine', { target: at(signal), autoApproach: false });
      const stale = await mine();
      resultIs(stale, 'unobservable', 'stale_intent');
      assert.equal(stale.hud.self.hp, 3);
      assert(stale.hud.observationVersion.intervention > before.hud.observationVersion.intervention);
      await a.verifyBlock(signal, 'minecraft:dirt');
      resultIs(await mine(), 'pass');
      await a.verifyBlock(signal, air);
    });
  } },
  { id: 'SAFE-09', title: 'Read-only, stop and respawn bypass a fresh stale-intent ticket', async run(a) {
    await withLowHealth(a, async (intervene) => {
      for (const op of [look, (arena) => arena.call('body__motion', 'stop'),
        (arena) => arena.call('body__session', 'respawn')]) {
        const previous = (await look(a)).hud.observationVersion.intervention;
        await intervene();
        const result = await op(a);
        assert.notEqual(result.reason, 'stale_intent');
        assert.equal(result.controlStatus, 'completed', JSON.stringify(result).slice(0, 2200));
        assert(result.hud.observationVersion.intervention > previous);
        await heal(a);
      }
    });
  } },
  { id: 'SAFE-12', title: 'An until condition stops only the inner steer and the outer Flow still places a block', async run(a) {
    const followup = pos(1, 0, 2);
    await a.commands(a.equip('hotbar.0', stone));
    const result = await flow(a, [
      { op: 'call', action: 'body.motion.steer', args: {
        controls: { forward: true }, ticks: 80,
        until: { op: '>=', args: [{ op: 'at', args: [self('pos'), 2] }, 1.75] },
      } },
      { op: 'call', action: 'act.block.place', args: { target: at(followup), block: stone, autoApproach: false } },
    ]);
    resultIs(result, 'pass');
    assert(a.store.self.value.pos[2] >= 1.75 && a.store.self.value.pos[2] < 3);
    await a.verifyBlock(followup, stone);
  } },
  { id: 'SAFE-14', title: 'A real SSE outage stops a guarded action before reconnect', async run(a) {
    const pending = flow(a, [{ op: 'guard', invariants: [{ id: 'fixture.signal', when: matches(signal, air) }], body: [steerStep] }]);
    try {
      await until(() => a.store.self?.value.sneaking, 'guarded steer is physically active');
      a.stream.pause();
      const started = performance.now();
      const result = await pending;
      assert.equal(result.controlStatus, 'interrupted', JSON.stringify(result).slice(0, 1800));
      assert(['guard_tripped', 'insufficient_evidence'].includes(result.reason));
      assert(performance.now() - started < 1500, 'guard waited too long after SSE disconnect');
      assert.equal(a.activeStep(), undefined);
      const observed = () => a.world.snapshot({ scope: { kind: 'egocentric', radius: 0 }, want: ['self'] });
      await until(async () => (await observed()).value?.self?.sneaking === false, 'server sees controls released during outage');
    } finally {
      a.stream.resume();
      await pending;
      await until(() => a.store.isFresh(), 'SSE recovers after safe stop');
    }
  } },
  { id: 'SAFE-15', title: 'Unknown guard policy permits only explicitly ignored observation gaps', async run(a) {
    const unavailable = matches(pos(2, 0, 1000), air);
    const body = [
      { ...steerStep, args: { ...steerStep.args, ticks: 12 } },
      { op: 'call', action: 'act.block.place', args: { target: at(marker), block: stone } },
    ];
    await a.commands(a.equip('hotbar.0', stone));
    for (const mode of ['trip', 'ignore']) {
      const result = await flow(a, [{ op: 'guard', invariants: [{ id: 'fixture.unknown', when: unavailable, onUnknown: mode }], body }]);
      if (mode === 'trip') {
        assert.equal(result.reason, 'guard_tripped', JSON.stringify(result));
        await a.verifyBlock(marker, air);
      } else {
        resultIs(result, 'pass');
        await a.verifyBlock(marker, stone);
      }
    }
  } },
  { id: 'SAFE-16', title: 'A live Flow guard resolves its lexically bound health threshold', async run(a) {
    await heal(a);
    try {
      const active = flow(a, [
        { op: 'let', name: 'minHp', value: 18 },
        { op: 'guard', invariants: [{ id: 'fixture.hp', when: { op: '>=', args: [self('hp'), { var: 'minHp' }] } }], body: [steerStep] },
      ]);
      const result = await whileSteering(a, active, () => a.commands(`damage ${a.username} 4 minecraft:generic`));
      assert.equal(result.controlStatus, 'interrupted', JSON.stringify(result));
      assert.equal(result.reason, 'guard_tripped');
      assert(a.store.self.value.hp < 18 && a.store.self.value.hp > 4);
    } finally {
      await heal(a);
    }
  } },
  { id: 'SAFE-17', title: 'An already-true predicate watch arms silently until the condition rises again', async run(a) {
    const id = 'fixture.edge';
    await add(a, id, predicate(matches(signal, air)));
    try {
      await ticks(a, 4);
      assert.equal(alerts(await look(a), id).length, 0);
      await a.commands(set(signal, stone));
      assert.equal(alerts(await look(a), id).length, 0);
      await a.commands(set(signal, air));
      assert.equal(alerts(await look(a), id).length, 1);
      assert(!(await list(a)).some((w) => w.id === id));
    } finally { await watch(a, 'remove', { id }); }
  } },
  { id: 'SAFE-18', title: 'Any-of fires once for either the live predicate or the timer', async run(a) {
    const id = 'fixture.any';
    for (const first of ['predicate', 'timer']) {
      await a.commands(set(signal, air));
      const delay = first === 'predicate' ? 16 : 4;
      const start = a.store.serverTick;
      await add(a, id, { kind: 'any_of', branches: [timer(delay), predicate(matches(signal, stone))] });
      try {
        if (first === 'predicate') await a.commands(set(signal, stone));
        else await ticks(a, delay + 2);
        const hit = alerts(await look(a), id);
        assert.equal(hit.length, 1);
        if (first === 'predicate') assert(hit[0].tick < start + delay);
        else assert(hit[0].tick >= start + delay);
        assert(!(await list(a)).some((w) => w.id === id));
        if (first === 'timer') await a.commands(set(signal, stone));
        else await ticks(a, delay);
        assert.equal(alerts(await look(a), id).length, 0);
      } finally { await watch(a, 'remove', { id }); }
    }
  } },
  { id: 'SAFE-19', title: 'Duplicate ordinary or session watch IDs do not overwrite the existing watch', async run(a) {
    const id = 'fixture.duplicate';
    const original = predicate(matches(signal, stone));
    await add(a, id, original);
    try {
      for (const spec of [timer(0), { kind: 'session', when: true, repeat: 'untilReset', resetWhen: false, onTrigger: 'record' }]) {
        const rejected = await watch(a, 'add', { id, spec });
        assert.equal(rejected.reason, 'precondition_failed', JSON.stringify(rejected));
        assert.match(rejected.reasonDetail, /already exists/);
        assert.deepEqual((await list(a)).find((w) => w.id === id)?.spec, original);
      }
      assert.equal(alerts(await look(a), id).length, 0);
      await a.commands(set(signal, stone));
      assert.equal(alerts(await look(a), id).length, 1);
    } finally { await watch(a, 'remove', { id }); }
  } },
  { id: 'SAFE-20', title: 'A persistent predicate watch fires once per rising edge', async run(a) {
    const id = 'fixture.repeat';
    await add(a, id, predicate(matches(signal, stone)), { once: false });
    try {
      for (let repeat = 0; repeat < 2; repeat++) {
        await a.commands(set(signal, stone));
        assert.equal(alerts(await look(a), id).length, 1);
        await ticks(a, 4);
        assert.equal(alerts(await look(a), id).length, 0);
        await a.commands(set(signal, air));
        assert.equal(alerts(await look(a), id).length, 0);
      }
      assert((await list(a)).some((w) => w.id === id && !w.once));
    } finally { await watch(a, 'remove', { id }); }
  } },
  { id: 'SAFE-21', title: 'A live watch await distinguishes a match, guard interruption and tick exhaustion', async run(a) {
    const target = matches(signal, stone);
    const guard = { id: 'fixture.await', when: matches(marker, air) };
    for (const [block, reason] of [[signal, 'matched'], [marker, 'guard_tripped'], [null, 'budget_exceeded']]) {
      await a.commands(set(signal, air), set(marker, air));
      const pending = watch(a, 'await', { until: target, maxTicks: block ? 30 : 6, guards: [guard] });
      if (block) await a.commands(set(block, stone));
      const result = await pending;
      if (reason === 'matched') {
        resultIs(result, 'pass');
        assert.equal(result.data.reason, reason);
      } else assert.equal(result.reason, reason, JSON.stringify(result));
    }
  } },
  { id: 'SAFE-22', title: 'HUD watch alerts are consumed once and retain spec data only within the size budget', async run(a) {
    const id = 'fixture.mail';
    for (const oversized of [false, true]) {
      const spec = oversized
        ? predicate({ op: 'and', args: Array.from({ length: 12 }, () => matches(signal, stone)) })
        : timer(4);
      await a.commands(set(signal, air));
      await add(a, id, spec);
      try {
        if (oversized) await a.commands(set(signal, stone));
        else await ticks(a, 6);
        const first = await look(a);
        assert(JSON.stringify(first.hud).length <= 600);
        const hit = alerts(first, id);
        assert.equal(hit.length, 1, JSON.stringify(first.hud));
        if (oversized) {
          assert.equal(hit[0].data, undefined);
          assert.equal(alerts(first, '_hud_omitted').length, 1);
        } else assert.deepEqual(hit[0].data, { spec });
        assert.equal(alerts(await look(a), id).length, 0);
      } finally { await watch(a, 'remove', { id }); }
    }
  } },
  { id: 'SAFE-24', title: 'Death and respawn restore the real body, inventory, and local shell', async run(a) {
    const spawn = pos(4, 0, 4);
    const beacon = pos(4, 0, 6);
    const recover = () => a.call('body__session', 'respawn');
    try {
      await a.commands('gamerule keepInventory true', `spawnpoint ${a.username} ${spawn.join(' ')}`,
        a.equip('hotbar.0', 'minecraft:diamond', 3), set(beacon, 'minecraft:gold_block'));
      await a.watchEvents('self_tick', async (frames) => {
        assert((await a.operator.session.command(`kill ${a.username}`)).accepted);
        await until(() => frames.some(({ self }) => self.hp === 0), 'authoritative death frame');
        if (a.store.self?.value.hp === 0) await recover();
        await until(() => a.store.self?.value.hp === 20 && frames.some(({ self }) => self.hp === 0),
          'server confirms respawn');
      });
      await until(() => Math.hypot(...a.store.self.value.pos.map((v, i) => v - spawn[i])) < 3, 'near configured respawn point');
      assert.equal(a.count('minecraft:diamond'), 3);
      assert.equal(a.block(beacon)?.id, 'minecraft:gold_block');
      assert.equal(a.activeStep(), undefined);
      resultIs(await look(a), 'pass');
      const before = a.store.self.value.pos;
      // Mineflayer delays its forced-position acknowledgement after a death.
      const x = { op: 'at', args: [self('pos'), 0] };
      const moved = { op: 'or', args: [
        { op: '<=', args: [x, before[0] - 0.6] },
        { op: '>=', args: [x, before[0] + 0.6] },
      ] };
      resultIs(await steer(a, { right: true }, 50, moved), 'pass');
      assert(Math.abs(a.store.self.value.pos[0] - before[0]) > 0.3, 'server sees movement after respawn');
    } finally {
      if (!a.store.self?.value.hp) await recover();
      await a.commands('gamerule keepInventory false', `spawnpoint ${a.username} 0 180 0`,
        tp(a, 0.5, 0.5), set(beacon, air));
      await look(a);
    }
  } },
];
