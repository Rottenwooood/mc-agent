package com.mcagent.observer;

import com.google.gson.JsonArray;
import com.mcagent.observer.mixin.AbstractContainerMenuAccessor;
import com.mcagent.observer.mixin.AbstractFurnaceMenuAccessor;
import com.google.gson.JsonObject;
import net.minecraft.core.BlockPos;
import net.minecraft.server.level.ServerLevel;
import net.minecraft.core.registries.BuiltInRegistries;
import net.minecraft.resources.ResourceLocation;
import net.minecraft.server.level.ServerPlayer;
import net.minecraft.tags.FluidTags;
import net.minecraft.world.effect.MobEffectInstance;
import net.minecraft.world.entity.AgeableMob;
import net.minecraft.world.entity.Entity;
import net.minecraft.world.entity.LivingEntity;
import net.minecraft.world.entity.NeutralMob;
import net.minecraft.world.entity.monster.Creeper;
import net.minecraft.world.entity.animal.Sheep;
import net.minecraft.world.entity.item.ItemEntity;
import net.minecraft.world.entity.monster.Enemy;
import net.minecraft.world.entity.monster.piglin.Piglin;
import net.minecraft.world.entity.monster.piglin.PiglinAi;
import net.minecraft.world.entity.ai.memory.MemoryModuleType;
import net.minecraft.world.entity.npc.Villager;
import net.minecraft.world.entity.player.Inventory;
import net.minecraft.world.entity.projectile.Projectile;
import net.minecraft.world.inventory.AbstractContainerMenu;
import net.minecraft.world.inventory.AbstractFurnaceMenu;
import net.minecraft.world.inventory.AnvilMenu;
import net.minecraft.world.inventory.ContainerData;
import net.minecraft.world.inventory.CraftingMenu;
import net.minecraft.world.inventory.EnchantmentMenu;
import net.minecraft.world.inventory.InventoryMenu;
import net.minecraft.world.inventory.MerchantMenu;
import net.minecraft.world.inventory.Slot;
import net.minecraft.world.item.ItemStack;
import net.minecraft.world.item.Items;
import net.minecraft.world.item.alchemy.PotionUtils;
import net.minecraft.world.item.enchantment.Enchantment;
import net.minecraft.world.item.enchantment.EnchantmentHelper;
import net.minecraft.world.item.trading.MerchantOffer;
import net.minecraft.world.level.Level;
import net.minecraft.world.level.LightLayer;
import net.minecraft.world.level.block.CropBlock;
import net.minecraft.world.level.block.state.BlockState;
import net.minecraft.world.level.block.state.properties.IntegerProperty;
import net.minecraft.world.level.block.state.properties.Property;
import net.minecraft.world.level.material.FluidState;
import net.minecraft.world.phys.Vec3;

import java.util.Map;

/** Read-only JSON projections of authoritative server state (wire names are snake_case). */
public final class JsonViews {

    private JsonViews() {}

    // ---- blocks ----

    /** Wire projection of one committed block change (event log and SSE share it). */
    public static JsonObject blockChange(EventLog.BlockChange change) {
        JsonObject o = new JsonObject();
        o.addProperty("seq", change.seq());
        o.addProperty("tick", change.tick());
        o.addProperty("type", "block_changed");
        o.addProperty("dimension", change.dimension());
        o.add("pos", vec(change.x(), change.y(), change.z()));
        o.add("before", spec(change.before(), true));
        o.add("after", spec(change.after(), true));
        o.addProperty("actor", change.actor());
        return o;
    }

    /** Wire projection including the authoritative collision presence and menu provider at one cell. */
    public static JsonObject spec(ServerLevel level, BlockPos pos, BlockState state, boolean includeProps) {
        JsonObject o = spec(state, includeProps);
        o.addProperty("solid", !state.getCollisionShape(level, pos).isEmpty());
        if (!state.hasBlockEntity()) {
            try {
                if (state.getMenuProvider(level, pos) != null) {
                    o.addProperty("has_menu", true);
                }
            } catch (Throwable ignored) {
                // Read-only observer must never fail if a modded block assumes client/live interaction context.
            }
        }
        return o;
    }

