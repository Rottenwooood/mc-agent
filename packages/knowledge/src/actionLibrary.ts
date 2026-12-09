// Versioned L3 action library. It owns the online evidence gate and persistence for
// FlowPrograms; the resident only assembles and publishes the active versions.
//
// Design: online only. A draft is not callable; `flow.test` records real evidence, and
// `flow.promote` can activate it only after the configured gate. Rollback restores the
// previous superseded version; retirement removes the active surface without deleting history.

import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type {
  FlowBudget,
  FlowProgram,
  GuardInput,
  GuardRef,
  GuardSpec,
  GuardTemplate,
  ParamSchema,
  Stmt,
} from '@mc-agent/schema';
import {
  bindExprVars,
  normalizeGuardSpec,
  normalizeGuardTemplate,
  validateFlowParams,
} from '@mc-agent/schema';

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
  action: 'define' | 'activate' | 'rollback' | 'retire';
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

export interface GuardVersion {
  version: number;
  status: VersionStatus;
  template: GuardTemplate;
}

export interface GuardRecord {
  name: string;
  description: string;
  activeVersion: number | null;
  versions: GuardVersion[];
  history: ActionHistoryEntry[];
}

export interface GuardSummary {
  name: string;
  description: string;
  activeVersion: number | null;
  status: VersionStatus;
  versions: number;
  mode: 'trip' | 'halt';
  params: string[];
}

export interface ActionLibraryJSON {
  thresholds: ActivationThresholds;
  actions: ActionRecord[];
  guards?: GuardRecord[];
}

