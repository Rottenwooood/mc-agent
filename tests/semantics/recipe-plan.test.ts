import { describe, expect, it } from 'vitest';
import type { RecipesResponse } from '@mc-agent/schema';
import { planRecipe } from '@mc-agent/world/v2';

describe('planRecipe', () => {
  it('treats ingredient alternatives as choices, not independent missing requirements', () => {
    const response: RecipesResponse = {
      fuelTicks: {},
      recipes: [{
        kind: 'crafting_shapeless',
        result: { item: 'minecraft:torch', count: 1 },
        requiresTable: false,
        ingredients: [
          { items: ['minecraft:coal', 'minecraft:charcoal'], count: 1 },
          { items: ['minecraft:stick'], count: 1 },
        ],
      }],
    };
    const plan = planRecipe(response, new Map([['minecraft:charcoal', 1], ['minecraft:stick', 1]]), 'minecraft:torch', 1);
    expect(plan).not.toBeNull();
    expect(plan!.missing).toEqual([]);
  });


  it('deducts a shared inventory across repeated ingredient slots', () => {
    const response: RecipesResponse = {
      fuelTicks: {},
      recipes: [{
        kind: 'crafting_shaped',
        result: { item: 'minecraft:stick', count: 4 },
        requiresTable: false,
        ingredients: [
          { items: ['minecraft:oak_planks'], count: 1 },
          { items: ['minecraft:oak_planks'], count: 1 },
        ],
      }],
    };
    const plan = planRecipe(response, new Map([['minecraft:oak_planks', 1]]), 'minecraft:stick', 4);
    expect(plan!.missing).toEqual([{ item: 'minecraft:oak_planks', need: 1, have: 0 }]);
  });

  it('accepts slot-bearing inventory stacks', () => {
    const response: RecipesResponse = {
      fuelTicks: {},
      recipes: [{
        kind: 'crafting_shapeless',
        result: { item: 'minecraft:stick', count: 4 },
        requiresTable: false,
        ingredients: [{ items: ['minecraft:oak_planks'], count: 1 }, { items: ['minecraft:oak_planks'], count: 1 }],
      }],
    };
    const plan = planRecipe(response, [
      { invSlot: 0, item: 'minecraft:oak_planks', count: 1 },
      { invSlot: 1, item: 'minecraft:oak_planks', count: 1 },
    ], 'minecraft:stick', 4);
    expect(plan!.missing).toEqual([]);
  });
  it('reports only the chosen missing alternative', () => {
    const response: RecipesResponse = {
      fuelTicks: {},
      recipes: [{
        kind: 'crafting_shaped',
        result: { item: 'minecraft:stone_pickaxe', count: 1 },
        requiresTable: true,
        ingredients: [{ items: ['minecraft:cobblestone'], count: 3 }, { items: ['minecraft:stick'], count: 2 }],
      }],
    };
    const plan = planRecipe(response, new Map([['minecraft:cobblestone', 1]]), 'minecraft:stone_pickaxe', 1);
    expect(plan!.missing).toEqual([
      { item: 'minecraft:cobblestone', need: 3, have: 1 },
      { item: 'minecraft:stick', need: 2, have: 0 },
    ]);
  });

  it('does not select a smelting recipe for grid crafting', () => {
    const response: RecipesResponse = {
      fuelTicks: {},
      recipes: [{
        kind: 'smelting',
        result: { item: 'minecraft:iron_ingot', count: 1 },
        requiresTable: false,
        ingredients: [{ items: ['minecraft:raw_iron'], count: 1 }],
        cookingTicks: 200,
      }],
    };
    expect(planRecipe(response, new Map([['minecraft:raw_iron', 4]]), 'minecraft:iron_ingot', 1)).toBeNull();
  });

});
