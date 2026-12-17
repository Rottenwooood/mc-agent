package com.mcagent.client;

import net.minecraft.client.player.LocalPlayer;
import net.minecraft.world.entity.Entity;
import net.minecraft.world.phys.Vec3;

/** Small aiming helpers shared by the controller. */
public final class Aim {

    private Aim() {}

    /** Point the local player at a world position (yaw/pitch), sent with the next movement packet. */
    public static void look(LocalPlayer p, double x, double y, double z) {
        double dx = x - p.getX();
        double dz = z - p.getZ();
        double dy = y - (p.getY() + p.getEyeHeight());
        double horiz = Math.sqrt(dx * dx + dz * dz);
        float yaw = (float) (Math.toDegrees(Math.atan2(dz, dx))) - 90.0F;
        float pitch = (float) (-Math.toDegrees(Math.atan2(dy, horiz)));
        p.setYRot(yaw);
        p.setXRot(pitch);
    }

    /** Compute the predicted 3D intercept point for a moving entity. */
    public static Vec3 predictIntercept(LocalPlayer p, Entity e, double projectileSpeed, double gravity) {
        double tx = e.getX();
        double ty = e.getY() + e.getBbHeight() * 0.5;
        double tz = e.getZ();
        if (e instanceof net.minecraft.world.entity.boss.enderdragon.EnderDragon dragon) {
            net.minecraft.world.entity.boss.EnderDragonPart targetPart = null;
            for (var part : dragon.getSubEntities()) {
                if (part.distanceToSqr(dragon) > 20.0 * 20.0) continue;
                if ("body".equals(part.name)) { targetPart = part; break; }
                if (targetPart == null) targetPart = part;
            }
            if (targetPart != null) {
                Vec3 bodyCenter = targetPart.getBoundingBox().getCenter();
                tx = bodyCenter.x;
                ty = bodyCenter.y;
                tz = bodyCenter.z;
            }
        }
        if (projectileSpeed <= 0.0 || !Double.isFinite(projectileSpeed)) {
            return new Vec3(tx, ty, tz);
        }
        Vec3 vel = e.getDeltaMovement();
        if (vel.lengthSqr() <= 1e-6) {
            vel = new Vec3(e.getX() - e.xOld, e.getY() - e.yOld, e.getZ() - e.zOld);
        }
        double g = Double.isFinite(gravity) ? Math.max(0.0, gravity) : 0.05;
        double ex = p.getX();
        double ey = p.getY() + p.getEyeHeight();
        double ez = p.getZ();
        double dx = tx - ex, dy = ty - ey, dz = tz - ez;
        double t = Math.min(60.0, Math.sqrt(dx * dx + dy * dy + dz * dz) / projectileSpeed);
        for (int i = 0; i < 4; i++) {
            double px = tx + vel.x * t;
            double py = ty + vel.y * t + 0.5 * g * t * t;
            double pz = tz + vel.z * t;
            dx = px - ex;
            dy = py - ey;
            dz = pz - ez;
            t = Math.min(60.0, Math.sqrt(dx * dx + dy * dy + dz * dz) / projectileSpeed);
        }
        return new Vec3(tx + vel.x * t, ty + vel.y * t + 0.5 * g * t * t, tz + vel.z * t);
    }
}
