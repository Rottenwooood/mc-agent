import net from 'node:net';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { ActionResult, MaybeFact, WorldPort, WorldSnapshot } from '@mc-agent/schema';
import { MCP_TOOLS, OP_CATALOG, formatAllOpSignatures, validateMcpCall } from '@mc-agent/schema';
import { StaticValidator } from '@mc-agent/flow';
import { ResidentRuntime } from '../../apps/agent/src/runtime.js';
import { startResident } from '../../apps/agent/src/resident.js';
import { emptySnapshot, fact, selfState } from '../helpers/fakePort.js';
import { FakeBodyPort } from '../helpers/fakeBody.js';

const EXPECTED_TOOLS = [
  'obs__look',
  'obs__query',
  'act__nav',
  'act__block',
  'act__inv',
  'act__work',
  'act__farm',
  'body__motion',
  'body__hand',
  'body__window',
  'body__session',
  'watch',
  'flow__run',
  'flow__lib',
  'skill',
];

function makeRuntime(tag: string) {
  const actionsPath = `/tmp/opencode/p4c-${tag}-actions-${process.pid}.json`;
  const skillsPath = `/tmp/opencode/p4c-${tag}-skills-${process.pid}.json`;
  rmSync(actionsPath, { force: true });
  rmSync(skillsPath, { force: true });
  let tick = 100;
  let inv = [{ invSlot: 0, item: 'minecraft:stone', count: 4 }];
  const self = selfState({ pos: [0.5, 64, 0.5], feetCell: [0, 64, 0], mainHand: null });
  const listeners = new Set<(frame: unknown) => void>();
  let ended = false;
  const worldPort = {
    async health() { return { ok: true, serverTick: tick, mc: '1.20.1', modVersion: 'test', epoch: 1, seq: 1 }; },
    async tags() { return fact({ blocks: {}, entities: {}, items: {} }); },
    async snapshot(): Promise<MaybeFact<WorldSnapshot>> {
      return fact(emptySnapshot({
        serverTick: tick,
        self: { ...self },
        inventory: inv.map((s) => ({ ...s })),
        window: { windowId: 0, type: 'minecraft:inventory', carried: null, slots: [] },
        entities: [{ id: 42, type: 'minecraft:villager', pos: [1.5, 64, 0.5], vel: [0, 0, 0], yaw: 0, pitch: 0 }],
        blocks: [
          { pos: [0, 63, 0], spec: { id: 'minecraft:stone' }, solid: true, exposed: true },
          { pos: [1, 64, 0], spec: { id: 'minecraft:air' }, solid: false, exposed: true },
        ],
      }), tick);
    },
    async events() { return { cursor: { epoch: 1, seq: 1 }, hasMore: false, events: [] }; },
    async *stream(_cursor?: unknown, signal?: AbortSignal) {
      while (!ended && !signal?.aborted) {
        const next = await new Promise<unknown>((resolve) => {
          const onAbort = () => resolve(undefined);
          signal?.addEventListener('abort', onAbort, { once: true });
          listeners.add((f) => {
            signal?.removeEventListener('abort', onAbort);
            resolve(f);
          });
        });
        if (next === undefined) break;
        yield next as never;
      }
    },
    async raycast() { return fact({ block: undefined }, tick); },
    async recipes() { return fact({ recipes: [], fuelTicks: {} }, tick); },
  } as unknown as WorldPort;
  const pushTick = (nextTick: number) => {
    tick = nextTick;
    for (const l of [...listeners]) {
      listeners.delete(l);
      l({ kind: 'self_tick', tick, dimension: 'minecraft:overworld', self: { ...self } });
    }
  };
  const closeStream = () => {
    ended = true;
    for (const l of [...listeners]) {
      listeners.delete(l);
      l(undefined);
    }
  };
  const bodyPort = new FakeBodyPort();
  const origSelect = bodyPort.hand.select.bind(bodyPort.hand);
  bodyPort.hand.select = async (slot: number, opts) => {
    const r = await origSelect(slot, opts);
    const match = inv.find((s) => s.invSlot === slot);
    self.mainHand = match ? { item: match.item, count: match.count } : null;
    pushTick(++tick);
    return r;
  };
  const runtime = new ResidentRuntime(worldPort, bodyPort, {
    username: 'Phase4CBot', actionsPath, skillsPath, autoJoin: false, freshnessMs: 60000,
  });
  return { runtime, bodyPort, actionsPath, skillsPath, pushTick, closeStream };
}

