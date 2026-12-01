import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { SkillInput, SkillLibrary, SkillNote } from './skillLibrary.js';

export function syncDirectory(path: string): void {
  const fd = openSync(path, 'r');
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

export function atomicWrite(path: string, content: string): void {
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true });
  const temp = `${path}.${randomUUID()}.tmp`;
  const fd = openSync(temp, 'wx', 0o600);
  try {
    try { writeFileSync(fd, content); fsyncSync(fd); } finally { closeSync(fd); }
    renameSync(temp, path);
    syncDirectory(dir);
  } finally {
    try { unlinkSync(temp); } catch {}
  }
}

function read(path: string): string | undefined {
  try { return readFileSync(path, 'utf8'); } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return undefined;
  }
}

type Transaction = { text: string; skill: SkillNote };

export class WorkingMemory {
  private readonly path: string;
  private readonly journal: string;

  constructor(private readonly skills: SkillLibrary, skillsPath: string) {
    const dir = dirname(skillsPath);
    this.path = join(dir, 'working.md');
    this.journal = join(dir, '.working-checkpoint.json');
    this.recover();
  }

  read(): string {
    this.recover();
    return read(this.path) ?? '';
  }

  write(text: string): void {
    this.recover();
    if (Buffer.byteLength(text) > 32768) throw new Error('working note exceeds 32768 bytes');
    atomicWrite(this.path, text);
  }

  checkpoint(text: string, skill?: SkillInput): void {
    if (!skill) return this.write(text);
    this.recover();
    if (Buffer.byteLength(text) > 32768) throw new Error('working note exceeds 32768 bytes');
    const transaction = { text, skill: this.skills.prepareWrite(skill) };
    atomicWrite(this.journal, JSON.stringify(transaction));
    this.apply(transaction);
  }

  recover(): void {
    const pending = read(this.journal);
    if (pending !== undefined) this.apply(JSON.parse(pending) as Transaction);
  }

  private apply(transaction: Transaction): void {
    this.skills.commitWrite(transaction.skill);
    atomicWrite(this.path, transaction.text);
    unlinkSync(this.journal);
    syncDirectory(dirname(this.journal));
  }
}
