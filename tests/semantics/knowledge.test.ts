// Unit & integration tests for refactored L4:
//   - FlowLibrary (session vs global, define/remove, zero versioning, built-ins read-only)
//   - WorldMemoryStore (per-world SQLite + PNG files, spatial/tag/CJK queries, same-seed reset archiving)
//   - KnowledgeStore (global cross-world experience, index vs detail, read-only specs)
//   - ResidentRuntime + OpenCode plugin L4 brief injection, session_reset, world binding, and death post-mortem

import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { ActionResult, FlowProgram, GuardTemplate, Vec3 } from '@mc-agent/schema';
import { buildWorldId, FLOW_IR_SPEC, FlowLibrary, KnowledgeStore, WorldMemoryStore } from '@mc-agent/knowledge';
import { ResidentRuntime } from '../../apps/agent/src/runtime.js';
import { startResident } from '../../apps/agent/src/resident.js';
import { createMcAgentInterruptPlugin } from '../../plugins/opencode/mc-agent-interrupt.js';
import { emptySnapshot, fact, FakeWorldPort, selfState } from '../helpers/fakePort.js';
import { FakeBodyPort } from '../helpers/fakeBody.js';

const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=',
  'base64',
);

const sampleFlow = (name = 'lib.agent.mine_step', desc = 'Mine step'): FlowProgram => ({
  name,
  description: desc,
  params: { dir: { kind: 'cardinal_dir', default: 'north' } },
  steps: [{ op: 'let', name: 'x', value: 1 }],
});

const sampleGuard = (name = 'lib.guard.deep_check'): GuardTemplate => ({
  name,
  description: 'Keep HP safe',
  params: { minHp: { kind: 'number', default: 10 } },
  guard: {
    id: 'deep_check',
    mode: 'trip',
    when: { op: '>=', args: [{ query: { kind: 'self', field: 'hp' } }, { var: 'minHp' }] },
  },
});

