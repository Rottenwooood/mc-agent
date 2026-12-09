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

import java.util.ArrayDeque;

/** Attributes player use-on-block state changes (stripping, tilling, path changes) to the player. */
@Mixin(ServerPlayerGameMode.class)
public abstract class ServerPlayerGameModeUseMixin {
    @Unique
    private record UseFrame(BlockPos pos, BlockState before) {}

    @Unique
    private static final ThreadLocal<ArrayDeque<UseFrame>> mcagent$frames =
            ThreadLocal.withInitial(ArrayDeque::new);

    @Inject(method = "useItemOn", at = @At("HEAD"))
    private void mcagent$head(ServerPlayer player, Level level, ItemStack stack, InteractionHand hand,
                              BlockHitResult hit, CallbackInfoReturnable<InteractionResult> cir) {
        BlockPos pos = hit.getBlockPos();
        mcagent$frames.get().push(new UseFrame(pos, level.getBlockState(pos)));
    }

    @Inject(method = "useItemOn", at = @At("RETURN"))
    private void mcagent$return(ServerPlayer player, Level level, ItemStack stack, InteractionHand hand,
                                BlockHitResult hit, CallbackInfoReturnable<InteractionResult> cir) {
        ArrayDeque<UseFrame> stackFrames = mcagent$frames.get();
        UseFrame frame = stackFrames.isEmpty() ? null : stackFrames.pop();
        if (stackFrames.isEmpty()) mcagent$frames.remove();
        if (frame == null || !(level instanceof ServerLevel server)) return;
        BlockState after = level.getBlockState(frame.pos());
        if (frame.before().equals(after)) return;
        ObserverMod.recordBlockChange(server, frame.pos(), frame.before(), after, player.getName().getString());
    }
}
