// Requires the dedicated local test world and a connected ClientMod player.
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { createRuntimeFromEnv } from '../../apps/agent/dist/runtime.js';

const dir = await mkdtemp(join(tmpdir(), 'mcagent-phase5-smoke-'));
process.env.MCAGENT_CONTROL = 'client-mod';
process.env.MC_USER ??= 'Agent';
process.env.MCAGENT_ACTIONS = join(dir, 'actions.json');
process.env.MCAGENT_SKILLS = join(dir, 'skills.json');
const runtime = createRuntimeFromEnv();

async function command(text) {
  const result = await runtime.bodyPort.session.command(`/${text}`);
  assert(result.accepted, JSON.stringify(result));
  await sleep(1100);
}

try {
  assert.equal((await runtime.bodyPort.session.state()).connected, true);
  await command('fill -12 179 -12 12 179 12 minecraft:stone');
  await command('tp @s 0.5 180 0.5 0 0');
  await command('fill 2 180 -1 10 182 1 minecraft:stone');
  await command('fill 3 181 0 9 181 0 minecraft:air');
  await runtime.start();
  const id = (pos) => runtime.worldStore.blockAt(pos).value?.id;
  const until = async (predicate, what) => {
    for (let i = 0; i < 40; i++) {
      if (predicate()) return;
      await sleep(50);
    }
    assert.fail(what);
  };
  await until(() => id([0, 182, 0]) === 'minecraft:air', 'open sky absent');
  assert.equal(id([8, 181, 0]), undefined);
  await command('setblock 2 181 0 minecraft:air');
  await until(() => id([8, 181, 0]) === 'minecraft:air', 'open tunnel absent');
  await command('setblock 2 181 0 minecraft:stone');
  await until(() => id([8, 181, 0]) === undefined, 'sealed tunnel remained visible');
  console.log('air: open sky and remote tunnel revocation verified');

  await command('playsound minecraft:entity.creeper.primed hostile @s 0.5 181 -3.5 1');
  const sound = runtime.worldStore.recentSounds().find((entry) => entry.soundId === 'minecraft:entity.creeper.primed');
  assert(sound?.dist > 3.9 && sound.dist < 4.2 && Math.abs(sound.relDir?.yaw) > 170, JSON.stringify(sound));
  await command('time set day');
  await command('setblock -1 180 0 minecraft:red_bed[facing=west,part=foot]');
  await command('setblock -2 180 0 minecraft:red_bed[facing=west,part=head]');
  const bed = await runtime.call('body__hand', { op: 'use_block', args: { pos: [-1, 180, 0], face: 'up' } });
  const actionbar = bed.delta?.systemMessages?.find((entry) => JSON.stringify(entry.component).includes('block.minecraft.bed.no_sleep'));
  assert.equal(actionbar?.overlay, true, JSON.stringify(bed).slice(0, 1800));
  console.log(`private events: sound ${sound.dist.toFixed(2)} blocks, daytime bed refusal in WorldDelta`);

  const view = await runtime.call('obs__look', { detail: 'brief' });
  assert.equal(view.effectStatus, 'pass', JSON.stringify(view));
  assert(view.view?.frameId);
  const png = Buffer.from(view._images[0], 'base64');
  assert.equal(png.subarray(1, 4).toString(), 'PNG');
  assert(Math.max(png.readUInt32BE(16), png.readUInt32BE(20)) <= 352);
  const crop = await runtime.call('obs__query', {
    op: 'inspect_view', args: { question: 'Check the centre', views: [{ frameId: view.view.frameId, region: { x: 20, y: 20, w: 64, h: 48 } }] },
  });
  assert.equal(crop.effectStatus, 'pass', JSON.stringify(crop).slice(0, 800));
  const native = Buffer.from(crop._images[0], 'base64');
  assert.equal(native.readUInt32BE(16), 64);
  assert.equal(native.readUInt32BE(20), 48);
  console.log(`vision: PNG ${png.readUInt32BE(16)}x${png.readUInt32BE(20)}, native crop 64x48`);

  const request = (ticks, holdTail) => runtime.call('body__motion', { op: 'stream', args: {
    streamId: 'phase5-live', chunks: [{ ticks, keys: { forward: true } }], holdTail,
  } });
  const before = runtime.worldStore.self.value.pos;
  const first = request(10, true);
  await sleep(100);
  const second = request(8, false);
  for (const receipt of await Promise.all([first, second])) {
    assert.equal(receipt.effectStatus, 'pass', JSON.stringify(receipt).slice(0, 800));
  }
  const after = runtime.worldStore.self.value.pos;
  assert(Math.hypot(after[0] - before[0], after[2] - before[2]) > 1);
  const note = await runtime.call('memory', {
    op: 'put',
    args: { id: 'fixture-clue', title: 'Fixture clue', note: '(minecraft:overworld, 1) fixture clue', capture: 'none' },
  });
  assert.equal(note.effectStatus, 'pass');
  assert.equal(note._images, undefined);
  const oldRay = await runtime.call('obs__query', { op: 'pixel_raycast', args: { frameId: view.view.frameId, u: 0.5, v: 0.5 } });
  assert.equal(oldRay.data?.directionOnly, true, JSON.stringify(oldRay));
  console.log('stream: two same-token batches moved and completed; historical ray returned direction only');
} finally {
  await runtime.stop();
  runtime.bodyPort.close?.();
  await rm(dir, { recursive: true, force: true });
}
