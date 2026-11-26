// S15 smoke: v2 ResidentRuntime assembles the fixed 15-tool MCP surface and answers
// real look/inventory/flow/skill calls over an injected WorldPort/BodyPort pair.
import { rmSync, writeFileSync } from 'node:fs';
import { ResidentRuntime } from '../../apps/agent/dist/runtime.js';
import { MCP_TOOLS, OP_BY_NAME } from '../../packages/schema/dist/index.js';

const fact = (value, tick = 100) => ({ value, source: 'authoritative', observedTick: tick, coverage: { loaded: true, truncated: false } });
const self = {
  pos: [0.5, 64, 0.5], feetCell: [0, 64, 0], eyeHeight: 1.62, vel: [0, 0, 0], yaw: 0, pitch: 0, facing: 'south',
  dimension: 'minecraft:overworld', biome: 'minecraft:plains', dayTime: 6000, weather: 'clear',
  hp: 20, maxHp: 20, food: 20, airTicks: 300, maxAirTicks: 300, airPct: 100,
  blockLight: 0, skyLight: 15, light: 15, onGround: true, inLava: false, inWater: false,
  attackCooldown: 1, windowId: 0, windowType: 'minecraft:inventory', mainHand: null, offHand: null, effects: [],
};
let streamTick = 100;
let inventoryStone = 8;
const streamFrames = [];
const streamWaiters = [];
const sendFrame = (frame) => {
  const waiter = streamWaiters.shift();
  if (waiter) waiter(frame);
  else streamFrames.push(frame);
};
const syncSelf = () => sendFrame({ kind: 'self_tick', tick: ++streamTick, dimension: 'minecraft:overworld', self: { ...self } });
const blocks = [];
for (let x = -3; x <= 3; x++) for (let z = -3; z <= 3; z++) blocks.push({ pos: [x, 63, z], spec: { id: 'minecraft:stone' }, solid: true, exposed: true });
blocks.push({ pos: [2, 63, 0], spec: { id: 'minecraft:oak_log' }, solid: true, exposed: true });
const worldPort = {
  async health() { return { ok: true, serverTick: 100, mc: '1.20.1', modVersion: 'test', epoch: 1, seq: 0 }; },
  async tags() { return fact({ blocks: {}, entities: {}, items: {} }); },
  async snapshot() {
    return fact({
      serverTick: 100, dimension: 'minecraft:overworld', coverage: { loaded: true, truncated: false },
      self, blocks, entities: [{ id: 9, type: 'minecraft:item', pos: [1.5, 64, 0.5], vel: [0, 0, 0], yaw: 0, pitch: 0, hp: 1, hostile: false, projectile: false, onGround: true, itemDrop: { item: 'minecraft:stone', count: 1 } }], inventory: [{ invSlot: 0, item: 'minecraft:stone', count: 8 }],
      window: { windowId: 0, type: 'minecraft:inventory', carried: null, slots: [] },
    });
  },
  async events() { return { cursor: { epoch: 1, seq: 0 }, hasMore: false, events: [] }; },
  async *stream(_cursor, signal) {
    for (;;) {
      if (signal?.aborted) return;
      if (streamFrames.length > 0) { yield streamFrames.shift(); continue; }
      const frame = await new Promise((resolve) => {
        const waiter = (value) => { signal?.removeEventListener('abort', onAbort); resolve(value); };
        const onAbort = () => {
          const index = streamWaiters.indexOf(waiter);
          if (index >= 0) streamWaiters.splice(index, 1);
          resolve(null);
        };
        streamWaiters.push(waiter);
        signal?.addEventListener('abort', onAbort, { once: true });
      });
      if (frame === null) return;
      yield frame;
    }
  },
  async raycast() { return fact({ block: null, entity: null, distance: 0 }); },
  async recipes() { return fact({ item: 'minecraft:stone', recipes: [] }); },
};
const receipt = { accepted: true, code: 'ok' };
const aimCalls = [];
const resetHand = async () => {
  self.mainHand = null;
  syncSelf();
  await new Promise((resolve) => setTimeout(resolve, 25));
};
const bodyPort = {
  motion: {
    aim: async (target) => { aimCalls.push(target); return receipt; },
    steer: async () => receipt,
    walk: async (pos) => {
      if (Array.isArray(pos) && pos[0] === 1) {
        self.pos = [1.5, 64, 0.5];
        self.feetCell = [1, 64, 0];
        syncSelf();
        const before = inventoryStone;
        inventoryStone += 1;
        sendFrame({ kind: 'inventory_changed', seq: ++streamTick, tick: streamTick, slotDiffs: [{ invSlot: 0, before: { item: 'minecraft:stone', count: before }, after: { item: 'minecraft:stone', count: inventoryStone } }] });
      }
      return receipt;
    },
    track: async () => receipt,
    stop: async () => {},
  },
  hand: { select: async () => { self.mainHand = { item: 'minecraft:stone', count: 8 }; syncSelf(); return receipt; }, mine: async () => receipt, useBlock: async () => receipt, useEntity: async () => receipt, attack: async () => receipt, hold: async () => receipt },
  window: { click: async () => receipt, button: async () => receipt, rename: async () => receipt, trade: async () => receipt, close: async () => receipt },
  session: {
    state: async () => ({ connected: true, sessionControllable: true, backend: 'mineflayer' }),
    join: async () => receipt, leave: async () => receipt, respawn: async () => receipt,
    chat: async () => receipt, command: async () => receipt,
  },
};

