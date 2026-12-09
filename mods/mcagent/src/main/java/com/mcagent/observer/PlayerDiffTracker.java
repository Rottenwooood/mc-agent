package com.mcagent.observer;

import com.google.gson.JsonArray;
import com.google.gson.JsonObject;
import com.mcagent.observer.mixin.AbstractContainerMenuAccessor;
import com.mcagent.observer.mixin.AbstractFurnaceMenuAccessor;
import net.minecraft.server.level.ServerPlayer;
import net.minecraft.world.inventory.AbstractContainerMenu;
import net.minecraft.world.inventory.AbstractFurnaceMenu;
import net.minecraft.world.inventory.ContainerData;
import net.minecraft.world.inventory.EnchantmentMenu;
import net.minecraft.world.inventory.MerchantMenu;
import net.minecraft.world.item.ItemStack;
import net.minecraft.world.item.trading.MerchantOffer;

import java.util.ArrayList;
import java.util.Arrays;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;

/**
 * Per-player inventory/window differ. Emits only changed slots (inventory) or the whole
 * window when its identity, slots or cursor changed, once per server tick.
 */
public final class PlayerDiffTracker {

    private static final class Snapshot {
        final List<ItemStack> inventory;
        final int windowId;
        final List<ItemStack> window;
        final ItemStack carried;
        /** Furnace lit/duration/progress/total, null when the menu has none. */
        final int[] furnace;
        /** Enchantment option costs/clues/levels, null when the menu has none. */
        final int[] enchantState;
        /** Merchant offer uses/maxUses pairs, null when the menu has none. */
        final int[] merchantUses;
        /** Universal menu DataSlot values (covers vanilla & modded machines), null when empty. */
        final int[] dataSlots;

        Snapshot(List<ItemStack> inventory, int windowId, List<ItemStack> window, ItemStack carried,
                 int[] furnace, int[] enchantState, int[] merchantUses, int[] dataSlots) {
            this.inventory = inventory;
            this.windowId = windowId;
            this.window = window;
            this.carried = carried;
            this.furnace = furnace;
            this.enchantState = enchantState;
            this.merchantUses = merchantUses;
            this.dataSlots = dataSlots;
        }
    }

    private final Map<UUID, Snapshot> snapshots = new HashMap<>();

    public void tick(ServerPlayer player, StreamHub hub, long tick, EventLog log) {
        Snapshot previous = snapshots.get(player.getUUID());
        Snapshot current = capture(player);
        snapshots.put(player.getUUID(), current);
        if (previous == null) {
            return;
        }
        emitInventory(previous, current, player, hub, tick, log);
        emitWindow(previous, current, player, hub, tick, log);
    }

    public void forget(UUID player) {
        snapshots.remove(player);
    }

    private static Snapshot capture(ServerPlayer player) {
        var inventory = player.getInventory();
        int invSize = inventory.getContainerSize();
        List<ItemStack> inv = new ArrayList<>(invSize);
        for (int i = 0; i < invSize; i++) {
            inv.add(inventory.getItem(i).copy());
        }
        AbstractContainerMenu menu = player.containerMenu;
        List<ItemStack> window = new ArrayList<>(menu.slots.size());
        for (int i = 0; i < menu.slots.size(); i++) {
            window.add(menu.slots.get(i).getItem().copy());
        }
        int[] furnace = null;
        if (menu instanceof AbstractFurnaceMenu furnaceMenu) {
            ContainerData data = ((AbstractFurnaceMenuAccessor) furnaceMenu).mcagent$data();
            furnace = new int[] {data.get(0), data.get(1), data.get(2), data.get(3)};
        }
        int[] enchantState = null;
        if (menu instanceof EnchantmentMenu enchant) {
            enchantState = new int[9];
            for (int i = 0; i < 3; i++) {
                enchantState[i] = enchant.costs[i];
                enchantState[3 + i] = enchant.enchantClue[i];
                enchantState[6 + i] = enchant.levelClue[i];
            }
        }
        int[] merchantUses = null;
        if (menu instanceof MerchantMenu merchant) {
            var offers = merchant.getOffers();
            merchantUses = new int[offers.size() * 2];
            for (int i = 0; i < offers.size(); i++) {
                MerchantOffer offer = offers.get(i);
                merchantUses[i * 2] = offer.getUses();
                merchantUses[i * 2 + 1] = offer.getMaxUses();
            }
        }
        int[] dataSlots = null;
        var rawDataSlots = ((AbstractContainerMenuAccessor) menu).mcagent$dataSlots();
        if (rawDataSlots != null && !rawDataSlots.isEmpty()) {
            dataSlots = new int[rawDataSlots.size()];
            for (int i = 0; i < rawDataSlots.size(); i++) {
                dataSlots[i] = rawDataSlots.get(i).get();
            }
        }
        return new Snapshot(inv, menu.containerId, window, menu.getCarried().copy(), furnace, enchantState, merchantUses, dataSlots);
    }

    private static void emitInventory(Snapshot before, Snapshot after, ServerPlayer player,
                                      StreamHub hub, long tick, EventLog log) {
        JsonArray diffs = new JsonArray();
        int n = Math.max(before.inventory.size(), after.inventory.size());
        for (int i = 0; i < n; i++) {
            ItemStack a = i < before.inventory.size() ? before.inventory.get(i) : ItemStack.EMPTY;
            ItemStack b = i < after.inventory.size() ? after.inventory.get(i) : ItemStack.EMPTY;
            if (same(a, b)) continue;
            JsonObject d = new JsonObject();
            d.addProperty("inv_slot", i);
            d.add("before", JsonViews.item(a));
            d.add("after", JsonViews.item(b));
            diffs.add(d);
        }
        if (diffs.size() == 0) {
            return;
        }
        JsonObject payload = new JsonObject();
        payload.addProperty("seq", log.nextSeq());
        payload.addProperty("tick", tick);
        payload.add("slot_diffs", diffs);
        hub.sendToPlayer(player.getName().getString(), "inventory_changed", payload.toString());
    }

    private static void emitWindow(Snapshot before, Snapshot after, ServerPlayer player,
                                   StreamHub hub, long tick, EventLog log) {
        boolean identity = before.windowId != after.windowId
                || before.window.size() != after.window.size()
                || !same(before.carried, after.carried)
                || !Arrays.equals(before.furnace, after.furnace)
                || !Arrays.equals(before.enchantState, after.enchantState)
                || !Arrays.equals(before.merchantUses, after.merchantUses)
                || !Arrays.equals(before.dataSlots, after.dataSlots);
        boolean slots = false;
        if (!identity) {
            for (int i = 0; i < before.window.size(); i++) {
                if (!same(before.window.get(i), after.window.get(i))) {
                    slots = true;
                    break;
                }
            }
        }
        if (!identity && !slots) {
            return;
        }
        JsonObject payload = new JsonObject();
        payload.addProperty("seq", log.nextSeq());
        payload.addProperty("tick", tick);
        payload.add("window", JsonViews.window(player));
        hub.sendToPlayer(player.getName().getString(), "window_changed", payload.toString());
    }

    private static boolean same(ItemStack a, ItemStack b) {
        if (a.isEmpty() && b.isEmpty()) return true;
        if (a.isEmpty() != b.isEmpty()) return false;
        return a.getCount() == b.getCount() && ItemStack.matches(a, b);
    }
}
