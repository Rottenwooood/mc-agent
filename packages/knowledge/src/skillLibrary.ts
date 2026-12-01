// Skill library (text layer): methodology / pitfalls / reminders. Skills are not callable;
// they are guidance retrieved on demand and injected into the prompt. Persisted as JSON.

import { readFileSync } from 'node:fs';
import { atomicWrite } from './workingMemory.js';

export interface SkillNote {
  name: string;
  description: string;
  tags: string[];
  text: string;
  created: string;
  updated: string;
}

export interface SkillInput {
  name: string;
  description?: string;
  tags?: string[];
  text: string;
}

export interface SkillLibraryJSON {
  skills: SkillNote[];
}

export class SkillLibrary {
  private readonly builtins = new Map<string, SkillNote>();
  private readonly notes = new Map<string, SkillNote>();
  private readonly path?: string;

  constructor(opts: { skills?: SkillNote[]; builtins?: SkillInput[]; path?: string } = {}) {
    for (const b of opts.builtins ?? []) this.installBuiltin(b);
    for (const s of opts.skills ?? []) this.notes.set(s.name, s);
    if (opts.path) this.path = opts.path;
  }

  installBuiltin(input: SkillInput): SkillNote {
    const existing = this.builtins.get(input.name);
    const at = '2026-01-01T00:00:00.000Z';
    const note: SkillNote = {
      name: input.name,
      description: input.description ?? existing?.description ?? '',
      tags: input.tags ?? existing?.tags ?? [],
      text: input.text,
      created: existing?.created ?? at,
      updated: at,
    };
    this.builtins.set(note.name, note);
    return note;
  }

  isBuiltin(name: string): boolean {
    return this.builtins.has(name);
  }

  write(input: SkillInput): SkillNote {
    return this.commitWrite(this.prepareWrite(input));
  }

  prepareWrite(input: SkillInput): SkillNote {
    if (this.builtins.has(input.name)) {
      throw new Error(`cannot overwrite read-only skill ${input.name}`);
    }
    const existing = this.notes.get(input.name);
    const at = new Date().toISOString();
    const note: SkillNote = {
      name: input.name,
      description: input.description ?? existing?.description ?? '',
      tags: input.tags ?? existing?.tags ?? [],
      text: input.text,
      created: existing?.created ?? at,
      updated: at,
    };
    return note;
  }

  commitWrite(note: SkillNote): SkillNote {
    if (this.builtins.has(note.name)) throw new Error(`cannot overwrite read-only skill ${note.name}`);
    const previous = this.notes.get(note.name);
    this.notes.set(note.name, note);
    try {
      this.persist();
    } catch (error) {
      if (previous) this.notes.set(note.name, previous);
      else this.notes.delete(note.name);
      throw error;
    }
    return note;
  }

  get(name: string): SkillNote | undefined {
    return this.builtins.get(name) ?? this.notes.get(name);
  }

  list(): SkillNote[] {
    return [...this.builtins.values(), ...this.notes.values()];
  }

  search(query: string): SkillNote[] {
    const q = query.trim().toLowerCase();
    if (!q) return this.list();
    return this.list().filter((n) =>
      n.name.toLowerCase().includes(q) ||
      n.description.toLowerCase().includes(q) ||
      n.tags.some((t) => t.toLowerCase().includes(q)) ||
      n.text.toLowerCase().includes(q));
  }

  remove(name: string): boolean {
    if (this.builtins.has(name)) return false;
    const ok = this.notes.delete(name);
    if (ok) this.persist();
    return ok;
  }

  toJSON(): SkillLibraryJSON {
    return { skills: [...this.notes.values()] };
  }

  static fromJSON(data: SkillLibraryJSON): SkillLibrary {
    return new SkillLibrary({ skills: data.skills });
  }

  static load(path: string): SkillLibrary {
    try {
      return new SkillLibrary({ skills: (JSON.parse(readFileSync(path, 'utf8')) as SkillLibraryJSON).skills, path });
    } catch {
      return new SkillLibrary({ path });
    }
  }

  save(path: string): void {
    atomicWrite(path, JSON.stringify(this.toJSON(), null, 2));
  }

  private persist(): void {
    if (this.path) this.save(this.path);
  }
}
