package com.mcagent.observer;

import net.minecraft.SharedConstants;
import net.minecraft.core.registries.BuiltInRegistries;
import net.minecraft.server.Bootstrap;
import net.minecraft.world.inventory.MenuType;
import net.minecraft.world.item.*;
import net.minecraft.world.level.block.*;
import net.minecraft.world.level.block.state.BlockState;
import net.minecraft.world.level.block.state.properties.Property;

import java.util.*;

/**
 * Exhaustive Minecraft 1.20.1 registry audit: enumerates every registered Block, Item,
 * Fluid, and MenuType to surface placement, container, equipment, consumable, fluid,
 * and workstation corner cases without guessing.
 */
public final class RegistryCornerCaseAudit {

    public static void main(String[] args) {
        SharedConstants.tryDetectVersion();
        Bootstrap.bootStrap();

        int blockCount = BuiltInRegistries.BLOCK.size();
        int itemCount = BuiltInRegistries.ITEM.size();
        int menuCount = BuiltInRegistries.MENU.size();
        int fluidCount = BuiltInRegistries.FLUID.size();
        int entityCount = BuiltInRegistries.ENTITY_TYPE.size();

        System.out.printf("REGISTRY COUNTS: blocks=%d items=%d menus=%d fluids=%d entities=%d%n",
                blockCount, itemCount, menuCount, fluidCount, entityCount);

        // 1. BlockItem subclasses (placement special cases)
        Map<String, List<String>> blockItemClasses = new TreeMap<>();
        Map<String, List<String>> nonBlockItemClasses = new TreeMap<>();
        Map<String, List<String>> useAnimations = new TreeMap<>();
        Map<String, List<String>> equipableSlots = new TreeMap<>();
        List<String> bucketItems = new ArrayList<>();
        List<String> edibleItems = new ArrayList<>();

        for (Item item : BuiltInRegistries.ITEM) {
            String id = BuiltInRegistries.ITEM.getKey(item).toString();
            String cls = item.getClass().getSimpleName();
            if (item instanceof BlockItem) {
                blockItemClasses.computeIfAbsent(cls, k -> new ArrayList<>()).add(id);
            } else if (!cls.equals("Item")) {
                nonBlockItemClasses.computeIfAbsent(cls, k -> new ArrayList<>()).add(id);
            }
            ItemStack stack = new ItemStack(item);
            UseAnim anim = item.getUseAnimation(stack);
            if (anim != UseAnim.NONE) {
                useAnimations.computeIfAbsent(anim.name(), k -> new ArrayList<>()).add(id);
            }
            if (item.isEdible()) edibleItems.add(id);
            if (item instanceof BucketItem || item instanceof MilkBucketItem || item instanceof SolidBucketItem) {
                bucketItems.add(id + " (" + cls + ")");
            }
            Equipable eq = Equipable.get(stack);
            if (eq != null) {
                equipableSlots.computeIfAbsent(eq.getEquipmentSlot().getName(), k -> new ArrayList<>()).add(id);
            }
        }

        System.out.println("\n=== BLOCK ITEM SUBCLASSES ===");
        blockItemClasses.forEach((k, v) -> System.out.printf("  %-28s count=%-4d sample=%s%n", k, v.size(), v.subList(0, Math.min(5, v.size()))));

        System.out.println("\n=== NON-BLOCK ITEM SUBCLASSES ===");
        nonBlockItemClasses.forEach((k, v) -> System.out.printf("  %-28s count=%-4d sample=%s%n", k, v.size(), v.subList(0, Math.min(5, v.size()))));

        System.out.println("\n=== USE ANIMATIONS (non-NONE) ===");
        useAnimations.forEach((k, v) -> System.out.printf("  %-14s count=%-4d sample=%s%n", k, v.size(), v.subList(0, Math.min(6, v.size()))));

        System.out.println("\n=== EQUIPABLE SLOTS ===");
        equipableSlots.forEach((k, v) -> System.out.printf("  %-14s count=%-4d sample=%s%n", k, v.size(), v.subList(0, Math.min(6, v.size()))));

        System.out.println("\n=== BUCKET / FLUID ITEMS (" + bucketItems.size() + ") ===");
        bucketItems.forEach(s -> System.out.println("  " + s));
        System.out.println("EDIBLE ITEMS count=" + edibleItems.size());

        // 2. Multi-part blocks & interactive blocks
        Map<String, List<String>> multiPartProps = new TreeMap<>();
        Map<String, List<String>> blockEntityBlocks = new TreeMap<>();
        List<String> waterloggableBlocks = new ArrayList<>();
        List<String> bedBlocks = new ArrayList<>();
        List<String> doorBlocks = new ArrayList<>();
        List<String> doublePlantBlocks = new ArrayList<>();

        for (Block block : BuiltInRegistries.BLOCK) {
            String id = BuiltInRegistries.BLOCK.getKey(block).toString();
            BlockState def = block.defaultBlockState();
            for (Property<?> p : def.getProperties()) {
                String pn = p.getName();
                if (pn.equals("half") || pn.equals("part") || pn.equals("type") || pn.equals("attachment")) {
                    multiPartProps.computeIfAbsent(pn + ":" + p.getPossibleValues(), k -> new ArrayList<>()).add(id);
                }
                if (pn.equals("waterlogged")) waterloggableBlocks.add(id);
            }
            if (block instanceof EntityBlock) {
                blockEntityBlocks.computeIfAbsent(block.getClass().getSimpleName(), k -> new ArrayList<>()).add(id);
            }
            if (block instanceof BedBlock) bedBlocks.add(id);
            if (block instanceof DoorBlock) doorBlocks.add(id);
            if (block instanceof DoublePlantBlock) doublePlantBlocks.add(id);
        }

        System.out.println("\n=== MULTI-PART / ATTACHMENT BLOCK PROPERTIES ===");
        multiPartProps.forEach((k, v) -> System.out.printf("  %-45s count=%-4d sample=%s%n", k, v.size(), v.subList(0, Math.min(4, v.size()))));
        System.out.printf("  waterloggable=%d beds=%d doors=%d doublePlants=%d%n",
                waterloggableBlocks.size(), bedBlocks.size(), doorBlocks.size(), doublePlantBlocks.size());

        System.out.println("\n=== BLOCK ENTITY CLASSES ===");
        blockEntityBlocks.forEach((k, v) -> System.out.printf("  %-30s count=%-4d sample=%s%n", k, v.size(), v.subList(0, Math.min(4, v.size()))));

        System.out.println("\n=== ALL MENU TYPES (" + menuCount + ") ===");
        for (MenuType<?> mt : BuiltInRegistries.MENU) {
            System.out.println("  " + BuiltInRegistries.MENU.getKey(mt));
        }

        System.out.println("\n=== ALL FLUIDS (" + fluidCount + ") ===");
        BuiltInRegistries.FLUID.keySet().forEach(k -> System.out.println("  " + k));
    }
}
