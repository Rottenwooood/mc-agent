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
import net.minecraft.world.entity.EquipmentSlot;
import net.minecraft.world.entity.LivingEntity;
import net.minecraft.world.entity.NeutralMob;
import net.minecraft.world.entity.ai.attributes.AttributeModifier;
import net.minecraft.world.entity.ai.attributes.Attributes;
import net.minecraft.world.entity.monster.Creeper;
import net.minecraft.world.entity.animal.Sheep;
import net.minecraft.world.entity.item.ItemEntity;
import net.minecraft.world.entity.monster.Enemy;
import net.minecraft.world.entity.monster.piglin.Piglin;
import net.minecraft.world.entity.monster.piglin.PiglinAi;
import net.minecraft.world.entity.ai.memory.MemoryModuleType;
import net.minecraft.world.entity.npc.Villager;
import net.minecraft.world.entity.player.Inventory;
import net.minecraft.world.entity.projectile.EyeOfEnder;
import net.minecraft.world.entity.projectile.Projectile;
import net.minecraft.world.food.FoodProperties;
import net.minecraft.world.inventory.AbstractContainerMenu;
import net.minecraft.world.inventory.AbstractFurnaceMenu;
import net.minecraft.world.inventory.AnvilMenu;
import net.minecraft.world.inventory.BeaconMenu;
import net.minecraft.world.inventory.BrewingStandMenu;
import net.minecraft.world.inventory.CartographyTableMenu;
import net.minecraft.world.inventory.ContainerData;
import net.minecraft.world.inventory.CraftingMenu;
import net.minecraft.world.inventory.EnchantmentMenu;
import net.minecraft.world.inventory.FurnaceResultSlot;
import net.minecraft.world.inventory.GrindstoneMenu;
import net.minecraft.world.inventory.HorseInventoryMenu;
import net.minecraft.world.inventory.InventoryMenu;
import net.minecraft.world.inventory.LoomMenu;
import net.minecraft.world.inventory.MerchantMenu;
import net.minecraft.world.inventory.MerchantResultSlot;
import net.minecraft.world.inventory.ResultContainer;
import net.minecraft.world.inventory.Slot;
import net.minecraft.world.inventory.SmithingMenu;
import net.minecraft.world.inventory.StonecutterMenu;
import net.minecraft.world.item.BucketItem;
import net.minecraft.world.item.Equipable;
import net.minecraft.world.item.ItemStack;
import net.minecraft.world.item.Items;
import net.minecraft.world.item.MilkBucketItem;
import net.minecraft.world.item.SolidBucketItem;
import net.minecraft.world.item.UseAnim;
import net.minecraft.world.item.alchemy.PotionUtils;
import net.minecraft.world.item.crafting.StonecutterRecipe;
import net.minecraft.world.item.enchantment.Enchantment;
import net.minecraft.world.item.enchantment.EnchantmentHelper;
import net.minecraft.world.item.enchantment.Enchantments;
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
import java.util.concurrent.ConcurrentHashMap;

/** Read-only JSON projections of authoritative server state (wire names are snake_case). */
public final class JsonViews {

    private record BaseBlockMeta(
            String id,
            String[][] props,
            boolean hasBlockEntity,
            int maxAge,
            boolean isMature,
            String fluidKind,
            int fluidAmount,
            boolean fluidFalling,
            boolean fluidSource
    ) {}

    private static final ConcurrentHashMap<BlockState, BaseBlockMeta> BLOCK_META_CACHE = new ConcurrentHashMap<>(512);

    private JsonViews() {}

    // ---- blocks ----

    private static BaseBlockMeta metaOf(BlockState state) {
        return BLOCK_META_CACHE.computeIfAbsent(state, JsonViews::computeBaseMeta);
    }

