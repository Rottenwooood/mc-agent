// L4 procedural flow & guard library: zero version management, just define and remove.
// Two user scopes:
//   - 'session': temporary in-memory only (never written to disk, cleared on session reset / restart)
//   - 'global':  persisted across worlds in <dataDir>/global/flows.json
// Built-in stdlib flows/guards ('std') are read-only and always available.

import { readFileSync } from 'node:fs';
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
import { atomicWrite } from './fsUtil.js';

export type FlowScope = 'session' | 'global';
export type ResolvedFlowScope = FlowScope | 'std';

export interface FlowDefinitionInput {
  name: string;
  description?: string;
  params?: Record<string, ParamSchema>;
  preconditions?: FlowProgram['preconditions'];
  postconditions?: FlowProgram['postconditions'];
  steps: Stmt[];
  budget?: FlowBudget;
}

export interface StoredFlow {
  name: string;
  scope: ResolvedFlowScope;
  description: string;
  program: FlowProgram;
  updatedAt: string;
}

export interface StoredGuard {
  name: string;
  scope: ResolvedFlowScope;
  description: string;
  template: GuardTemplate;
  updatedAt: string;
}

export interface FlowSummary {
  name: string;
  scope: ResolvedFlowScope;
  description: string;
  params: string[];
}

export interface GuardSummary {
  name: string;
  scope: ResolvedFlowScope;
  description: string;
  mode: 'trip' | 'halt';
  params: string[];
}

export interface FlowLibraryJSON {
  flows: Array<{ program: FlowProgram; updatedAt?: string }>;
  guards?: Array<{ template: GuardTemplate; updatedAt?: string }>;
}

const now = (): string => new Date().toISOString();

function lookupParamPath(root: Record<string, unknown>, path: string): unknown {
  const parts = path.split('.');
  let cur: unknown = root;
  for (const part of parts) {
    if (cur === null || cur === undefined || typeof cur !== 'object') return undefined;
    cur = (cur as Record<string, unknown>)[part];
  }
  return cur;
}

export class FlowLibrary {
  private readonly builtins = new Map<string, StoredFlow>();
  private readonly globalFlows = new Map<string, StoredFlow>();
  private readonly sessionFlows = new Map<string, StoredFlow>();

  private readonly builtinGuards = new Map<string, StoredGuard>();
  private readonly globalGuards = new Map<string, StoredGuard>();
  private readonly sessionGuards = new Map<string, StoredGuard>();

  private readonly globalPath?: string;

  constructor(opts: {
    globalPath?: string;
    flows?: Array<{ program: FlowProgram; updatedAt?: string }>;
    guards?: Array<{ template: GuardTemplate; updatedAt?: string }>;
  } = {}) {
    this.globalPath = opts.globalPath;
    for (const item of opts.flows ?? []) {
      const name = item?.program?.name;
      if (!name || !name.startsWith('lib.agent.')) continue;
      this.globalFlows.set(name, {
        name,
        scope: 'global',
        description: item.program.description ?? '',
        program: item.program,
        updatedAt: item.updatedAt ?? now(),
      });
    }
    for (const item of opts.guards ?? []) {
      const name = item?.template?.name;
      if (!name || !name.startsWith('lib.guard.')) continue;
      const normalized = normalizeGuardTemplate(item.template);
      this.globalGuards.set(name, {
        name,
        scope: 'global',
        description: normalized.description ?? '',
        template: normalized,
        updatedAt: item.updatedAt ?? now(),
      });
    }
  }

  static load(globalPath: string): FlowLibrary {
    try {
      const raw = JSON.parse(readFileSync(globalPath, 'utf8')) as Partial<FlowLibraryJSON>;
      if (Array.isArray(raw.flows) || Array.isArray(raw.guards)) {
        return new FlowLibrary({
          globalPath,
          flows: Array.isArray(raw.flows) ? raw.flows : [],
          guards: Array.isArray(raw.guards) ? raw.guards : [],
        });
      }
      return new FlowLibrary({ globalPath });
    } catch {
      return new FlowLibrary({ globalPath });
    }
  }

  installBuiltin(program: FlowProgram): StoredFlow {
    const name = program.name ?? 'lib.std.unnamed';
    const stored: StoredFlow = {
      name,
      scope: 'std',
      description: program.description ?? '',
      program,
      updatedAt: '2026-01-01T00:00:00.000Z',
    };
    this.builtins.set(name, stored);
    return stored;
  }

