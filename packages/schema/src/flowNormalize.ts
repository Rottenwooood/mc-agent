// The one Expr normalizer (spec §3.5). It only runs at Expr positions and rewrites
// bare JSON/YAML objects to the explicit { object } form. Reserved-key mixing is rejected.

import { DELAYED_ACTION_ARGS, type Expr, type FlowBudget, type FlowProgram, type GuardInput, type GuardSpec, type GuardTemplate, type QuerySpec, type SessionBusyMode, type SessionRepeatMode, type SessionTriggerAction, type SessionWatchSpec, type Stmt, type WatchSpec } from './flow.js';

const RESERVED = new Set(['var', 'op', 'query', 'array', 'object']);

export class ExprNormalizationError extends Error {
  constructor(readonly path: string, message: string) {
    super(`${path}: ${message}`);
    this.name = 'ExprNormalizationError';
  }
}

export function normalizeExpr(value: unknown, path = 'expr'): Expr {
  if (value === null || typeof value === 'boolean' || typeof value === 'number' || typeof value === 'string') {
    return value;
  }
  if (Array.isArray(value)) {
    return { array: value.map((item, i) => normalizeExpr(item, `${path}[${i}]`)) };
  }
  if (!isRecord(value)) throw new ExprNormalizationError(path, 'expression must be a JSON value');

  const keys = Object.keys(value);
  const reserved = keys.filter((key) => RESERVED.has(key));
  if (reserved.length === 0) {
    const object: Record<string, Expr> = {};
    for (const key of keys) object[key] = normalizeExpr(value[key], `${path}.${key}`);
    return { object };
  }
  if (reserved.length > 1) {
    throw new ExprNormalizationError(path, `reserved keys mixed: ${reserved.join(', ')}`);
  }

  const kind = reserved[0]!;
  if (kind === 'var') {
    onlyKeys(value, keys, ['var'], path);
    if (typeof value.var !== 'string' || value.var.length === 0) throw new ExprNormalizationError(path, 'var must be a non-empty string');
    return { var: value.var };
  }
  if (kind === 'array') {
    onlyKeys(value, keys, ['array'], path);
    if (!Array.isArray(value.array)) throw new ExprNormalizationError(path, 'array must be an array');
    return { array: value.array.map((item, i) => normalizeExpr(item, `${path}.array[${i}]`)) };
  }
  if (kind === 'object') {
    onlyKeys(value, keys, ['object'], path);
    if (!isRecord(value.object)) throw new ExprNormalizationError(path, 'object must be an object');
    const object: Record<string, Expr> = {};
    for (const key of Object.keys(value.object)) object[key] = normalizeExpr(value.object[key], `${path}.object.${key}`);
    return { object };
  }
  if (kind === 'query') {
    onlyKeys(value, keys, ['query'], path);
    return { query: normalizeQuery(value.query, `${path}.query`) };
  }
  return normalizeOp(value, keys, path);
}

export function literalExpr(value: unknown): Expr {
  if (Array.isArray(value)) return { array: value.map((item) => literalExpr(item)) };
  if (value && typeof value === 'object') {
    const object: Record<string, Expr> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) object[key] = literalExpr(item);
    return { object };
  }
  return value as Expr;
}

/** Substitute unbound var references in an Expr/WatchSpec while preserving local binder scopes. */
export function bindExprVars(
  value: unknown,
  resolveVar: (name: string) => unknown,
  bound = new Set<string>(),
): unknown {
  if (Array.isArray(value)) return value.map((item) => bindExprVars(item, resolveVar, bound));
  if (!value || typeof value !== 'object') return value;
  const record = value as Record<string, unknown>;
  if (Object.keys(record).length === 1 && typeof record.var === 'string') {
    const root = record.var.split('.')[0]!;
    return bound.has(root) ? value : literalExpr(resolveVar(record.var));
  }
  if (record.kind === 'session') {
    const ruleScope = new Set(bound);
    ruleScope.add('previous');
    ruleScope.add('current');
    const params = record.params && typeof record.params === 'object' && !Array.isArray(record.params)
      ? Object.fromEntries(Object.entries(record.params as Record<string, unknown>).map(([k, v]) => [k, bindExprVars(v, resolveVar, ruleScope)]))
      : undefined;
    return {
      ...record,
      when: bindExprVars(record.when, resolveVar, bound),
      ...(record.resetWhen !== undefined ? { resetWhen: bindExprVars(record.resetWhen, resolveVar, ruleScope) } : {}),
      ...(params !== undefined ? { params } : {}),
    };
  }
  if (record.op === 'map' || record.op === 'filter' || record.op === 'sort_by' || record.op === 'any' || record.op === 'every') {
    const inner = new Set(bound);
    if (typeof record.as === 'string') inner.add(record.as);
    return {
      ...record,
      source: bindExprVars(record.source, resolveVar, bound),
      expr: bindExprVars(record.expr, resolveVar, inner),
    };
  }
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(record)) out[key] = bindExprVars(item, resolveVar, bound);
  return out;
}

