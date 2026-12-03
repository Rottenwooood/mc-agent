package com.mcagent.observer.mixin;

import com.mcagent.observer.PlacementReadScope;
import net.minecraft.core.BlockPos;
import net.minecraft.world.level.Level;
import net.minecraft.world.level.block.state.BlockState;
import net.minecraft.world.level.material.FluidState;
import org.spongepowered.asm.mixin.Mixin;
import org.spongepowered.asm.mixin.injection.At;
import org.spongepowered.asm.mixin.injection.Inject;
import org.spongepowered.asm.mixin.injection.callback.CallbackInfoReturnable;

@Mixin(Level.class)
abstract class PlacementLevelReadMixin {
    @Inject(method = "getBlockState", at = @At("HEAD"), cancellable = true)
    private void mcagent$placementBlock(BlockPos pos, CallbackInfoReturnable<BlockState> cir) {
        BlockState overlay = PlacementReadScope.beforeRead((Level) (Object) this, pos);
        if (overlay != null) cir.setReturnValue(overlay);
    }

    @Inject(method = "getFluidState", at = @At("HEAD"), cancellable = true)
    private void mcagent$placementFluid(BlockPos pos, CallbackInfoReturnable<FluidState> cir) {
        BlockState overlay = PlacementReadScope.beforeRead((Level) (Object) this, pos);
        if (overlay != null) cir.setReturnValue(overlay.getFluidState());
    }
}