    private static BaseBlockMeta computeBaseMeta(BlockState state) {
        ResourceLocation rl = BuiltInRegistries.BLOCK.getKey(state.getBlock());
        String id = rl == null ? "unknown" : rl.toString();
        var properties = state.getProperties();
        String[][] props = properties.isEmpty() ? null : new String[properties.size()][2];
        int maxAge = -1;
        boolean isMature = false;
        boolean isCrop = state.getBlock() instanceof CropBlock;
        if (isCrop) {
            CropBlock crop = (CropBlock) state.getBlock();
            maxAge = crop.getMaxAge();
            isMature = crop.isMaxAge(state);
        }
        int idx = 0;
        for (Property<?> p : properties) {
            props[idx][0] = p.getName();
            props[idx][1] = valueName(state, p);
            idx++;
            if (!isCrop && maxAge < 0 && "age".equals(p.getName()) && p instanceof IntegerProperty ip) {
                int max = 0;
                for (int v : ip.getPossibleValues()) {
                    if (v > max) max = v;
                }
                maxAge = max;
                isMature = state.getValue(ip) >= max;
            }
        }
        FluidState fs = state.getFluidState();
        String fKind = fs.isEmpty() ? null : fluidKind(fs);
        int fAmount = fs.isEmpty() ? 0 : fs.getAmount();
        boolean fFalling = !fs.isEmpty() && fAmount == 8 && !fs.isSource();
        boolean fSource = !fs.isEmpty() && fs.isSource();
        return new BaseBlockMeta(id, props, state.hasBlockEntity(), maxAge, isMature, fKind, fAmount, fFalling, fSource);
    }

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
        BaseBlockMeta meta = metaOf(state);
        JsonObject o = new JsonObject();
        o.addProperty("id", meta.id());
        if (includeProps && meta.props() != null) {
            JsonObject props = new JsonObject();
            for (String[] pair : meta.props()) {
                props.addProperty(pair[0], pair[1]);
            }
            o.add("props", props);
        }
        if (meta.hasBlockEntity()) {
            o.addProperty("has_block_entity", true);
        }
        if (meta.maxAge() >= 0) {
            o.addProperty("max_age", meta.maxAge());
            o.addProperty("is_mature", meta.isMature());
        }
        if (meta.fluidKind() != null) {
            JsonObject f = new JsonObject();
            f.addProperty("kind", meta.fluidKind());
            f.addProperty("amount", meta.fluidAmount());
            f.addProperty("falling", meta.fluidFalling());
            f.addProperty("source", meta.fluidSource());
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
        return metaOf(state).id();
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
        // Generic item capability metadata from Minecraft's own registries/interfaces (zero hardcoding).
        if (stack.isEdible()) {
            o.addProperty("edible", true);
            FoodProperties food = stack.getItem().getFoodProperties();
            if (food != null) {
                o.addProperty("nutrition", food.getNutrition());
                o.addProperty("saturation_modifier", food.getSaturationModifier());
            }
        }
        UseAnim anim = stack.getUseAnimation();
        if (anim != UseAnim.NONE) {
            o.addProperty("use_anim", anim.name().toLowerCase());
            int dur = stack.getUseDuration();
            if (dur > 0) o.addProperty("use_duration", dur);
        }
        Equipable equipable = Equipable.get(stack);
        if (equipable != null) {
            o.addProperty("equip_slot", equipable.getEquipmentSlot().getName());
        }
        if (stack.getItem() instanceof BucketItem || stack.getItem() instanceof SolidBucketItem || stack.getItem() instanceof MilkBucketItem) {
            o.addProperty("is_bucket", true);
        }
        var mods = stack.getAttributeModifiers(EquipmentSlot.MAINHAND);
        var dmgMods = mods.get(Attributes.ATTACK_DAMAGE);
        if (!dmgMods.isEmpty()) {
            double dmg = 1.0;
            for (AttributeModifier m : dmgMods) {
                if (m.getOperation() == AttributeModifier.Operation.ADDITION) dmg += m.getAmount();
            }
            int sharp = EnchantmentHelper.getItemEnchantmentLevel(Enchantments.SHARPNESS, stack);
            if (sharp > 0) dmg += 0.5 * sharp + 0.5;
            o.addProperty("attack_damage", dmg);
        }
        var spdMods = mods.get(Attributes.ATTACK_SPEED);
        if (!spdMods.isEmpty()) {
            double spd = 4.0;
            for (AttributeModifier m : spdMods) {
                if (m.getOperation() == AttributeModifier.Operation.ADDITION) spd += m.getAmount();
            }
            o.addProperty("attack_speed", spd);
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
        Vec3 vel = effectiveVelocity(e);
        o.add("vel", vec(vel.x, vel.y, vel.z));
        o.addProperty("yaw", e.getYRot());
        o.addProperty("pitch", e.getXRot());
        o.addProperty("bb_width", e.getBbWidth());
        o.addProperty("bb_height", e.getBbHeight());
        if (e instanceof net.minecraft.world.entity.boss.enderdragon.EnderDragon dragon) {
            var parts = dragon.getSubEntities();
            net.minecraft.world.entity.boss.EnderDragonPart chosen = null;
            if (parts != null && parts.length > 0) {
                for (var part : parts) {
                    if (part.distanceToSqr(dragon) > 20.0 * 20.0) continue;
                    if ("body".equals(part.name)) { chosen = part; break; }
                    if (chosen == null) chosen = part;
                }
                if (viewer != null && dragon.distanceToSqr(viewer) <= 12.0 * 12.0) {
                    double bestD = Double.MAX_VALUE;
                    for (var part : parts) {
                        if (part.distanceToSqr(dragon) > 20.0 * 20.0) continue;
                        double d = part.distanceToSqr(viewer);
                        if (d < bestD) { bestD = d; chosen = part; }
                    }
                }
            }
            if (chosen != null) {
                Vec3 c = chosen.getBoundingBox().getCenter();
                o.add("aim_pos", vec(c.x, c.y, c.z));
                o.addProperty("part_entity_id", chosen.getId());
            }
        }
        o.addProperty("projectile", e instanceof Projectile || e instanceof EyeOfEnder);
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

    private static Vec3 effectiveVelocity(Entity e) {
        Vec3 vel = e.getDeltaMovement();
        if (vel.lengthSqr() > 1e-6) {
            return vel;
        }
        return new Vec3(e.getX() - e.xOld, e.getY() - e.yOld, e.getZ() - e.zOld);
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
        o.addProperty("fall_distance", p.fallDistance);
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
        o.addProperty("sleeping", p.isSleeping());
        o.addProperty("selected_slot", p.getInventory().selected);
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
            String sec = section(menu, i, inv);
            s.addProperty("section", sec);
            s.addProperty("slot_role", slotRole(slot, inv, sec));
            if (!slot.isActive()) {
                s.addProperty("active", false);
            }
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
        if (menu instanceof BrewingStandMenu brewing) {
            JsonObject b = new JsonObject();
            b.addProperty("brew_time", brewing.getBrewingTicks());
            b.addProperty("fuel", brewing.getFuel());
            o.add("brewing", b);
        }
        if (menu instanceof StonecutterMenu sc) {
            JsonObject scObj = new JsonObject();
            scObj.addProperty("selected_index", sc.getSelectedRecipeIndex());
            JsonArray recipes = new JsonArray();
            int idx = 0;
            for (StonecutterRecipe r : sc.getRecipes()) {
                JsonObject ro = new JsonObject();
                ro.addProperty("index", idx++);
                ro.add("result", item(r.getResultItem(p.level().registryAccess())));
                recipes.add(ro);
            }
            scObj.add("recipes", recipes);
            o.add("stonecutter", scObj);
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

    private static final ItemStack PROBE_STONE = new ItemStack(Items.STONE);
    private static final ItemStack PROBE_STICK = new ItemStack(Items.STICK);

    /**
     * Generic slot role derived from Minecraft's own Slot/Container contracts (works for all
     * vanilla workstations AND modded GUIs/Curios/Trinkets without hardcoding mod names).
     */
    private static String slotRole(Slot slot, Integer inv, String sec) {
        if (inv != null) {
            if (inv >= 36 && inv <= 39) return "armor";
            if (inv == 40) return "offhand";
            return inv <= 8 ? "player_hotbar" : "player_main";
        }
        if ("mod_extra".equals(sec)) return "mod_extra";
        if (slot.container instanceof ResultContainer
                || slot instanceof FurnaceResultSlot
                || slot instanceof MerchantResultSlot
                || sec.endsWith("_out")
                || "output".equals(sec)) {
            return "output";
        }
        if ("fuel".equals(sec) || "brewing_fuel".equals(sec)) return "fuel";
        if (!slot.mayPlace(PROBE_STONE) && !slot.mayPlace(PROBE_STICK)) {
            return "restricted_input";
        }
        return "container";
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
            return "mod_extra";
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
        } else if (menu instanceof BrewingStandMenu) {
            if (i >= 0 && i <= 2) return "brewing_bottle";
            if (i == 3) return "brewing_ingredient";
            if (i == 4) return "brewing_fuel";
        } else if (menu instanceof StonecutterMenu) {
            if (i == 0) return "stonecutter_in";
            if (i == 1) return "stonecutter_out";
        } else if (menu instanceof GrindstoneMenu) {
            if (i == 0) return "grindstone_in1";
            if (i == 1) return "grindstone_in2";
            if (i == 2) return "grindstone_out";
        } else if (menu instanceof SmithingMenu) {
            if (i == 0) return "smithing_template";
            if (i == 1) return "smithing_base";
            if (i == 2) return "smithing_addition";
            if (i == 3) return "smithing_out";
        } else if (menu instanceof LoomMenu) {
            if (i == 0) return "loom_banner";
            if (i == 1) return "loom_dye";
            if (i == 2) return "loom_pattern";
            if (i == 3) return "loom_out";
        } else if (menu instanceof CartographyTableMenu) {
            if (i == 0) return "cartography_map";
            if (i == 1) return "cartography_additional";
            if (i == 2) return "cartography_out";
        } else if (menu instanceof BeaconMenu) {
            if (i == 0) return "beacon_payment";
        } else if (menu instanceof HorseInventoryMenu) {
            if (i == 0) return "horse_saddle";
            if (i == 1) return "horse_armor";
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