export function normalizeGuardSpec(value: unknown, path = 'guard'): GuardSpec {
  if (!isRecord(value)) throw new ExprNormalizationError(path, 'guard must be an object');
  onlyKeys(value, Object.keys(value), ['id', 'when', 'onUnknown', 'mode'], path);
  if (typeof value.id !== 'string' || value.id.length === 0) {
    throw new ExprNormalizationError(`${path}.id`, 'guard.id must be a non-empty string');
  }
  if (value.onUnknown !== undefined && value.onUnknown !== 'ignore' && value.onUnknown !== 'trip') {
    throw new ExprNormalizationError(`${path}.onUnknown`, 'guard.onUnknown must be ignore or trip');
  }
  if (value.mode !== undefined && value.mode !== 'trip' && value.mode !== 'halt') {
    throw new ExprNormalizationError(`${path}.mode`, 'guard.mode must be trip or halt');
  }
  return {
    id: value.id,
    when: normalizeExpr(value.when, `${path}.when`),
    ...(value.onUnknown !== undefined ? { onUnknown: value.onUnknown } : {}),
    ...(value.mode !== undefined ? { mode: value.mode } : {}),
  };
}

export function normalizeGuardInput(value: unknown, path = 'guard'): GuardInput {
  if (!isRecord(value)) throw new ExprNormalizationError(path, 'guard must be an object');
  if ('ref' in value) {
    onlyKeys(value, Object.keys(value), ['ref', 'params', 'id', 'onUnknown', 'mode'], path);
    if (typeof value.ref !== 'string' || value.ref.length === 0) {
      throw new ExprNormalizationError(`${path}.ref`, 'guard.ref must be a non-empty string');
    }
    if (value.onUnknown !== undefined && value.onUnknown !== 'ignore' && value.onUnknown !== 'trip') {
      throw new ExprNormalizationError(`${path}.onUnknown`, 'guard.onUnknown must be ignore or trip');
    }
    if (value.mode !== undefined && value.mode !== 'trip' && value.mode !== 'halt') {
      throw new ExprNormalizationError(`${path}.mode`, 'guard.mode must be trip or halt');
    }
    if (value.id !== undefined && (typeof value.id !== 'string' || value.id.length === 0)) {
      throw new ExprNormalizationError(`${path}.id`, 'guard.id must be a non-empty string');
    }
    let normalizedParams: Record<string, unknown> | undefined;
    if (value.params !== undefined) {
      if (!isRecord(value.params)) throw new ExprNormalizationError(`${path}.params`, 'guard.params must be an object');
      normalizedParams = {};
      for (const [k, v] of Object.entries(value.params)) {
        normalizedParams[k] = normalizeExpr(v, `${path}.params.${k}`);
      }
    }
    return {
      ref: value.ref,
      ...(normalizedParams !== undefined ? { params: normalizedParams } : {}),
      ...(value.id !== undefined ? { id: value.id } : {}),
      ...(value.onUnknown !== undefined ? { onUnknown: value.onUnknown } : {}),
      ...(value.mode !== undefined ? { mode: value.mode } : {}),
    };
  }
  return normalizeGuardSpec(value, path);
}

export function normalizeGuardTemplate(template: GuardTemplate): GuardTemplate {
  if (!isRecord(template) || typeof template.name !== 'string' || template.name.length === 0) {
    throw new ExprNormalizationError('guard', 'guard template requires a non-empty name');
  }
  return {
    ...template,
    guard: normalizeGuardSpec(template.guard, 'guard'),
  };
}

export function normalizeFlowProgram(program: FlowProgram): FlowProgram {
  return {
    ...program,
    ...(program.preconditions ? { preconditions: program.preconditions.map((e, i) => normalizeExpr(e, `preconditions[${i}]`)) } : {}),
    steps: program.steps.map((s, i) => normalizeStmt(s, `steps[${i}]`)),
    ...(program.postconditions ? { postconditions: program.postconditions.map((e, i) => normalizeExpr(e, `postconditions[${i}]`)) } : {}),
  };
}


