import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { ResidentRuntime } from '../../apps/agent/dist/runtime.js';
import { MineflayerBodyAdapter } from '../../packages/adapters/mineflayer/dist/index.js';
import { ClientModBodyAdapter } from '../../packages/adapters/client-mod/dist/index.js';
import { ObserverWorldPort } from '../../packages/adapters/observer/dist/index.js';
import { connectMcp } from './mcp-client.mjs';
import { installStreamCut } from './stream.mjs';

export const pos = (x, y, z) => [x, 180 + y, z];
export const at = (target) => ({ kind: 'cell', pos: target });
export const set = (target, block) => `setblock ${target.join(' ')} ${block}`;
export const isCell = (p, q) => p.every((v, i) => v === q[i]);
export const resultIs = (reply, effect, reason) => {
  const detail = JSON.stringify(reply, (key, value) => key === '_images' ? undefined : value).slice(0, 2400);
  assert.equal(reply.effectStatus, effect, detail);
  if (reason !== undefined) assert.equal(reply.reason, reason, detail);
};

export async function until(predicate, label, ms = 4500) {
  const deadline = performance.now() + ms;
  do {
    const value = await predicate();
    if (value) return value;
    await sleep(50);
  } while (performance.now() < deadline);
  assert.fail(`Timed out waiting for ${label}`);
}

