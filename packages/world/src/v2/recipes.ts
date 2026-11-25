// The single recipe planner shared by obs.recipes and L2 act.work.craft (spec §7.2).
// Ingredient alternatives are choices, not independent requirements: only the chosen
// alternative can be missing.

import type { RecipeEntry, RecipesResponse } from '@mc-agent/schema';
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

export function planRecipe(
  response: RecipesResponse,
  inventory: ReadonlyMap<string, number>,
  item: string,
  count = 1,
): RecipePlan | null {
  const wanted = normalizeId(item);
  const candidates = response.recipes.filter((r) => normalizeId(r.result.item) === wanted);
  if (candidates.length === 0) return null;
  // Prefer a table-free plan with the fewest missing units; stable on declaration order.
  const scored = candidates.map((recipe) => {
    const times = Math.max(1, Math.ceil(Math.max(1, count) / Math.max(1, recipe.result.count)));
    const missing: RecipeMissing[] = [];
    for (const ingredient of recipe.ingredients) {
      const need = Math.max(0, ingredient.count) * times;
      let bestItem = ingredient.items[0] ?? '';
      let bestHave = -1;
      for (const option of ingredient.items) {
        const have = inventory.get(normalizeId(option)) ?? 0;
        if (have > bestHave) {
          bestItem = option;
          bestHave = have;
        }
      }
      if (bestItem && bestHave < need) missing.push({ item: bestItem, need, have: bestHave });
    }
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