    public static JsonObject spec(BlockState state, boolean includeProps) {
        JsonObject o = new JsonObject();
        o.addProperty("id", blockId(state));
        if (includeProps) {
            JsonObject props = new JsonObject();
            for (Property<?> p : state.getProperties()) {
                props.addProperty(p.getName(), valueName(state, p));
            }
            if (props.size() > 0) {
                o.add("props", props);
            }
        }
        if (state.hasBlockEntity()) {
            o.addProperty("has_block_entity", true);
        }
        if (state.getBlock() instanceof CropBlock crop) {
            o.addProperty("max_age", crop.getMaxAge());
            o.addProperty("is_mature", crop.isMaxAge(state));
        } else {
            for (Property<?> p : state.getProperties()) {
                if ("age".equals(p.getName()) && p instanceof IntegerProperty ip) {
                    int maxAge = 0;
                    for (int v : ip.getPossibleValues()) {
                        if (v > maxAge) maxAge = v;
                    }
                    int curAge = state.getValue(ip);
                    o.addProperty("max_age", maxAge);
                    o.addProperty("is_mature", curAge >= maxAge);
                    break;
                }
            }
        }
        FluidState fs = state.getFluidState();
        if (!fs.isEmpty()) {
            JsonObject f = new JsonObject();
            f.addProperty("kind", fluidKind(fs));
            f.addProperty("amount", fs.getAmount());
            f.addProperty("falling", fs.getAmount() == 8 && !fs.isSource());
            f.addProperty("source", fs.isSource());
            o.add("fluid", f);
        }
        return o;
    }

    private static String fluidKind(FluidState fs) {
        if (fs.is(FluidTags.WATER)) return "water";
        if (fs.is(FluidTags.LAVA)) return "lava";
        return "other";
    }

    private static <T extends Comparable<T>> String valueName(BlockState state, Property<T> p) {
        return p.getName(state.getValue(p));
    }

    public static String blockId(BlockState state) {
        ResourceLocation rl = BuiltInRegistries.BLOCK.getKey(state.getBlock());
        return rl == null ? "unknown" : rl.toString();
    }

    // ---- items ----

    public static JsonObject item(ItemStack stack) {
        if (stack == null || stack.isEmpty()) {
            return null;
        }
        JsonObject o = new JsonObject();
        ResourceLocation rl = BuiltInRegistries.ITEM.getKey(stack.getItem());
        o.addProperty("item", rl == null ? "unknown" : rl.toString());
        o.addProperty("count", stack.getCount());
        if (stack.isDamaged()) {
            o.addProperty("damage", stack.getDamageValue());
        }
        if (stack.getMaxDamage() > 0) {
            o.addProperty("max_damage", stack.getMaxDamage());
        }
        o.addProperty("max_stack", stack.getMaxStackSize());
        Map<Enchantment, Integer> enchants = EnchantmentHelper.getEnchantments(stack);
        if (!enchants.isEmpty()) {
            JsonObject e = new JsonObject();
            for (Map.Entry<Enchantment, Integer> entry : enchants.entrySet()) {
                ResourceLocation id = BuiltInRegistries.ENCHANTMENT.getKey(entry.getKey());
                if (id != null) {
                    e.addProperty(id.toString(), entry.getValue());
                }
            }
            o.add("enchants", e);
        }
        if (stack.hasCustomHoverName()) {
            o.addProperty("custom_name", stack.getHoverName().getString());
        }
        if (stack.is(Items.POTION) || stack.is(Items.SPLASH_POTION) || stack.is(Items.LINGERING_POTION)) {
            ResourceLocation id = BuiltInRegistries.POTION.getKey(PotionUtils.getPotion(stack));
            if (id != null) {
                o.addProperty("potion", id.toString());
            }
        }
        return o;
    }

    // ---- entities ----

    public static JsonObject entity(Entity e, ServerPlayer viewer) {
        JsonObject o = new JsonObject();
        o.addProperty("id", e.getId());
        ResourceLocation key = BuiltInRegistries.ENTITY_TYPE.getKey(e.getType());
        o.addProperty("type", key == null ? "unknown" : key.toString());
        o.add("pos", vec(e.getX(), e.getY(), e.getZ()));
        Vec3 vel = e.getDeltaMovement();
        o.add("vel", vec(vel.x, vel.y, vel.z));
        o.addProperty("yaw", e.getYRot());
        o.addProperty("pitch", e.getXRot());
        o.addProperty("projectile", e instanceof Projectile);
        o.addProperty("on_ground", e.onGround());
        if (e instanceof LivingEntity living) {
            o.addProperty("hp", living.getHealth());
            o.addProperty("max_hp", living.getMaxHealth());
        }
        entityMetadata(e, viewer, o);
        if (e instanceof ItemEntity drop) {
            ItemStack stack = drop.getItem();
            JsonObject d = new JsonObject();
            ResourceLocation id = BuiltInRegistries.ITEM.getKey(stack.getItem());
            d.addProperty("item", id == null ? "unknown" : id.toString());
            d.addProperty("count", stack.getCount());
            o.add("item_drop", d);
        }
        return o;
    }

