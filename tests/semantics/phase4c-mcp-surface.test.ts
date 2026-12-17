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
  'act__entity',
  'body__motion',
  'body__hand',
  'body__window',
  'body__session',
  'watch',
  'flow__run',
  'flow__lib',
  'memory',
  'knowledge',
];

function makeRuntime(tag: string) {
  const dataDir = `/tmp/opencode/p4c-${tag}-${process.pid}`;
  rmSync(dataDir, { recursive: true, force: true });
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
    username: 'Phase4CBot', dataDir, autoJoin: false, freshnessMs: 60000,
  });
  return { runtime, bodyPort, dataDir, pushTick, closeStream };
}

describe('Phase 4C: 16-tool MCP surface & single-source contract', () => {
  it('exposes exactly the 16 fixed tools within byte and description budgets and rejects legacy names', async () => {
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
        'skill',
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
      expect((await runtime.call('flow__lib', { op: 'define', args: { program: progV2, scope: 'global' } }) as ActionResult).effectStatus).toBe('pass');
      expect((await runtime.call('flow__lib', { op: 'remove', args: { name: prog.name, scope: 'session' } }) as ActionResult).effectStatus).toBe('pass');
      expect((await runtime.call('flow__lib', { op: 'remove', args: { name: prog.name, scope: 'global' } }) as ActionResult).effectStatus).toBe('pass');

      // Wait longer than any sync interval to prove zero tools_changed broadcasts.
      await new Promise((r) => setTimeout(r, 200));
      const afterTools = JSON.stringify(runtime.registry.list().map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema })));
      expect(afterTools).toBe(baselineTools);
      expect(events.filter((e) => e.op === 'tools_changed')).toEqual([]);

      const reconnect = await rpc('list');
      const listResp = reconnect.messages[0] as { tools?: unknown[] };
      expect(listResp.tools?.length).toBe(17);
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
        ['flow__lib', { op: 'remove', args: { name: 'lib.agent.x', scope: 'bogus' } }, 'flow.remove'],
        ['memory', { op: 'put', args: { title: 'missing note' } }, 'memory.put'],
        ['knowledge', { op: 'put', args: { title: 'missing content' } }, 'knowledge.put'],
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

  it('separates session vs global flows, supports subflows, and rejects removing depended-on flows', async () => {
    const { runtime, dataDir, closeStream } = makeRuntime('flows');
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
      const defChild = await runtime.call('flow__lib', { op: 'define', args: { program: child } }) as ActionResult & { data?: { scope?: string } };
      expect(defChild.effectStatus).toBe('pass');
      expect(defChild.data?.scope).toBe('session');
      expect(existsSync(`${dataDir}/global/flows.json`)).toBe(false);

      // Unknown flow error lists available flows cleanly.
      const missingRes = await runtime.call('flow__run', { name: 'lib.agent.does_not_exist' }) as ActionResult;
      expect(missingRes.controlStatus).toBe('blocked');
      expect((missingRes.data as { activeFlows?: string[] })?.activeFlows).toContain(child.name);

      // obs__look stays clean and does NOT inject active lib.agent.* text lines.
      const lookStd = await runtime.call('obs__look', { detail: 'standard' }) as { data?: { text?: string; activeAgentFlows?: unknown } };
      expect(lookStd.data?.activeAgentFlows).toBeUndefined();
      expect(lookStd.data?.text ?? '').not.toContain('active lib.agent.*');

      // Define parent referencing child and run it.
      expect((await runtime.call('flow__lib', { op: 'define', args: { program: parent } }) as ActionResult).effectStatus).toBe('pass');
      await runtime.call('body__hand', { op: 'select', args: { slot: 1 } });
      const parentRun = await runtime.call('flow__run', { name: parent.name, report: 'compact' }) as ActionResult & { reportMode?: string };
      expect(parentRun.effectStatus).toBe('pass');
      expect(parentRun.reportMode).toBe('compact');

      // Removing child while parent still depends on it is rejected cleanly.
      const badRemove = await runtime.call('flow__lib', { op: 'remove', args: { name: child.name } }) as ActionResult;
      expect(badRemove.controlStatus).toBe('blocked');

      // Global scope persists to global/flows.json.
      const defGlobal = await runtime.call('flow__lib', { op: 'define', args: { program: child, scope: 'global' } }) as ActionResult & { data?: { scope?: string } };
      expect(defGlobal.effectStatus).toBe('pass');
      expect(defGlobal.data?.scope).toBe('global');
      expect(existsSync(`${dataDir}/global/flows.json`)).toBe(true);
    } finally {
      closeStream();
      await runtime.stop();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('serves read-only flow-ir-spec via knowledge(op:"spec") without polluting global knowledge.json', async () => {
    const { runtime, dataDir, closeStream } = makeRuntime('knowledge');
    await runtime.start();
    try {
      const listBefore = await runtime.call('knowledge', { op: 'list' }) as {
        effectStatus: string;
        data: { count: number; entries: Array<{ id: string }> };
      };
      expect(listBefore.effectStatus).toBe('pass');
      expect(listBefore.data.count).toBe(0);

      const spec = await runtime.call('knowledge', { op: 'spec' }) as { effectStatus: string; data: { name: string; text: string } };
      expect(spec.effectStatus).toBe('pass');
      expect(spec.data.name).toBe('flow-ir-spec');
      expect(spec.data.text).toContain('FlowProgram');
      expect(spec.data.text).toContain('"name": "lib.agent.example"');
      expect(spec.data.text).toContain('"afterTicks": <number>');
      expect(spec.data.text).toContain('Session Rule:');
      expect(spec.data.text).toContain(formatAllOpSignatures());

      const putRes = await runtime.call('knowledge', {
        op: 'put',
        args: { id: 'lava-rule', title: 'Lava safety', when: 'mining deep', tags: ['mining'], content: 'Carry water bucket' },
      }) as ActionResult;
      expect(putRes.effectStatus).toBe('pass');

      const knowledgePath = `${dataDir}/global/knowledge.json`;
      expect(existsSync(knowledgePath)).toBe(true);
      const persisted = JSON.parse(readFileSync(knowledgePath, 'utf8')) as { entries: Array<{ id: string }> };
      expect(persisted.entries.map((e) => e.id)).toEqual(['lava-rule']);
    } finally {
      closeStream();
      await runtime.stop();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
});
