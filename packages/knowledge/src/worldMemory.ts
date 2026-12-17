// World-scoped structured + image memory backed by Node's built-in node:sqlite (WAL mode)
// and per-world PNG image files on disk:
//   <dataDir>/worlds/<worldId>/
//     ├── memory.sqlite
//     └── images/<id>.png
//
// Each Minecraft save gets an isolated database. If a same-seed world is wiped and recreated
// (detected via world_game_time rolling back), the previous world directory is archived cleanly.

import { DatabaseSync } from 'node:sqlite';
import { existsSync, mkdirSync, renameSync, unlinkSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { Vec3 } from '@mc-agent/schema';
import { atomicWrite, sanitizeId, slugify } from './fsUtil.js';

export type WorldImageSource = 'pov' | 'overview' | 'file';

export interface WorldIdentity {
  worldId: string;
  worldName?: string;
  worldFingerprint?: string;
  gameTime?: number;
}

export interface WorldMemoryEntry {
  id: string;
  title: string;
  tags: string[];
  dim: string;
  pos: Vec3;
  tick: number;
  note: string;
  image?: {
    path: string;
    source: WorldImageSource;
  };
  createdAt: string;
  updatedAt: string;
}

export interface WorldMemoryIndexItem {
  id: string;
  title: string;
  tags: string[];
  dim: string;
  pos: Vec3;
  tick: number;
  hasImage: boolean;
  notePreview: string;
  dist?: number;
  updatedAt: string;
}

export interface WorldMemoryPutInput {
  id?: string;
  title: string;
  tags?: string[];
  dim: string;
  pos: Vec3;
  tick: number;
  note: string;
}

export interface WorldMemoryImageInput {
  bytes: Buffer;
  source: WorldImageSource;
}

export interface WorldMemoryQuery {
  query?: string;
  tags?: string[];
  dim?: string;
  near?: Vec3;
  radius?: number;
  limit?: number;
}

interface RawMemoryRow {
  id: string;
  title: string;
  dim: string;
  x: number;
  y: number;
  z: number;
  tick: number;
  note: string;
  image_path: string | null;
  image_source: string | null;
  created_at: string;
  updated_at: string;
}

const SCHEMA_SQL = `
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;
PRAGMA synchronous = NORMAL;

CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS memories (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  dim TEXT NOT NULL,
  x REAL NOT NULL,
  y REAL NOT NULL,
  z REAL NOT NULL,
  tick INTEGER NOT NULL,
  note TEXT NOT NULL,
  image_path TEXT,
  image_source TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS memory_tags (
  memory_id TEXT NOT NULL,
  tag TEXT NOT NULL,
  PRIMARY KEY (memory_id, tag),
  FOREIGN KEY (memory_id) REFERENCES memories(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_memories_dim ON memories(dim);
CREATE INDEX IF NOT EXISTS idx_memories_updated ON memories(updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_memory_tags_tag ON memory_tags(tag);
`;

const GAME_TIME_RESET_TOLERANCE = 200;

function normalizeTags(tags?: readonly string[]): string[] {
  if (!tags || tags.length === 0) return [];
  const out = new Set<string>();
  for (const t of tags) {
    const clean = String(t).trim().toLowerCase();
    if (clean) out.add(clean);
  }
  return [...out];
}

function previewNote(note: string, limit = 120): string {
  const flat = note.replace(/\s+/g, ' ').trim();
  if (flat.length <= limit) return flat;
  return `${flat.slice(0, limit - 1)}…`;
}

function dist3(a: Vec3, b: Vec3): number {
  const dx = a[0] - b[0];
  const dy = a[1] - b[1];
  const dz = a[2] - b[2];
  return Math.sqrt(dx * dx + dy * dy + dz * dz);
}

export class WorldMemoryStore {
  private readonly worldsRoot: string;
  private db: DatabaseSync | null = null;
  private currentWorldId = 'default';
  private currentWorldName = 'default';
  private currentWorldDir = '';

  constructor(dataDir: string, initialWorld?: WorldIdentity) {
    this.worldsRoot = join(dataDir, 'worlds');
    if (initialWorld) this.bindWorld(initialWorld);
  }

  get worldId(): string {
    return this.currentWorldId;
  }

  get worldName(): string {
    return this.currentWorldName;
  }

  get worldDir(): string {
    return this.currentWorldDir;
  }

  /** Bind (or switch) to a specific Minecraft save directory. Handles same-seed resets safely. */
  bindWorld(identity: WorldIdentity): { worldId: string; archivedPrevious?: string } {
    const worldId = sanitizeId(identity.worldId || 'default');
    const worldDir = join(this.worldsRoot, worldId);
    const dbPath = join(worldDir, 'memory.sqlite');

    if (this.db && this.currentWorldId === worldId) {
      if (identity.worldName) {
        this.currentWorldName = identity.worldName;
        this.setMeta('world_name', identity.worldName);
      }
      if (identity.gameTime !== undefined) {
        const prevMax = Number(this.getMeta('last_seen_game_time') ?? '0');
        if (prevMax > 0 && identity.gameTime + GAME_TIME_RESET_TOLERANCE < prevMax) {
          this.close();
          const archived = this.archiveDir(worldDir);
          this.openDb(worldId, identity, worldDir, dbPath);
          return { worldId, archivedPrevious: archived };
        }
        if (identity.gameTime > prevMax) {
          this.setMeta('last_seen_game_time', String(identity.gameTime));
        }
      }
      return { worldId };
    }

    this.close();

    let archivedPrevious: string | undefined;
    if (identity.gameTime !== undefined && existsSync(dbPath)) {
      const probe = new DatabaseSync(dbPath);
      let prevMax = 0;
      try {
        const row = probe.prepare(`SELECT value FROM meta WHERE key = 'last_seen_game_time'`).get() as { value?: string } | undefined;
        prevMax = Number(row?.value ?? '0');
      } catch {
        prevMax = 0;
      } finally {
        probe.close();
      }
      if (prevMax > 0 && identity.gameTime + GAME_TIME_RESET_TOLERANCE < prevMax) {
        archivedPrevious = this.archiveDir(worldDir);
      }
    }

    this.openDb(worldId, identity, worldDir, dbPath);
    return archivedPrevious ? { worldId, archivedPrevious } : { worldId };
  }

  private archiveDir(worldDir: string): string {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const archived = `${worldDir}.archived-${stamp}`;
    renameSync(worldDir, archived);
    return archived;
  }

  private openDb(worldId: string, identity: WorldIdentity, worldDir: string, dbPath: string): void {
    mkdirSync(join(worldDir, 'images'), { recursive: true });
    const db = new DatabaseSync(dbPath);
    db.exec(SCHEMA_SQL);
    this.db = db;
    this.currentWorldId = worldId;
    this.currentWorldName = identity.worldName ?? worldId;
    this.currentWorldDir = worldDir;

    const now = new Date().toISOString();
    if (!this.getMeta('created_at')) this.setMeta('created_at', now);
    this.setMeta('world_id', worldId);
    if (identity.worldName) this.setMeta('world_name', identity.worldName);
    if (identity.worldFingerprint) this.setMeta('world_fingerprint', identity.worldFingerprint);
    if (identity.gameTime !== undefined) {
      const prev = Number(this.getMeta('last_seen_game_time') ?? '0');
      if (identity.gameTime > prev) this.setMeta('last_seen_game_time', String(identity.gameTime));
    }
  }

  private ensureDb(): DatabaseSync {
    if (!this.db) this.bindWorld({ worldId: this.currentWorldId, worldName: this.currentWorldName });
    return this.db!;
  }

  private getMeta(key: string): string | undefined {
    const db = this.ensureDb();
    const row = db.prepare(`SELECT value FROM meta WHERE key = ?`).get(key) as { value?: string } | undefined;
    return row?.value;
  }

  private setMeta(key: string, value: string): void {
    const db = this.ensureDb();
    db.prepare(`INSERT INTO meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run(key, value);
  }

  /**
   * Insert or update a world memory entry.
   * image:
   *   - `{ bytes, source }`: write/replace PNG image at images/<id>.png
   *   - `null`: explicitly clear any existing image
   *   - `undefined`: preserve existing image on update (none on create)
   */
  put(input: WorldMemoryPutInput, image?: WorldMemoryImageInput | null): WorldMemoryEntry {
    const db = this.ensureDb();
    const id = input.id ? sanitizeId(input.id) : this.generateId(input.title);
    const existing = this.readRow(id);
    const now = new Date().toISOString();
    const createdAt = existing?.created_at ?? now;
    const tags = normalizeTags(input.tags);

    let imagePath = existing?.image_path ?? null;
    let imageSource = existing?.image_source ?? null;

    if (image === null) {
      this.removeImageFile(imagePath);
      imagePath = null;
      imageSource = null;
    } else if (image && image.bytes.length > 0) {
      const rel = join('images', `${id}.png`);
      atomicWrite(join(this.currentWorldDir, rel), image.bytes);
      imagePath = rel;
      imageSource = image.source;
    }

    db.exec('BEGIN');
    try {
      db.prepare(`
        INSERT INTO memories(id, title, dim, x, y, z, tick, note, image_path, image_source, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          title = excluded.title,
          dim = excluded.dim,
          x = excluded.x,
          y = excluded.y,
          z = excluded.z,
          tick = excluded.tick,
          note = excluded.note,
          image_path = excluded.image_path,
          image_source = excluded.image_source,
          updated_at = excluded.updated_at
      `).run(
        id,
        input.title.trim(),
        input.dim,
        input.pos[0],
        input.pos[1],
        input.pos[2],
        Math.trunc(input.tick),
        input.note,
        imagePath,
        imageSource,
        createdAt,
        now,
      );
      db.prepare(`DELETE FROM memory_tags WHERE memory_id = ?`).run(id);
      const insertTag = db.prepare(`INSERT OR IGNORE INTO memory_tags(memory_id, tag) VALUES (?, ?)`);
      for (const tag of tags) insertTag.run(id, tag);
      db.exec('COMMIT');
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }

    return this.toEntry(this.readRow(id)!, tags);
  }

  get(id: string): (WorldMemoryEntry & { imageAbsPath?: string }) | undefined {
    const db = this.ensureDb();
    let safeId: string;
    try {
      safeId = sanitizeId(id);
    } catch {
      return undefined;
    }
    const row = this.readRow(safeId);
    if (!row) return undefined;
    const tags = this.readTags(db, safeId);
    const entry = this.toEntry(row, tags);
    const abs = row.image_path ? resolve(this.currentWorldDir, row.image_path) : undefined;
    return abs && existsSync(abs) ? { ...entry, imageAbsPath: abs } : entry;
  }

  list(q: WorldMemoryQuery = {}): WorldMemoryIndexItem[] {
    const db = this.ensureDb();
    const conditions: string[] = [];
    const params: Array<string | number> = [];

    if (q.dim) {
      conditions.push('m.dim = ?');
      params.push(q.dim);
    }

    const filterTags = normalizeTags(q.tags);
    for (const tag of filterTags) {
      conditions.push('EXISTS (SELECT 1 FROM memory_tags mt WHERE mt.memory_id = m.id AND mt.tag = ?)');
      params.push(tag);
    }

    const text = q.query?.trim().toLowerCase();
    if (text) {
      const like = `%${text}%`;
      conditions.push(`(
        lower(m.id) LIKE ?
        OR lower(m.title) LIKE ?
        OR lower(m.note) LIKE ?
        OR EXISTS (SELECT 1 FROM memory_tags mt WHERE mt.memory_id = m.id AND lower(mt.tag) LIKE ?)
      )`);
      params.push(like, like, like, like);
    }

    if (q.near && q.radius !== undefined && Number.isFinite(q.radius) && q.radius >= 0) {
      const [nx, ny, nz] = q.near;
      const r2 = q.radius * q.radius;
      conditions.push('((m.x - ?) * (m.x - ?) + (m.y - ?) * (m.y - ?) + (m.z - ?) * (m.z - ?)) <= ?');
      params.push(nx, nx, ny, ny, nz, nz, r2);
    }

    const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const rows = db.prepare(`SELECT m.* FROM memories m ${where} ORDER BY m.updated_at DESC`).all(...params) as unknown as RawMemoryRow[];
    const tagsMap = this.readTagsBatch(db, rows.map((r) => r.id));

    let items: WorldMemoryIndexItem[] = rows.map((row) => {
      const pos: Vec3 = [row.x, row.y, row.z];
      const hasImage = Boolean(row.image_path && existsSync(resolve(this.currentWorldDir, row.image_path)));
      const item: WorldMemoryIndexItem = {
        id: row.id,
        title: row.title,
        tags: tagsMap.get(row.id) ?? [],
        dim: row.dim,
        pos,
        tick: row.tick,
        hasImage,
        notePreview: previewNote(row.note),
        updatedAt: row.updated_at,
      };
      if (q.near && (!q.dim || q.dim === row.dim)) {
        item.dist = Number(dist3(pos, q.near).toFixed(1));
      }
      return item;
    });

    if (q.near) {
      items.sort((a, b) => (a.dist ?? Infinity) - (b.dist ?? Infinity));
    }

    const limit = Math.max(1, Math.min(q.limit ?? 30, 200));
    if (items.length > limit) items = items.slice(0, limit);
    return items;
  }

  delete(id: string): boolean {
    const db = this.ensureDb();
    let safeId: string;
    try {
      safeId = sanitizeId(id);
    } catch {
      return false;
    }
    const existing = this.readRow(safeId);
    if (!existing) return false;
    db.prepare(`DELETE FROM memories WHERE id = ?`).run(safeId);
    this.removeImageFile(existing.image_path);
    return true;
  }

  /** Compact single-line index entries for L4 brief injection (zero images, zero long notes). */
  brief(maxItems = 12): string[] {
    const items = this.list({ limit: maxItems });
    return items.map((m) => {
      const coords = `[${Math.round(m.pos[0])},${Math.round(m.pos[1])},${Math.round(m.pos[2])}]`;
      const dimShort = m.dim.replace(/^minecraft:/, '');
      const tagStr = m.tags.length > 0 ? ` #${m.tags.slice(0, 3).join(',')}` : '';
      const img = m.hasImage ? ' [img]' : '';
      return `${m.id}: ${m.title} @${dimShort}${coords}${tagStr}${img}`;
    });
  }

  close(): void {
    if (this.db) {
      try { this.db.close(); } catch { /* already closed */ }
      this.db = null;
    }
  }

  private readRow(id: string): RawMemoryRow | undefined {
    const db = this.ensureDb();
    return db.prepare(`SELECT * FROM memories WHERE id = ?`).get(id) as unknown as RawMemoryRow | undefined;
  }

  private readTags(db: DatabaseSync, id: string): string[] {
    const rows = db.prepare(`SELECT tag FROM memory_tags WHERE memory_id = ? ORDER BY tag ASC`).all(id) as unknown as Array<{ tag: string }>;
    return rows.map((r) => r.tag);
  }

  private readTagsBatch(db: DatabaseSync, ids: string[]): Map<string, string[]> {
    const out = new Map<string, string[]>();
    if (ids.length === 0) return out;
    const placeholders = ids.map(() => '?').join(',');
    const rows = db
      .prepare(`SELECT memory_id, tag FROM memory_tags WHERE memory_id IN (${placeholders}) ORDER BY tag ASC`)
      .all(...ids) as unknown as Array<{ memory_id: string; tag: string }>;
    for (const row of rows) {
      const list = out.get(row.memory_id) ?? [];
      list.push(row.tag);
      out.set(row.memory_id, list);
    }
    return out;
  }

  private toEntry(row: RawMemoryRow, tags: string[]): WorldMemoryEntry {
    const entry: WorldMemoryEntry = {
      id: row.id,
      title: row.title,
      tags,
      dim: row.dim,
      pos: [row.x, row.y, row.z],
      tick: row.tick,
      note: row.note,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
    if (row.image_path) {
      entry.image = {
        path: row.image_path,
        source: (row.image_source as WorldImageSource) || 'overview',
      };
    }
    return entry;
  }

  private removeImageFile(relPath: string | null): void {
    if (!relPath || !this.currentWorldDir) return;
    try {
      const abs = resolve(this.currentWorldDir, relPath);
      if (existsSync(abs)) unlinkSync(abs);
    } catch {
      /* ignore best-effort image cleanup */
    }
  }

  private generateId(title: string): string {
    const base = slugify(title, 'mem').slice(0, 28);
    if (!this.readRow(base)) return base;
    for (let i = 2; i < 1000; i++) {
      const candidate = `${base}-${i}`;
      if (!this.readRow(candidate)) return candidate;
    }
    return `${base}-${Date.now().toString(36)}`;
  }
}
