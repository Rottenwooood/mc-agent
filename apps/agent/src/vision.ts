import type { Vec3 } from '@mc-agent/schema';

export interface FrameView {
  frameId: string;
  region?: { x: number; y: number; w: number; h: number };
}

export interface FrameInfo {
  frameId: string;
  tick: number;
  capturedAt: number;
  dim: string;
  pos: Vec3;
  eyeHeight: number;
  yaw: number;
  pitch: number;
  fov: number;
  width: number;
  height: number;
  image?: string;
}

export function asFrame(raw: unknown): FrameInfo | undefined {
  const f = raw as Partial<FrameInfo> | undefined;
  if (!f || typeof f.frameId !== 'string' || typeof f.dim !== 'string' ||
      !Array.isArray(f.pos) || f.pos.length !== 3 || !f.pos.every(Number.isFinite) ||
      ![f.tick, f.capturedAt, f.eyeHeight, f.yaw, f.pitch, f.fov, f.width, f.height].every(Number.isFinite) ||
      !(f.fov! > 0 && f.fov! < 180 && f.width! > 0 && f.height! > 0)) return undefined;
  return f as FrameInfo;
}

export function projectedRay(frame: FrameInfo, u: number, v: number) {
  const rad = Math.PI / 180;
  const a = frame.yaw * rad;
  const b = frame.pitch * rad;
  const t = Math.tan(frame.fov * rad / 2);
  const x = (u * 2 - 1) * t * frame.width / frame.height;
  const y = (1 - v * 2) * t;
  const forward = [-Math.sin(a) * Math.cos(b), -Math.sin(b), Math.cos(a) * Math.cos(b)];
  const right = [-Math.cos(a), 0, -Math.sin(a)];
  const up = [-Math.sin(a) * Math.sin(b), Math.cos(b), Math.cos(a) * Math.sin(b)];
  const d = forward.map((axis, i) => axis + x * right[i]! + y * up[i]!);
  const norm = Math.hypot(...d);
  const direction: Vec3 = [d[0]! / norm, d[1]! / norm, d[2]! / norm];
  const eye: Vec3 = [frame.pos[0], frame.pos[1] + frame.eyeHeight, frame.pos[2]];
  return { eye, dimension: frame.dim, direction,
    yaw: Math.atan2(-direction[0], direction[2]) / rad,
    pitch: -Math.atan2(direction[1], Math.hypot(direction[0], direction[2])) / rad };
}
