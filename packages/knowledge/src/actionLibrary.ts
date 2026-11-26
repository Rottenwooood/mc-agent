// Versioned L3 action library. It owns the online evidence gate and persistence for
// FlowPrograms; the resident only assembles and publishes the active versions.
//
// Design: online only. A draft is not callable; `flow.test` records real evidence, and
// `flow.promote` can activate it only after the configured gate. Rollback restores the
// previous superseded version; retirement removes the active surface without deleting history.

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { FlowBudget, FlowProgram, ParamSchema, Stmt } from '@mc-agent/schema';

export interface ActivationThresholds {
  minUses: number;
  minPassRate: number;
  recentWindow: number;
  minRecentPassRate: number;
}

export type AttemptOutcome = 'pass' | 'fail' | 'unknown';
export type VersionStatus = 'draft' | 'active' | 'superseded' | 'broken' | 'retired';

export interface ActionAttempt {
  outcome: AttemptOutcome;
  at?: string;
  repair?: boolean;
  regression?: boolean;
}

export interface ActionStats {
  uses: number;
  pass: number;
  fail: number;
  unknown: number;
  recent: AttemptOutcome[];
  repairs: number;
  regressions: number;
  lastUsedAt: string | null;
}

export interface ActionDefinitionInput {
  name: string;
  description?: string;
  params?: Record<string, ParamSchema>;
  preconditions?: FlowProgram['preconditions'];
  postconditions?: FlowProgram['postconditions'];
  steps: Stmt[];
  budget?: FlowBudget;
}

export interface ActionVersion {
  version: number;
  status: VersionStatus;
  program: FlowProgram;
  stats: ActionStats;
}

export interface ActionHistoryEntry {
  at: string;
  action: 'define' | 'activate' | 'rollback' | 'retire' | 'test';
  version: number;
  reason?: string;
}

export interface ActionRecord {
  name: string;
  description: string;
  activeVersion: number | null;
  versions: ActionVersion[];
  history: ActionHistoryEntry[];
  rollbackRequired?: { version: number; reason: string; at: string };
}

export interface ActionSummary {
  name: string;
  description: string;
  activeVersion: number | null;
  status: VersionStatus;
  versions: number;
  uses: number;
  passRate: number;
  recentPassRate: number;
  rollbackRequired: boolean;
  params: string[];
}

export interface ActivationDecision {
  activate: boolean;
  version: number;
  reason: string;
  stats: ActionStats;
}

export interface ActionLibraryJSON {
  thresholds: ActivationThresholds;
  actions: ActionRecord[];
}

export const DEFAULT_THRESHOLDS: ActivationThresholds = {
  minUses: 3,
  minPassRate: 0.6,
  recentWindow: 5,
  minRecentPassRate: 0.6,
};

const RECENT_CAP = 50;
const now = (): string => new Date().toISOString();

const emptyStats = (): ActionStats => ({
  uses: 0,
  pass: 0,
  fail: 0,
  unknown: 0,
  recent: [],
  repairs: 0,
  regressions: 0,
  lastUsedAt: null,
});

function recentPassRate(recent: AttemptOutcome[], window: number): number {
  const w = recent.slice(-window);
  if (w.length === 0) return 1;
  return w.filter((o) => o === 'pass').length / w.length;
}

export class ActionLibrary {
  private readonly actions = new Map<string, ActionRecord>();
  private readonly thresholds: ActivationThresholds;
  private readonly path?: string;

  constructor(opts: { thresholds?: Partial<ActivationThresholds>; actions?: ActionRecord[]; path?: string } = {}) {
    this.thresholds = { ...DEFAULT_THRESHOLDS, ...(opts.thresholds ?? {}) };
    for (const rec of opts.actions ?? []) this.actions.set(rec.name, rec);
    this.path = opts.path;
  }

  define(input: ActionDefinitionInput): ActionVersion {
    const existing = this.actions.get(input.name);
    const version = existing ? Math.max(...existing.versions.map((v) => v.version)) + 1 : 1;
    const program: FlowProgram = {
      name: input.name,
      description: input.description,
      params: input.params ?? {},
      preconditions: input.preconditions ?? [],
      postconditions: input.postconditions ?? [],
      steps: input.steps,
      budget: input.budget,
    };
    const rec: ActionRecord = existing ?? {
      name: input.name,
      description: input.description ?? '',
      activeVersion: null,
      versions: [],
      history: [],
    };
    if (input.description) rec.description = input.description;
    rec.versions.push({ version, status: 'draft', program, stats: emptyStats() });
    rec.history.push({ at: now(), action: 'define', version });
    this.actions.set(input.name, rec);
    this.persist();
    return rec.versions[rec.versions.length - 1]!;
  }