function normalizeWatchSpec(value: unknown, path: string): WatchSpec {
  if (!isRecord(value) || typeof value.kind !== 'string') throw new ExprNormalizationError(path, 'watch spec must have a kind');
  switch (value.kind) {
    case 'predicate':
      return { kind: 'predicate', predicate: normalizeExpr(value.predicate, `${path}.predicate`) };
    case 'timer':
      return { kind: 'timer', afterTicks: typeof value.afterTicks === 'number' ? value.afterTicks : normalizeExpr(value.afterTicks, `${path}.afterTicks`) };
    case 'at_tick':
      return { kind: 'at_tick', serverTick: typeof value.serverTick === 'number' ? value.serverTick : normalizeExpr(value.serverTick, `${path}.serverTick`) };
    case 'any_of':
      if (!Array.isArray(value.branches)) throw new ExprNormalizationError(path, 'any_of branches must be an array');
      return { kind: 'any_of', branches: value.branches.map((branch, i) => {
        const normalized = normalizeWatchSpec(branch, `${path}.branches[${i}]`);
        if (normalized.kind === 'session') throw new ExprNormalizationError(path, 'session rule cannot be nested in any_of');
        return normalized;
      }) };
    case 'session': {
      if (value.description !== undefined && typeof value.description !== 'string') {
        throw new ExprNormalizationError(`${path}.description`, 'description must be a string');
      }
      const onTrigger = value.onTrigger;
      if (onTrigger !== 'record' && onTrigger !== 'stop' && onTrigger !== 'runFlow') {
        throw new ExprNormalizationError(path, 'session rule onTrigger must be record|stop|runFlow');
      }
      const defaultIfBusy: SessionBusyMode = onTrigger === 'record' ? 'keepRunning' : 'interruptNow';
      const ifBusy = (value.ifBusy ?? defaultIfBusy) as unknown;
      if (ifBusy !== 'keepRunning' && ifBusy !== 'queueAfter' && ifBusy !== 'interruptNow') {
        throw new ExprNormalizationError(`${path}.ifBusy`, 'ifBusy must be keepRunning|queueAfter|interruptNow');
      }
      if (onTrigger === 'record' && ifBusy !== 'keepRunning') {
        throw new ExprNormalizationError(`${path}.ifBusy`, 'record trigger only allows ifBusy keepRunning');
      }
      if (onTrigger === 'stop' && ifBusy === 'queueAfter') {
        throw new ExprNormalizationError(`${path}.ifBusy`, 'stop trigger does not support ifBusy queueAfter');
      }
      const repeat: SessionRepeatMode = value.repeat === undefined
        ? (value.resetWhen !== undefined ? 'untilReset' : 'once')
        : (value.repeat as SessionRepeatMode);
      if (repeat !== 'once' && repeat !== 'untilReset') {
        throw new ExprNormalizationError(`${path}.repeat`, 'repeat must be once|untilReset');
      }
      if (repeat === 'untilReset' && value.resetWhen === undefined) {
        throw new ExprNormalizationError(path, 'session rule with repeat untilReset requires resetWhen');
      }
      const cooldownTicks = value.cooldownTicks;
      if (cooldownTicks !== undefined &&
          (typeof cooldownTicks !== 'number' || !Number.isSafeInteger(cooldownTicks) || cooldownTicks < 0)) {
        throw new ExprNormalizationError(`${path}.cooldownTicks`, 'expected a non-negative integer');
      }
      let flow: string | undefined;
      let params: Record<string, Expr> | undefined;
      let budget: FlowBudget | undefined;
      if (onTrigger === 'runFlow') {
        if (typeof value.flow !== 'string' || value.flow.trim() === '') {
          throw new ExprNormalizationError(path, 'session runFlow rule requires a non-empty flow');
        }
        flow = value.flow;
        if (value.params !== undefined) {
          if (!isRecord(value.params)) throw new ExprNormalizationError(path, 'session runFlow params must be an object');
          params = Object.fromEntries(
            Object.entries(value.params as Record<string, unknown>).map(([k, v]) => [k, normalizeExpr(v, `${path}.params.${k}`)]),
          );
        }
        if (value.budget !== undefined) {
          if (!isRecord(value.budget)) throw new ExprNormalizationError(`${path}.budget`, 'budget must be an object');
          budget = value.budget as FlowBudget;
        }
      }
      const spec: SessionWatchSpec = {
        kind: 'session',
        ...(value.description !== undefined ? { description: value.description } : {}),
        when: normalizeExpr(value.when, `${path}.when`),
        repeat,
        ...(value.resetWhen !== undefined ? { resetWhen: normalizeExpr(value.resetWhen, `${path}.resetWhen`) } : {}),
        ...(cooldownTicks === undefined ? {} : { cooldownTicks }),
        onTrigger: onTrigger as SessionTriggerAction,
        ifBusy,
        ...(flow !== undefined ? { flow } : {}),
        ...(params !== undefined ? { params } : {}),
        ...(budget !== undefined ? { budget } : {}),
      };
      return spec;
    }
    default:
      throw new ExprNormalizationError(path, `unknown watch kind ${value.kind}`);
  }
}