const actionsPath = `/tmp/opencode/s15-smoke-actions-${process.pid}.json`;
const skillsPath = `/tmp/opencode/s15-smoke-skills-${process.pid}.json`;
rmSync(actionsPath, { force: true });
rmSync(skillsPath, { force: true });
const runtime = new ResidentRuntime(worldPort, bodyPort, {
  username: 'SmokeBot', actionsPath, skillsPath, freshnessMs: 60000,
});
await runtime.start();
const tools = runtime.registry.list();
const names = tools.map((t) => t.name);
const expectedTools = MCP_TOOLS.map((t) => t.name);
if (names.length !== 15 || JSON.stringify(names) !== JSON.stringify(expectedTools)) {
  throw new Error(`expected fixed 15 MCP tools, got ${JSON.stringify(names)}`);
}
if (names.some((n) => n.includes('.'))) throw new Error('MCP tool names left dots');
const listPayloadBytes = Buffer.byteLength(JSON.stringify({
  tools: tools.map((t) => ({ name: t.name, title: t.title, description: t.description, inputSchema: t.inputSchema })),
}), 'utf8');
if (listPayloadBytes > 12000) throw new Error(`tools/list byte budget exceeded: ${listPayloadBytes}`);
for (const t of tools) {
  if ((t.description ?? '').length > 320) throw new Error(`tool ${t.name} description exceeded 320 chars`);
}
const irSpec = await runtime.call('skill', { op: 'read', args: { name: 'flow-ir-spec' } });
if (irSpec.effectStatus !== 'pass' || !String(irSpec.data?.text ?? '').includes('FlowProgram')) {
  throw new Error(`missing built-in flow-ir-spec: ${JSON.stringify(irSpec)}`);
}
const look = await runtime.call('obs__look', { detail: 'brief' });
if (look.effectStatus !== 'pass') throw new Error(`obs__look ${JSON.stringify(look)}`);
const lookSchema = runtime.registry.get('obs__look')?.inputSchema;
if (!lookSchema?.properties?.focus?.enum?.includes('mining')) throw new Error('obs__look focus is missing');
const standard = await runtime.call('obs__look', { detail: 'standard' });
const standardText = String(standard.data?.text ?? '');
const objectLine = standardText.split('\n').find((line) => line.startsWith('- obj:log:'));
if (!objectLine) throw new Error(`standard look did not project the log handle ${standardText.slice(0, 200)}`);
const objectHandle = objectLine.slice(2).split(' ')[0];
const objectInspect = await runtime.call('obs__query', { op: 'inspect', args: { target: { kind: 'object', handle: objectHandle } } });
if (objectInspect.effectStatus !== 'pass' || objectInspect.data?.block?.id !== 'minecraft:oak_log') {
  throw new Error(`object inspect ${JSON.stringify(objectInspect)}`);
}
aimCalls.length = 0;
const objectAim = await runtime.call('body__motion', { op: 'aim', args: { target: { kind: 'object', handle: objectHandle } } });
if (objectAim.effectStatus !== 'pass' || JSON.stringify(aimCalls.at(-1)) !== JSON.stringify({ pos: [2.5, 63.5, 0.5] })) {
  throw new Error(`object aim ${JSON.stringify(aimCalls)}`);
}
const objectFlow = await runtime.call('flow__run', {
  program: { name: 'lib.agent.object_target', steps: [{ op: 'call', action: 'obs.inspect', args: { target: { kind: 'object', handle: objectHandle } } }] },
});
if (objectFlow.controlStatus !== 'completed' || objectFlow.data?.block?.id !== 'minecraft:oak_log') {
  throw new Error(`flow object target ${JSON.stringify(objectFlow)}`);
}

