package com.mcagent.observer.mixin;

import com.mcagent.observer.ObserverMod;
import com.mcagent.observer.PlacementReadScope;
import net.minecraft.core.BlockPos;
import net.minecraft.server.level.ServerLevel;
import net.minecraft.server.level.ServerPlayer;
import net.minecraft.world.InteractionResult;
import net.minecraft.world.item.BlockItem;
import net.minecraft.world.item.context.BlockPlaceContext;
import net.minecraft.world.level.Level;
import net.minecraft.world.level.block.state.BlockState;
import net.minecraft.world.phys.shapes.CollisionContext;
import org.spongepowered.asm.mixin.Mixin;
import org.spongepowered.asm.mixin.Unique;
import org.spongepowered.asm.mixin.injection.At;
import org.spongepowered.asm.mixin.injection.Inject;
import org.spongepowered.asm.mixin.injection.Redirect;
import org.spongepowered.asm.mixin.injection.callback.CallbackInfoReturnable;

import java.util.ArrayDeque;

/**
 * Attributes successful block placements to the placing player.
 *
 * <p>The previous implementation stored the pre-state in a shared instance field on the
 * BlockItem singleton; two players placing at once could overwrite each other. A per-thread
 * stack fixes that without touching the block itself.
 */
@Mixin(BlockItem.class)
public abstract class BlockItemPlaceMixin {
    @Redirect(method = "canPlace", at = @At(value = "INVOKE", target =
            "Lnet/minecraft/world/level/Level;isUnobstructed(Lnet/minecraft/world/level/block/state/BlockState;Lnet/minecraft/core/BlockPos;Lnet/minecraft/world/phys/shapes/CollisionContext;)Z"))
    private boolean mcagent$checkPlacementCollision(Level level, BlockState state, BlockPos pos, CollisionContext context) {
        return PlacementReadScope.unobstructed(level, state, pos, context);
    }

    @Unique
    private static final ThreadLocal<ArrayDeque<BlockState>> mcagent$before =
            ThreadLocal.withInitial(ArrayDeque::new);

    @Inject(method = "place", at = @At("HEAD"))
    private void mcagent$head(BlockPlaceContext ctx, CallbackInfoReturnable<InteractionResult> cir) {
        mcagent$before.get().push(ctx.getLevel().getBlockState(ctx.getClickedPos()));
    }

    @Inject(method = "place", at = @At("RETURN"))
    private void mcagent$return(BlockPlaceContext ctx, CallbackInfoReturnable<InteractionResult> cir) {
        ArrayDeque<BlockState> stack = mcagent$before.get();
        BlockState before = stack.isEmpty() ? null : stack.pop();
        InteractionResult r = cir.getReturnValue();
        if (r == null || !r.consumesAction() || before == null) {
            return;
        }
        if (!(ctx.getPlayer() instanceof ServerPlayer player)) {
            return;
        }
        if (!(ctx.getLevel() instanceof ServerLevel level)) {
            return;
        }
        BlockPos pos = ctx.getClickedPos();
        ObserverMod.recordBlockChange(level, pos, before, level.getBlockState(pos), player.getName().getString());
    }
}
