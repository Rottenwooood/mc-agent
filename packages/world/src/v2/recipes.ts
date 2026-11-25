// The single recipe planner shared by obs.recipes and L2 act.work.craft (spec §7.2).
// Ingredient alternatives are choices, not independent requirements; repeated ingredients
// consume one shared inventory and are planned strongest-constraint-first.

import type { InvItemStack, RecipeEntry, RecipesResponse } from '@mc-agent/schema';
import { normalizeId } from '@mc-agent/schema';

export interface RecipeMissing {
  item: string;
  need: number;
  have: number;
}

export interface RecipePlan {
  recipe: RecipeEntry;
  times: number;
  requiresTable: boolean;
  missing: RecipeMissing[];
}

export type RecipeInventory = ReadonlyMap<string, number> | ReadonlyArray<InvItemStack | { item: string; count: number }>;

export function planRecipe(
  response: RecipesResponse,
  inventory: RecipeInventory,
  item: string,
  count = 1,
): RecipePlan | null {
  const wanted = normalizeId(item);
  const candidates = response.recipes.filter((r) => normalizeId(r.result.item) === wanted);
  if (candidates.length === 0) return null;
  const available = inventoryCounts(inventory);
  const scored = candidates.map((recipe) => {
    const times = Math.max(1, Math.ceil(Math.max(1, count) / Math.max(1, recipe.result.count)));
    const missing = simulate(recipe, times, available);
    return {
      recipe,
      times,
      requiresTable: recipe.requiresTable,
      missing,
      cost: missing.reduce((n, m) => n + (m.need - m.have), 0) + (recipe.requiresTable ? 1 : 0),
    };
  });
  scored.sort((a, b) => a.cost - b.cost);
  const best = scored[0]!;
  return { recipe: best.recipe, times: best.times, requiresTable: best.requiresTable, missing: best.missing };
}

function inventoryCounts(inventory: RecipeInventory): Map<string, number> {
  if (inventory instanceof Map) return new Map(inventory);
  const out = new Map<string, number>();
  const entries: ReadonlyArray<InvItemStack | { item: string; count: number }> = Array.isArray(inventory)
    ? inventory
    : [];
  for (const stack of entries) {
    const key = normalizeId(stack.item);
    out.set(key, (out.get(key) ?? 0) + Math.max(0, stack.count));
  }
  return out;
}

function simulate(recipe: RecipeEntry, times: number, available: Map<string, number>): RecipeMissing[] {
  const remaining = new Map(available);
  const missing: RecipeMissing[] = [];
  const ingredients = [...recipe.ingredients].sort((a, b) => {
    if (a.items.length !== b.items.length) return a.items.length - b.items.length;
    return b.count - a.count;
  });
  for (const ingredient of ingredients) {
    const need = Math.max(0, ingredient.count) * times;
    if (need <= 0) continue;
    let chosen = ingredient.items[0] ?? '';
    let chosenHave = -1;
    for (const option of ingredient.items) {
      const have = remaining.get(normalizeId(option)) ?? 0;
      if (have > chosenHave) {
        chosen = option;
        chosenHave = have;
      }
    }
    const have = Math.max(0, chosenHave);
    const take = Math.min(need, have);
    if (chosen) remaining.set(normalizeId(chosen), have - take);
    if (take < need) missing.push({ item: chosen, need, have });
  }
  return missing;
}
