import { describe, expect, it } from 'vitest';
import * as convert from '../../packages/adapters/observer/src/convert.js';
import { classifyBlock, EventBus, ObservationProjector, WorldStore } from '@mc-agent/world/v2';
import { evalExpr } from '@mc-agent/kernel';
import { FakeWorldPort, emptySnapshot, fact, selfState } from '../helpers/fakePort.js';

describe('Universal Mod Compatibility (Zero Hardcoding)', () => {
  it('wire->model conversion preserves modded block/window/recipe metadata', () => {
    const block = convert.blockSpec({
      id: 'farmersdelight:tomatoes',
      props: { age: '3' },
      has_block_entity: true,
      is_mature: true,
      max_age: 3,
    });
    expect(block).toEqual({
      id: 'farmersdelight:tomatoes',
      props: { age: '3' },
      hasBlockEntity: true,
      isMature: true,
      maxAge: 3,
    });

    const win = convert.windowState({
      window_id: 9,
      type: 'mekanism:enrichment_chamber',
      carried: null,
      data_slots: [42, 200, 12000],
      slots: [{
        menu_slot: 0,
        section: 'container',
        x: 56,
        y: 17,
        may_pickup: true,
        max_stack_size: 64,
        may_place_carried: true,
        stack: { item: 'create:crushed_raw_zinc', count: 4 },
      }],
    });
    expect(win.dataSlots).toEqual([42, 200, 12000]);
    expect(win.slots[0]).toMatchObject({ x: 56, y: 17, mayPickup: true, maxStackSize: 64, mayPlaceCarried: true });

    const rec = convert.recipes({
      recipes: [{
        id: 'create:milling/wheat',
        kind: 'create:milling',
        recipe_type: 'create:milling',
        result: { item: 'create:wheat_flour', count: 1 },
        requires_table: false,
        ingredients: [{ items: ['minecraft:wheat'], count: 1 }],
      }],
      fuel_ticks: {},
    });
    expect(rec.recipes[0]).toMatchObject({ kind: 'create:milling', recipeType: 'create:milling' });
  });

  it('classifies modded blocks by authoritative tags & properties and folds unknown dimension terrain by frequency', async () => {
    const tags = {
      blocks: {
        'c:ores': ['create:zinc_ore', 'ae2:certus_quartz_ore'],
        'c:logs': ['biomesoplenty:fir_log'],
        'c:leaves': ['biomesoplenty:fir_leaves'],
      },
      entities: {},
      items: {},
    };
    expect(classifyBlock('create:zinc_ore', { id: 'create:zinc_ore' }, tags)).toBe('ore');
    expect(classifyBlock('biomesoplenty:fir_log', { id: 'biomesoplenty:fir_log' }, tags)).toBe('log');
    expect(classifyBlock('mekanism:enrichment_chamber', { id: 'mekanism:enrichment_chamber', hasBlockEntity: true }, tags)).toBe('functional');
    expect(classifyBlock('mod:custom_bench', { id: 'mod:custom_bench', hasMenu: true }, tags)).toBe('functional');
    expect(classifyBlock('farmersdelight:tomatoes', { id: 'farmersdelight:tomatoes', isMature: true, maxAge: 3 }, tags)).toBe('crop');

    const port = new FakeWorldPort();
    port.tagResult = fact(tags, 0);
    const cells: Array<{ pos: [number, number, number]; spec: { id: string; hasBlockEntity?: boolean; isMature?: boolean }; exposed: true }> = [];
    for (let x = -5; x <= 5; x += 1) {
      for (let z = -5; z <= 5; z += 1) {
        cells.push({ pos: [x, 64, z], spec: { id: 'aether:holystone' }, exposed: true });
      }
    }
    cells.push({ pos: [2, 65, 0], spec: { id: 'create:zinc_ore' }, exposed: true });
    cells.push({ pos: [3, 65, 0], spec: { id: 'mekanism:enrichment_chamber', hasBlockEntity: true }, exposed: true });
    cells.push({ pos: [4, 65, 0], spec: { id: 'farmersdelight:tomatoes', isMature: true }, exposed: true });

    port.snapshotHandler = (req) => {
      if (req.want.includes('blocks')) return fact(emptySnapshot({ serverTick: 100, blocks: cells }));
      return fact(emptySnapshot({
        serverTick: 100,
        self: selfState({ dimension: 'aether:the_aether' }),
        inventory: [
          { invSlot: 0, item: 'create:wrench', count: 1, meta: { damage: 5, maxDamage: 500 } },
        ],
        window: {
          windowId: 7,
          type: 'mekanism:enrichment_chamber',
          carried: null,
          slots: [],
          dataSlots: [88, 200],
        },
      }));
    };

    const bus = new EventBus(port, { retryMs: 5 });
    const store = new WorldStore(port, bus, { freshnessMs: 999_999 });
    await store.bootstrap();
    try {
      const projector = new ObservationProjector(store);
      const look = await projector.projectLook({ detail: 'standard' });
      expect('unknown' in look).toBe(false);
      if (!('unknown' in look)) {
        // Frequency folding automatically folds aether:holystone without any hardcoded terrain list.
        expect(look.value.text).toContain('background: aether:holystone');
        expect(look.value.text).toContain('obj:ore:');
        expect(look.value.text).toContain('obj:functional:');
        expect(look.value.text).toContain('obj:crop:');
      }

      // Modded tool detected purely by maxDamage > 0, zero regex.
      const inv = projector.projectInventory('summary');
      expect('unknown' in inv).toBe(false);
      if (!('unknown' in inv) && 'tools' in inv.value) {
        expect(inv.value.tools.map((t) => t.item)).toEqual(['create:wrench']);
      }

      // Universal Flow queries for modded machines & crops.
      expect(evalExpr({ query: { kind: 'window_data', index: 0 } }, { store })).toBe(88);
      expect(evalExpr({ query: { kind: 'window_data', index: 1 } }, { store })).toBe(200);
      expect(evalExpr({ query: { kind: 'block_prop', pos: [4, 65, 0], prop: 'is_mature' } }, { store })).toBe(true);
      expect(evalExpr({ query: { kind: 'block_prop', pos: [3, 65, 0], prop: 'has_block_entity' } }, { store })).toBe(true);
      expect(evalExpr({ query: { kind: 'block_prop', pos: [2, 65, 0], prop: 'is_ore' } }, { store })).toBe(true);
    } finally {
      bus.stop();
      store.stop();
    }
  });
});
