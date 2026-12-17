import assert from 'node:assert/strict';
import { at, pos, resultIs, set, until } from './arena.mjs';

const tools = [
  'obs__look', 'obs__query', 'act__nav', 'act__block', 'act__inv', 'act__work', 'act__farm', 'act__entity', 'body__motion',
  'body__hand', 'body__window', 'body__session', 'watch', 'flow__run', 'flow__lib', 'memory', 'knowledge',
];
const target = pos(0, 0, 2);
const stone = 'minecraft:stone';
const air = 'minecraft:air';
const call = async (a, name, args) => (await a.bridge()).call(name, args);
const op = (a, name, operation, args, extra) => call(a, name, { op: operation, args, ...extra });
const lib = (a, operation, args) => op(a, 'flow__lib', operation, args);
const makeFlow = (id, steps) => ({ name: `lib.agent.fixture_${id}`, steps });
const place = { op: 'call', action: 'act.block.place', args: { target: at(target), block: stone, autoApproach: false } };
const readOnly = [{ op: 'let', name: 'hp', value: { query: { kind: 'self', field: 'hp' } } }];
const error = (result) => {
  assert.equal(result.controlStatus, 'blocked', JSON.stringify(result));
  assert.equal(result.reason, 'precondition_failed', JSON.stringify(result));
  assert(Number.isInteger(result.hud.tick));
};

