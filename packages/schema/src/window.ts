// Slots and windows (spec §3.2). MenuSlot always equals the vanilla AbstractContainerMenu index.

import type { ItemStackData } from './core.js';

export type SlotSection =
  | 'container' | 'craft_in' | 'craft_out' | 'input' | 'fuel' | 'output'
  | 'enchant_item' | 'enchant_lapis' | 'anvil_in1' | 'anvil_in2' | 'anvil_out'
  | 'trade_in1' | 'trade_in2' | 'trade_out'
  | 'armor' | 'main' | 'hotbar' | 'offhand';

export interface WindowSlot {
  menuSlot: number;
  section: SlotSection;
  /** Only player-side slots carry this (0..40). */
  invIndex?: number;
  /** GUI coordinates from AbstractContainerMenu Slot (works for vanilla and modded UIs). */
  x?: number;
  y?: number;
  /** Server-evaluated Slot.mayPickup(player). */
  mayPickup?: boolean;
  /** Server-evaluated Slot.getMaxStackSize(). */
  maxStackSize?: number;
  /** Server-evaluated Slot.mayPlace(carried) when the cursor is non-empty. */
  mayPlaceCarried?: boolean;
  stack: ItemStackData | null;
}

export interface WindowState {
  /** 0 = the player inventory menu. */
  windowId: number;
  type: string;
  title?: string;
  /** The stack currently held by the cursor. */
  carried: ItemStackData | null;
  slots: WindowSlot[];
  /** Universal menu DataSlot values synced by any vanilla or modded AbstractContainerMenu. */
  dataSlots?: number[];
  furnace?: { litTime: number; litDuration: number; cookProgress: number; cookTotal: number };
  enchant?: { options: Array<{ cost: number; clueEnchant?: string; clueLevel?: number }> };
  merchant?: {
    offers: Array<{
      index: number;
      costA: ItemStackData;
      costB?: ItemStackData;
      result: ItemStackData;
      uses: number;
      maxUses: number;
    }>;
  };
}

/**
 * Player-inventory window 0 constants, verified against prismarine-windows 2.10.0
 * (slots = 46, inventoryStart = 9, hotbarStart = 36) and vanilla InventoryMenu.
 */
export const INVENTORY_MENU = {
  resultSlot: 0,
  craftIn: [1, 2, 3, 4] as const,
  armor: { head: 5, chest: 6, legs: 7, feet: 8 } as const,
  main: { start: 9, end: 35 } as const,
  hotbar: { start: 36, end: 44 } as const,
  offhand: 45,
} as const;

/**
 * Deterministic InvSlot(0..35) → MenuSlot mapping for window 0.
 * Armour and offhand are deliberately not accepted: they are not part of a 36-slot layout.
 */
export function invSlotToMenuSlot(invSlot: number): number {
  if (!Number.isInteger(invSlot) || invSlot < 0 || invSlot > 35) {
    throw new RangeError(`invSlot out of 0..35: ${invSlot}`);
  }
  return invSlot < 9 ? 36 + invSlot : invSlot;
}