function normalizeStmt(stmt: Stmt, path: string): Stmt {
  if (!isRecord(stmt)) throw new ExprNormalizationError(path, 'statement must be an object');
  switch (stmt.op) {
    case 'let':
      return { ...stmt, value: normalizeExpr(stmt.value, `${path}.value`) };
    case 'call': {
      const args: Record<string, Expr> = {};
      for (const [key, value] of Object.entries(stmt.args ?? {})) {
        args[key] = DELAYED_ACTION_ARGS[stmt.action]?.has(key)
          ? (key === 'spec' && stmt.action === 'watch.add' ? normalizeWatchSpec(value, `${path}.args.${key}`) as unknown as Expr : normalizeExpr(value, `${path}.args.${key}`))
          : normalizeExpr(value, `${path}.args.${key}`);
      }
      return { ...stmt, ...(stmt.args ? { args } : {}) };
    }
    case 'seq':
      return { ...stmt, steps: stmt.steps.map((s, i) => normalizeStmt(s, `${path}.steps[${i}]`)) };
    case 'for_each':
      return {
        ...stmt,
        source: normalizeExpr(stmt.source, `${path}.source`),
        body: stmt.body.map((s, i) => normalizeStmt(s, `${path}.body[${i}]`)),
      };
    case 'loop':
      return {
        ...stmt,
        maxIters: normalizeExpr(stmt.maxIters, `${path}.maxIters`),
        ...(stmt.until ? { until: normalizeExpr(stmt.until, `${path}.until`) } : {}),
        body: stmt.body.map((s, i) => normalizeStmt(s, `${path}.body[${i}]`)),
      };
    case 'branch':
      return {
        ...stmt,
        cond: normalizeExpr(stmt.cond, `${path}.cond`),
        then: stmt.then.map((s, i) => normalizeStmt(s, `${path}.then[${i}]`)),
        ...(stmt.else ? { else: stmt.else.map((s, i) => normalizeStmt(s, `${path}.else[${i}]`)) } : {}),
        ...(Array.isArray(stmt.onUnknown)
          ? { onUnknown: stmt.onUnknown.map((s, i) => normalizeStmt(s, `${path}.onUnknown[${i}]`)) }
          : {}),
      };
    case 'assert':
      return {
        ...stmt,
        predicate: normalizeExpr(stmt.predicate, `${path}.predicate`),
        ...(stmt.recover ? { recover: stmt.recover.map((s, i) => normalizeStmt(s, `${path}.recover[${i}]`)) } : {}),
      };
    case 'guard': {
      const invariants: GuardInput[] = stmt.invariants.map((g, i) => normalizeGuardInput(g, `${path}.invariants[${i}]`));
      return {
        ...stmt,
        invariants,
        ...(stmt.extraInvariants ? { extraInvariants: normalizeExpr(stmt.extraInvariants, `${path}.extraInvariants`) } : {}),
        body: stmt.body.map((s, i) => normalizeStmt(s, `${path}.body[${i}]`)),
        ...(stmt.onTrip ? { onTrip: stmt.onTrip.map((s, i) => normalizeStmt(s, `${path}.onTrip[${i}]`)) } : {}),
      };
    }
    case 'try':
      return {
        ...stmt,
        body: stmt.body.map((s, i) => normalizeStmt(s, `${path}.body[${i}]`)),
        ...(stmt.catch ? { catch: stmt.catch.map((s, i) => normalizeStmt(s, `${path}.catch[${i}]`)) } : {}),
        ...(stmt.finally ? { finally: stmt.finally.map((s, i) => normalizeStmt(s, `${path}.finally[${i}]`)) } : {}),
      };
    default:
      throw new ExprNormalizationError(path, `unknown statement op ${String((stmt as { op?: unknown }).op)}`);
  }
}