  installBuiltinGuard(template: GuardTemplate): StoredGuard {
    const normalized = normalizeGuardTemplate(template);
    const stored: StoredGuard = {
      name: normalized.name,
      scope: 'std',
      description: normalized.description ?? '',
      template: normalized,
      updatedAt: '2026-01-01T00:00:00.000Z',
    };
    this.builtinGuards.set(normalized.name, stored);
    return stored;
  }

  isBuiltin(name: string): boolean {
    return this.builtins.has(name);
  }

  isBuiltinGuard(name: string): boolean {
    return this.builtinGuards.has(name);
  }

  define(input: FlowDefinitionInput, scope: FlowScope = 'session'): StoredFlow {
    if (this.builtins.has(input.name)) {
      throw new Error(`cannot overwrite built-in flow ${input.name}`);
    }
    const program: FlowProgram = {
      name: input.name,
      description: input.description,
      params: input.params ?? {},
      preconditions: input.preconditions ?? [],
      postconditions: input.postconditions ?? [],
      steps: input.steps,
      budget: input.budget,
    };
    const stored: StoredFlow = {
      name: input.name,
      scope,
      description: input.description ?? '',
      program,
      updatedAt: now(),
    };
    if (scope === 'session') {
      this.sessionFlows.set(input.name, stored);
    } else {
      this.globalFlows.set(input.name, stored);
      this.persist();
    }
    return stored;
  }

  remove(name: string, scope?: FlowScope): { removed: boolean; scope?: FlowScope } {
    if (this.builtins.has(name)) return { removed: false };
    if (scope === 'session') {
      return this.sessionFlows.delete(name) ? { removed: true, scope: 'session' } : { removed: false };
    }
    if (scope === 'global') {
      const ok = this.globalFlows.delete(name);
      if (ok) this.persist();
      return ok ? { removed: true, scope: 'global' } : { removed: false };
    }
    // Unspecified scope: remove session override first; otherwise global.
    if (this.sessionFlows.delete(name)) return { removed: true, scope: 'session' };
    if (this.globalFlows.delete(name)) {
      this.persist();
      return { removed: true, scope: 'global' };
    }
    return { removed: false };
  }

  get(name: string, scope?: ResolvedFlowScope): StoredFlow | undefined {
    if (scope === 'session') return this.sessionFlows.get(name);
    if (scope === 'global') return this.globalFlows.get(name);
    if (scope === 'std') return this.builtins.get(name);
    return this.sessionFlows.get(name) ?? this.globalFlows.get(name) ?? this.builtins.get(name);
  }

  /** Effective active programs with precedence: session > global > std. */
  activePrograms(): StoredFlow[] {
    const merged = new Map<string, StoredFlow>();
    for (const [k, v] of this.builtins) merged.set(k, v);
    for (const [k, v] of this.globalFlows) merged.set(k, v);
    for (const [k, v] of this.sessionFlows) merged.set(k, v);
    return [...merged.values()];
  }

  summary(scopeFilter?: ResolvedFlowScope): FlowSummary[] {
    const entries = scopeFilter
      ? (scopeFilter === 'session'
        ? [...this.sessionFlows.values()]
        : scopeFilter === 'global'
          ? [...this.globalFlows.values()]
          : [...this.builtins.values()])
      : this.activePrograms();
    return entries
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((entry) => ({
        name: entry.name,
        scope: entry.scope,
        description: entry.description,
        params: Object.keys(entry.program.params ?? {}),
      }));
  }

  // ---- Guard templates (session / global / std) ----

  defineGuard(template: GuardTemplate, scope: FlowScope = 'session'): StoredGuard {
    const normalized = normalizeGuardTemplate(template);
    if (this.builtinGuards.has(normalized.name)) {
      throw new Error(`cannot overwrite built-in guard ${normalized.name}`);
    }
    const stored: StoredGuard = {
      name: normalized.name,
      scope,
      description: normalized.description ?? '',
      template: normalized,
      updatedAt: now(),
    };
    if (scope === 'session') {
      this.sessionGuards.set(normalized.name, stored);
    } else {
      this.globalGuards.set(normalized.name, stored);
      this.persist();
    }
    return stored;
  }

