import assert from 'node:assert/strict';
import { at, pos, resultIs, set, until } from './arena.mjs';

const tools = [
  'obs__look', 'obs__query', 'act__nav', 'act__block', 'act__inv', 'act__work', 'act__farm', 'body__motion',
  'body__hand', 'body__window', 'body__session', 'watch', 'flow__run', 'flow__lib', 'skill',
];
const target = pos(0, 0, 2);
const stone = 'minecraft:stone';
const air = 'minecraft:air';
const call = async (a, name, args) => (await a.bridge()).call(name, args);
const op = (a, name, operation, args, extra) => call(a, name, { op: operation, args, ...extra });
const lib = (a, operation, args) => op(a, 'flow__lib', operation, args);
const draft = (id, steps) => ({ name: `lib.agent.fixture_${id}`, steps });
const place = { op: 'call', action: 'act.block.place', args: { target: at(target), block: stone, autoApproach: false } };
const readOnly = [{ op: 'let', name: 'hp', value: { query: { kind: 'self', field: 'hp' } } }];
export const strictGateCases = new Set(['MCP-10', 'MCP-11', 'MCP-13', 'MCP-14', 'MCP-15', 'MCP-16', 'MCP-17', 'MCP-18']);
const error = (result) => {
  assert.equal(result.controlStatus, 'blocked', JSON.stringify(result));
  assert.equal(result.reason, 'precondition_failed', JSON.stringify(result));
  assert(Number.isInteger(result.hud.tick));
};

async function train(a, name, args = {}) {
  await a.commands(a.equip('hotbar.0', stone, 3));
  for (let i = 0; i < 3; i++) {
    await a.commands(set(target, air));
    resultIs(await lib(a, 'test', { name, ...args }), 'pass');
    await a.verifyBlock(target, stone);
  }
}

async function defineActive(a, program, params) {
  const { name } = program;
  resultIs(await lib(a, 'define', { program, draft: true }), 'pass');
  await train(a, name, { params });
  resultIs(await lib(a, 'promote', { name }), 'pass');
}

