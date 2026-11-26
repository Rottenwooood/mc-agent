import { describe, expect, it } from 'vitest';
import { blockId, cellBlockId, isAir, isLogRemoval } from './verifiers/wire.mjs';

describe('v2 observer wire reads used by independent verifiers', () => {
  it('reads BlockSpec.id from events and cells', () => {
    const event = {
      seq: 9,
      actor: 'Bot',
      before: { id: 'minecraft:stripped_oak_log', props: { axis: 'y' } },
      after: { id: 'minecraft:air', props: {} },
    };
    expect(blockId(event.before)).toBe('minecraft:stripped_oak_log');
    expect(blockId(event.after)).toBe('minecraft:air');
    expect(isAir(blockId(event.after))).toBe(true);
    expect(cellBlockId({ pos: [1, 2, 3], spec: { id: 'minecraft:coal_ore' } })).toBe('minecraft:coal_ore');
  });

  it('counts only the player log removal with independence from action results', () => {
    const logs = new Set(['minecraft:stripped_oak_log']);
    expect(isLogRemoval({ actor: 'Bot', before: { id: 'minecraft:stripped_oak_log' }, after: { id: 'minecraft:air' } }, 'Bot', logs)).toBe(true);
    expect(isLogRemoval({ actor: 'Setup', before: { id: 'minecraft:stripped_oak_log' }, after: { id: 'minecraft:air' } }, 'Bot', logs)).toBe(false);
    expect(isLogRemoval({ actor: 'Bot', before: { id: 'minecraft:stone' }, after: { id: 'minecraft:air' } }, 'Bot', logs)).toBe(false);
  });
});