    // ---- self ----

    public static JsonObject self(ServerPlayer p) {
        Level level = p.level();
        BlockPos feet = BlockPos.containing(p.getX(), p.getY(), p.getZ());
        JsonObject o = new JsonObject();
        o.add("pos", vec(p.getX(), p.getY(), p.getZ()));
        o.add("feet_cell", vec(feet.getX(), feet.getY(), feet.getZ()));
        o.addProperty("eye_height", p.getEyeHeight());
        Vec3 vel = p.getDeltaMovement();
        o.add("vel", vec(vel.x, vel.y, vel.z));
        o.addProperty("yaw", p.getYRot());
        o.addProperty("pitch", p.getXRot());
        o.addProperty("facing", facing(p.getYRot()));
        o.addProperty("dimension", level.dimension().location().toString());
        o.addProperty("biome", level.getBiome(feet).unwrapKey()
                .map(k -> k.location().toString()).orElse("unknown"));
        o.addProperty("day_time", level.getDayTime());
        o.addProperty("weather", weather(level));
        o.addProperty("hp", p.getHealth());
        o.addProperty("max_hp", p.getMaxHealth());
        o.addProperty("food", p.getFoodData().getFoodLevel());
        o.addProperty("air", p.getAirSupply());
        o.addProperty("max_air", p.getMaxAirSupply());
        o.addProperty("air_pct", airPct(p));
        o.addProperty("block_light", level.getBrightness(LightLayer.BLOCK, feet));
        o.addProperty("sky_light", level.getBrightness(LightLayer.SKY, feet));
        o.addProperty("light", level.getMaxLocalRawBrightness(feet));
        o.addProperty("on_ground", p.onGround());
        o.addProperty("in_lava", p.isInLava());
        o.addProperty("in_water", p.isInWater());
        Entity vehicle = p.getVehicle();
        if (vehicle == null) o.add("vehicle", com.google.gson.JsonNull.INSTANCE);
        else {
            JsonObject v = new JsonObject();
            v.addProperty("entity_id", vehicle.getId());
            v.addProperty("type", BuiltInRegistries.ENTITY_TYPE.getKey(vehicle.getType()).toString());
            o.add("vehicle", v);
        }
        if (p.horizontalCollision || (p.verticalCollision && !p.verticalCollisionBelow)) {
            JsonObject blocker = collisionAt(p);
            if (blocker != null) o.add("collision", blocker);
        }
        o.addProperty("sneaking", p.isShiftKeyDown());
        o.addProperty("game_mode", p.gameMode.getGameModeForPlayer().getName());
        o.addProperty("attack_cooldown", p.getAttackStrengthScale(0.0F));
        o.addProperty("window_id", p.containerMenu.containerId);
        o.addProperty("window_type", windowType(p.containerMenu));
        JsonArray effects = new JsonArray();
        for (MobEffectInstance effect : p.getActiveEffects()) {
            JsonObject e = new JsonObject();
            ResourceLocation id = BuiltInRegistries.MOB_EFFECT.getKey(effect.getEffect());
            e.addProperty("id", id == null ? "unknown" : id.toString());
            e.addProperty("amplifier", effect.getAmplifier());
            e.addProperty("duration_ticks", effect.getDuration());
            effects.add(e);
        }
        o.add("effects", effects);
        o.add("main_hand", item(p.getMainHandItem()));
        o.add("off_hand", item(p.getOffhandItem()));
        return o;
    }

    static void entityMetadata(Entity e, ServerPlayer viewer, JsonObject out) {
        out.addProperty("hostile", hostileTo(e, viewer));
        if (e instanceof Creeper creeper) out.addProperty("swell", creeper.getSwelling(1.0F));
        if (e instanceof LivingEntity living) {
            out.addProperty("using_item", living.isUsingItem());
            out.addProperty("sleeping", living.isSleeping());
        }
        if (e instanceof NeutralMob mob) out.addProperty("angry", mob.isAngry());
        if (e.getVehicle() != null) out.addProperty("riding_entity_id", e.getVehicle().getId());
        JsonObject extra = new JsonObject();
        if (e instanceof AgeableMob ageable) extra.addProperty("baby", ageable.isBaby());
        if (e instanceof Sheep sheep) extra.addProperty("sheared", sheep.isSheared());
        if (e instanceof Villager villager) {
            ResourceLocation prof = BuiltInRegistries.VILLAGER_PROFESSION
                    .getKey(villager.getVillagerData().getProfession());
            if (prof != null) extra.addProperty("profession", prof.toString());
        }
        if (extra.size() > 0) out.add("extra", extra);
    }