  /** Built-in stdlib flows are active from process start and do not write user evidence. */
  installBuiltin(program: FlowProgram): ActionVersion {
    const name = program.name ?? 'lib.std.unnamed';
    const existing = this.actions.get(name);
    if (existing?.activeVersion !== null && existing?.activeVersion !== undefined) {
      return existing.versions.find((v) => v.version === existing.activeVersion)!;
    }
    const rec: ActionRecord = existing ?? {
      name,
      description: program.description ?? '',
      activeVersion: null,
      versions: [],
      history: [],
    };
    const version = rec.versions.length === 0 ? 1 : Math.max(...rec.versions.map((v) => v.version)) + 1;
    rec.versions.push({ version, status: 'active', program, stats: emptyStats() });
    rec.activeVersion = version;
    rec.history.push({ at: now(), action: 'activate', version, reason: 'built-in stdlib' });
    this.actions.set(name, rec);
    return rec.versions[rec.versions.length - 1]!;
  }

  get(name: string): ActionRecord | undefined {
    return this.actions.get(name);
  }

  list(): ActionRecord[] {
    return [...this.actions.values()];
  }

  version(name: string, version?: number): ActionVersion | undefined {
    const rec = this.actions.get(name);
    if (!rec) return undefined;
    if (version !== undefined) return rec.versions.find((v) => v.version === version);
    return rec.versions[rec.versions.length - 1];
  }

  active(name: string): ActionVersion | undefined {
    const rec = this.actions.get(name);
    if (!rec || rec.activeVersion === null) return undefined;
    return rec.versions.find((v) => v.version === rec.activeVersion);
  }

  activePrograms(): ActionVersion[] {
    return this.list()
      .filter((r) => r.activeVersion !== null)
      .map((r) => r.versions.find((v) => v.version === r.activeVersion)!)
      .filter(Boolean);
  }

  summary(): ActionSummary[] {
    return this.list().map((rec) => {
      const active = rec.activeVersion !== null ? rec.versions.find((v) => v.version === rec.activeVersion) : undefined;
      const s = active?.stats;
      return {
        name: rec.name,
        description: rec.description,
        activeVersion: rec.activeVersion,
        status: active?.status ?? 'draft',
        versions: rec.versions.length,
        uses: s?.uses ?? 0,
        passRate: s && s.uses > 0 ? s.pass / s.uses : 0,
        recentPassRate: recentPassRate(s?.recent ?? [], this.thresholds.recentWindow),
        rollbackRequired: !!rec.rollbackRequired,
        params: Object.keys(active?.program.params ?? {}),
      };
    });
  }

  record(name: string, version: number, attempt: ActionAttempt): void {
    const v = this.version(name, version);
    if (!v) return;
    const s = v.stats;
    s.uses += 1;
    if (attempt.outcome === 'pass') s.pass += 1;
    else if (attempt.outcome === 'fail') s.fail += 1;
    else s.unknown += 1;
    s.recent.push(attempt.outcome);
    if (s.recent.length > RECENT_CAP) s.recent = s.recent.slice(-RECENT_CAP);
    if (attempt.repair) s.repairs += 1;
    if (attempt.regression) s.regressions += 1;
    s.lastUsedAt = attempt.at ?? now();

    const rec = this.actions.get(name)!;
    rec.history.push({ at: s.lastUsedAt, action: 'test', version, reason: attempt.outcome });
    if (rec.activeVersion === version) {
      const last2 = s.recent.slice(-2);
      if (attempt.regression || (last2.length === 2 && last2.every((o) => o === 'fail'))) {
        rec.rollbackRequired = {
          version,
          reason: attempt.regression ? 'regression observed' : 'consecutive failures',
          at: s.lastUsedAt,
        };
      }
    }
    this.persist();
  }