const inv = await runtime.call('obs__query', { op: 'inventory', args: { detail: 'slots' } });
if (inv.effectStatus !== 'pass') throw new Error(`obs__query inventory ${JSON.stringify(inv)}`);
const mineOp = OP_BY_NAME.get('body.hand.mine')?.schema;
if (!mineOp?.properties?.pos || 'target' in mineOp.properties) throw new Error('body.hand.mine does not expose pos:Vec3');
const useBlockOp = OP_BY_NAME.get('body.hand.use_block')?.schema;
if (!useBlockOp?.properties?.pos || 'target' in useBlockOp.properties || !useBlockOp?.properties?.hitUv) throw new Error('body.hand.use_block schema mismatch');
const aimOp = OP_BY_NAME.get('body.motion.aim')?.schema;
if (!aimOp?.properties?.target) throw new Error('body.motion.aim missing target');
aimCalls.length = 0;
const aimCell = await runtime.call('body__motion', { op: 'aim', args: { target: { kind: 'cell', pos: [1.2, 64.2, 2.8] } } });
if (aimCell.effectStatus !== 'pass' || JSON.stringify(aimCalls.at(-1)) !== JSON.stringify({ pos: [1.5, 64.5, 2.5] })) {
  throw new Error(`MCP cell aim did not use cell center ${JSON.stringify(aimCalls)}`);
}
aimCalls.length = 0;
const aimFloat = await runtime.call('body__motion', { op: 'aim', args: { target: { pos: [1.25, 64.75, 2.5] } } });
if (aimFloat.effectStatus !== 'pass' || JSON.stringify(aimCalls.at(-1)) !== JSON.stringify({ pos: [1.25, 64.75, 2.5] })) {
  throw new Error(`MCP explicit float aim was rounded ${JSON.stringify(aimCalls)}`);
}
aimCalls.length = 0;
const aimVec = await runtime.call('body__motion', { op: 'aim', args: { target: [1.25, 64.75, 2.5] } });
if (aimVec.effectStatus !== 'pass' || JSON.stringify(aimCalls.at(-1)) !== JSON.stringify({ pos: [1.25, 64.75, 2.5] })) {
  throw new Error(`MCP bare Vec3 aim was rounded ${JSON.stringify(aimCalls)}`);
}
aimCalls.length = 0;
const aimAngles = await runtime.call('body__motion', { op: 'aim', args: { target: { yaw: 1.25, pitch: -0.4 } } });
if (aimAngles.effectStatus !== 'pass' || JSON.stringify(aimCalls.at(-1)) !== JSON.stringify({ yaw: 1.25, pitch: -0.4 })) {
  throw new Error(`MCP yaw/pitch aim changed units ${JSON.stringify(aimCalls)}`);
}
aimCalls.length = 0;
const aimFlow = await runtime.call('flow__run', {
  program: { name: 'lib.agent.aim-smoke', steps: [{ op: 'call', action: 'body.motion.aim', args: { target: { kind: 'cell', pos: [2.2, 63.3, 4.7] } } }] },
});
if (aimFlow.controlStatus !== 'completed' || JSON.stringify(aimCalls.at(-1)) !== JSON.stringify({ pos: [2.5, 63.5, 4.5] })) {
  throw new Error(`Flow aim did not use cell center ${JSON.stringify(aimCalls)}`);
}