describe('FlowLibrary (session vs global, define/remove, zero versioning)', () => {
  it('defaults to in-memory session scope and only persists global scope to disk', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mcagent-flowlib-'));
    try {
      const globalPath = join(dir, 'global', 'flows.json');
      const lib = FlowLibrary.load(globalPath);
      lib.installBuiltin({ name: 'lib.std.builtin_demo', description: 'Built-in', steps: [{ op: 'let', name: 'a', value: 1 }] });

      // Session flow stays in memory only.
      const s = lib.define(sampleFlow('lib.agent.temp_retreat', 'Temp retreat'));
      expect(s.scope).toBe('session');
      expect(existsSync(globalPath)).toBe(false);
      expect(lib.get('lib.agent.temp_retreat')?.scope).toBe('session');

      // Global flow persists cleanly.
      const g = lib.define(sampleFlow('lib.agent.strip_mine', 'Reusable strip mine'), 'global');
      expect(g.scope).toBe('global');
      expect(existsSync(globalPath)).toBe(true);

      // Session override wins over global with the same name; removing session restores global.
      lib.define(sampleFlow('lib.agent.strip_mine', 'Session override'), 'session');
      expect(lib.get('lib.agent.strip_mine')?.description).toBe('Session override');
      expect(lib.remove('lib.agent.strip_mine', 'session')).toEqual({ removed: true, scope: 'session' });
      expect(lib.get('lib.agent.strip_mine')?.description).toBe('Reusable strip mine');

      // Built-in is read-only.
      expect(() => lib.define(sampleFlow('lib.std.builtin_demo', 'hijack'))).toThrow(/built-in/);
      expect(lib.remove('lib.std.builtin_demo')).toEqual({ removed: false });

      // Reload only sees global, never session or built-in.
      const reloaded = FlowLibrary.load(globalPath);
      expect(reloaded.get('lib.agent.strip_mine')?.scope).toBe('global');
      expect(reloaded.get('lib.agent.temp_retreat')).toBeUndefined();
      expect(reloaded.get('lib.std.builtin_demo')).toBeUndefined();

      // clearSession wipes only session flows/guards.
      lib.defineGuard(sampleGuard('lib.guard.temp_g'), 'session');
      lib.defineGuard(sampleGuard('lib.guard.global_g'), 'global');
      const cleared = lib.clearSession();
      expect(cleared).toEqual({ flowsCleared: 1, guardsCleared: 1 });
      expect(lib.get('lib.agent.temp_retreat')).toBeUndefined();
      expect(lib.get('lib.agent.strip_mine')?.scope).toBe('global');
      expect(lib.getGuard('lib.guard.global_g')?.scope).toBe('global');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('resolves guard templates with defaults and deduplicates duplicate ids', () => {
    const lib = new FlowLibrary();
    lib.defineGuard(sampleGuard('lib.guard.hp_floor'), 'session');
    const resolved = lib.resolveGuards([
      { ref: 'lib.guard.hp_floor' },
      { ref: 'lib.guard.hp_floor', params: { minHp: 6 }, mode: 'halt' },
    ]);
    expect(resolved).toHaveLength(2);
    expect(resolved[0]?.id).toBe('deep_check');
    expect(resolved[1]?.id).toBe('deep_check#1');
    expect(resolved[1]?.mode).toBe('halt');
  });
});

describe('WorldMemoryStore (per-world SQLite + PNG images)', () => {
  it('persists structured entries + PNG images, supports spatial/tag/CJK search, and isolates worlds', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mcagent-wmem-'));
    const store = new WorldMemoryStore(dir);
    try {
      const worldA = buildWorldId('Survival One', 'aaaa1111bbbb');
      const worldB = buildWorldId('Survival Two', 'cccc2222dddd');
      store.bindWorld({ worldId: worldA, worldName: 'Survival One', worldFingerprint: 'aaaa1111bbbb', gameTime: 1200 });

      const home = store.put({
        id: 'home-base',
        title: '初始木屋基地',
        tags: ['base', 'chest', 'furnace'],
        dim: 'minecraft:overworld',
        pos: [10, 64, 20],
        tick: 1200,
        note: '双箱子里存了32铁锭和煤炭，门口有两个熔炉和床',
      }, { bytes: TINY_PNG, source: 'pov' });
      expect(home.id).toBe('home-base');
      expect(home.image).toEqual({ path: 'images/home-base.png', source: 'pov' });

      store.put({
        id: 'deep-cave',
        title: '东侧深层矿洞入口',
        tags: ['mine', 'iron'],
        dim: 'minecraft:overworld',
        pos: [140, 58, 25],
        tick: 1500,
        note: '下去到Y=-54有大裂谷，注意岩浆',
      }, { bytes: TINY_PNG, source: 'overview' });

      store.put({
        id: 'nether-gate',
        title: '下界传送门',
        tags: ['portal'],
        dim: 'minecraft:the_nether',
        pos: [2, 70, 3],
        tick: 2100,
        note: '地狱堡垒在东北方向',
      });

      // Chinese substring query works even for 1-2 characters.
      const zhHits = store.list({ query: '熔炉' });
      expect(zhHits.map((m) => m.id)).toEqual(['home-base']);
      expect(zhHits[0]?.hasImage).toBe(true);

      // Spatial filter + distance ordering.
      const nearby = store.list({ dim: 'minecraft:overworld', near: [0, 64, 0], radius: 50 });
      expect(nearby.map((m) => m.id)).toEqual(['home-base']);
      expect(nearby[0]?.dist).toBeGreaterThan(20);

      // Tag filter.
      expect(store.list({ tags: ['mine', 'iron'] }).map((m) => m.id)).toEqual(['deep-cave']);

      // Updating note without passing image preserves the saved PNG.
      store.put({
        id: 'home-base',
        title: '初始木屋基地',
        tags: ['base', 'chest'],
        dim: 'minecraft:overworld',
        pos: [10, 64, 20],
        tick: 2400,
        note: '补充了钻石镐和盾牌',
      });
      const fetched = store.get('home-base');
      expect(fetched?.note).toBe('补充了钻石镐和盾牌');
      expect(fetched?.imageAbsPath && existsSync(fetched.imageAbsPath)).toBe(true);
      expect(readFileSync(fetched!.imageAbsPath!)).toEqual(TINY_PNG);

      // Deleting removes row and PNG file.
      const imgPath = fetched!.imageAbsPath!;
      expect(store.delete('home-base')).toBe(true);
      expect(store.get('home-base')).toBeUndefined();
      expect(existsSync(imgPath)).toBe(false);

      // Switching to world B completely isolates memories.
      store.bindWorld({ worldId: worldB, worldName: 'Survival Two', worldFingerprint: 'cccc2222dddd', gameTime: 100 });
      expect(store.list()).toEqual([]);

      // Switching back to world A restores persisted SQLite data.
      store.bindWorld({ worldId: worldA, worldName: 'Survival One', worldFingerprint: 'aaaa1111bbbb', gameTime: 3000 });
      expect(store.list().map((m) => m.id).sort()).toEqual(['deep-cave', 'nether-gate']);
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('archives old world DB when same-seed save resets (world_game_time rolls back)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mcagent-wmem-reset-'));
    const store = new WorldMemoryStore(dir);
    try {
      const worldId = buildWorldId('BenchWorld', 'deadbeef1234');
      store.bindWorld({ worldId, worldName: 'BenchWorld', worldFingerprint: 'deadbeef1234', gameTime: 50000 });
      store.put({
        id: 'old-base',
        title: 'Old run base',
        dim: 'minecraft:overworld',
        pos: [1, 64, 1],
        tick: 50000,
        note: 'from previous wiped save',
      });
      expect(store.list()).toHaveLength(1);
      store.close();

      // Same worldId/seed recreated from scratch -> gameTime dropped to 40!
      const reopened = new WorldMemoryStore(dir);
      try {
        const res = reopened.bindWorld({ worldId, worldName: 'BenchWorld', worldFingerprint: 'deadbeef1234', gameTime: 40 });
        expect(res.archivedPrevious).toBeDefined();
        expect(reopened.list()).toEqual([]);
        const worldDirs = readdirSync(join(dir, 'worlds'));
        expect(worldDirs.some((d) => d.startsWith(`${worldId}.archived-`))).toBe(true);
      } finally {
        reopened.close();
      }
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('KnowledgeStore (global experience + isolated read-only spec)', () => {
  it('stores global experience with lightweight index and keeps read-only specs isolated', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mcagent-know-'));
    try {
      const path = join(dir, 'global', 'knowledge.json');
      const ks = KnowledgeStore.load(path);
      ks.installSpec(FLOW_IR_SPEC);

      expect(ks.list()).toEqual([]);
      expect(ks.getSpec('flow-ir-spec')?.text).toContain('FlowProgram');

      ks.put({
        id: 'creeper-retreat',
        title: '苦力怕近身处理',
        when: '听到嘶嘶声或苦力怕距离<4格',
        tags: ['combat', 'survival'],
        content: '立刻反方向疾跑拉开距离，不要硬扛爆炸。',
      });
      const idx = ks.list({ query: '苦力怕' });
      expect(idx).toHaveLength(1);
      expect(idx[0]).toMatchObject({ id: 'creeper-retreat', title: '苦力怕近身处理' });
      expect((idx[0] as unknown as { content?: string }).content).toBeUndefined();

      const reloaded = KnowledgeStore.load(path);
      expect(reloaded.get('creeper-retreat')?.content).toContain('疾跑');
      expect(reloaded.delete('creeper-retreat')).toBe(true);
      expect(reloaded.get('creeper-retreat')).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('ResidentRuntime + OpenCode Plugin L4 end-to-end', () => {
  it('binds world from /health, attaches image on memory.get, injects L4 brief, resets session flows, and surfaces death post-mortem', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mcagent-l4-e2e-'));
    const sockPath = join(dir, 'mc-agent.sock');
    const imgFile = join(dir, 'sample.png');
    writeFileSync(imgFile, TINY_PNG);

    const world = new FakeWorldPort();
    world.healthResult = {
      ok: true,
      serverTick: 100,
      mc: '1.20.1',
      modVersion: 'test',
      epoch: 1,
      seq: 1,
      worldName: 'My Survival',
      worldFingerprint: 'abcdef012345',
      worldGameTime: 4200,
    };
    world.snapshotHandler = () => fact(emptySnapshot({
      serverTick: 100,
      self: selfState({ pos: [12.4, 64, -8.6], feetCell: [12, 64, -9], hp: 20 }),
    }), 100);

    const body = new FakeBodyPort();
    const runtime = new ResidentRuntime(world, body, {
      username: 'Agent',
      dataDir: dir,
      autoJoin: false,
      survivalRules: [],
    });
    const resident = await startResident({ runtime, sockPath, startRuntime: false });
    await runtime.start();

    const ocListeners: Array<(ev: unknown) => void> = [];
    const promptCalls: Array<{ sessionID: string; text: string; delivery?: string; resume?: boolean }> = [];
    const pushOcEvent = (ev: unknown) => { for (const fn of ocListeners) fn(ev); };
    const mockCtx = {
      options: { sockPath, agents: ['mc-agent'] },
      event: {
        subscribe({ signal }: { signal: AbortSignal }) {
          const queue: unknown[] = [];
          let wake: (() => void) | null = null;
          ocListeners.push((ev) => { queue.push(ev); wake?.(); wake = null; });
          return {
            [Symbol.asyncIterator]() {
              return {
                async next() {
                  while (queue.length === 0 && !signal.aborted) {
                    await new Promise<void>((resolve) => {
                      wake = resolve;
                      signal.addEventListener('abort', () => resolve(), { once: true });
                    });
                  }
                  if (signal.aborted) return { done: true, value: undefined };
                  return { done: false, value: queue.shift() };
                },
              };
            },
          };
        },
      },
      session: {
        async get() { return { agent: 'mc-agent' }; },
        async interrupt() { return { interrupted: true }; },
        async prompt(args: { sessionID: string; text: string; delivery?: string; resume?: boolean }) {
          promptCalls.push(args);
          return { ok: true };
        },
      },
    };
    const cleanup = await createMcAgentInterruptPlugin({ sharedState: { handledEvents: new Set(), lastSessionID: null } }).setup(mockCtx as never);

    try {
      expect(runtime.memory.worldId).toBe('my-survival-abcdef012345');

      // Write world memory with imageFile and verify memory.get returns MCP _images.
      const putMem = await runtime.call('memory', {
        op: 'put',
        args: { id: 'starter-camp', title: '起点营地', tags: ['base'], note: '有工作台和箱子', imageFile: imgFile },
      }) as ActionResult & { data?: { worldId?: string; entry?: { pos: Vec3; dim: string } } };
      expect(putMem.effectStatus).toBe('pass');
      expect(putMem.data?.worldId).toBe('my-survival-abcdef012345');
      expect(putMem.data?.entry?.pos).toEqual([12.4, 64, -8.6]);

      const getMem = await runtime.call('memory', { op: 'get', args: { id: 'starter-camp' } }) as ActionResult & { _images?: string[]; data?: { imageAttached?: boolean } };
      expect(getMem.effectStatus).toBe('pass');
      expect(getMem.data?.imageAttached).toBe(true);
      expect(getMem._images).toEqual([TINY_PNG.toString('base64')]);

      // Write global knowledge & one global flow + one temporary session flow.
      await runtime.call('knowledge', {
        op: 'put',
        args: { id: 'torch-habit', title: '下矿插火把', when: '进入黑暗矿洞', content: '沿右侧插火把，回程看左手边' },
      });
      await runtime.call('flow__lib', { op: 'define', args: { program: sampleFlow('lib.agent.global_helper', 'Global helper'), scope: 'global' } });
      await runtime.call('flow__lib', { op: 'define', args: { program: sampleFlow('lib.agent.temp_only', 'Temp only'), scope: 'session' } });

      // Wait briefly for plugin socket connect, then simulate Session 1 start -> L4 brief injected.
      await new Promise((r) => setTimeout(r, 40));
      pushOcEvent({ type: 'session.execution.started', data: { sessionID: 'sess-A', agent: 'mc-agent' } });
      await new Promise((r) => setTimeout(r, 60));

      expect(promptCalls).toHaveLength(1);
      expect(promptCalls[0]?.text).toContain('[MC-AGENT L4 INDEX]');
      expect(promptCalls[0]?.text).toContain('starter-camp: 起点营地');
      expect(promptCalls[0]?.text).toContain('torch-habit: 下矿插火把');
      expect(promptCalls[0]?.text).toContain('lib.agent.global_helper [global]');
      expect(promptCalls[0]?.text).not.toContain('lib.agent.temp_only');

      // New Session 2 attaches -> resets temporary session flow, keeps global flow!
      pushOcEvent({ type: 'session.execution.started', data: { sessionID: 'sess-B', agent: 'mc-agent' } });
      await new Promise((r) => setTimeout(r, 60));
      expect(runtime.library.get('lib.agent.temp_only')).toBeUndefined();
      expect(runtime.library.get('lib.agent.global_helper')?.scope).toBe('global');

      // Authoritative death event surfaces post-mortem alert & respawn hint.
      world.frames.push({ kind: 'self_tick', tick: 101, dimension: 'minecraft:overworld', self: selfState({ hp: 20 }) });
      world.frames.push({ kind: 'self_tick', tick: 102, dimension: 'minecraft:overworld', self: selfState({ hp: 0, pos: [50, 12, -30] }) });
      await new Promise((r) => setTimeout(r, 40));

      const respawnRes = await runtime.call('body__session', { op: 'respawn' }) as ActionResult & { data?: { lastDeath?: { pos: Vec3 }; postMortemHint?: string } };
      expect(respawnRes.data?.lastDeath?.pos).toEqual([50, 12, -30]);
      expect(respawnRes.data?.postMortemHint).toContain('knowledge(op="put")');

      // Temporary screenshot via obs__query(op:"screenshot") returns _images without mutating World Memory.
      world.overviewMap = async () => fact({
        serverTick: 103,
        dimension: 'minecraft:overworld',
        cellSize: 4,
        skyVisible: true,
        cells: [{ cx: 3, cz: -3, surfaceY: 64, biome: 'minecraft:plains', terrain: 'land' }],
      }, 103);
      const memCountBefore = runtime.memory.list().length;
      const shot = await runtime.call('obs__query', { op: 'screenshot', args: { radius: 16 } }) as ActionResult & { _images?: string[]; data?: { source?: string; temporary?: boolean } };
      expect(shot.effectStatus).toBe('pass');
      expect(shot.data?.source).toBe('overview');
      expect(shot.data?.temporary).toBe(true);
      expect(shot._images?.length).toBe(1);
      expect(runtime.memory.list().length).toBe(memCountBefore);
    } finally {
      cleanup();
      world.frames.end();
      await resident.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
