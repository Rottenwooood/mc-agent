import { describe, expect, it } from 'vitest';
import {
  CARDINAL_DIRS,
  CLICK_MODES,
  FAILURE_REASONS,
  INVENTORY_MENU,
  LOOK_DEFAULTS,
  RECEIPT_CODES,
  cardinalBasis,
  compactDelta,
  invSlotToMenuSlot,
  matchBlockSpec,
  normalizeId,
  receiptCodeToReason,
  isUnknown,
  kleeneAnd,
  kleeneNot,
  kleeneOr,
  triToEffect,
  unknown,
  type CardinalDir,
  type WorldDelta,
} from '@mc-agent/schema';

const z = (n: number): number => (n === 0 ? 0 : n);
const v3 = (v: readonly number[]): number[] => [z(v[0]!), z(v[1]!), z(v[2]!)];

describe('cardinal basis (frozen table)', () => {
  it('matches the four frozen directions', () => {
    expect(v3(cardinalBasis('north').fwd)).toEqual([0, 0, -1]);
    expect(v3(cardinalBasis('north').right)).toEqual([1, 0, 0]);
    expect(v3(cardinalBasis('east').fwd)).toEqual([1, 0, 0]);
    expect(v3(cardinalBasis('east').right)).toEqual([0, 0, 1]);
    expect(v3(cardinalBasis('south').fwd)).toEqual([0, 0, 1]);
    expect(v3(cardinalBasis('south').right)).toEqual([-1, 0, 0]);
    expect(v3(cardinalBasis('west').fwd)).toEqual([-1, 0, 0]);
    expect(v3(cardinalBasis('west').right)).toEqual([0, 0, -1]);
  });

  it('satisfies right = fwd x up and is orthonormal', () => {
    for (const dir of CARDINAL_DIRS as readonly CardinalDir[]) {
      const { fwd, right, up } = cardinalBasis(dir);
      expect(v3(cross(fwd, up))).toEqual(v3(right));
      expect(dot(fwd, right)).toBe(0);
      expect(dot(fwd, up)).toBe(0);
      expect(dot(right, up)).toBe(0);
      expect(len(fwd)).toBe(1);
      expect(len(right)).toBe(1);
      expect(len(up)).toBe(1);
    }
  });

  it('lists exactly four directions', () => {
    expect([...CARDINAL_DIRS]).toEqual(['north', 'south', 'east', 'west']);
    expect(Object.isFrozen(CARDINAL_DIRS)).toBe(true);
  });
});

describe('match_block semantics', () => {
  it('normalises the namespace', () => {
    expect(normalizeId('stone')).toBe('minecraft:stone');
    expect(normalizeId('modid:thing')).toBe('modid:thing');
    expect(matchBlockSpec({ id: 'stone' }, { id: 'minecraft:stone' })).toBe(true);
  });

  it('treats an absent or empty props map as any state', () => {
    expect(matchBlockSpec({ id: 'minecraft:oak_stairs', props: { facing: 'north' } }, { id: 'minecraft:oak_stairs' })).toBe(true);
    expect(matchBlockSpec({ id: 'minecraft:oak_stairs' }, { id: 'minecraft:oak_stairs', props: {} })).toBe(true);
  });

  it('does a strict string subset match', () => {
    const actual = { id: 'minecraft:furnace', props: { facing: 'north', lit: 'true' } };
    expect(matchBlockSpec(actual, { id: 'minecraft:furnace', props: { lit: 'true' } })).toBe(true);
    expect(matchBlockSpec(actual, { id: 'minecraft:furnace', props: { facing: 'north', lit: 'true' } })).toBe(true);
    expect(matchBlockSpec(actual, { id: 'minecraft:furnace', props: { lit: 'false' } })).toBe(false);
    expect(matchBlockSpec(actual, { id: 'minecraft:furnace', props: { level: '3' } })).toBe(false);
  });

  it('never coerces strings or trims whitespace', () => {
    expect(matchBlockSpec({ id: 'minecraft:wheat', props: { age: '7' } }, { id: 'minecraft:wheat', props: { age: '7' } })).toBe(true);
    expect(matchBlockSpec({ id: 'minecraft:wheat', props: { age: '7' } }, { id: 'minecraft:wheat', props: { age: ' 7' } })).toBe(false);
    expect(matchBlockSpec({ id: 'minecraft:wheat', props: { age: '7' } }, { id: 'minecraft:wheat', props: { age: '07' } })).toBe(false);
  });

  it('rejects different ids', () => {
    expect(matchBlockSpec({ id: 'minecraft:stone' }, { id: 'minecraft:cobblestone' })).toBe(false);
  });

  it('compares a slab by its real property name', () => {
    const slab = { id: 'minecraft:oak_slab', props: { type: 'top', waterlogged: 'false' } };
    expect(matchBlockSpec(slab, { id: 'minecraft:oak_slab', props: { type: 'top' } })).toBe(true);
    expect(matchBlockSpec(slab, { id: 'minecraft:oak_slab', props: { half: 'top' } })).toBe(false);
  });
});