await resetHand();
const flow = await runtime.call('flow__run', {
  program: {
    name: 'lib.agent.smoke',
    steps: [{ op: 'call', action: 'act.inv.equip', args: { item: 'minecraft:stone' } }],
    postconditions: [{ op: '>=', args: [{ query: { kind: 'inv_count', item: 'minecraft:stone' } }, 1] }],
  },
});
if (flow.effectStatus !== 'pass') throw new Error(`flow__run ${JSON.stringify(flow)}`);
if (flow.hud?.tick === undefined || self.mainHand?.item !== 'minecraft:stone') throw new Error(`flow action did not change the observed hand ${JSON.stringify(flow.hud)}`);

// Drafts are invisible until the online gate promotes them, and MCP tools/list never mutates across define/test/promote.
const draft = { name: 'lib.agent.lifecycle', params: { foo: { kind: 'string', required: true } }, steps: [{ op: 'call', action: 'act.inv.equip', args: { item: { var: 'foo' } } }] };
const defined = await runtime.call('flow__lib', { op: 'define', args: { program: draft } });
if (typeof defined.hud?.tick !== 'number' || defined.hud.tick < 100) throw new Error('runtime receipt lacks current HUD');
if (defined.data?.status !== 'draft') throw new Error(`draft ${JSON.stringify(defined)}`);
if (runtime.registry.has('lib.agent.lifecycle') || runtime.registry.list().length !== 15) throw new Error('define mutated MCP tool registry');
for (let i = 0; i < 3; i++) { await resetHand(); await runtime.call('flow__lib', { op: 'test', args: { name: 'lib.agent.lifecycle', params: { foo: 'minecraft:stone' } } }); }
const promoted = await runtime.call('flow__lib', { op: 'promote', args: { name: 'lib.agent.lifecycle' } });
if (promoted.effectStatus !== 'pass') throw new Error(`promote ${JSON.stringify(promoted)}`);
if (runtime.registry.has('lib.agent.lifecycle') || runtime.registry.list().length !== 15) throw new Error('promote mutated MCP tool registry');
if (!runtime.library.active('lib.agent.lifecycle')?.program.params?.foo) throw new Error('active v1 missing foo');
const v2 = { ...draft, params: { bar: { kind: 'string', required: true } }, steps: [{ op: 'call', action: 'act.inv.equip', args: { item: { var: 'bar' } } }] };
await runtime.call('flow__lib', { op: 'define', args: { program: v2 } });
for (let i = 0; i < 3; i++) { await resetHand(); await runtime.call('flow__lib', { op: 'test', args: { name: 'lib.agent.lifecycle', version: 2, params: { bar: 'minecraft:stone' } } }); }
const promoted2 = await runtime.call('flow__lib', { op: 'promote', args: { name: 'lib.agent.lifecycle', version: 2 } });
if (promoted2.effectStatus !== 'pass') throw new Error(`promote2 ${JSON.stringify(promoted2)}`);
const activeV2 = runtime.library.active('lib.agent.lifecycle')?.program;
if (!activeV2?.params?.bar || activeV2?.params?.foo || runtime.registry.list().length !== 15) {
  throw new Error('same-name v2 was not promoted cleanly without mutating tools');
}
// Evidence is bound to the archived version that actually ran, and normal named flow__run
// records the same outcome stream as flow__lib test.
const account = {
  name: 'lib.agent.accounting',
  params: { item: { kind: 'string', required: true } },
  steps: [{ op: 'call', action: 'act.inv.equip', args: { item: { var: 'item' } } }],
};
await runtime.call('flow__lib', { op: 'define', args: { program: account } });
for (let i = 0; i < 3; i++) { await resetHand(); await runtime.call('flow__lib', { op: 'test', args: { name: 'lib.agent.accounting', params: { item: 'minecraft:stone' } } }); }
const accountPromoted = await runtime.call('flow__lib', { op: 'promote', args: { name: 'lib.agent.accounting' } });
if (accountPromoted.effectStatus !== 'pass') throw new Error(`accounting promote ${JSON.stringify(accountPromoted)}`);
const accountHistory = runtime.library.history('lib.agent.accounting').length;
const useBefore = runtime.library.active('lib.agent.accounting')?.stats.uses ?? 0;
await resetHand();
await runtime.call('flow__run', { name: 'lib.agent.accounting', params: { item: 'minecraft:stone' } });
const useAfterRun = runtime.library.active('lib.agent.accounting')?.stats.uses ?? 0;
if (useAfterRun !== useBefore + 1) throw new Error('named flow__run did not record usage');
await resetHand();
await runtime.call('flow__run', { name: 'lib.agent.accounting', params: { item: 'minecraft:missing' } });
const useAfterSecondRun = runtime.library.active('lib.agent.accounting')?.stats.uses ?? 0;
if (useAfterSecondRun !== useAfterRun + 1) throw new Error('second named flow__run did not record usage');
if (runtime.library.history('lib.agent.accounting').length !== accountHistory) throw new Error('per-run action history grew');

