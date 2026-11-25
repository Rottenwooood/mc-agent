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
});