  removeGuard(name: string, scope?: FlowScope): { removed: boolean; scope?: FlowScope } {
    if (this.builtinGuards.has(name)) return { removed: false };
    if (scope === 'session') {
      return this.sessionGuards.delete(name) ? { removed: true, scope: 'session' } : { removed: false };
    }
    if (scope === 'global') {
      const ok = this.globalGuards.delete(name);
      if (ok) this.persist();
      return ok ? { removed: true, scope: 'global' } : { removed: false };
    }
    if (this.sessionGuards.delete(name)) return { removed: true, scope: 'session' };
    if (this.globalGuards.delete(name)) {
      this.persist();
      return { removed: true, scope: 'global' };
    }
    return { removed: false };
  }

  getGuard(name: string, scope?: ResolvedFlowScope): StoredGuard | undefined {
    if (scope === 'session') return this.sessionGuards.get(name);
    if (scope === 'global') return this.globalGuards.get(name);
    if (scope === 'std') return this.builtinGuards.get(name);
    return this.sessionGuards.get(name) ?? this.globalGuards.get(name) ?? this.builtinGuards.get(name);
  }

  activeGuards(): StoredGuard[] {
    const merged = new Map<string, StoredGuard>();
    for (const [k, v] of this.builtinGuards) merged.set(k, v);
    for (const [k, v] of this.globalGuards) merged.set(k, v);
    for (const [k, v] of this.sessionGuards) merged.set(k, v);
    return [...merged.values()];
  }

  guardSummary(scopeFilter?: ResolvedFlowScope): GuardSummary[] {
    const entries = scopeFilter
      ? (scopeFilter === 'session'
        ? [...this.sessionGuards.values()]
        : scopeFilter === 'global'
          ? [...this.globalGuards.values()]
          : [...this.builtinGuards.values()])
      : this.activeGuards();
    return entries
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((entry) => ({
        name: entry.name,
        scope: entry.scope,
        description: entry.description,
        mode: entry.template.guard.mode ?? 'trip',
        params: Object.keys(entry.template.params ?? {}),
      }));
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
      const stored = this.getGuard(ref.ref);
      if (!stored) throw new Error(`unknown guard ${ref.ref}`);
      const tpl = stored.template;
      const merged: Record<string, unknown> = { ...(ref.params ?? {}) };
      for (const [key, schema] of Object.entries(tpl.params ?? {})) {
        if (merged[key] === undefined && schema.default !== undefined) merged[key] = schema.default;
        else if (merged[key] === undefined && schema.nullable) merged[key] = null;
      }
      const err = validateFlowParams(tpl.params, merged);
      if (err) throw new Error(`invalid params for guard ${ref.ref}: ${err}`);
      const boundWhen = bindExprVars(tpl.guard.when, (path) => lookupParamPath(merged, path));
      return normalizeGuardSpec({
        id: ref.id ?? tpl.guard.id ?? tpl.name,
        when: boundWhen,
        mode: ref.mode ?? tpl.guard.mode,
        onUnknown: ref.onUnknown ?? tpl.guard.onUnknown,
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

  /** Clear all temporary session-scoped flows and guards (never touches global or std). */
  clearSession(): { flowsCleared: number; guardsCleared: number } {
    const flowsCleared = this.sessionFlows.size;
    const guardsCleared = this.sessionGuards.size;
    this.sessionFlows.clear();
    this.sessionGuards.clear();
    return { flowsCleared, guardsCleared };
  }

  /** Compact index lines of non-std user flows for L4 brief injection. */
  brief(maxItems = 12, includeSession = false): string[] {
    const custom = includeSession
      ? [...this.sessionFlows.values(), ...this.globalFlows.values()]
      : [...this.globalFlows.values()];
    const seen = new Set<string>();
    const out: string[] = [];
    for (const item of custom) {
      if (seen.has(item.name)) continue;
      seen.add(item.name);
      const desc = item.description ? ` - ${item.description.slice(0, 60)}` : '';
      out.push(`${item.name} [${item.scope}]${desc}`);
      if (out.length >= maxItems) break;
    }
    return out;
  }

  toJSON(): FlowLibraryJSON {
    return {
      flows: [...this.globalFlows.values()].map((f) => ({ program: f.program, updatedAt: f.updatedAt })),
      guards: [...this.globalGuards.values()].map((g) => ({ template: g.template, updatedAt: g.updatedAt })),
    };
  }

  save(path: string): void {
    atomicWrite(path, JSON.stringify(this.toJSON(), null, 2));
  }

  private persist(): void {
    if (this.globalPath) this.save(this.globalPath);
  }
}