const failing = {
  name: 'lib.agent.binding_a',
  steps: [{ op: 'call', action: 'obs.inventory', args: { detail: 'summary' } }],
  postconditions: [{ op: '>=', args: [{ query: { kind: 'inv_count', item: 'minecraft:bedrock' } }, 1] }],
};
const passing = {
  name: 'lib.agent.binding_b',
  steps: [{ op: 'call', action: 'obs.inventory', args: { detail: 'summary' } }],
};
await runtime.call('flow__lib', { op: 'define', args: { program: failing } });
await runtime.call('flow__lib', { op: 'define', args: { program: passing } });
for (let i = 0; i < 3; i++) await runtime.call('flow__lib', { op: 'test', args: { name: 'lib.agent.binding_b' } });
const mismatch = await runtime.call('flow__lib', { op: 'test', args: { name: 'lib.agent.binding_a', program: passing } });
if (mismatch.effectStatus === 'pass') throw new Error('flow__lib test accepted an inline program instead of the archived version');
const aUses = runtime.library.version('lib.agent.binding_a', 1)?.stats.uses ?? 0;
if (aUses !== 0) throw new Error('mismatched flow__lib test polluted evidence');
const badPromote = await runtime.call('flow__lib', { op: 'promote', args: { name: 'lib.agent.binding_a' } });
if (badPromote.effectStatus === 'pass') throw new Error('failing version was promoted');

const noChange = {
  name: 'lib.agent.no_change',
  steps: [{ op: 'let', name: 'x', value: 1 }],
};
await runtime.call('flow__lib', { op: 'define', args: { program: noChange } });
runtime.kernel.alerts.push({ watchId: 'hud-test', tick: 100, policy: 'notify', reason: 'hud alert' });
const noChangeFirst = await runtime.call('flow__lib', { op: 'test', args: { name: 'lib.agent.no_change' } });
if (!noChangeFirst.hud?.alerts?.some((a) => a.watchId === 'hud-test')) throw new Error('alert was not attached to the no-child HUD');
const noChangeSecond = await runtime.call('flow__lib', { op: 'test', args: { name: 'lib.agent.no_change' } });
if (noChangeSecond.hud?.alerts?.length) throw new Error('alert was drained twice');
if (runtime.library.version('lib.agent.no_change', 1)?.stats.unknown !== 2) throw new Error('no_op was not recorded as unknown');
await runtime.call('flow__lib', { op: 'test', args: { name: 'lib.agent.no_change' } });
const noChangePromote = await runtime.call('flow__lib', { op: 'promote', args: { name: 'lib.agent.no_change' } });
if (noChangePromote.effectStatus === 'pass') throw new Error('no-op-only flow was promoted without positive effect');