  evaluate(name: string, version?: number): ActivationDecision {
    const v = this.version(name, version);
    const stats = v?.stats ?? emptyStats();
    const versionNumber = v?.version ?? version ?? 0;
    if (!v) return { activate: false, version: versionNumber, reason: 'unknown version', stats };

    const reasons: string[] = [];
    const rate = stats.uses > 0 ? stats.pass / stats.uses : 0;
    const recent = recentPassRate(stats.recent, this.thresholds.recentWindow);
    if (stats.uses < this.thresholds.minUses) reasons.push(`uses ${stats.uses} < ${this.thresholds.minUses}`);
    else if (rate < this.thresholds.minPassRate) reasons.push(`pass rate ${rate.toFixed(2)} < ${this.thresholds.minPassRate}`);
    if (stats.recent.length > 0 && recent < this.thresholds.minRecentPassRate) reasons.push(`recent pass rate ${recent.toFixed(2)} < ${this.thresholds.minRecentPassRate}`);
    if (stats.regressions > stats.repairs) reasons.push(`net regressions (${stats.regressions} > ${stats.repairs})`);

    return {
      activate: reasons.length === 0,
      version: versionNumber,
      reason: reasons.length === 0 ? `activated: uses ${stats.uses}, pass ${stats.pass}/${stats.uses}, recent ${(recent * 100).toFixed(0)}%` : reasons.join('; '),
      stats,
    };
  }

  activate(name: string, version?: number): ActivationDecision {
    const v = this.version(name, version);
    if (!v) return this.evaluate(name, version);
    const decision = this.evaluate(name, v.version);
    if (!decision.activate) return decision;
    const rec = this.actions.get(name)!;
    if (rec.activeVersion !== null && rec.activeVersion !== v.version) {
      const prev = rec.versions.find((x) => x.version === rec.activeVersion);
      if (prev) prev.status = 'superseded';
    }
    v.status = 'active';
    rec.activeVersion = v.version;
    delete rec.rollbackRequired;
    rec.history.push({ at: now(), action: 'activate', version: v.version, reason: decision.reason });
    this.persist();
    return decision;
  }

  /** The version rollback would restore, using the same rule as rollback itself. */
  rollbackTarget(name: string): ActionVersion | undefined {
    const rec = this.actions.get(name);
    if (!rec) return undefined;
    const current = rec.activeVersion;
    return [...rec.versions]
      .filter((v) => v.status === 'superseded' && (current === null || v.version < current))
      .sort((a, b) => b.version - a.version)[0];
  }

  rollback(name: string, reason: string): boolean {
    const rec = this.actions.get(name);
    if (!rec) return false;
    const current = rec.activeVersion;
    const prev = this.rollbackTarget(name);
    if (current !== null) {
      const cv = rec.versions.find((v) => v.version === current);
      if (cv) cv.status = 'broken';
    }
    rec.activeVersion = prev ? prev.version : null;
    if (prev) prev.status = 'active';
    delete rec.rollbackRequired;
    rec.history.push({ at: now(), action: 'rollback', version: current ?? 0, reason });
    this.persist();
    return true;
  }

  retire(name: string, reason: string): boolean {
    const rec = this.actions.get(name);
    if (!rec) return false;
    const version = rec.activeVersion ?? 0;
    if (rec.activeVersion !== null) {
      const v = rec.versions.find((x) => x.version === rec.activeVersion);
      if (v) v.status = 'retired';
    }
    rec.activeVersion = null;
    delete rec.rollbackRequired;
    rec.history.push({ at: now(), action: 'retire', version, reason });
    this.persist();
    return true;
  }

  history(name: string): ActionHistoryEntry[] {
    return this.actions.get(name)?.history ?? [];
  }

  toJSON(): ActionLibraryJSON {
    return { thresholds: this.thresholds, actions: this.list() };
  }

  static fromJSON(data: ActionLibraryJSON): ActionLibrary {
    return new ActionLibrary({ thresholds: data.thresholds, actions: data.actions });
  }

  static load(path: string): ActionLibrary {
    try {
      const data = JSON.parse(readFileSync(path, 'utf8')) as ActionLibraryJSON;
      return new ActionLibrary({ thresholds: data.thresholds, actions: data.actions, path });
    } catch {
      return new ActionLibrary({ path });
    }
  }

  save(path: string): void {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify(this.toJSON(), null, 2));
  }

  private persist(): void {
    if (this.path) this.save(this.path);
  }
}