describe('receipt codes map onto the closed failure set', () => {
  it('has no duplicate codes or reasons', () => {
    expect(new Set(RECEIPT_CODES).size).toBe(RECEIPT_CODES.length);
    expect(new Set(FAILURE_REASONS).size).toBe(FAILURE_REASONS.length);
    expect(Object.isFrozen(RECEIPT_CODES)).toBe(true);
    expect(Object.isFrozen(FAILURE_REASONS)).toBe(true);
  });

  it('declares the frozen cardinality', () => {
    expect(RECEIPT_CODES.length).toBe(9);
    expect(FAILURE_REASONS.length).toBe(15);
  });

  it('maps every receipt code, with ok having no failure', () => {
    expect(receiptCodeToReason('ok')).toBeNull();
    for (const code of RECEIPT_CODES) {
      const reason = receiptCodeToReason(code);
      if (code === 'ok') expect(reason).toBeNull();
      else expect(FAILURE_REASONS).toContain(reason);
    }
  });

  it('uses the frozen specific mappings', () => {
    expect(receiptCodeToReason('blocked_by')).toBe('blocked_by_obstacle');
    expect(receiptCodeToReason('busy')).toBe('precondition_failed');
    expect(receiptCodeToReason('invalid_window')).toBe('precondition_failed');
    expect(receiptCodeToReason('error')).toBe('backend_error');
    expect(receiptCodeToReason('out_of_reach')).toBe('out_of_reach');
    expect(receiptCodeToReason('no_path')).toBe('no_path');
    expect(receiptCodeToReason('stalled')).toBe('stalled');
    expect(receiptCodeToReason('cancelled')).toBe('cancelled');
  });
});

describe('inventory slot mapping', () => {
  it('maps InvSlot 0..35 to window-0 menu slots', () => {
    expect(invSlotToMenuSlot(0)).toBe(36);
    expect(invSlotToMenuSlot(8)).toBe(44);
    expect(invSlotToMenuSlot(9)).toBe(9);
    expect(invSlotToMenuSlot(35)).toBe(35);
  });

  it('rejects armour/offhand and non-integers', () => {
    expect(() => invSlotToMenuSlot(36)).toThrow(RangeError);
    expect(() => invSlotToMenuSlot(40)).toThrow(RangeError);
    expect(() => invSlotToMenuSlot(-1)).toThrow(RangeError);
    expect(() => invSlotToMenuSlot(1.5)).toThrow(RangeError);
    expect(() => invSlotToMenuSlot(Number.NaN)).toThrow(RangeError);
  });

  it('pins the vanilla window-0 constants', () => {
    expect(INVENTORY_MENU.resultSlot).toBe(0);
    expect(INVENTORY_MENU.craftIn).toEqual([1, 2, 3, 4]);
    expect(INVENTORY_MENU.armor).toEqual({ head: 5, chest: 6, legs: 7, feet: 8 });
    expect(INVENTORY_MENU.main).toEqual({ start: 9, end: 35 });
    expect(INVENTORY_MENU.hotbar).toEqual({ start: 36, end: 44 });
    expect(INVENTORY_MENU.offhand).toBe(45);
  });
});

describe('compactDelta', () => {
  const delta: WorldDelta = {
    span: { fromTick: 10, toTick: 20, elapsedMs: 500 },
    blocks: { changes: [{ pos: [1, 2, 3], before: { id: 'minecraft:stone' }, after: { id: 'minecraft:air' } }] },
    inventory: {
      slotDiffs: [{ invSlot: 0, before: null, after: { item: 'minecraft:stone', count: 3 } }],
      netCounts: { 'minecraft:stone': 3 },
    },
    window: {
      windowId: 0,
      type: 'minecraft:inventory',
      slotDiffs: [{ menuSlot: 36, before: null, after: { item: 'minecraft:stone', count: 3 } }],
      furnace: { litTime: 1, litDuration: 2, cookProgress: 3, cookTotal: 4 },
    },
    drops: { spawned: [], remainingNearby: [] },
    entities: { damaged: [], killed: [] },
    self: { hpDelta: 0, foodDelta: 0, airTicksDelta: 0 },
  };

  it('drops per-cell detail but keeps net counts and furnace progress', () => {
    const c = compactDelta(delta);
    expect(c.blocks.changes).toEqual([]);
    expect(c.inventory.slotDiffs).toEqual([]);
    expect(c.inventory.netCounts).toEqual({ 'minecraft:stone': 3 });
    expect(c.window?.slotDiffs).toEqual([]);
    expect(c.window?.furnace).toEqual(delta.window?.furnace);
    expect(c.span).toEqual(delta.span);
    expect(c.self).toEqual(delta.self);
  });

  it('does not mutate the input and does not alias nested arrays', () => {
    const before = JSON.stringify(delta);
    const c = compactDelta(delta);
    expect(JSON.stringify(delta)).toBe(before);
    expect(c.inventory.slotDiffs).not.toBe(delta.inventory.slotDiffs);
    expect(c.blocks.changes).not.toBe(delta.blocks.changes);
  });

  it('summarises block changes before dropping detail', () => {
    const c = compactDelta(delta);
    expect(c.blocks.truncated).toEqual({
      total: 1,
      summary: { 'minecraft:stone->minecraft:air': 1 },
    });
  });

  it('keeps truncation summaries', () => {
    const withTruncation: WorldDelta = {
      ...delta,
      blocks: { changes: delta.blocks.changes, truncated: { total: 900, summary: { 'minecraft:stone': 900 } } },
    };
    expect(compactDelta(withTruncation).blocks.truncated).toEqual({ total: 900, summary: { 'minecraft:stone': 900 } });
  });
});