    private static boolean hostileTo(Entity e, ServerPlayer viewer) {
        if (!(e instanceof Enemy)) return false;
        if (viewer == null || e.level() != viewer.level()) return true;
        if (e instanceof Piglin piglin) {
            return piglin.getBrain().getMemory(MemoryModuleType.ATTACK_TARGET).orElse(null) == viewer
                    || piglin.getBrain().getMemory(MemoryModuleType.ANGRY_AT).filter(viewer.getUUID()::equals).isPresent()
                    || !piglin.isBaby() && !PiglinAi.isWearingGold(viewer);
        }
        if (e instanceof NeutralMob neutral) return neutral.getTarget() == viewer || neutral.isAngryAt(viewer);
        return true;
    }

    private static JsonObject collisionAt(ServerPlayer p) {
        var box = p.getBoundingBox().inflate(0.015, p.verticalCollisionBelow ? 0 : 0.015, 0.015);
        var shape = net.minecraft.world.phys.shapes.Shapes.create(box);
        ServerLevel level = p.serverLevel();
        for (BlockPos pos : BlockPos.betweenClosed(BlockPos.containing(box.minX, box.minY, box.minZ),
                BlockPos.containing(box.maxX, box.maxY, box.maxZ))) {
            if (!level.isLoaded(pos)) continue;
            BlockState state = level.getBlockState(pos);
            var obstacle = state.getCollisionShape(level, pos, net.minecraft.world.phys.shapes.CollisionContext.of(p))
                    .move(pos.getX(), pos.getY(), pos.getZ());
            if (net.minecraft.world.phys.shapes.Shapes.joinIsNotEmpty(shape, obstacle,
                    net.minecraft.world.phys.shapes.BooleanOp.AND)) {
                JsonObject out = new JsonObject();
                out.add("pos", vec(pos.getX(), pos.getY(), pos.getZ()));
                out.addProperty("block", blockId(state));
                return out;
            }
        }
        return null;
    }

    private static int airPct(ServerPlayer p) {
        int max = Math.max(1, p.getMaxAirSupply());
        return (int) Math.floor(100.0 * Math.max(0, Math.min(max, p.getAirSupply())) / max);
    }

    private static String weather(Level level) {
        if (level.isThundering()) return "thunder";
        return level.isRaining() ? "rain" : "clear";
    }

    /** MC yaw: 0 south, 90 west, 180 north, 270 east. */
    public static String facing(float yaw) {
        float y = ((yaw % 360.0F) + 360.0F) % 360.0F;
        if (y < 45.0F || y >= 315.0F) return "south";
        if (y < 135.0F) return "west";
        if (y < 225.0F) return "north";
        return "east";
    }

    // ---- windows ----