export const mcp = [
  { id: 'MCP-01', title: 'The real MCP list has the 17 fixed tools within descriptor budgets', async run(a) {
    const reply = await (await a.bridge()).list();
    assert.deepEqual(reply.tools.map((tool) => tool.name), tools);
    assert(Buffer.byteLength(JSON.stringify(reply), 'utf8') <= 12000);
    assert(reply.tools.every((tool) => !tool.name.includes('.') && tool.description.length <= 320));
  } },
  { id: 'MCP-02', title: 'Legacy aliases are rejected across the bridge without world changes', async run(a) {
    await a.commands(set(target, stone), a.equip('hotbar.0', 'minecraft:iron_pickaxe'));
    for (const name of ['obs.look', 'obs__inventory', 'act.block.mine', 'act__block__mine',
      'lib.std.blueprint3d', 'lib__std__blueprint3d', 'body.window.return_cursor', 'body__window__return_cursor', 'skill']) {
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
  { id: 'MCP-08', title: 'knowledge(op="spec") serves built-in Flow IR spec and knowledge.list stays user-only', async run(a) {
    const spec = await op(a, 'knowledge', 'spec');
    resultIs(spec, 'pass');
    for (const section of ['FlowProgram', 'Session Rule:', 'act.block.mine(', 'act.work.trade(']) {
      assert(spec.data.text.includes(section), section);
    }
    const list = await op(a, 'knowledge', 'list');
    resultIs(list, 'pass');
    assert(list.data.entries.every((e) => e.content === undefined && e.id !== 'flow-ir-spec'));
  } },
  { id: 'MCP-09', title: 'Global knowledge persists entries and world memory saves coordinates + notes per save', async run(a) {
    const entry = { id: 'fixture-persisted', title: 'Check stone', when: 'placing blocks', content: 'Check target before placing stone.' };
    resultIs(await op(a, 'knowledge', 'put', entry), 'pass');
    assert.equal((await op(a, 'knowledge', 'get', { id: entry.id })).data.entry.content, entry.content);
    const saved = await a.readPersistedKnowledge();
    assert(saved.some((k) => k.id === entry.id && k.content === entry.content));

    const mem = await op(a, 'memory', 'put', { id: 'arena-center', title: 'Arena Center', tags: ['base'], note: 'Test arena spot', capture: 'auto' });
    resultIs(mem, 'pass');
    const listed = await op(a, 'memory', 'list', { tags: ['base'] });
    resultIs(listed, 'pass');
    assert(listed.data.memories.some((m) => m.id === 'arena-center'));
    const fetched = await op(a, 'memory', 'get', { id: 'arena-center' });
    resultIs(fetched, 'pass');
    assert.equal(fetched.data.entry.note, 'Test arena spot');
    resultIs(await op(a, 'memory', 'delete', { id: 'arena-center' }), 'pass');
  } },
  { id: 'MCP-10', title: 'flow__lib define activates immediately for direct and nested execution and remove deletes it', async run(a) {
    const program = makeFlow('direct', [place]);
    const { name } = program;
    resultIs(await lib(a, 'define', { program }), 'pass');
    await a.commands(a.equip('hotbar.0', stone, 2));
    for (const request of [{ name }, { program: { steps: [{ op: 'call', action: name }] } }]) {
      await a.commands(set(target, air));
      resultIs(await call(a, 'flow__run', request), 'pass');
      await a.verifyBlock(target, stone);
    }
    resultIs(await lib(a, 'remove', { name }), 'pass');
    error(await call(a, 'flow__run', { name }));
  } },
  { id: 'MCP-15', title: 'Removing or breaking a required child cannot invalidate an active caller', async run(a) {
    const child = { ...makeFlow('dependency', [place]), params: { old: { kind: 'string', required: true } } };
    const parent = makeFlow('dependent', [{ op: 'call', action: child.name, args: { old: 'kept' } }]);
    resultIs(await lib(a, 'define', { program: child }), 'pass');
    resultIs(await lib(a, 'define', { program: parent }), 'pass');
    error(await lib(a, 'remove', { name: child.name }));
    const revised = { ...child, params: { replacement: { kind: 'string', required: true } } };
    error(await lib(a, 'define', { program: revised }));
    await a.commands(a.equip('hotbar.0', stone), set(target, air));
    resultIs(await call(a, 'flow__run', { name: parent.name }), 'pass');
    await a.verifyBlock(target, stone);
    resultIs(await lib(a, 'remove', { name: parent.name }), 'pass');
    resultIs(await lib(a, 'remove', { name: child.name }), 'pass');
  } },
  { id: 'MCP-16', title: 'An active session rule prevents removing its reflex Flow', async run(a) {
    const program = makeFlow('session_reflex', [place]);
    const { name } = program;
    const id = 'fixture.removal';
    resultIs(await lib(a, 'define', { program }), 'pass');
    try {
      resultIs(await op(a, 'watch', 'add', { id, spec: {
        kind: 'session', when: false, repeat: 'untilReset', resetWhen: true, onTrigger: 'runFlow', ifBusy: 'keepRunning', flow: name,
      } }), 'pass');
      const refused = await lib(a, 'remove', { name });
      error(refused);
      assert.match(refused.reasonDetail, /required by a session rule/);
    } finally {
      resultIs(await op(a, 'watch', 'remove', { id }), 'pass');
    }
    resultIs(await lib(a, 'remove', { name }), 'pass');
    error(await call(a, 'flow__run', { name }));
  } },
  { id: 'MCP-17', title: 'Flow define/remove and bridge reconnect leave tools/list byte-identical', async run(a) {
    const bridge = await a.bridge();
    const baseline = JSON.stringify(await bridge.list());
    const program = makeFlow('tool_list', [place]);
    const { name } = program;
    resultIs(await lib(a, 'define', { program, scope: 'session' }), 'pass');
    assert.equal(JSON.stringify(await bridge.list()), baseline);
    resultIs(await lib(a, 'define', { program: { ...program, description: 'revised' }, scope: 'global' }), 'pass');
    assert.equal(JSON.stringify(await bridge.list()), baseline);
    resultIs(await lib(a, 'remove', { name, scope: 'session' }), 'pass');
    resultIs(await lib(a, 'remove', { name, scope: 'global' }), 'pass');
    assert.equal(JSON.stringify(await bridge.list()), baseline);
    assert.equal(bridge.toolChanges(), 0);
    await bridge.reconnect();
    assert.equal(JSON.stringify(await bridge.list()), baseline);
    resultIs(await call(a, 'obs__look', { detail: 'brief' }), 'pass');
    assert.equal(bridge.toolChanges(), 0);
  } },
  { id: 'MCP-18', title: 'A new Resident reloads global flows, global knowledge, and world memory while dropping session flows', async run(a) {
    const note = { id: 'fixture-restarted', title: 'Stone rule', when: 'building', content: 'Use stone after checking the marked cell.' };
    const globalProg = makeFlow('restart_global', [place]);
    const sessionProg = makeFlow('restart_session', readOnly);
    resultIs(await lib(a, 'define', { program: globalProg, scope: 'global' }), 'pass');
    resultIs(await lib(a, 'define', { program: sessionProg, scope: 'session' }), 'pass');
    resultIs(await op(a, 'knowledge', 'put', note), 'pass');
    resultIs(await op(a, 'memory', 'put', { id: 'restart-spot', title: 'Restart spot', note: 'Persisted in SQLite', capture: 'none' }), 'pass');
    const store = a.store;
    const before = await (await a.bridge()).list();
    const bridge = await a.restartRuntime();
    assert.notEqual(a.store, store);
    assert.deepEqual(await bridge.list(), before);
    assert.equal((await op(a, 'knowledge', 'get', { id: note.id })).data.entry.content, note.content);
    assert.equal((await op(a, 'memory', 'get', { id: 'restart-spot' })).data.entry.note, 'Persisted in SQLite');
    assert.equal((await lib(a, 'inspect', { name: globalProg.name })).data.flow.scope, 'global');
    error(await lib(a, 'inspect', { name: sessionProg.name }));
    await a.commands(set(target, air), a.equip('hotbar.0', stone, 2));
    await bridge.withPeer(async (peerCall) => {
      resultIs(await peerCall('flow__run', { name: globalProg.name }), 'pass');
      const seen = await op(a, 'obs__query', 'inspect', { target: at(target) });
      resultIs(seen, 'pass');
      assert.equal(seen.data.block.id, stone);
      await a.verifyBlock(target, stone);
    });
    assert.equal(a.count(stone), 1);
  } },
];
