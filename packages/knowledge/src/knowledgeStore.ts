// Global cross-world knowledge store (<dataDir>/global/knowledge.json).
// Holds reusable Minecraft experience / playbooks / lessons learned across worlds.
// Static read-only reference specs (like flow-ir-spec) live in a separate readonly registry
// accessed via getSpec() so they never pollute user knowledge lists.

import { readFileSync } from 'node:fs';
import { atomicWrite, sanitizeId, slugify } from './fsUtil.js';

export interface KnowledgeEntry {
  id: string;
  title: string;
  tags: string[];
  /** Concise trigger context ("when to recall this"), surfaced in index & L4 brief. */
  when: string;
  content: string;
  createdAt: string;
  updatedAt: string;
}

export interface KnowledgeIndexItem {
  id: string;
  title: string;
  tags: string[];
  when: string;
  updatedAt: string;
}

export interface KnowledgePutInput {
  id?: string;
  title: string;
  tags?: string[];
  when?: string;
  content: string;
}

export interface KnowledgeQuery {
  query?: string;
  tags?: string[];
  limit?: number;
}

export interface ReferenceSpec {
  name: string;
  description: string;
  text: string;
}

export interface KnowledgeStoreJSON {
  entries: KnowledgeEntry[];
}

function normalizeTags(tags?: readonly string[]): string[] {
  if (!tags || tags.length === 0) return [];
  const out = new Set<string>();
  for (const t of tags) {
    const clean = String(t).trim().toLowerCase();
    if (clean) out.add(clean);
  }
  return [...out];
}

export class KnowledgeStore {
  private readonly entries = new Map<string, KnowledgeEntry>();
  private readonly specs = new Map<string, ReferenceSpec>();
  private readonly path?: string;

  constructor(opts: { entries?: KnowledgeEntry[]; specs?: ReferenceSpec[]; path?: string } = {}) {
    for (const s of opts.specs ?? []) this.installSpec(s);
    for (const e of opts.entries ?? []) {
      if (e?.id) this.entries.set(e.id, e);
    }
    this.path = opts.path;
  }

  static load(path: string): KnowledgeStore {
    try {
      const raw = JSON.parse(readFileSync(path, 'utf8')) as Partial<KnowledgeStoreJSON>;
      return new KnowledgeStore({
        entries: Array.isArray(raw.entries) ? raw.entries : [],
        path,
      });
    } catch {
      return new KnowledgeStore({ path });
    }
  }

  installSpec(spec: ReferenceSpec): void {
    this.specs.set(spec.name, spec);
  }

  getSpec(name = 'flow-ir-spec'): ReferenceSpec | undefined {
    return this.specs.get(name);
  }

  listSpecs(): Array<{ name: string; description: string }> {
    return [...this.specs.values()].map((s) => ({ name: s.name, description: s.description }));
  }

  put(input: KnowledgePutInput): KnowledgeEntry {
    const id = input.id ? sanitizeId(input.id) : this.generateId(input.title);
    const existing = this.entries.get(id);
    const now = new Date().toISOString();
    const entry: KnowledgeEntry = {
      id,
      title: input.title.trim(),
      tags: input.tags !== undefined ? normalizeTags(input.tags) : (existing?.tags ?? []),
      when: input.when !== undefined ? input.when.trim() : (existing?.when ?? ''),
      content: input.content,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };
    const previous = existing;
    this.entries.set(id, entry);
    try {
      this.persist();
    } catch (error) {
      if (previous) this.entries.set(id, previous);
      else this.entries.delete(id);
      throw error;
    }
    return entry;
  }

  get(id: string): KnowledgeEntry | undefined {
    try {
      return this.entries.get(sanitizeId(id));
    } catch {
      return undefined;
    }
  }

  delete(id: string): boolean {
    let safeId: string;
    try {
      safeId = sanitizeId(id);
    } catch {
      return false;
    }
    const ok = this.entries.delete(safeId);
    if (ok) this.persist();
    return ok;
  }

  list(q: KnowledgeQuery = {}): KnowledgeIndexItem[] {
    const text = q.query?.trim().toLowerCase();
    const filterTags = normalizeTags(q.tags);
    const limit = Math.max(1, Math.min(q.limit ?? 50, 200));

    let matched = [...this.entries.values()].filter((e) => {
      if (filterTags.length > 0 && !filterTags.every((t) => e.tags.includes(t))) return false;
      if (!text) return true;
      return (
        e.id.toLowerCase().includes(text)
        || e.title.toLowerCase().includes(text)
        || e.when.toLowerCase().includes(text)
        || e.content.toLowerCase().includes(text)
        || e.tags.some((t) => t.includes(text))
      );
    });

    matched.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    if (matched.length > limit) matched = matched.slice(0, limit);

    return matched.map((e) => ({
      id: e.id,
      title: e.title,
      tags: e.tags,
      when: e.when,
      updatedAt: e.updatedAt,
    }));
  }

  /** Compact single-line index entries for L4 brief injection (no full content). */
  brief(maxItems = 15): string[] {
    return this.list({ limit: maxItems }).map((k) => {
      const whenPart = k.when ? ` (when: ${k.when.slice(0, 60)})` : '';
      return `${k.id}: ${k.title}${whenPart}`;
    });
  }

  toJSON(): KnowledgeStoreJSON {
    return { entries: [...this.entries.values()] };
  }

  save(path: string): void {
    atomicWrite(path, JSON.stringify(this.toJSON(), null, 2));
  }

  private persist(): void {
    if (this.path) this.save(this.path);
  }

  private generateId(title: string): string {
    const base = slugify(title, 'know').slice(0, 32);
    if (!this.entries.has(base)) return base;
    for (let i = 2; i < 1000; i++) {
      const candidate = `${base}-${i}`;
      if (!this.entries.has(candidate)) return candidate;
    }
    return `${base}-${Date.now().toString(36)}`;
  }
}