// A read-only flow is successful but proves no change; it must not be promoted.
const readOnly = {
  name: 'lib.agent.read_only',
  steps: [{ op: 'call', action: 'obs.inventory', args: { detail: 'summary' } }],
};
await runtime.call('flow__lib', { op: 'define', args: { program: readOnly } });
for (let i = 0; i < 3; i++) {
  const read = await runtime.call('flow__lib', { op: 'test', args: { name: 'lib.agent.read_only' } });
  if (read.effectStatus !== 'no_op') throw new Error(`read-only flow reported ${read.effectStatus}`);
}
const readOnlyPromote = await runtime.call('flow__lib', { op: 'promote', args: { name: 'lib.agent.read_only' } });
if (readOnlyPromote.effectStatus === 'pass') throw new Error('read-only flow was promoted without positive effect');

// Real stdlib empty-collect repro: no drops means no pickup and therefore no_op.
const emptyCollect = {
  name: 'lib.agent.empty_collect',
  steps: [{ op: 'call', action: 'act.inv.collect', args: { radius: 8, filter: 'minecraft:diamond' } }],
};
await runtime.call('flow__lib', { op: 'define', args: { program: emptyCollect } });
for (let i = 0; i < 3; i++) {
  const collected = await runtime.call('flow__lib', { op: 'test', args: { name: 'lib.agent.empty_collect' } });
  if (collected.effectStatus !== 'no_op') throw new Error(`empty collect reported ${collected.effectStatus}`);
}
const emptyCollectPromote = await runtime.call('flow__lib', { op: 'promote', args: { name: 'lib.agent.empty_collect' } });
if (emptyCollectPromote.effectStatus === 'pass') throw new Error('empty collect was promoted without positive effect');

// A real pickup changes the inventory; the L2 runner must attach that authoritative
// state delta so the enclosing Flow can report pass and be promoted.
const liveCollect = {
  name: 'lib.agent.live_collect',
  steps: [{ op: 'call', action: 'act.inv.collect', args: { radius: 8, filter: 'minecraft:stone' } }],
};
await runtime.call('flow__lib', { op: 'define', args: { program: liveCollect } });
for (let i = 0; i < 3; i++) {
  const picked = await runtime.call('flow__lib', { op: 'test', args: { name: 'lib.agent.live_collect' } });
  if (picked.effectStatus !== 'pass') throw new Error(`live collect reported ${picked.effectStatus}`);
}
const liveCollectPromote = await runtime.call('flow__lib', { op: 'promote', args: { name: 'lib.agent.live_collect' } });
if (liveCollectPromote.effectStatus !== 'pass') throw new Error(`live collect was not promoted: ${JSON.stringify(liveCollectPromote)}`);

// Compact must only shrink the outward report; the pre-compaction delta evidence
// still has to drive the flow effect decision.
await resetHand();
const compactEquip = await runtime.call('flow__run', {
  report: 'compact',
  program: { name: 'lib.agent.compact_equip', steps: [{ op: 'call', action: 'act.inv.equip', args: { item: 'minecraft:stone' } }] },
});
if (compactEquip.effectStatus !== 'pass' || compactEquip.reportMode !== 'compact') throw new Error(`compact equip ${JSON.stringify(compactEquip)}`);
const compactPickup = await runtime.call('flow__run', {
  report: 'compact',
  program: { name: 'lib.agent.compact_pickup', steps: [{ op: 'call', action: 'act.inv.collect', args: { radius: 8, filter: 'minecraft:stone' } }] },
});
if (compactPickup.effectStatus !== 'pass' || compactPickup.reportMode !== 'compact') throw new Error(`compact pickup ${JSON.stringify(compactPickup)}`);

