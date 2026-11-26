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

export interface PlanRecipeOptions {
  /** Index into the full authoritative `response.recipes` array; rejected if invalid/mismatched. */
  recipeIndex?: number;
  /** Preferred ingredient ids in priority order when choosing among slot alternatives. */
  preferIngredients?: readonly string[];
}

export interface RecipePlan {
  /** Index in the full authoritative `response.recipes` array. */
  recipeIndex: number;
  recipeId?: string;
  recipe: RecipeEntry;
  times: number;
  requiresTable: boolean;
  missing: RecipeMissing[];
  /** The concrete alternative chosen for each recipe slot. */
  ingredients: Array<{ slot?: number; item: string; count: number }>;
}

export type RecipeInventory = ReadonlyMap<string, number> | ReadonlyArray<InvItemStack | { item: string; count: number }>;

export function planRecipe(
  response: RecipesResponse,
  inventory: RecipeInventory,
  item: string,
  count = 1,
  opts: PlanRecipeOptions = {},
): RecipePlan | null {
  const wanted = normalizeId(item);
  const isCrafting = (r: RecipeEntry): boolean =>
    normalizeId(r.result.item) === wanted
    && (r.kind === 'crafting_shaped' || r.kind === 'crafting_shapeless');

  let candidates: Array<{ recipeIndex: number; recipe: RecipeEntry }>;
  if (opts.recipeIndex !== undefined) {
    if (!Number.isInteger(opts.recipeIndex) || opts.recipeIndex < 0 || opts.recipeIndex >= response.recipes.length) {
      return null;
    }
    const chosen = response.recipes[opts.recipeIndex]!;
    if (!isCrafting(chosen)) return null;
    candidates = [{ recipeIndex: opts.recipeIndex, recipe: chosen }];
  } else {
    candidates = response.recipes
      .map((recipe, recipeIndex) => ({ recipeIndex, recipe }))
      .filter(({ recipe }) => isCrafting(recipe));
  }
  if (candidates.length === 0) return null;

  const available = inventoryCounts(inventory);
  const preferOrder = (opts.preferIngredients ?? []).map(normalizeId);
  const scored = candidates.map(({ recipeIndex, recipe }) => {
    const times = Math.max(1, Math.ceil(Math.max(1, count) / Math.max(1, recipe.result.count)));
    const simulated = simulate(recipe, times, available, preferOrder);
    const preferScore = preferOrder.length === 0
      ? 0
      : simulated.chosen.reduce((acc, ing) => {
          const idx = preferOrder.indexOf(normalizeId(ing.item));
          return acc + (idx >= 0 ? idx : 1_000_000) * ing.count;
        }, 0);
    return {
      recipeIndex,
      ...(recipe.id !== undefined ? { recipeId: recipe.id } : {}),
      recipe,
      times,
      requiresTable: recipe.requiresTable,
      missing: simulated.missing,
      ingredients: simulated.chosen,
      cost: simulated.missing.reduce((n, m) => n + (m.need - m.have), 0) + (recipe.requiresTable ? 1 : 0),
      preferScore,
    };
  });
  scored.sort((a, b) => a.cost - b.cost || a.preferScore - b.preferScore);
  const best = scored[0]!;
  return {
    recipeIndex: best.recipeIndex,
    ...(best.recipeId !== undefined ? { recipeId: best.recipeId } : {}),
    recipe: best.recipe,
    times: best.times,
    requiresTable: best.requiresTable,
    missing: best.missing,
    ingredients: best.ingredients,
  };
}

function inventoryCounts(inventory: RecipeInventory): Map<string, number> {
  if (inventory instanceof Map) {
    const out = new Map<string, number>();
    for (const [item, qty] of inventory) {
      const k = normalizeId(item);
      out.set(k, (out.get(k) ?? 0) + Math.max(0, qty));
    }
    return out;
  }
  const out = new Map<string, number>();
  const entries: ReadonlyArray<InvItemStack | { item: string; count: number }> = Array.isArray(inventory)
    ? inventory
    : [];
  for (const stack of entries) {
    const k = normalizeId(stack.item);
    out.set(k, (out.get(k) ?? 0) + Math.max(0, stack.count));
  }
  return out;
}

function simulate(
  recipe: RecipeEntry,
  times: number,
  available: Map<string, number>,
  preferOrder: readonly string[],
): { missing: RecipeMissing[]; chosen: Array<{ slot?: number; item: string; count: number }> } {
  const remaining = new Map(available);
  const missing: RecipeMissing[] = [];
  const selected: Array<{ slot?: number; item: string; count: number }> = [];
  const ingredients = [...recipe.ingredients].sort((a, b) => {
    if (a.items.length !== b.items.length) return a.items.length - b.items.length;
    return b.count - a.count;
  });
  const preferRank = (option: string): number => {
    const idx = preferOrder.indexOf(normalizeId(option));
    return idx >= 0 ? idx : Number.MAX_SAFE_INTEGER;
  };
  for (const ingredient of ingredients) {
    const need = Math.max(0, ingredient.count) * times;
    if (need <= 0) continue;
    let picked = ingredient.items[0] ?? '';
    let chosenHave = 0;
    const enough = ingredient.items.filter((opt) => (remaining.get(normalizeId(opt)) ?? 0) >= need);
    if (enough.length > 0) {
      enough.sort((a, b) => {
        const ra = preferRank(a);
        const rb = preferRank(b);
        if (ra !== rb) return ra - rb;
        return (remaining.get(normalizeId(b)) ?? 0) - (remaining.get(normalizeId(a)) ?? 0);
      });
      picked = enough[0]!;
      chosenHave = remaining.get(normalizeId(picked)) ?? 0;
    } else {
      let bestHave = -1;
      let bestRank = Number.MAX_SAFE_INTEGER;
      for (const option of ingredient.items) {
        const have = remaining.get(normalizeId(option)) ?? 0;
        const rank = preferRank(option);
        if (have > bestHave || (have === bestHave && rank < bestRank)) {
          picked = option;
          bestHave = have;
          bestRank = rank;
        }
      }
      chosenHave = Math.max(0, bestHave);
    }
    const take = Math.min(need, chosenHave);
    if (picked) remaining.set(normalizeId(picked), chosenHave - take);
    if (picked) selected.push({ ...(ingredient.slot !== undefined ? { slot: ingredient.slot } : {}), item: picked, count: need });
    if (take < need) missing.push({ item: picked, need, have: chosenHave });
  }
  return { missing, chosen: selected };
}
