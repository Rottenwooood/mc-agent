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
  it('defines drafts and does not activate them', () => {
    const lib = new ActionLibrary();
    const v = lib.define(def('lib.agent.get_wood'));
    expect(v.version).toBe(1);
    expect(v.status).toBe('draft');
    expect(lib.active('lib.agent.get_wood')).toBeUndefined();
  });

  it('activates only after enough real uses with a good pass rate', () => {
    const lib = new ActionLibrary();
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

  it('rejects a low pass rate and a degraded recent window', () => {
    const lib = new ActionLibrary({ thresholds: { minUses: 3, minPassRate: 0.9, recentWindow: 5, minRecentPassRate: 0.5 } });
    lib.define(def('lib.agent.x'));
    lib.record('lib.agent.x', 1, pass);
    lib.record('lib.agent.x', 1, fail);
    lib.record('lib.agent.x', 1, fail);
    expect(lib.evaluate('lib.agent.x', 1).activate).toBe(false);

    const recent = new ActionLibrary();
    recent.define(def('lib.agent.y'));
    for (let i = 0; i < 5; i++) recent.record('lib.agent.y', 1, pass);
    recent.record('lib.agent.y', 1, fail);
    recent.record('lib.agent.y', 1, fail);
    recent.record('lib.agent.y', 1, fail);
    expect(recent.evaluate('lib.agent.y', 1).activate).toBe(false);
  });
});

describe('ActionLibrary: rollback lifecycle', () => {
  const activate = (lib: ActionLibrary, name: string, version: number) => {
    for (let i = 0; i < 3; i++) lib.record(name, version, pass);
    lib.activate(name, version);
  };

  it('supersedes the previous active and rolls back to it', () => {
    const lib = new ActionLibrary();
    lib.define(def('lib.agent.build'));
    activate(lib, 'lib.agent.build', 1);
    lib.define(def('lib.agent.build'));
    activate(lib, 'lib.agent.build', 2);
    expect(lib.active('lib.agent.build')?.version).toBe(2);
    expect(lib.version('lib.agent.build', 1)!.status).toBe('superseded');

    lib.rollback('lib.agent.build', 'held-out regression');
    expect(lib.active('lib.agent.build')?.version).toBe(1);
    expect(lib.version('lib.agent.build', 2)!.status).toBe('broken');
  });

  it('marks rollbackRequired on a regression or two consecutive failures', () => {
    const lib = new ActionLibrary();
    lib.define(def('lib.agent.mine'));
    activate(lib, 'lib.agent.mine', 1);
    lib.record('lib.agent.mine', 1, { ...fail, regression: true });
    expect(lib.get('lib.agent.mine')!.rollbackRequired?.version).toBe(1);
    lib.rollback('lib.agent.mine', 'regression');
    expect(lib.get('lib.agent.mine')!.rollbackRequired).toBeUndefined();

    lib.define(def('lib.agent.mine'));
    activate(lib, 'lib.agent.mine', 2);
    lib.record('lib.agent.mine', 2, fail);
    lib.record('lib.agent.mine', 2, fail);
    expect(lib.get('lib.agent.mine')!.rollbackRequired?.reason).toContain('consecutive');
  });

  it('round-trips through JSON and keeps only active programs publishable', () => {
    const lib = new ActionLibrary();
    lib.define(def('lib.agent.get_wood'));
    activate(lib, 'lib.agent.get_wood', 1);
    lib.define(def('lib.agent.get_wood'));
    const restored = ActionLibrary.fromJSON(lib.toJSON());
    expect(restored.active('lib.agent.get_wood')?.version).toBe(1);
    expect(restored.activePrograms().map((v) => v.program.name)).toEqual(['lib.agent.get_wood']);
    expect(restored.version('lib.agent.get_wood')?.status).toBe('draft');
  });

  it('uses sane defaults', () => {
    expect(DEFAULT_THRESHOLDS.minUses).toBeGreaterThanOrEqual(3);
    expect(DEFAULT_THRESHOLDS.minPassRate).toBeGreaterThan(0);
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