    public static JsonObject window(ServerPlayer p) {
        AbstractContainerMenu menu = p.containerMenu;
        JsonObject o = new JsonObject();
        o.addProperty("window_id", menu.containerId);
        o.addProperty("type", windowType(menu));
        ItemStack carried = menu.getCarried();
        o.add("carried", item(carried));
        JsonArray slots = new JsonArray();
        for (int i = 0; i < menu.slots.size(); i++) {
            Slot slot = menu.slots.get(i);
            JsonObject s = new JsonObject();
            s.addProperty("menu_slot", i);
            Integer inv = invIndex(slot);
            s.addProperty("section", section(menu, i, inv));
            if (inv != null) {
                s.addProperty("inv_index", inv);
            }
            s.addProperty("x", slot.x);
            s.addProperty("y", slot.y);
            s.addProperty("may_pickup", slot.mayPickup(p));
            s.addProperty("max_stack_size", slot.getMaxStackSize());
            if (!carried.isEmpty()) {
                s.addProperty("may_place_carried", slot.mayPlace(carried));
            }
            s.add("stack", item(slot.getItem()));
            slots.add(s);
        }
        o.add("slots", slots);
        var dataSlots = ((AbstractContainerMenuAccessor) menu).mcagent$dataSlots();
        if (dataSlots != null && !dataSlots.isEmpty()) {
            JsonArray ds = new JsonArray();
            for (var d : dataSlots) {
                ds.add(d.get());
            }
            o.add("data_slots", ds);
        }
        if (menu instanceof AbstractFurnaceMenu furnace) {
            ContainerData data = ((AbstractFurnaceMenuAccessor) furnace).mcagent$data();
            JsonObject f = new JsonObject();
            f.addProperty("lit_time", data.get(0));
            f.addProperty("lit_duration", data.get(1));
            f.addProperty("cooking_progress", data.get(2));
            f.addProperty("cooking_total_time", data.get(3));
            o.add("furnace", f);
        }
        if (menu instanceof EnchantmentMenu enchant) {
            JsonArray options = new JsonArray();
            for (int i = 0; i < 3; i++) {
                JsonObject opt = new JsonObject();
                opt.addProperty("cost", enchant.costs[i]);
                int clueId = enchant.enchantClue[i];
                if (clueId >= 0) {
                    Enchantment clue = enchantmentById(clueId);
                    ResourceLocation clueKey = clue == null ? null : BuiltInRegistries.ENCHANTMENT.getKey(clue);
                    if (clueKey != null) {
                        opt.addProperty("clue_enchant", clueKey.toString());
                    }
                }
                opt.addProperty("clue_level", enchant.levelClue[i]);
                options.add(opt);
            }
            JsonObject e = new JsonObject();
            e.add("options", options);
            o.add("enchant", e);
        }
        if (menu instanceof MerchantMenu merchant) {
            JsonArray offers = new JsonArray();
            int index = 0;
            for (MerchantOffer offer : merchant.getOffers()) {
                JsonObject of = new JsonObject();
                of.addProperty("index", index++);
                of.add("cost_a", item(offer.getCostA()));
                if (!offer.getCostB().isEmpty()) {
                    of.add("cost_b", item(offer.getCostB()));
                }
                of.add("result", item(offer.getResult()));
                of.addProperty("uses", offer.getUses());
                of.addProperty("max_uses", offer.getMaxUses());
                offers.add(of);
            }
            JsonObject m = new JsonObject();
            m.add("offers", offers);
            o.add("merchant", m);
        }
        return o;
    }

    private static Enchantment enchantmentById(int id) {
        return BuiltInRegistries.ENCHANTMENT.byId(id);
    }

    public static String windowType(AbstractContainerMenu menu) {
        if (menu.containerId == 0) {
            return "minecraft:inventory";
        }
        ResourceLocation id = BuiltInRegistries.MENU.getKey(menu.getType());
        return id == null ? "unknown" : id.toString();
    }

    /**
     * Player inventory slots are identified by their container, not by a guessed offset:
     * vanilla's Inventory already numbers 0..8 hotbar, 9..35 main, 36..39 armour (feet->head)
     * and 40 offhand. This also covers hoppers, brewing stands, stonecutters, horses and mods.
     */
    private static Integer invIndex(Slot slot) {
        if (!(slot.container instanceof Inventory)) {
            return null;
        }
        int index = slot.getContainerSlot();
        return index >= 0 && index <= 40 ? index : null;
    }

    private static String section(AbstractContainerMenu menu, int i, Integer inv) {
        if (inv != null) {
            if (inv >= 36 && inv <= 39) return "armor";
            if (inv == 40) return "offhand";
            if (inv <= 8) return "hotbar";
            return "main";
        }
        if (menu instanceof InventoryMenu) {
            if (i == 0) return "craft_out";
            if (i <= 4) return "craft_in";
        } else if (menu instanceof CraftingMenu) {
            if (i == 0) return "craft_out";
            if (i <= 9) return "craft_in";
        } else if (menu instanceof AbstractFurnaceMenu) {
            if (i == 0) return "input";
            if (i == 1) return "fuel";
            if (i == 2) return "output";
        } else if (menu instanceof EnchantmentMenu) {
            if (i == 0) return "enchant_item";
            if (i == 1) return "enchant_lapis";
        } else if (menu instanceof AnvilMenu) {
            if (i == 0) return "anvil_in1";
            if (i == 1) return "anvil_in2";
            if (i == 2) return "anvil_out";
        } else if (menu instanceof MerchantMenu) {
            if (i == 0) return "trade_in1";
            if (i == 1) return "trade_in2";
            if (i == 2) return "trade_out";
        }
        return "container";
    }

    // ---- helpers ----

    public static JsonArray vec(double x, double y, double z) {
        JsonArray a = new JsonArray();
        a.add(x);
        a.add(y);
        a.add(z);
        return a;
    }

    public static JsonArray vec(int x, int y, int z) {
        JsonArray a = new JsonArray();
        a.add(x);
        a.add(y);
        a.add(z);
        return a;
    }
}
