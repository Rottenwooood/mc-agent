package com.mcagent.observer.mixin;

import com.mcagent.observer.ObserverMod;
import net.minecraft.core.BlockPos;
import net.minecraft.server.MinecraftServer;
import net.minecraft.server.level.ServerLevel;
import net.minecraft.world.level.Level;
import net.minecraft.world.level.block.state.BlockState;
import net.minecraft.world.level.chunk.LevelChunk;
import org.spongepowered.asm.mixin.Mixin;
import org.spongepowered.asm.mixin.injection.At;
import org.spongepowered.asm.mixin.injection.Inject;
import org.spongepowered.asm.mixin.injection.callback.CallbackInfoReturnable;

/**
 * Captures every block-state change (including property-only changes such as furnace
 * lit true -> false) made through LevelChunk#setBlockState. Read-only: it only appends
 * to the event log, and only for changes near a player.
 */
@Mixin(LevelChunk.class)
public abstract class LevelChunkSetBlockMixin {

    @Inject(method = "setBlockState", at = @At("RETURN"))
    private void mcagent$record(BlockPos pos, BlockState state, boolean isMoving,
                                CallbackInfoReturnable<BlockState> cir) {
        BlockState before = cir.getReturnValue();
        if (before == null || before == state || before.equals(state)) {
            return;
        }
        Level level = ((LevelChunk) (Object) this).getLevel();
        if (!(level instanceof ServerLevel serverLevel)) {
            return;
        }
        MinecraftServer server = serverLevel.getServer();
        if (server == null || !server.isSameThread()) {
            return;
        }
        ObserverMod.recordBlockChange(serverLevel, pos, before, state, "world");
    }
}
