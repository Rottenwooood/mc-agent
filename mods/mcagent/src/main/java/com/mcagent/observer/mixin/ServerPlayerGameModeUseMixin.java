package com.mcagent.observer.mixin;

import com.mcagent.observer.ObserverMod;
import net.minecraft.core.BlockPos;
import net.minecraft.server.level.ServerLevel;
import net.minecraft.server.level.ServerPlayer;
import net.minecraft.server.level.ServerPlayerGameMode;
import net.minecraft.world.InteractionHand;
import net.minecraft.world.InteractionResult;
import net.minecraft.world.item.ItemStack;
import net.minecraft.world.level.Level;
import net.minecraft.world.level.block.state.BlockState;
import net.minecraft.world.phys.BlockHitResult;
import org.spongepowered.asm.mixin.Mixin;
import org.spongepowered.asm.mixin.Unique;
import org.spongepowered.asm.mixin.injection.At;
import org.spongepowered.asm.mixin.injection.Inject;
import org.spongepowered.asm.mixin.injection.callback.CallbackInfoReturnable;

/** Attributes player use-on-block state changes (stripping, tilling, path changes) to the player. */
@Mixin(ServerPlayerGameMode.class)
public abstract class ServerPlayerGameModeUseMixin {
    @Unique
    private static final ThreadLocal<BlockState> mcagent$before = new ThreadLocal<>();

    @Unique
    private static final ThreadLocal<BlockPos> mcagent$pos = new ThreadLocal<>();

    @Inject(method = "useItemOn", at = @At("HEAD"))
    private void mcagent$head(ServerPlayer player, Level level, ItemStack stack, InteractionHand hand,
                              BlockHitResult hit, CallbackInfoReturnable<InteractionResult> cir) {
        mcagent$pos.set(hit.getBlockPos());
        mcagent$before.set(level.getBlockState(hit.getBlockPos()));
    }

    @Inject(method = "useItemOn", at = @At("RETURN"))
    private void mcagent$return(ServerPlayer player, Level level, ItemStack stack, InteractionHand hand,
                                BlockHitResult hit, CallbackInfoReturnable<InteractionResult> cir) {
        BlockPos pos = mcagent$pos.get();
        BlockState before = mcagent$before.get();
        mcagent$pos.remove();
        mcagent$before.remove();
        if (pos == null || before == null || !(level instanceof ServerLevel server)) return;
        BlockState after = level.getBlockState(pos);
        if (before.equals(after)) return;
        ObserverMod.recordBlockChange(server, pos, before, after, player.getName().getString());
    }
}