describe('runtime enums stay in step with the spec', () => {
  it('has exactly seven click modes and none of the removed ones', () => {
    expect([...CLICK_MODES]).toEqual(['left', 'right', 'shift_left', 'shift_right', 'swap_hotbar', 'drop_one', 'drop_stack']);
    expect(Object.isFrozen(CLICK_MODES)).toBe(true);
    expect(CLICK_MODES as readonly string[]).not.toContain('drag');
    expect(CLICK_MODES as readonly string[]).not.toContain('double_click');
    expect(CLICK_MODES as readonly string[]).not.toContain('swap_offhand');
  });

  it('has the frozen failure reasons', () => {
    expect(FAILURE_REASONS).toContain('budget_exceeded');
    expect(FAILURE_REASONS).toContain('stale_intent');
    expect(FAILURE_REASONS).toContain('reflex_triggered');
    expect(FAILURE_REASONS).toContain('guard_tripped');
    expect(FAILURE_REASONS).toContain('blocked_by_obstacle');
  });
});

function dot(a: readonly number[], b: readonly number[]): number {
  return (a[0]! * b[0]!) + (a[1]! * b[1]!) + (a[2]! * b[2]!);
}

function cross(a: readonly number[], b: readonly number[]): number[] {
  return [
    a[1]! * b[2]! - a[2]! * b[1]!,
    a[2]! * b[0]! - a[0]! * b[2]!,
    a[0]! * b[1]! - a[1]! * b[0]!,
  ];
}

function len(a: readonly number[]): number {
  return Math.hypot(a[0]!, a[1]!, a[2]!);
}


describe('LookParams defaults', () => {
  it('pins the single source of defaults', () => {
    expect(LOOK_DEFAULTS).toEqual({
      detail: 'standard',
      briefRadius: 24,
      standardRadius: 20,
      voxelRadius: 5,
      voxelHeight: 3,
      overviewMapRadius: 128,
      focus: 'general',
      briefMaxChars: 1200,
      standardMaxChars: 3200,
      overviewMapMaxChars: 4800,
      hudMaxChars: 600,
    });
    expect(Object.isFrozen(LOOK_DEFAULTS)).toBe(true);
  });
});

describe('Kleene three-valued helpers', () => {
  it('and: false dominates, unknown survives', () => {
    expect(kleeneAnd([true, true])).toBe(true);
    expect(kleeneAnd([true, false, undefined])).toBe(false);
    expect(kleeneAnd([true, undefined])).toBeUndefined();
    expect(kleeneAnd([])).toBe(true);
  });

  it('or: true dominates, unknown survives', () => {
    expect(kleeneOr([false, undefined])).toBeUndefined();
    expect(kleeneOr([false, true])).toBe(true);
    expect(kleeneOr([false, false])).toBe(false);
    expect(kleeneOr([])).toBe(false);
  });

  it('not preserves unknown', () => {
    expect(kleeneNot(undefined)).toBeUndefined();
    expect(kleeneNot(true)).toBe(false);
    expect(kleeneNot(false)).toBe(true);
  });

  it('maps to effect status without collapsing unknown', () => {
    expect(triToEffect(true)).toBe('pass');
    expect(triToEffect(false)).toBe('fail');
    expect(triToEffect(undefined)).toBe('unobservable');
  });

  it('builds and detects Unknown facts', () => {
    const u = unknown('stream stale');
    expect(isUnknown(u)).toBe(true);
    expect(isUnknown({ value: 1 })).toBe(false);
    expect(isUnknown(null)).toBe(false);
    expect(u.reason).toBe('stream stale');
  });
});
