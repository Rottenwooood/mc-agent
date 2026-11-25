package com.mcagent.observer;

import com.google.gson.JsonArray;
import com.google.gson.JsonObject;
import net.minecraft.server.level.ServerPlayer;
import net.minecraft.world.inventory.AbstractContainerMenu;
import net.minecraft.world.item.ItemStack;

import java.util.ArrayList;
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

        Snapshot(List<ItemStack> inventory, int windowId, List<ItemStack> window, ItemStack carried) {
            this.inventory = inventory;
            this.windowId = windowId;
            this.window = window;
            this.carried = carried;
        }
    }

    private final Map<UUID, Snapshot> snapshots = new HashMap<>();

    public void tick(ServerPlayer player, StreamHub hub, long tick, long seq) {
        Snapshot previous = snapshots.get(player.getUUID());
        Snapshot current = capture(player);
        snapshots.put(player.getUUID(), current);
        if (previous == null) {
            return;
        }
        emitInventory(previous, current, hub, tick, seq);
        emitWindow(previous, current, player, hub, tick, seq);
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
        return new Snapshot(inv, menu.containerId, window, menu.getCarried().copy());
    }

    private static void emitInventory(Snapshot before, Snapshot after, StreamHub hub, long tick, long seq) {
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
        payload.addProperty("seq", seq);
        payload.addProperty("tick", tick);
        payload.add("slot_diffs", diffs);
        hub.broadcast("inventory_changed", payload.toString());
    }

    private static void emitWindow(Snapshot before, Snapshot after, ServerPlayer player, StreamHub hub, long tick, long seq) {
        boolean identity = before.windowId != after.windowId
                || before.window.size() != after.window.size()
                || !same(before.carried, after.carried);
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
        payload.addProperty("seq", seq);
        payload.addProperty("tick", tick);
        payload.add("window", JsonViews.window(player));
        hub.broadcast("window_changed", payload.toString());
    }

    private static boolean same(ItemStack a, ItemStack b) {
        if (a.isEmpty() && b.isEmpty()) return true;
        if (a.isEmpty() != b.isEmpty()) return false;
        return a.getCount() == b.getCount() && ItemStack.matches(a, b);
    }
}