describe('Phase 4C: 15-tool MCP surface & single-source contract', () => {
  it('exposes exactly the 15 fixed tools within byte and description budgets and rejects legacy names', async () => {
    const { runtime, bodyPort, closeStream } = makeRuntime('surface');
    await runtime.start();
    try {
      const tools = runtime.registry.list();
      expect(tools.map((t) => t.name)).toEqual(EXPECTED_TOOLS);
      expect(MCP_TOOLS.map((t) => t.name)).toEqual(EXPECTED_TOOLS);

      const listJson = JSON.stringify({
        tools: tools.map((t) => ({ name: t.name, title: t.title, description: t.description, inputSchema: t.inputSchema })),
      });
      expect(Buffer.byteLength(listJson, 'utf8')).toBeLessThanOrEqual(12000);

      for (const t of tools) {
        expect((t.description ?? '').length).toBeLessThanOrEqual(320);
        expect(t.name).not.toContain('.');
      }

      const workTool = tools.find((t) => t.name === 'act__work')!;
      expect(workTool.description).toContain('smelt_load (input/fuel/mode/watch)');
      expect(workTool.description).toContain('{"op":"trade","args":{"target":{"kind":"entity","id":42},"index":0}}');
      expect(tools.find((t) => t.name === 'flow__run')!.description).toContain('lib.std.*');

      const legacyCalls = [
        'obs.look',
        'obs__inventory',
        'act.block.mine',
        'act__block__mine',
        'lib.std.blueprint3d',
        'lib__std__blueprint3d',
        'body.window.return_cursor',
        'body__window__return_cursor',
      ];
      bodyPort.calls.length = 0;
      for (const legacy of legacyCalls) {
        const res = await runtime.call(legacy, {}) as ActionResult;
        expect(res.controlStatus).toBe('blocked');
        expect(res.reason).toBe('precondition_failed');
        expect(res.hud?.tick).toBeGreaterThanOrEqual(100);
      }
      expect(bodyPort.calls).toEqual([]);
    } finally {
      closeStream();
      await runtime.stop();
    }
  });

  it('keeps tools/list invariant and emits zero tools_changed across flow lifecycle and reconnect', async () => {
    const { runtime, closeStream } = makeRuntime('invariant');
    const sockPath = `/tmp/opencode/p4c-sock-${process.pid}.sock`;
    rmSync(sockPath, { force: true });
    await runtime.start();
    const server = await startResident({ runtime, sockPath, startRuntime: false });
    const rpc = (op: string, extra: Record<string, unknown> = {}) => new Promise<{ messages: unknown[] }>((resolve, reject) => {
      const sock = net.connect(sockPath);
      let buf = '';
      const messages: unknown[] = [];
      sock.on('connect', () => {
        sock.write(JSON.stringify({ id: 1, op, ...extra }) + '\n');
      });
      sock.on('data', (chunk) => {
        buf += chunk.toString();
        const lines = buf.split('\n');
        buf = lines.pop() ?? '';
        for (const l of lines) {
          if (!l.trim()) continue;
          const m = JSON.parse(l);
          messages.push(m);
          if (m.id === 1) {
            setTimeout(() => { sock.end(); resolve({ messages }); }, 30);
          }
        }
      });
      sock.on('error', reject);
    });

    let sockClient: net.Socket | undefined;
    try {
      const baselineTools = JSON.stringify(runtime.registry.list().map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema })));
      sockClient = net.connect(sockPath);
      const events: Array<{ op?: string }> = [];
      let sbuf = '';
      sockClient.on('data', (d) => {
        sbuf += d.toString();
        const lines = sbuf.split('\n');
        sbuf = lines.pop() ?? '';
        for (const l of lines) if (l.trim()) events.push(JSON.parse(l));
      });
      sockClient.write(JSON.stringify({ id: 10, op: 'list' }) + '\n');
      await new Promise((r) => setTimeout(r, 40));

      const prog = {
        name: 'lib.agent.equip_stone_fixed',
        description: 'Equip stone',
        params: { item: { kind: 'string', required: true } },
        steps: [{ op: 'call', action: 'act.inv.equip', args: { item: { var: 'item' } } }],
      };
      const progV2 = {
        ...prog,
        params: { block: { kind: 'string', required: true } },
        steps: [{ op: 'call', action: 'act.inv.equip', args: { item: { var: 'block' } } }],
      };

      expect((await runtime.call('flow__lib', { op: 'define', args: { program: prog } }) as ActionResult).effectStatus).toBe('pass');
      for (let i = 0; i < 3; i++) {
        await runtime.call('body__hand', { op: 'select', args: { slot: 1 } });
        await runtime.call('flow__lib', { op: 'test', args: { name: prog.name, params: { item: 'minecraft:stone' } } });
      }
      expect((await runtime.call('flow__lib', { op: 'promote', args: { name: prog.name } }) as ActionResult).effectStatus).toBe('pass');

      expect((await runtime.call('flow__lib', { op: 'define', args: { program: progV2 } }) as ActionResult).effectStatus).toBe('pass');
      for (let i = 0; i < 3; i++) {
        await runtime.call('body__hand', { op: 'select', args: { slot: 1 } });
        await runtime.call('flow__lib', { op: 'test', args: { name: prog.name, version: 2, params: { block: 'minecraft:stone' } } });
      }
      expect((await runtime.call('flow__lib', { op: 'promote', args: { name: prog.name, version: 2 } }) as ActionResult).effectStatus).toBe('pass');
      expect((await runtime.call('flow__lib', { op: 'rollback', args: { name: prog.name, reason: 'revert' } }) as ActionResult).effectStatus).toBe('pass');
      expect((await runtime.call('flow__lib', { op: 'retire', args: { name: prog.name, reason: 'done' } }) as ActionResult).effectStatus).toBe('pass');

      // Wait longer than the 500ms resident sync interval to prove zero tools_changed broadcasts.
      await new Promise((r) => setTimeout(r, 600));
      const afterTools = JSON.stringify(runtime.registry.list().map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema })));
      expect(afterTools).toBe(baselineTools);
      expect(events.filter((e) => e.op === 'tools_changed')).toEqual([]);

      const reconnect = await rpc('list');
      const listResp = reconnect.messages[0] as { tools?: unknown[] };
      expect(listResp.tools?.length).toBe(15);
      sockClient.destroy();
    } finally {
      sockClient?.destroy();
      closeStream();
      await server.close();
      rmSync(sockPath, { force: true });
    }
  });

  it('rejects bad envelopes/args before side effects with single-op signature & shares contract with Flow', async () => {
    const { runtime, bodyPort, closeStream } = makeRuntime('validation');
    await runtime.start();
    try {
      const badCalls: Array<[string, Record<string, unknown>, string | undefined]> = [
        ['act__block', {}, undefined],
        ['act__block', { op: 'nuke' }, undefined],
        ['act__block', { op: 'mine', args: { target: { kind: 'cell', pos: [0, 63, 0] } }, bogus: 1 }, undefined],
        ['act__block', { op: 'mine', args: { target: { kind: 'cell', pos: [0, 63, 0] }, report: 'compact' } }, 'act.block.mine'],
        ['act__block', { op: 'mine', args: {} }, 'act.block.mine'],
        ['body__hand', { op: 'select', args: { slot: 99 } }, 'body.hand.select'],
        ['obs__look', { detail: 'brief', report: 'bad_mode' }, undefined],
        ['act__work', { op: 'trade', args: { index: 0 } }, 'act.work.trade'],
        ['act__work', { op: 'trade', args: { entityId: 42, target: { kind: 'entity', id: 42 }, index: 0 } }, 'act.work.trade'],
        ['flow__run', {}, 'flow.run'],
        ['flow__run', { name: 'a', program: { steps: [{ op: 'let', name: 'x', value: 1 }] } }, 'flow.run'],
        ['flow__lib', { op: 'test', args: { name: 'lib.agent.x', program: { steps: [] } } }, 'flow.test'],
      ];
      bodyPort.calls.length = 0;
      for (const [tool, payload, expectedOp] of badCalls) {
        const res = await runtime.call(tool, payload) as ActionResult;
        expect(res.controlStatus).toBe('blocked');
        expect(res.reason).toBe('precondition_failed');
        expect(res.hud?.tick).toBeGreaterThanOrEqual(100);
        if (expectedOp) {
          const data = res.data as { op?: string; signature?: string } | undefined;
          expect(data?.op).toBe(expectedOp);
          expect(data?.signature).toContain(`${expectedOp}(`);
          expect(res.reasonDetail).toContain('signature:');
          // Must only include this single op's signature, never unrelated ops.
          for (const other of OP_CATALOG) {
            if (other.name !== expectedOp && !other.name.startsWith(expectedOp)) {
              expect(data?.signature).not.toContain(`${other.name}(`);
            }
          }
        }
      }
      expect(bodyPort.calls).toEqual([]);

      // Top-level report works cleanly on act__nav & is ignored cleanly on obs__look/obs__query.
      const obsCompact = await runtime.call('obs__look', { detail: 'brief', report: 'compact' }) as ActionResult;
      expect(obsCompact.effectStatus).toBe('pass');
      const queryCompact = await runtime.call('obs__query', { op: 'inventory', args: { detail: 'summary' }, report: 'compact' }) as ActionResult;
      expect(queryCompact.effectStatus).toBe('pass');

      // Trade without explicit id or observed villager fails before interacting with any entity.
      const missingEntityTrade = await runtime.call('act__work', { op: 'trade', args: { target: { kind: 'entity', type: 'minecraft:wandering_trader' }, index: 0 } }) as ActionResult;
      expect(missingEntityTrade.controlStatus).toBe('blocked');
      expect(missingEntityTrade.reason).toBe('insufficient_evidence');
      expect(bodyPort.calls).toEqual([]);

      // anyOf smart diagnostics: preserve exact variant field errors instead of errs[0].
      const badCellPos = await runtime.call('act__block', { op: 'mine', args: { target: { kind: 'cell', pos: [1, 2] } } }) as ActionResult;
      expect(badCellPos.controlStatus).toBe('blocked');
      expect(badCellPos.reasonDetail).toContain('pos must have at least 3');
      expect(badCellPos.reasonDetail).not.toContain('must be one of "self"');

      const badBlockSpec = await runtime.call('act__block', { op: 'place', args: { target: { kind: 'cell', pos: [1, 64, 0] }, block: { id: '' } } }) as ActionResult;
      expect(badBlockSpec.controlStatus).toBe('blocked');
      expect(badBlockSpec.reasonDetail).toContain('args.block.id must be non-empty');

      const nonEntityTrade = await runtime.call('act__work', { op: 'trade', args: { target: { kind: 'cell', pos: [0, 64, 0] }, index: 0 } }) as ActionResult;
      expect(nonEntityTrade.controlStatus).toBe('blocked');
      expect(nonEntityTrade.reason).toBe('precondition_failed');
      expect(bodyPort.calls).toEqual([]);

      // Shared single-source validation inside KernelActionInvoker and StaticValidator.
      let lookInvoked = 0;
      const origLook = runtime.kernel.l1.look.bind(runtime.kernel.l1);
      runtime.kernel.l1.look = (...a: Parameters<typeof origLook>) => {
        lookInvoked += 1;
        return origLook(...a);
      };
      const invokerRes = await runtime.invoker.invoke('body.hand.select', { slot: 99 });
      expect(invokerRes.controlStatus).toBe('blocked');
      expect(invokerRes.reason).toBe('precondition_failed');
      expect((invokerRes.data as { op?: string })?.op).toBe('body.hand.select');
      const l2InvalidRes = await runtime.invoker.invoke('act.block.mine', {});
      expect(l2InvalidRes.controlStatus).toBe('blocked');
      expect(l2InvalidRes.reason).toBe('precondition_failed');
      expect(lookInvoked).toBe(0);
      expect(bodyPort.calls).toEqual([]);

      const validator = new StaticValidator(new Set(runtime.invoker.names));
      expect(() => validator.validate({
        name: 'lib.agent.bad_arg',
        steps: [{ op: 'call', action: 'body.hand.select', args: { slot: 99 } }],
      })).toThrow();
      expect(() => validator.validate({
        name: 'lib.agent.bad_report',
        steps: [{ op: 'call', action: 'act.block.mine', args: { target: { kind: 'cell', pos: [0, 64, 0] }, report: 'compact' } }],
      })).toThrow();
      expect(() => validator.validate({
        name: 'lib.agent.bad_cell_literal',
        steps: [{ op: 'call', action: 'act.block.mine', args: { target: { kind: 'cell', pos: [1, 2] } } }],
      })).toThrow(/pos must have at least 3/);
      expect(() => validator.validate({
        name: 'lib.agent.bad_controls_literal',
        steps: [{ op: 'call', action: 'body.motion.steer', args: { controls: { fly: true } } }],
      })).toThrow(/fly/);
      expect(() => validator.validate({
        name: 'lib.agent.bad_equip_empty',
        steps: [{ op: 'call', action: 'act.inv.equip' }],
      })).toThrow(/at least one of item, bestFor, or invSlot/);
      expect(() => validator.validate({
        name: 'lib.agent.bad_trade_refine',
        steps: [{ op: 'call', action: 'act.work.trade', args: { index: 0 } }],
      })).toThrow(/exactly one of target or entityId/);
      expect(() => validator.validate({
        name: 'lib.agent.dynamic_pos',
        params: { y: { kind: 'number', required: true } },
        steps: [{ op: 'call', action: 'act.block.mine', args: { target: { kind: 'cell', pos: [1, { var: 'y' }, 3] } } }],
      })).not.toThrow();

      // Validate validateMcpCall rejects bad direct calls uniformly.
      expect(validateMcpCall('act__work', { op: 'smelt_load', args: { target: { kind: 'cell', pos: [0, 64, 0] }, mode: 'invalid' } }).ok).toBe(false);
    } finally {
      closeStream();
      await runtime.stop();
    }
  });

  it('tracks flow accounting cleanly for inline program vs active version vs draft rejection & subflows', async () => {
    const { runtime, closeStream } = makeRuntime('accounting');
    await runtime.start();
    try {
      const child = {
        name: 'lib.agent.acc_child',
        steps: [{ op: 'call', action: 'act.inv.equip', args: { item: 'minecraft:stone' } }],
      };
      const parent = {
        name: 'lib.agent.acc_parent',
        steps: [{ op: 'call', action: 'lib.agent.acc_child' }],
      };
      await runtime.call('flow__lib', { op: 'define', args: { program: child } });
      for (let i = 0; i < 3; i++) {
        await runtime.call('body__hand', { op: 'select', args: { slot: 1 } });
        await runtime.call('flow__lib', { op: 'test', args: { name: child.name } });
      }
      expect((await runtime.call('flow__lib', { op: 'promote', args: { name: child.name } }) as ActionResult).effectStatus).toBe('pass');

      // Draft parent cannot be executed via named flow__run; error includes active flow names for cold-start discovery.
      await runtime.call('flow__lib', { op: 'define', args: { program: parent } });
      const draftBlocked = await runtime.call('flow__run', { name: parent.name }) as ActionResult;
      expect(draftBlocked.controlStatus).toBe('blocked');
      expect(draftBlocked.reason).toBe('precondition_failed');
      expect((draftBlocked.data as { activeFlows?: string[] })?.activeFlows).toContain(child.name);
      expect(draftBlocked.reasonDetail).toContain(child.name);

      // Cold-start obs__look surfaces active lib.agent.* names once promoted.
      const lookBriefAfter = await runtime.call('obs__look', { detail: 'brief' }) as { data?: { activeAgentFlows?: string[] } };
      expect(lookBriefAfter.data?.activeAgentFlows).toEqual([child.name]);
      const lookStdAfter = await runtime.call('obs__look', { detail: 'standard' }) as { data?: { text?: string } };
      expect(lookStdAfter.data?.text).toContain(`active lib.agent.*: ${child.name}`);

      const childBefore = runtime.library.active(child.name)!.stats.uses;
      const parentDraftBefore = runtime.library.version(parent.name, 1)!.stats.uses;

      // Inline program matching archived name must NOT mutate ActionLibrary evidence.
      await runtime.call('body__hand', { op: 'select', args: { slot: 1 } });
      const inlineRes = await runtime.call('flow__run', { program: child }) as ActionResult;
      expect(inlineRes.effectStatus).toBe('pass');
      expect(runtime.library.active(child.name)!.stats.uses).toBe(childBefore);

      // Promote parent and call via named flow__run: increments parent by 1, does not double-count child.
      for (let i = 0; i < 3; i++) {
        await runtime.call('body__hand', { op: 'select', args: { slot: 1 } });
        await runtime.call('flow__lib', { op: 'test', args: { name: parent.name } });
      }
      expect(runtime.library.version(parent.name, 1)!.stats.uses).toBe(parentDraftBefore + 3);
      expect((await runtime.call('flow__lib', { op: 'promote', args: { name: parent.name } }) as ActionResult).effectStatus).toBe('pass');

      const parentActiveBefore = runtime.library.active(parent.name)!.stats.uses;
      const childBeforeParentRun = runtime.library.active(child.name)!.stats.uses;
      await runtime.call('body__hand', { op: 'select', args: { slot: 1 } });
      const parentRun = await runtime.call('flow__run', { name: parent.name, report: 'compact' }) as ActionResult & { reportMode?: string };
      expect(parentRun.effectStatus).toBe('pass');
      expect(parentRun.reportMode).toBe('compact');
      expect(runtime.library.active(parent.name)!.stats.uses).toBe(parentActiveBefore + 1);
      expect(runtime.library.active(child.name)!.stats.uses).toBe(childBeforeParentRun);
    } finally {
      closeStream();
      await runtime.stop();
    }
  });

  it('installs read-only built-in skill flow-ir-spec without persisting it to skills.json', async () => {
    const { runtime, skillsPath, closeStream } = makeRuntime('skill');
    await runtime.start();
    try {
      const list = await runtime.call('skill', { op: 'list' }) as {
        effectStatus: string;
        data: { skills: Array<{ name: string; description: string; tags: string[]; builtin: boolean; text?: string }> };
      };
      expect(list.effectStatus).toBe('pass');
      const specSummary = list.data.skills.find((s) => s.name === 'flow-ir-spec');
      expect(specSummary).toMatchObject({ name: 'flow-ir-spec', builtin: true });
      expect(specSummary?.text).toBeUndefined();

      const read = await runtime.call('skill', { op: 'read', args: { name: 'flow-ir-spec' } }) as { effectStatus: string; data: { text: string } };
      expect(read.effectStatus).toBe('pass');
      expect(read.data.text).toContain('FlowProgram');
      expect(read.data.text).toContain('"name": "lib.agent.example"');
      expect(read.data.text).toContain('"afterTicks": <number>');
      expect(read.data.text).toContain('Session Survival Rule');
      expect(read.data.text).toContain(formatAllOpSignatures());

      const overwrite = await runtime.call('skill', { op: 'write', args: { name: 'flow-ir-spec', text: 'hijack' } }) as ActionResult;
      expect(overwrite.controlStatus).toBe('blocked');
      expect(overwrite.reason).toBe('precondition_failed');

      const readAfter = await runtime.call('skill', { op: 'read', args: { name: 'flow-ir-spec' } }) as { data: { text: string } };
      expect(readAfter.data.text).not.toBe('hijack');

      const userWrite = await runtime.call('skill', { op: 'write', args: { name: 'user-note', text: 'remember cobblestone' } }) as ActionResult;
      expect(userWrite.effectStatus).toBe('pass');
      expect(existsSync(skillsPath)).toBe(true);
      const persisted = JSON.parse(readFileSync(skillsPath, 'utf8')) as { skills: Array<{ name: string }> };
      expect(persisted.skills.map((s) => s.name)).toEqual(['user-note']);
    } finally {
      closeStream();
      await runtime.stop();
    }
  });
});