export const mcp = [
  { id: 'MCP-01', title: 'The real MCP list has the 15 fixed tools within descriptor budgets', async run(a) {
    const reply = await (await a.bridge()).list();
    assert.deepEqual(reply.tools.map((tool) => tool.name), tools);
    assert(Buffer.byteLength(JSON.stringify(reply), 'utf8') <= 12000);
    assert(reply.tools.every((tool) => !tool.name.includes('.') && tool.description.length <= 320));
  } },
  { id: 'MCP-02', title: 'Legacy aliases are rejected across the bridge without world changes', async run(a) {
    await a.commands(set(target, stone), a.equip('hotbar.0', 'minecraft:iron_pickaxe'));
    for (const name of ['obs.look', 'obs__inventory', 'act.block.mine', 'act__block__mine',
      'lib.std.blueprint3d', 'lib__std__blueprint3d', 'body.window.return_cursor', 'body__window__return_cursor']) {
      error(await call(a, name, { target: at(target) }));
    }
    await a.verifyBlock(target, stone);
    assert.equal(a.store.window.value.windowId, 0);
    assert.equal(a.store.self.value.mainHand?.meta?.damage ?? 0, 0);
  } },
  { id: 'MCP-03', title: 'Invalid envelopes and arguments get only the resolved operation signature', async run(a) {
    await a.commands(set(target, stone), a.equip('hotbar.0', 'minecraft:iron_pickaxe'));
    for (const payload of [{}, { op: 'not_an_op' }, { op: 'mine', args: { target: at(target) }, typo: true }]) {
      error(await call(a, 'act__block', payload));
    }
    const invalid = await op(a, 'act__block', 'mine', { target: at(target), typo: true });
    error(invalid);
    assert.equal(invalid.data.op, 'act.block.mine');
    assert.match(invalid.data.signature, /^act\.block\.mine\(/);
    assert(!invalid.data.signature.includes('act.block.place('));
    assert.match(invalid.reasonDetail, /args\.typo/);
    await a.verifyBlock(target, stone);
  } },
  { id: 'MCP-04', title: 'Report mode is top-level only and read-only tools ignore it', async run(a) {
    await a.commands(a.equip('hotbar.0', stone, 2));
    error(await op(a, 'act__block', 'place', { target: at(target), block: stone, report: 'compact' }));
    await a.verifyBlock(target, air);
    const action = await op(a, 'act__block', 'place', { target: at(target), block: stone }, { report: 'compact' });
    resultIs(action, 'pass');
    assert.equal(action.reportMode, 'compact');
    await a.verifyBlock(target, stone);
    const flow = await call(a, 'flow__run', { program: { steps: readOnly }, report: 'compact' });
    resultIs(flow, 'no_op');
    assert.equal(flow.reportMode, 'compact');
    const observed = await call(a, 'obs__look', { detail: 'brief', report: 'compact' });
    resultIs(observed, 'pass');
    assert.equal(observed.reportMode, undefined);
  } },
  { id: 'MCP-05', title: 'Malformed cell and block variants return precise field diagnostics', async run(a) {
    for (const [operation, args, diagnostic] of [
      ['mine', { target: at([1, 2]) }, /pos must have at least 3/],
      ['place', { target: at(target), block: { id: '' } }, /id must be non-empty/],
    ]) {
      const result = await op(a, 'act__block', operation, args);
      error(result);
      assert.match(result.reasonDetail, diagnostic);
      assert.doesNotMatch(result.reasonDetail.split('\nsignature:')[0], /"self"/);
    }
    await a.verifyBlock(target, air);
  } },
  { id: 'MCP-06', title: 'Trade validates the target variant and rejects conflicting entity selectors', async run(a) {
    for (const args of [{ target: at(target), index: 0 },
      { target: { kind: 'entity', id: 42 }, entityId: 42, index: 0 }]) {
      const result = await op(a, 'act__work', 'trade', args);
      error(result);
      assert.equal(result.data.op, 'act.work.trade');
    }
    assert.equal(a.store.window.value.windowId, 0);
  } },
  { id: 'MCP-07', title: 'MCP argument errors do not scan the shell or acknowledge a safety intervention', async run(a) {
    const look = () => call(a, 'obs__look', { detail: 'brief' });
    const dirt = 'minecraft:dirt';
    try {
      await a.commands(set(target, dirt), 'gamerule naturalRegeneration false');
      await look();
      await a.commands(`damage ${a.username} 17 minecraft:generic`);
      await until(() => a.store.self?.value.hp === 3 && !a.activeStep(), 'idle after low-health reflex');
      const snapshot = a.world.snapshot;
      let scans = 0;
      a.world.snapshot = (...args) => { scans++; return snapshot.apply(a.world, args); };
      try {
        error(await op(a, 'act__block', 'mine', { target: at(target), typo: true }));
        assert.equal(scans, 0);
      } finally { a.world.snapshot = snapshot; }
      const mine = () => op(a, 'act__block', 'mine', { target: at(target), autoApproach: false });
      resultIs(await mine(), 'unobservable', 'stale_intent');
      await a.verifyBlock(target, dirt);
      resultIs(await mine(), 'pass');
    } finally {
      await a.commands('gamerule naturalRegeneration true',
        `effect give ${a.username} minecraft:instant_health 1 4 true`);
      await until(() => a.store.self?.value.hp === 20, 'healed after MCP validation fixture');
      await look();
    }
  } },
  { id: 'MCP-08', title: 'Skill list returns metadata and read returns the built-in Flow IR and tool signatures', async run(a) {
    const list = await op(a, 'skill', 'list');
    resultIs(list, 'pass');
    assert(list.data.skills.every((skill) => skill.text === undefined));
    assert(list.data.skills.some((skill) => skill.name === 'flow-ir-spec' && skill.builtin));
    const read = await op(a, 'skill', 'read', { name: 'flow-ir-spec' });
    resultIs(read, 'pass');
    for (const section of ['FlowProgram', 'Session Survival Rule', 'act.block.mine(', 'act.work.trade(']) {
      assert(read.data.text.includes(section), section);
    }
  } },
  { id: 'MCP-09', title: 'The bridge rejects built-in skill replacement and persists only user skills', async run(a) {
    const builtIn = { name: 'flow-ir-spec' };
    const original = await op(a, 'skill', 'read', builtIn);
    error(await op(a, 'skill', 'write', { ...builtIn, text: 'fixture override' }));
    assert.deepEqual((await op(a, 'skill', 'read', builtIn)).data, original.data);
    const note = { name: 'fixture-persisted', text: 'Check the target before placing stone.' };
    resultIs(await op(a, 'skill', 'write', note), 'pass');
    assert.equal((await op(a, 'skill', 'read', { name: note.name })).data.text, note.text);
    const saved = await a.readPersistedSkills();
    assert(saved.some((skill) => skill.name === note.name && skill.text === note.text));
    assert(!saved.some((skill) => skill.name === builtIn.name));
  } },
  { id: 'MCP-10', title: 'Three real effects promote an archived draft for direct and nested execution', async run(a) {
    const program = draft('promotion', [place]);
    const { name } = program;
    resultIs(await lib(a, 'define', { program, draft: true }), 'pass');
    error(await call(a, 'flow__run', { name }));
    await a.commands(a.equip('hotbar.0', stone, 5));
    for (let i = 0; i < 3; i++) {
      await a.commands(set(target, air));
      const result = await lib(a, 'test', { name });
      resultIs(result, 'pass');
      assert.equal(result.data.gate.activate, i === 2);
      assert.equal(result.data.gate.stats.pass, i + 1);
      await a.verifyBlock(target, stone);
    }
    resultIs(await lib(a, 'promote', { name }), 'pass');
    for (const request of [{ name }, { program: { steps: [{ op: 'call', action: name }] } }]) {
      await a.commands(set(target, air));
      resultIs(await call(a, 'flow__run', request), 'pass');
      await a.verifyBlock(target, stone);
    }
    assert.equal(a.count(stone), 0);
  } },
  { id: 'MCP-11', title: 'Three no-op draft runs cannot unlock promotion', async run(a) {
    const program = draft('noop', readOnly);
    const { name } = program;
    resultIs(await lib(a, 'define', { program, draft: true }), 'pass');
    for (let i = 0; i < 3; i++) {
      const result = await lib(a, 'test', { name });
      resultIs(result, 'no_op');
      assert.equal(result.data.gate.activate, false);
      assert.equal(result.data.gate.stats.unknown, i + 1);
      assert.equal(result.data.gate.stats.pass, 0);
    }
    error(await lib(a, 'promote', { name }));
    error(await call(a, 'flow__run', { name }));
  } },
  { id: 'MCP-12', title: 'Archived test rejects injected inline programs without changing its stats', async run(a) {
    const program = draft('inline', readOnly);
    const { name } = program;
    resultIs(await lib(a, 'define', { program, draft: true }), 'pass');
    const before = await lib(a, 'inspect', { name });
    resultIs(before, 'pass');
    const rejected = await lib(a, 'test', { name, program: { steps: [place] } });
    error(rejected);
    assert.match(rejected.reasonDetail, /args\.program/);
    assert.deepEqual((await lib(a, 'inspect', { name })).data, before.data);
    await a.verifyBlock(target, air);
  } },
  { id: 'MCP-13', title: 'Inline Flow does not alter archive stats and a named parent is counted once', async run(a) {
    const child = draft('account_child', [place]);
    const parent = draft('account_parent', [{ op: 'call', action: child.name }]);
    for (const program of [child, parent]) await defineActive(a, program);
    const uses = async (name) => (await lib(a, 'inspect', { name })).data.version.stats.uses;
    const before = [await uses(child.name), await uses(parent.name)];
    await a.commands(a.equip('hotbar.0', stone, 2), set(target, air));
    resultIs(await call(a, 'flow__run', { program: parent }), 'pass');
    await a.verifyBlock(target, stone);
    assert.deepEqual([await uses(child.name), await uses(parent.name)], before);
    await a.commands(set(target, air));
    resultIs(await call(a, 'flow__run', { name: parent.name }), 'pass');
    await a.verifyBlock(target, stone);
    assert.deepEqual([await uses(child.name), await uses(parent.name)], [before[0], before[1] + 1]);
  } },
  { id: 'MCP-14', title: 'Two failed runs flag the upgraded Flow and rollback restores the earlier version', async run(a) {
    const v1 = draft('rollback', [place]);
    const { name } = v1;
    const v2 = { ...v1, params: { fail: { kind: 'boolean', default: false } }, steps: [
      { op: 'assert', predicate: { op: 'not', args: [{ var: 'fail' }] } }, place,
    ] };
    await defineActive(a, v1);
    resultIs(await lib(a, 'define', { program: v2, draft: true }), 'pass');
    await train(a, name, { version: 2 });
    resultIs(await lib(a, 'promote', { name, version: 2 }), 'pass');
    await a.commands(set(target, air));
    for (let i = 0; i < 2; i++) {
      resultIs(await call(a, 'flow__run', { name, params: { fail: true } }), 'fail', 'effect_not_observed');
      assert.equal((await lib(a, 'inspect', { name })).data.action.rollbackRequired?.version, i === 1 ? 2 : undefined);
    }
    await a.verifyBlock(target, air);
    resultIs(await lib(a, 'rollback', { name }), 'pass');
    const archive = (await lib(a, 'inspect', { name })).data;
    assert.equal(archive.version.version, 1);
    assert.deepEqual(archive.action.versions.map((v) => v.status), ['active', 'broken']);
    await a.commands(a.equip('hotbar.0', stone));
    resultIs(await call(a, 'flow__run', { name }), 'pass');
    await a.verifyBlock(target, stone);
  } },
  { id: 'MCP-15', title: 'Retiring or replacing a required child cannot invalidate the active caller', async run(a) {
    const child = { ...draft('dependency', [place]), params: { old: { kind: 'string', required: true } } };
    const parent = draft('dependent', [{ op: 'call', action: child.name, args: { old: 'kept' } }]);
    await defineActive(a, child, { old: 'kept' });
    await defineActive(a, parent);
    const name = child.name;
    error(await lib(a, 'retire', { name }));
    const revised = { ...child, params: { replacement: { kind: 'string', required: true } } };
    resultIs(await lib(a, 'define', { program: revised, draft: true }), 'pass');
    await train(a, name, { version: 2, params: { replacement: 'new' } });
    error(await lib(a, 'promote', { name, version: 2 }));
    assert.equal((await lib(a, 'inspect', { name })).data.action.activeVersion, 1);
    assert.equal((await lib(a, 'inspect', { name: parent.name })).data.action.activeVersion, 1);
    await a.commands(a.equip('hotbar.0', stone), set(target, air));
    resultIs(await call(a, 'flow__run', { name: parent.name }), 'pass');
    await a.verifyBlock(target, stone);
  } },
  { id: 'MCP-16', title: 'An active session rule prevents retirement of its reflex Flow', async run(a) {
    const program = draft('session_reflex', [place]);
    const { name } = program;
    const id = 'fixture.retirement';
    await defineActive(a, program);
    try {
      resultIs(await op(a, 'watch', 'add', { id, spec: {
        kind: 'session', when: false, rearm: true, response: { kind: 'reflex', flow: name, whenBusy: 'notify' },
      } }), 'pass');
      const refused = await lib(a, 'retire', { name });
      error(refused);
      assert.match(refused.reasonDetail, /required by a session rule/);
    } finally {
      resultIs(await op(a, 'watch', 'remove', { id }), 'pass');
    }
    resultIs(await lib(a, 'retire', { name }), 'pass');
    error(await call(a, 'flow__run', { name }));
  } },
  { id: 'MCP-17', title: 'A Flow lifecycle and a new stdio session leave tools/list byte-identical', async run(a) {
    const bridge = await a.bridge();
    const baseline = JSON.stringify(await bridge.list());
    const program = draft('tool_list', [place]);
    const { name } = program;
    await defineActive(a, program);
    resultIs(await lib(a, 'define', { program: { ...program, description: 'revised' }, draft: true }), 'pass');
    await train(a, name, { version: 2 });
    for (const [operation, active] of [['promote', 2], ['rollback', 1], ['retire', null]]) {
      resultIs(await lib(a, operation, { name }), 'pass');
      assert.equal((await lib(a, 'inspect', { name })).data.action.activeVersion, active);
      assert.equal(JSON.stringify(await bridge.list()), baseline);
    }
    assert.equal(bridge.toolChanges(), 0);
    await bridge.reconnect();
    assert.equal(JSON.stringify(await bridge.list()), baseline);
    resultIs(await call(a, 'obs__look', { detail: 'brief' }), 'pass');
    assert.equal(bridge.toolChanges(), 0);
  } },
  { id: 'MCP-18', title: 'A new Resident reloads active actions and skills and serves the same body', async run(a) {
    const note = { name: 'fixture-restarted', text: 'Use stone after checking the marked cell.' };
    const program = draft('restart', [place]);
    await defineActive(a, program);
    resultIs(await op(a, 'skill', 'write', note), 'pass');
    const store = a.store;
    const before = await (await a.bridge()).list();
    const bridge = await a.restartRuntime();
    assert.notEqual(a.store, store);
    assert.deepEqual(await bridge.list(), before);
    assert.equal((await op(a, 'skill', 'read', { name: note.name })).data.text, note.text);
    assert.equal((await lib(a, 'inspect', { name: program.name })).data.action.activeVersion, 1);
    await a.commands(set(target, air), a.equip('hotbar.0', stone, 2));
    await bridge.withPeer(async (peerCall) => {
      resultIs(await peerCall('flow__run', { name: program.name }), 'pass');
      const seen = await op(a, 'obs__query', 'inspect', { target: at(target) });
      resultIs(seen, 'pass');
      assert.equal(seen.data.block.id, stone);
      await a.verifyBlock(target, stone);
    });
    assert.equal(a.count(stone), 1);
  } },
];
