import { describe, it, expect } from 'vitest';
import { ActionLibrary, SkillLibrary, DEFAULT_THRESHOLDS } from '@mc-agent/knowledge';
import type { ActionDefinitionInput } from '@mc-agent/knowledge';

const def = (name: string): ActionDefinitionInput => ({
  name,
  steps: [{ op: 'call', action: 'obs.inventory', args: {} }],
});
const pass = { outcome: 'pass' as const };
const fail = { outcome: 'fail' as const };

describe('ActionLibrary: online activation gate', () => {
  it('activates immediately on define unless draft:true is passed', () => {
    const lib = new ActionLibrary();
    const immediate = lib.define(def('lib.agent.get_wood'));
    expect(immediate.version).toBe(1);
    expect(immediate.status).toBe('active');
    expect(lib.active('lib.agent.get_wood')?.version).toBe(1);

    const draftOnly = lib.define(def('lib.agent.draft_only'), { draft: true });
    expect(draftOnly.version).toBe(1);
    expect(draftOnly.status).toBe('draft');
    expect(lib.active('lib.agent.draft_only')).toBeUndefined();
  });

  it('supports explicit draft + threshold gating when configured', () => {
    const lib = new ActionLibrary({ thresholds: { minUses: 3, minPassRate: 0.6, recentWindow: 5, minRecentPassRate: 0.6 } });
    lib.define(def('lib.agent.get_wood'));
    lib.record('lib.agent.get_wood', 1, pass);
    expect(lib.evaluate('lib.agent.get_wood', 1).activate).toBe(false);
    lib.record('lib.agent.get_wood', 1, pass);
    lib.record('lib.agent.get_wood', 1, pass);
    const d = lib.activate('lib.agent.get_wood', 1);
    expect(d.activate).toBe(true);
    expect(lib.active('lib.agent.get_wood')?.version).toBe(1);
    expect(lib.active('lib.agent.get_wood')?.status).toBe('active');
  });

  it('rejects a low pass rate and a degraded recent window when thresholds require it', () => {
    const lib = new ActionLibrary({ thresholds: { minUses: 3, minPassRate: 0.9, recentWindow: 5, minRecentPassRate: 0.5 } });
    lib.define(def('lib.agent.x'), { draft: true });
    lib.record('lib.agent.x', 1, pass);
    lib.record('lib.agent.x', 1, fail);
    lib.record('lib.agent.x', 1, fail);
    expect(lib.evaluate('lib.agent.x', 1).activate).toBe(false);

    const recent = new ActionLibrary({ thresholds: { minUses: 3, minPassRate: 0.6, recentWindow: 5, minRecentPassRate: 0.6 } });
    recent.define(def('lib.agent.y'), { draft: true });
    for (let i = 0; i < 5; i++) recent.record('lib.agent.y', 1, pass);
    recent.record('lib.agent.y', 1, fail);
    recent.record('lib.agent.y', 1, fail);
    recent.record('lib.agent.y', 1, fail);
    expect(recent.evaluate('lib.agent.y', 1).activate).toBe(false);
  });
});

describe('ActionLibrary: rollback lifecycle', () => {
  const activate = (lib: ActionLibrary, name: string, version: number) => {
    lib.activate(name, version);
  };

  it('supersedes the previous active and rolls back to it', () => {
    const lib = new ActionLibrary();
    lib.define(def('lib.agent.build'));
    lib.define(def('lib.agent.build'));
    expect(lib.active('lib.agent.build')?.version).toBe(2);
    expect(lib.version('lib.agent.build', 1)!.status).toBe('superseded');

    lib.rollback('lib.agent.build', 'held-out regression');
    expect(lib.active('lib.agent.build')?.version).toBe(1);
    expect(lib.version('lib.agent.build', 2)!.status).toBe('broken');
  });

  it('marks rollbackRequired on a regression or two consecutive failures', () => {
    const lib = new ActionLibrary();
    lib.define(def('lib.agent.mine'));
    lib.record('lib.agent.mine', 1, { ...fail, regression: true });
    expect(lib.get('lib.agent.mine')!.rollbackRequired?.version).toBe(1);
    lib.rollback('lib.agent.mine', 'regression');
    expect(lib.get('lib.agent.mine')!.rollbackRequired).toBeUndefined();

    lib.define(def('lib.agent.mine'));
    lib.record('lib.agent.mine', 2, fail);
    lib.record('lib.agent.mine', 2, fail);
    expect(lib.get('lib.agent.mine')!.rollbackRequired?.reason).toContain('consecutive');
  });

  it('round-trips through JSON and keeps only active programs publishable', () => {
    const lib = new ActionLibrary();
    lib.define(def('lib.agent.get_wood'));
    lib.define(def('lib.agent.get_wood'), { draft: true });
    const restored = ActionLibrary.fromJSON(lib.toJSON());
    expect(restored.active('lib.agent.get_wood')?.version).toBe(1);
    expect(restored.activePrograms().map((v) => v.program.name)).toEqual(['lib.agent.get_wood']);
    expect(restored.version('lib.agent.get_wood')?.status).toBe('draft');
  });

  it('uses immediate-activation defaults with recent window tracking', () => {
    expect(DEFAULT_THRESHOLDS.minUses).toBe(0);
    expect(DEFAULT_THRESHOLDS.minPassRate).toBe(0);
    expect(DEFAULT_THRESHOLDS.recentWindow).toBeGreaterThanOrEqual(3);
  });
});