function normalizeOp(value: Record<string, unknown>, keys: string[], path: string): Expr {
  if (typeof value.op !== 'string') throw new ExprNormalizationError(path, 'op must be a string');
  const op = value.op;
  if (op === 'map' || op === 'filter' || op === 'sort_by' || op === 'any' || op === 'every') {
    onlyKeys(value, keys, ['op', 'source', 'as', 'expr', 'order'], path);
    if (typeof value.as !== 'string') throw new ExprNormalizationError(path, `${op}.as must be a string`);
    return {
      op,
      source: normalizeExpr(value.source, `${path}.source`),
      as: value.as,
      expr: normalizeExpr(value.expr, `${path}.expr`),
      ...(value.order === 'asc' || value.order === 'desc' ? { order: value.order } : {}),
    } as Expr;
  }
  if (op === 'grid3d_expand') {
    onlyKeys(value, keys, ['op', 'origin', 'grid', 'order', 'skipNull'], path);
    return {
      op,
      origin: normalizeExpr(value.origin, `${path}.origin`),
      grid: normalizeExpr(value.grid, `${path}.grid`),
      ...(value.order === 'y_asc_nearest' || value.order === 'y_asc' || value.order === 'y_desc' ? { order: value.order } : {}),
      ...(typeof value.skipNull === 'boolean' ? { skipNull: value.skipNull } : {}),
    } as Expr;
  }
  if (op === 'grid2d_expand') {
    onlyKeys(value, keys, ['op', 'origin', 'facing', 'pattern', 'order'], path);
    return {
      op,
      origin: normalizeExpr(value.origin, `${path}.origin`),
      facing: normalizeExpr(value.facing, `${path}.facing`),
      pattern: normalizeExpr(value.pattern, `${path}.pattern`),
      ...(value.order === 'numeric' || value.order === 'row_major' ? { order: value.order } : {}),
    } as Expr;
  }
  onlyKeys(value, keys, ['op', 'args'], path);
  if (!Array.isArray(value.args)) throw new ExprNormalizationError(path, 'op args must be an array');
  return {
    op,
    args: value.args.map((item, i) => normalizeExpr(item, `${path}.args[${i}]`)),
  } as Expr;
}