export async function withArena(backend, run, { activationThresholds, cutSse } = {}) {
  const endpoint = { host: '127.0.0.1', port: Number(process.env.MC_PORT ?? 25567) };
  const admin = new MineflayerBodyAdapter({ ...endpoint, username: 'LiveSetup' });
  const body = backend === 'mineflayer'
    ? new MineflayerBodyAdapter({ ...endpoint, username: 'LiveBot' })
    : new ClientModBodyAdapter({ port: Number(process.env.MCAGENT_CONTROL_PORT ?? 8766) });
  const dir = await mkdtemp(join(tmpdir(), 'mcagent-live-'));
  let runtime;
  let mcp;
  const stream = cutSse ? installStreamCut() : undefined;
  try {
    if (backend === 'mineflayer') {
      const joined = await body.session.join();
      assert(joined.accepted, `player join failed: ${joined.detail ?? joined.code}`);
    }
    const state = await body.session.state();
    assert(state.connected && state.username, `${backend} is not connected to the fixture server`);
    const username = state.username;
    assert.match(username, /^\w{1,16}$/);
    assert.notEqual(username, 'LiveSetup', 'fixture operator and player must be separate');
    const world = new ObserverWorldPort({ player: username });
    const probe = await world.snapshot({ scope: { kind: 'egocentric', radius: 0 }, want: ['self'] });
    assert(probe.value?.self, `observer cannot resolve ${username}: ${probe.reason ?? 'missing self'}`);

    const joined = await admin.session.join();
    assert(joined.accepted, `fixture operator join failed: ${joined.detail ?? joined.code}`);
    const actionsPath = join(dir, 'actions.json');
    if (activationThresholds) await writeFile(actionsPath, JSON.stringify({ thresholds: activationThresholds, actions: [] }));
    const skillsPath = join(dir, 'skills.json');
    const startRuntime = async () => {
      runtime = new ResidentRuntime(world, body, { username, autoJoin: false, actionsPath, skillsPath });
      let streaming = false;
      const detach = runtime.eventBus.on('self_tick', () => { streaming = true; });
      try {
        await runtime.start();
        await until(() => streaming && runtime.worldStore.isFresh(), 'first live self_tick');
      } finally { detach(); }
    };
    await startRuntime();
    let sequence = 0;
    async function commandBatch(lines, condition) {
      const marker = `mcagent-fixture-${process.pid}-${++sequence}`;
      let seen = false;
      const detach = runtime.eventBus.on('system_message', (event) => {
        if (event.component === marker || event.component?.text === marker) seen = true;
      });
      try {
        const tell = `tellraw ${username} {"text":"${marker}"}`;
        for (const line of [...lines, condition ? `execute if ${condition} run ${tell}` : tell]) {
          const receipt = await admin.session.command(line);
          assert(receipt.accepted, `could not send ${line}: ${receipt.detail ?? receipt.code}`);
        }
        await until(() => seen, condition ?? 'OP batch marker (check operator permissions and SSE)');
        const settledAt = runtime.worldStore.serverTick + 2;
        await until(() => runtime.worldStore.serverTick >= settledAt, 'client update ticks after OP batch');
      } finally { detach(); }
    }
    const commands = (...lines) => commandBatch(lines);
    const verify = (condition) => commandBatch([], condition);
    const verifyBlock = (p, id) => verify(`block ${p.join(' ')} ${id}`);
    const otherBackendPlayer = backend === 'mineflayer' ? 'LiveClient' : 'LiveBot';
    await commands(
      ...(otherBackendPlayer === username ? [] : [
        `execute as @a[name=${otherBackendPlayer}] in minecraft:overworld run tp @s 10.5 -60 10.5`,
      ]),
      'gamerule doMobSpawning false', 'gamerule doDaylightCycle false', 'gamerule randomTickSpeed 0', 'time set day',
    );
    const snapshot = (min, max = min, opts = {}) =>
      world.snapshot({ scope: { kind: 'box', min, max }, want: ['blocks'], includeProps: true, ...opts });
    const block = (p) => runtime.worldStore.blockAt(p).value;
    const count = (id) => (runtime.worldStore.inventory?.value ?? [])
      .filter((stack) => stack.item === id).reduce((n, stack) => n + stack.count, 0);
    const call = (tool, op, args = {}, report) => runtime.call(tool, {
      ...(op === null ? args : { op, args }), ...(report === undefined ? {} : { report }),
    });
    const reset = async () => {
      const store = runtime.worldStore;
      const window = store.window?.value;
      if (window && (window.windowId > 0 || window.carried)) {
        resultIs(await call('body__window', 'close', { onCursorFull: 'drop' }), 'pass');
      }
      await commands(
        `execute in minecraft:overworld run tp ${username} 0.5 180 0.5 0 0`,
        'fill -8 179 -8 8 179 8 minecraft:stone',
        'fill -8 180 -8 8 185 8 minecraft:air',
        'kill @e[type=!minecraft:player,x=-8,y=179,z=-8,dx=16,dy=8,dz=16]',
        `clear ${username}`, `effect clear ${username}`, `gamemode survival ${username}`,
      );
      await until(() => store.self?.value.gameMode === 'survival' &&
        isCell(store.self.value.feetCell, pos(0, 0, 0)) &&
        (store.inventory?.value.length === 0) && block(pos(0, 0, 1))?.id === 'minecraft:air' &&
        block(pos(0, -1, 0))?.id === 'minecraft:stone', 'empty arena and survival player');
    };
    const equip = (slot, id, n = 1) => `item replace entity ${username} ${slot} with ${id} ${n}`;
    const watchEvents = async (kind, action) => {
      const events = [];
      const detach = runtime.eventBus.on(kind, (event) => events.push(event));
      try { await action(events); } finally { detach(); }
    };
    const watchBlocks = (action) => watchEvents('block_changed', action);
    const activeStep = () => runtime.kernel.lease.info?.label;
    const bridge = () => (mcp ??= connectMcp(runtime, dir));
    const restartRuntime = async () => {
      if (mcp) {
        const previous = mcp;
        mcp = undefined;
        await (await previous).close();
      } else {
        await runtime.stop();
      }
      if (backend === 'mineflayer') {
        await until(async () => !(await world.snapshot({ scope: { kind: 'egocentric', radius: 0 }, want: ['self'] })).value?.self,
          'previous Mineflayer player disconnected');
        assert((await body.session.join()).accepted, 'Mineflayer rejoin after Resident stop');
      }
      await startRuntime();
      return bridge();
    };
    const readPersistedSkills = async () => JSON.parse(await readFile(skillsPath, 'utf8')).skills;
    await run({ backend, body, operator: admin, world, username, get store() { return runtime.worldStore; },
      get lease() { return runtime.kernel.lease; }, get flowEvaluator() { return runtime.flow; },
      block, count, snapshot, call, reset, equip, commands, verify, verifyBlock, watchBlocks, watchEvents,
      activeStep, bridge, readPersistedSkills, restartRuntime, stream });
  } finally {
    await admin.session.leave();
    try {
      if (mcp) await (await mcp).close();
      else if (runtime) await runtime.stop();
      else await body.session.leave();
    } finally {
      stream?.close();
      await body.close?.();
      await rm(dir, { force: true, recursive: true });
    }
  }
}