describe('SkillLibrary: text notes (not callable)', () => {
  it('writes, retrieves and searches notes', () => {
    const lib = new SkillLibrary();
    lib.write({ name: 'mining', description: 'how to mine', tags: ['resource'], text: 'always bring a pickaxe' });
    lib.write({ name: 'safety', tags: ['danger'], text: 'never dig straight down' });
    expect(lib.get('mining')?.text).toContain('pickaxe');
    expect(lib.search('pickaxe').map((n) => n.name)).toEqual(['mining']);
    expect(lib.search('danger').map((n) => n.name)).toEqual(['safety']);
    expect(lib.list().length).toBe(2);
    expect(lib.remove('safety')).toBe(true);
    expect(lib.list().length).toBe(1);
  });

  it('round-trips through JSON', () => {
    const lib = new SkillLibrary();
    lib.write({ name: 'a', text: 'note' });
    const restored = SkillLibrary.fromJSON(lib.toJSON());
    expect(restored.get('a')?.text).toBe('note');
  });
});


describe('ActionLibrary: bounded evidence without per-run history', () => {
  const unknown = { outcome: 'unknown' as const };

  it('keeps exact counters, bounded recent and constant history across mixed records', () => {
    const lib = new ActionLibrary();
    lib.define(def('lib.agent.evidence'));
    const initialHistory = lib.history('lib.agent.evidence').length;
    for (let i = 0; i < 40; i++) lib.record('lib.agent.evidence', 1, pass);
    for (let i = 0; i < 10; i++) lib.record('lib.agent.evidence', 1, fail);
    for (let i = 0; i < 5; i++) lib.record('lib.agent.evidence', 1, unknown);
    const stats = lib.version('lib.agent.evidence', 1)!.stats;
    expect(stats.uses).toBe(55);
    expect(stats.pass).toBe(40);
    expect(stats.fail).toBe(10);
    expect(stats.unknown).toBe(5);
    expect(stats.recent).toHaveLength(50);
    expect(stats.lastUsedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(lib.history('lib.agent.evidence')).toHaveLength(initialHistory);
  });

  it('does not promote on unknown/no-op evidence with strict thresholds and preserves rollback state', () => {
    const lib = new ActionLibrary({ thresholds: { minUses: 3, minPassRate: 0.6, recentWindow: 5, minRecentPassRate: 0.6 } });
    lib.define(def('lib.agent.unknown'));
    for (let i = 0; i < 3; i++) lib.record('lib.agent.unknown', 1, unknown);
    expect(lib.evaluate('lib.agent.unknown', 1).activate).toBe(false);

    lib.define(def('lib.agent.rollback'), { draft: true });
    for (let i = 0; i < 3; i++) lib.record('lib.agent.rollback', 1, pass);
    lib.activate('lib.agent.rollback', 1);
    lib.record('lib.agent.rollback', 1, fail);
    lib.record('lib.agent.rollback', 1, fail);
    expect(lib.get('lib.agent.rollback')!.rollbackRequired?.reason).toContain('consecutive');
    expect(lib.history('lib.agent.rollback').map((e) => e.action)).toEqual(['define', 'activate']);
  });

  it('round-trips evidence and lifecycle without a per-run history ledger', () => {
    const lib = new ActionLibrary();
    lib.define(def('lib.agent.persist'));
    for (let i = 0; i < 3; i++) lib.record('lib.agent.persist', 1, pass);
    lib.activate('lib.agent.persist', 1);
    lib.record('lib.agent.persist', 1, fail);
    lib.record('lib.agent.persist', 1, { ...fail, regression: true });
    const historyBefore = lib.history('lib.agent.persist').length;
    const json = JSON.parse(JSON.stringify(lib.toJSON()));
    const restored = ActionLibrary.fromJSON(json);
    const before = restored.version('lib.agent.persist', 1)!.stats;
    expect(before.uses).toBe(5);
    expect(before.pass).toBe(3);
    expect(before.fail).toBe(2);
    expect(before.recent).toHaveLength(5);
    expect(before.lastUsedAt).toBeTruthy();
    expect(restored.get('lib.agent.persist')!.rollbackRequired?.version).toBe(1);
    expect(restored.active('lib.agent.persist')?.version).toBe(1);
    expect(restored.history('lib.agent.persist')).toHaveLength(historyBefore);
    restored.record('lib.agent.persist', 1, pass);
    expect(restored.version('lib.agent.persist', 1)!.stats.uses).toBe(6);
    expect(restored.history('lib.agent.persist')).toHaveLength(historyBefore);
  });

  it('keeps builtin stdlib flows authoritative over stale persisted JSON without persisting them', () => {
    const stale = new ActionLibrary();
    stale.installBuiltin({ name: 'lib.std.staircase_down', steps: [{ op: 'let', name: 'old', value: 1 }] });
    const persisted = JSON.parse(JSON.stringify(stale.toJSON()));
    expect(persisted.actions).toEqual([]);

    // Even when a legacy JSON file contains an older lib.std.* entry, installBuiltin overrides it.
    const legacyJson = {
      thresholds: DEFAULT_THRESHOLDS,
      actions: [{
        name: 'lib.std.staircase_down',
        description: 'stale',
        activeVersion: 1,
        versions: [{
          version: 1,
          status: 'active' as const,
          program: { name: 'lib.std.staircase_down', steps: [{ op: 'let', name: 'stale', value: true }] },
          stats: { uses: 5, pass: 0, fail: 5, unknown: 0, recent: ['fail' as const, 'fail' as const], repairs: 0, regressions: 0, lastUsedAt: null },
        }],
        history: [],
      }],
    };
    const loaded = ActionLibrary.fromJSON(legacyJson);
    const updatedProgram = { name: 'lib.std.staircase_down', steps: [{ op: 'let', name: 'fresh', value: 2 }] };
    loaded.installBuiltin(updatedProgram);
    expect(loaded.active('lib.std.staircase_down')?.program).toEqual(updatedProgram);
    loaded.record('lib.std.staircase_down', 1, fail);
    loaded.record('lib.std.staircase_down', 1, fail);
    expect(loaded.get('lib.std.staircase_down')?.rollbackRequired).toBeUndefined();
    expect(loaded.retire('lib.std.staircase_down', 'blocked')).toBe(false);
    expect(loaded.toJSON().actions).toEqual([]);
  });
});

describe('ActionLibrary: standalone GuardTemplate lifecycle & resolution', () => {
  it('defines, activates, resolves refs, rolls back, retires, and excludes builtins from JSON', () => {
    const lib = new ActionLibrary();
    lib.installBuiltinGuard({
      name: 'lib.guard.entity_near',
      params: {
        radius: { kind: 'number', default: 8 },
        hostile: { kind: 'boolean', nullable: true },
      },
      guard: {
        id: 'entity_near',
        mode: 'trip',
        when: {
          op: '==',
          args: [
            { op: 'len', args: [{ query: { kind: 'entities', filter: { hostile: { var: 'hostile' }, radius: { var: 'radius' } } } }] },
            0,
          ],
        },
      },
    });

    const userGuard = lib.defineGuard({
      name: 'lib.guard.min_hp',
      params: { minHp: { kind: 'integer', default: 10 } },
      guard: {
        id: 'min_hp',
        mode: 'trip',
        when: { op: '>=', args: [{ query: { kind: 'self', field: 'hp' } }, { var: 'minHp' }] },
      },
    });
    expect(userGuard.status).toBe('active');
    expect(lib.activeGuard('lib.guard.min_hp')?.version).toBe(1);

    const draftGuard = lib.defineGuard({
      name: 'lib.guard.min_hp',
      params: { minHp: { kind: 'integer', default: 14 } },
      guard: {
        id: 'min_hp',
        mode: 'halt',
        when: { op: '>=', args: [{ query: { kind: 'self', field: 'hp' } }, { var: 'minHp' }] },
      },
    }, { draft: true });
    expect(draftGuard.status).toBe('draft');
    expect(lib.activeGuard('lib.guard.min_hp')?.version).toBe(1);

    lib.activateGuard('lib.guard.min_hp', 2);
    expect(lib.activeGuard('lib.guard.min_hp')?.version).toBe(2);

    const resolved = lib.resolveGuards([
      { ref: 'lib.guard.entity_near', params: { hostile: true }, mode: 'halt' },
      { ref: 'lib.guard.min_hp', params: { minHp: 12 } },
      { ref: 'lib.guard.min_hp', params: { minHp: 6 } },
    ]);
    expect(resolved).toHaveLength(3);
    expect(resolved[0]).toMatchObject({ id: 'entity_near', mode: 'halt' });
    expect(resolved[1]).toMatchObject({ id: 'min_hp', mode: 'halt' });
    expect(resolved[2]).toMatchObject({ id: 'min_hp#1', mode: 'halt' });

    const persisted = JSON.parse(JSON.stringify(lib.toJSON()));
    expect(persisted.guards.map((g: { name: string }) => g.name)).toEqual(['lib.guard.min_hp']);
    const restored = ActionLibrary.fromJSON(persisted);
    expect(restored.activeGuard('lib.guard.min_hp')?.version).toBe(2);

    expect(lib.rollbackGuard('lib.guard.min_hp', 'revert')).toBe(true);
    expect(lib.activeGuard('lib.guard.min_hp')?.version).toBe(1);
    expect(lib.retireGuard('lib.guard.min_hp', 'done')).toBe(true);
    expect(lib.activeGuard('lib.guard.min_hp')).toBeUndefined();
    expect(lib.retireGuard('lib.guard.entity_near', 'builtin')).toBe(false);
  });
});