export const DEFAULT_THRESHOLDS: ActivationThresholds = {
  minUses: 0,
  minPassRate: 0,
  recentWindow: 5,
  minRecentPassRate: 0,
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
  private readonly builtins = new Set<string>();
  private readonly guards = new Map<string, GuardRecord>();
  private readonly builtinGuards = new Set<string>();
  private readonly thresholds: ActivationThresholds;
  private readonly path?: string;

  constructor(opts: { thresholds?: Partial<ActivationThresholds>; actions?: ActionRecord[]; guards?: GuardRecord[]; path?: string } = {}) {
    this.thresholds = { ...DEFAULT_THRESHOLDS, ...(opts.thresholds ?? {}) };
    for (const rec of opts.actions ?? []) this.actions.set(rec.name, rec);
    for (const rec of opts.guards ?? []) this.guards.set(rec.name, rec);
    this.path = opts.path;
  }

  define(input: ActionDefinitionInput, opts?: { draft?: boolean }): ActionVersion {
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
    const draftVer: ActionVersion = { version, status: 'draft', program, stats: emptyStats() };
    rec.versions.push(draftVer);
    rec.history.push({ at: now(), action: 'define', version });
    this.actions.set(input.name, rec);
    if (opts?.draft !== true) {
      this.activate(input.name, version);
      return draftVer;
    }
    this.persist();
    return draftVer;
  }

  /** Built-in stdlib flows are active from process start and do not write user evidence. */
  installBuiltin(program: FlowProgram): ActionVersion {
    const name = program.name ?? 'lib.std.unnamed';
    const wasBuiltin = this.builtins.has(name);
    this.builtins.add(name);
    const prev = wasBuiltin ? this.active(name) : undefined;
    const version: ActionVersion = {
      version: 1,
      status: 'active',
      program,
      stats: prev?.stats ?? emptyStats(),
    };
    const rec: ActionRecord = {
      name,
      description: program.description ?? '',
      activeVersion: 1,
      versions: [version],
      history: [{ at: now(), action: 'activate', version: 1, reason: 'built-in stdlib' }],
    };
    this.actions.set(name, rec);
    return version;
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

    if (this.builtins.has(name)) return;
    const rec = this.actions.get(name)!;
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
    if (this.builtins.has(name)) return false;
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
    if (this.builtins.has(name)) return false;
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

  // ---- standalone GuardTemplate lifecycle (lib.guard.* & lib.std.*) ----

  installBuiltinGuard(template: GuardTemplate): GuardVersion {
    const normalized = normalizeGuardTemplate(template);
    const name = normalized.name;
    this.builtinGuards.add(name);
    const ver: GuardVersion = { version: 1, status: 'active', template: normalized };
    this.guards.set(name, {
      name,
      description: normalized.description ?? '',
      activeVersion: 1,
      versions: [ver],
      history: [{ at: now(), action: 'activate', version: 1, reason: 'built-in stdlib guard' }],
    });
    return ver;
  }

  defineGuard(template: GuardTemplate, opts?: { draft?: boolean }): GuardVersion {
    const normalized = normalizeGuardTemplate(template);
    const existing = this.guards.get(normalized.name);
    const version = existing ? Math.max(...existing.versions.map((v) => v.version)) + 1 : 1;
    const rec: GuardRecord = existing ?? {
      name: normalized.name,
      description: normalized.description ?? '',
      activeVersion: null,
      versions: [],
      history: [],
    };
    if (normalized.description) rec.description = normalized.description;
    const ver: GuardVersion = { version, status: 'draft', template: normalized };
    rec.versions.push(ver);
    rec.history.push({ at: now(), action: 'define', version });
    this.guards.set(normalized.name, rec);
    if (opts?.draft !== true) {
      this.activateGuard(normalized.name, version);
      return ver;
    }
    this.persist();
    return ver;
  }

  activateGuard(name: string, version?: number): GuardVersion | undefined {
    const rec = this.guards.get(name);
    if (!rec) return undefined;
    const v = version !== undefined
      ? rec.versions.find((x) => x.version === version)
      : rec.versions[rec.versions.length - 1];
    if (!v) return undefined;
    if (rec.activeVersion !== null && rec.activeVersion !== v.version) {
      const prev = rec.versions.find((x) => x.version === rec.activeVersion);
      if (prev) prev.status = 'superseded';
    }
    v.status = 'active';
    rec.activeVersion = v.version;
    rec.history.push({ at: now(), action: 'activate', version: v.version, reason: 'activated guard' });
    this.persist();
    return v;
  }

  getGuard(name: string): GuardRecord | undefined {
    return this.guards.get(name);
  }

  guardVersion(name: string, version?: number): GuardVersion | undefined {
    const rec = this.guards.get(name);
    if (!rec) return undefined;
    if (version !== undefined) return rec.versions.find((v) => v.version === version);
    return rec.versions[rec.versions.length - 1];
  }

  activeGuard(name: string): GuardVersion | undefined {
    const rec = this.guards.get(name);
    if (!rec || rec.activeVersion === null) return undefined;
    return rec.versions.find((v) => v.version === rec.activeVersion);
  }

  listGuards(): GuardRecord[] {
    return [...this.guards.values()];
  }

  guardSummary(): GuardSummary[] {
    return this.listGuards().map((rec) => {
      const active = rec.activeVersion !== null ? rec.versions.find((v) => v.version === rec.activeVersion) : undefined;
      return {
        name: rec.name,
        description: rec.description,
        activeVersion: rec.activeVersion,
        status: active?.status ?? 'draft',
        versions: rec.versions.length,
        mode: active?.template.guard.mode ?? 'trip',
        params: Object.keys(active?.template.params ?? {}),
      };
    });
  }

  rollbackGuard(name: string, reason: string): boolean {
    if (this.builtinGuards.has(name)) return false;
    const rec = this.guards.get(name);
    if (!rec) return false;
    const current = rec.activeVersion;
    const prev = [...rec.versions]
      .filter((v) => v.status === 'superseded' && (current === null || v.version < current))
      .sort((a, b) => b.version - a.version)[0];
    if (current !== null) {
      const cv = rec.versions.find((v) => v.version === current);
      if (cv) cv.status = 'broken';
    }
    rec.activeVersion = prev ? prev.version : null;
    if (prev) prev.status = 'active';
    rec.history.push({ at: now(), action: 'rollback', version: current ?? 0, reason });
    this.persist();
    return true;
  }

  retireGuard(name: string, reason: string): boolean {
    if (this.builtinGuards.has(name)) return false;
    const rec = this.guards.get(name);
    if (!rec) return false;
    const version = rec.activeVersion ?? 0;
    if (rec.activeVersion !== null) {
      const v = rec.versions.find((x) => x.version === rec.activeVersion);
      if (v) v.status = 'retired';
    }
    rec.activeVersion = null;
    rec.history.push({ at: now(), action: 'retire', version, reason });
    this.persist();
    return true;
  }

  /** Resolve one inline GuardSpec or named `{ ref, params }` GuardRef into a normalized GuardSpec. */
  resolveGuard(input: GuardInput): GuardSpec {
    if (!input || typeof input !== 'object') {
      throw new Error('guard input must be an object');
    }
    if ('ref' in input) {
      const ref = input as GuardRef;
      if (typeof ref.ref !== 'string' || ref.ref.length === 0) {
        throw new Error('guard ref must be a non-empty string');
      }
      const active = this.activeGuard(ref.ref);
      if (!active) throw new Error(`unknown or inactive guard ${ref.ref}`);
      const merged: Record<string, unknown> = { ...(ref.params ?? {}) };
      for (const [key, schema] of Object.entries(active.template.params ?? {})) {
        if (merged[key] === undefined && schema.default !== undefined) merged[key] = schema.default;
        else if (merged[key] === undefined && schema.nullable) merged[key] = null;
      }
      const err = validateFlowParams(active.template.params, merged);
      if (err) throw new Error(`invalid params for guard ${ref.ref}: ${err}`);
      const boundWhen = bindExprVars(active.template.guard.when, (path) => lookupParamPath(merged, path));
      return normalizeGuardSpec({
        id: ref.id ?? active.template.guard.id ?? active.template.name,
        when: boundWhen,
        mode: ref.mode ?? active.template.guard.mode,
        onUnknown: ref.onUnknown ?? active.template.guard.onUnknown,
      });
    }
    return normalizeGuardSpec(input);
  }

  resolveGuards(inputs: readonly GuardInput[]): GuardSpec[] {
    const seen = new Map<string, number>();
    return inputs.map((input) => {
      const spec = this.resolveGuard(input);
      const count = seen.get(spec.id) ?? 0;
      seen.set(spec.id, count + 1);
      return count === 0 ? spec : { ...spec, id: `${spec.id}#${count}` };
    });
  }

  history(name: string): ActionHistoryEntry[] {
    return this.actions.get(name)?.history ?? this.guards.get(name)?.history ?? [];
  }

  toJSON(): ActionLibraryJSON {
    return {
      thresholds: this.thresholds,
      actions: this.list().filter((r) => !this.builtins.has(r.name)),
      guards: this.listGuards().filter((r) => !this.builtinGuards.has(r.name)),
    };
  }

  static fromJSON(data: ActionLibraryJSON): ActionLibrary {
    return new ActionLibrary({ thresholds: data.thresholds, actions: data.actions, guards: data.guards });
  }

  static load(path: string): ActionLibrary {
    try {
      const data = JSON.parse(readFileSync(path, 'utf8')) as ActionLibraryJSON;
      return new ActionLibrary({ thresholds: data.thresholds, actions: data.actions, guards: data.guards, path });
    } catch {
      return new ActionLibrary({ path });
    }
  }

  save(path: string): void {
    mkdirSync(dirname(path), { recursive: true });
    const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.toJSON(), null, 2));
    renameSync(tmp, path);
  }

  private persist(): void {
    if (this.path) this.save(this.path);
  }
}

function lookupParamPath(params: Readonly<Record<string, unknown>>, path: string): unknown {
  const parts = path.split('.');
  let cur: unknown = params[parts[0]!];
  for (const part of parts.slice(1)) {
    if (cur === null || cur === undefined) return undefined;
    if (Array.isArray(cur)) cur = cur[Number(part)];
    else if (typeof cur === 'object') cur = (cur as Record<string, unknown>)[part];
    else return undefined;
  }
  return cur;
}
