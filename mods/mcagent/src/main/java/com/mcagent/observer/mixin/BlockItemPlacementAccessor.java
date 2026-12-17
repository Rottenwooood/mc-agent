package com.mcagent.observer.mixin;

import net.minecraft.world.item.BlockItem;
import net.minecraft.world.item.context.BlockPlaceContext;
import net.minecraft.world.level.block.state.BlockState;
import org.spongepowered.asm.mixin.Mixin;
import org.spongepowered.asm.mixin.gen.Invoker;

@Mixin(BlockItem.class)
public interface BlockItemPlacementAccessor {
    @Invoker("getPlacementState")
    BlockState mcagent$getPlacementState(BlockPlaceContext context);

    @Invoker("canPlace")
    boolean mcagent$canPlace(BlockPlaceContext context, BlockState state);
}
