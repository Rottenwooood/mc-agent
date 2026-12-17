import { closeSync, fsyncSync, mkdirSync, openSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';

export function syncDirectory(path: string): void {
  const fd = openSync(path, 'r');
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

export function atomicWrite(path: string, content: string | Buffer): void {
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true });
  const temp = `${path}.${randomUUID()}.tmp`;
  const fd = openSync(temp, 'wx', 0o600);
  try {
    try {
      writeFileSync(fd, content);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(temp, path);
    syncDirectory(dir);
  } finally {
    try { unlinkSync(temp); } catch {}
  }
}

export function slugify(input: string, fallback = 'item'): string {
  const trimmed = input.trim();
  const ascii = trimmed
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  if (ascii) return ascii;
  if (!trimmed) return fallback;
  const hash6 = createHash('sha256').update(trimmed).digest('hex').slice(0, 6);
  return `${fallback}-${hash6}`;
}

export function sanitizeId(id: string): string {
  const clean = id.trim().replace(/[^a-zA-Z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80);
  if (!clean || clean === '.' || clean === '..') {
    throw new Error(`invalid id: ${id}`);
  }
  return clean;
}

export function buildWorldId(worldName?: string, worldFingerprint?: string): string {
  const slug = slugify(worldName ?? 'world', 'world').slice(0, 32);
  const fp = worldFingerprint ? sanitizeId(worldFingerprint).slice(0, 16) : '';
  return fp ? `${slug}-${fp}` : slug;
}