function normalizeQuery(value: unknown, path: string): QuerySpec {
  if (!isRecord(value)) throw new ExprNormalizationError(path, 'query must be an object');
  if (typeof value.kind !== 'string') throw new ExprNormalizationError(path, 'query.kind must be a string');
  switch (value.kind) {
    case 'self':
      onlyKeys(value, Object.keys(value), ['kind', 'field'], path);
      return value as QuerySpec;
    case 'cursor':
    case 'nearest_hostile_dist':
      onlyKeys(value, Object.keys(value), ['kind'], path);
      return value as QuerySpec;
    case 'hazard_adjacent':
      onlyKeys(value, Object.keys(value), ['kind', 'kindFilter'], path);
      return value as QuerySpec;
    case 'block':
    case 'block_prop':
      onlyKeys(value, Object.keys(value), ['kind', 'pos', 'prop'], path);
      return { ...value, pos: normalizeExpr(value.pos, `${path}.pos`) } as QuerySpec;
    case 'match_block':
      onlyKeys(value, Object.keys(value), ['kind', 'pos', 'expect'], path);
      return {
        kind: 'match_block',
        pos: normalizeExpr(value.pos, `${path}.pos`),
        expect: normalizeExpr(value.expect, `${path}.expect`),
      };
    case 'crosshair':
      onlyKeys(value, Object.keys(value), ['kind', 'maxDist'], path);
      return { ...value, ...(value.maxDist !== undefined ? { maxDist: normalizeExpr(value.maxDist, `${path}.maxDist`) } : {}) } as QuerySpec;
    case 'inv_count':
      onlyKeys(value, Object.keys(value), ['kind', 'item'], path);
      return { kind: 'inv_count', item: normalizeExpr(value.item, `${path}.item`) };
    case 'inv_slot':
      onlyKeys(value, Object.keys(value), ['kind', 'invSlot'], path);
      return { kind: 'inv_slot', invSlot: normalizeExpr(value.invSlot, `${path}.invSlot`) };
    case 'window_slot':
      onlyKeys(value, Object.keys(value), ['kind', 'menuSlot'], path);
      return { kind: 'window_slot', menuSlot: normalizeExpr(value.menuSlot, `${path}.menuSlot`) };
    case 'window_data':
      onlyKeys(value, Object.keys(value), ['kind', 'index'], path);
      return { kind: 'window_data', index: normalizeExpr(value.index, `${path}.index`) };
    case 'find_slot':
      onlyKeys(value, Object.keys(value), ['kind', 'scope', 'item', 'empty', 'exclude'], path);
      return {
        ...value,
        ...(value.item !== undefined ? { item: normalizeExpr(value.item, `${path}.item`) } : {}),
        ...(value.exclude !== undefined ? { exclude: normalizeExpr(value.exclude, `${path}.exclude`) } : {}),
      } as QuerySpec;
    case 'object_cells':
      onlyKeys(value, Object.keys(value), ['kind', 'handle', 'surfaceOnly'], path);
      return { ...value, handle: normalizeExpr(value.handle, `${path}.handle`) } as QuerySpec;
    case 'area_cells':
      onlyKeys(value, Object.keys(value), ['kind', 'anchor', 'size', 'offset'], path);
      return {
        kind: 'area_cells',
        anchor: normalizeExpr(value.anchor, `${path}.anchor`),
        size: normalizeExpr(value.size, `${path}.size`),
        ...(value.offset !== undefined ? { offset: normalizeExpr(value.offset, `${path}.offset`) } : {}),
      };
    case 'exposed_blocks':
      onlyKeys(value, Object.keys(value), ['kind', 'match', 'radius'], path);
      return {
        kind: 'exposed_blocks',
        ...(value.match !== undefined ? { match: normalizeExpr(value.match, `${path}.match`) } : {}),
        ...(value.radius !== undefined ? { radius: normalizeExpr(value.radius, `${path}.radius`) } : {}),
      };
    case 'entities': {
      onlyKeys(value, Object.keys(value), ['kind', 'filter', 'sortBy'], path);
      const filter = value.filter;
      let normalizedFilter: Record<string, Expr> | undefined;
      if (filter !== undefined) {
        if (!isRecord(filter)) throw new ExprNormalizationError(`${path}.filter`, 'filter must be an object');
        onlyKeys(filter, Object.keys(filter), ['type', 'hostile', 'projectile', 'radius', 'inFovDeg'], `${path}.filter`);
        normalizedFilter = {};
        for (const key of Object.keys(filter)) normalizedFilter[key] = normalizeExpr(filter[key], `${path}.filter.${key}`);
      }
      return {
        kind: 'entities',
        ...(normalizedFilter ? { filter: normalizedFilter } : {}),
        ...(value.sortBy === 'dist' || value.sortBy === 'angle' ? { sortBy: value.sortBy } : {}),
      } as QuerySpec;
    }
    case 'ground_dist':
      onlyKeys(value, Object.keys(value), ['kind', 'maxDist'], path);
      return {
        kind: 'ground_dist',
        ...(value.maxDist !== undefined ? { maxDist: normalizeExpr(value.maxDist, `${path}.maxDist`) } : {}),
      };
    case 'predict_aim':
      onlyKeys(value, Object.keys(value), ['kind', 'entityId', 'projectileSpeed', 'gravity'], path);
      return {
        kind: 'predict_aim',
        entityId: normalizeExpr(value.entityId, `${path}.entityId`),
        ...(value.projectileSpeed !== undefined ? { projectileSpeed: normalizeExpr(value.projectileSpeed, `${path}.projectileSpeed`) } : {}),
        ...(value.gravity !== undefined ? { gravity: normalizeExpr(value.gravity, `${path}.gravity`) } : {}),
      };
    case 'entity_alive':
      onlyKeys(value, Object.keys(value), ['kind', 'entityId'], path);
      return { kind: 'entity_alive', entityId: normalizeExpr(value.entityId, `${path}.entityId`) };
    default:
      throw new ExprNormalizationError(path, `unknown query kind ${String(value.kind)}`);
  }
}

function onlyKeys(value: Record<string, unknown>, keys: string[], allowed: string[], path: string): void {
  const allowedSet = new Set(allowed);
  for (const key of keys) {
    if (!allowedSet.has(key)) {
      throw new ExprNormalizationError(`${path}.${key}`, `reserved expression key mixed with ${key}`);
    }
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
