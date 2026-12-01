package com.mcagent.client.mixin;

import com.mcagent.client.FrameRing;
import net.minecraft.client.Camera;
import net.minecraft.client.renderer.GameRenderer;
import org.spongepowered.asm.mixin.Mixin;
import org.spongepowered.asm.mixin.Shadow;
import org.spongepowered.asm.mixin.injection.At;
import org.spongepowered.asm.mixin.injection.Inject;
import org.spongepowered.asm.mixin.injection.callback.CallbackInfo;

@Mixin(GameRenderer.class)
abstract class FrameRenderMixin {
    @Shadow public abstract Camera getMainCamera();
    @Shadow private double getFov(Camera camera, float delta, boolean useFovSetting) { throw new AssertionError(); }

    @Inject(method = "render", at = @At("RETURN"))
    private void mcagent$recordFrame(float delta, long time, boolean renderLevel, CallbackInfo ci) {
        if (renderLevel) FrameRing.rendered((GameRenderer) (Object) this, delta, getFov(getMainCamera(), delta, true));
    }
}