// A nested flow that only binds a variable is still a no-op for the caller.
const inner = { name: 'lib.agent.nested_inner', steps: [{ op: 'let', name: 'x', value: 1 }] };
const outer = { name: 'lib.agent.nested_outer', steps: [{ op: 'call', action: 'lib.agent.nested_inner' }] };
await runtime.call('flow__lib', { op: 'define', args: { program: inner } });
await runtime.call('flow__lib', { op: 'define', args: { program: outer } });
runtime.flow.define(inner);
runtime.flow.define(outer);
for (let i = 0; i < 3; i++) {
  const nested = await runtime.call('flow__run', { program: outer });
  if (nested.effectStatus !== 'no_op') throw new Error(`nested no-action flow reported ${nested.effectStatus}`);
}
const nestedPromote = await runtime.call('flow__lib', { op: 'promote', args: { name: 'lib.agent.nested_outer' } });
if (nestedPromote.effectStatus === 'pass') throw new Error('nested no-action flow was promoted without positive effect');

// Startup alerts and alerts drained by later children are accumulated once; a child
// without alerts must not erase them. The failed assert also exercises finish().
runtime.kernel.alerts.push({ watchId: 'hud-startup', tick: 100, policy: 'notify', reason: 'startup' });
const hudRun = runtime.call('flow__run', {
  program: {
    name: 'lib.agent.hud',
    steps: [{
      op: 'assert', predicate: { op: 'eq', args: [1, 2] }, retries: 3, onFail: 'recover',
      recover: [
        { op: 'call', action: 'obs.look', args: { detail: 'brief' } },
        { op: 'call', action: 'obs.inventory', args: { detail: 'summary' } },
      ],
    }],
  },
});
setTimeout(() => runtime.kernel.alerts.push({ watchId: 'hud-child', tick: 100, policy: 'notify', reason: 'child' }), 10);
const hudResult = await hudRun;
const hudIds = (hudResult.hud?.alerts ?? []).map((a) => a.watchId).sort();
if (hudIds.join(',') !== 'hud-child,hud-startup') throw new Error(`HUD alerts were lost or duplicated: ${JSON.stringify(hudIds)}`);
if (hudResult.effectStatus !== 'unobservable') throw new Error('HUD assert did not report failure');

// Flow assert recovery: a repaired predicate continues; a still-false or unknown predicate
// reports the closed failure pair instead of silently passing. Subflows share the rule.
const recovered = await runtime.call('flow__run', {
  program: {
    name: 'lib.agent.recover_ok',
    steps: [
      { op: 'let', name: 'ready', value: false },
      { op: 'assert', predicate: { var: 'ready' }, onFail: 'recover', recover: [{ op: 'let', name: 'ready', value: true }] },
      { op: 'call', action: 'obs.inventory', args: { detail: 'summary' } },
    ],
  },
});
if (recovered.controlStatus !== 'completed' || recovered.effectStatus !== 'no_op') {
  throw new Error(`recovered assert ${JSON.stringify(recovered)}`);
}
const recoveredFalse = await runtime.call('flow__run', {
  program: {
    name: 'lib.agent.recover_false',
    steps: [{ op: 'assert', predicate: false, onFail: 'recover', recover: [{ op: 'let', name: 'x', value: 1 }] }],
  },
});
if (recoveredFalse.controlStatus !== 'completed' || recoveredFalse.effectStatus !== 'fail' || recoveredFalse.reason !== 'effect_not_observed') {
  throw new Error(`false assert ${JSON.stringify(recoveredFalse)}`);
}
const subUnknownProgram = {
  name: 'lib.agent.sub_unknown',
  steps: [{ op: 'let', name: 'x', value: 1 }],
  postconditions: [{ op: 'not', args: [1] }],
};
runtime.flow.define(subUnknownProgram);
const subUnknown = await runtime.call('flow__run', {
  program: { name: 'lib.agent.outer_unknown', steps: [{ op: 'call', action: 'lib.agent.sub_unknown' }] },
});
if (subUnknown.controlStatus !== 'completed' || subUnknown.effectStatus !== 'unobservable' || subUnknown.reason !== 'insufficient_evidence') {
  throw new Error(`subflow unknown ${JSON.stringify(subUnknown)}`);
}

const budgeted = await runtime.call('flow__run', {
  program: { name: 'lib.agent.budget', budget: { maxSteps: 100 }, steps: [
    { op: 'call', action: 'obs.inventory', args: { detail: 'summary' } },
    { op: 'call', action: 'obs.inventory', args: { detail: 'summary' } },
  ] },
  budget: { maxSteps: 1 },
});
if (budgeted.reason !== 'budget_exceeded') throw new Error(`budget was not applied ${JSON.stringify(budgeted)}`);
// A persisted archive whose record order is A (with v2 active) before B must restart
// as one complete active set. A v2 calls B; neither record order nor version history
// may become an implicit dependency.
const archivePath = `/tmp/opencode/s15-smoke-archive-${process.pid}.json`;
const stats = { uses: 0, pass: 0, fail: 0, unknown: 0, recent: [], repairs: 0, regressions: 0, lastUsedAt: null };
const archive = {
  thresholds: { minUses: 3, minPassRate: 0.6, recentWindow: 5, minRecentPassRate: 0.6 },
  actions: [
    {
      name: 'lib.agent.restart_a', description: 'A', activeVersion: 2, history: [],
      versions: [
        { version: 1, status: 'superseded', program: { name: 'lib.agent.restart_a', steps: [{ op: 'let', name: 'old', value: 1 }] }, stats },
        { version: 2, status: 'active', program: { name: 'lib.agent.restart_a', steps: [{ op: 'call', action: 'lib.agent.restart_b' }] }, stats },
      ],
    },
    {
      name: 'lib.agent.restart_b', description: 'B', activeVersion: 1, history: [],
      versions: [
        { version: 1, status: 'active', program: { name: 'lib.agent.restart_b', steps: [{ op: 'call', action: 'obs.inventory', args: { detail: 'summary' } }] }, stats },
        { version: 2, status: 'draft', program: { name: 'lib.agent.restart_b', params: { newArg: { kind: 'string', required: true } }, steps: [{ op: 'call', action: 'obs.inventory', args: { detail: 'summary' } }] }, stats },
      ],
    },
  ],
};
writeFileSync(archivePath, JSON.stringify(archive));
const restarted = new ResidentRuntime(worldPort, bodyPort, {
  username: 'SmokeBot', actionsPath: archivePath, skillsPath, freshnessMs: 60000,
});
if (!restarted.flow.get('lib.agent.restart_a') || !restarted.flow.get('lib.agent.restart_b') || restarted.registry.list().length !== 15) {
  throw new Error('A->B archive restart did not sync both active definitions on fixed 15-tool surface');
}
const rejectedPromote = await restarted.call('flow__lib', { op: 'promote', args: { name: 'lib.agent.restart_b', version: 2 } });
if (rejectedPromote.effectStatus === 'pass') throw new Error('B v2 with an unpassed required argument was promoted');
if (restarted.library.active('lib.agent.restart_b')?.version !== 1) throw new Error('failed promote changed the active B version');
await restarted.stop();

const draftInner = { name: 'lib.agent.draft_inner', steps: [{ op: 'let', name: 'x', value: 1 }] };
const draftOuter = { name: 'lib.agent.draft_outer', steps: [{ op: 'call', action: 'lib.agent.draft_inner' }] };
await runtime.call('flow__lib', { op: 'define', args: { program: draftInner } });
const rejectedDraft = await runtime.call('flow__lib', { op: 'define', args: { program: draftOuter } });
if (rejectedDraft.effectStatus !== 'unobservable') throw new Error('draft-to-draft dependency was accepted');

await runtime.stop();
console.log('S15 PASS', JSON.stringify({ tools: names.length, bytes: listPayloadBytes, look: look.data?.detail, flow: flow.effectStatus }));
