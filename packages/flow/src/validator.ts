import type { Expr, FlowProgram, GuardTemplate, ParamSchema, Stmt } from '@mc-agent/schema';
import { ExprNormalizationError, normalizeFlowProgram, normalizeGuardTemplate, paramSchemaToJsonSchema, validateStaticOpArgs } from '@mc-agent/schema';

export interface FlowValidationIssue {
  path: string;
  message: string;
}

export class FlowValidationError extends Error {
  constructor(readonly issues: FlowValidationIssue[]) {
    super(issues.map((i) => `${i.path}: ${i.message}`).join('; '));
    this.name = 'FlowValidationError';
  }
}

const PARAM_KINDS = new Set(['string', 'number', 'integer', 'boolean', 'vec3', 'cardinal_dir', 'block_spec', 'selector', 'target', 'guard_spec', 'array', 'object']);
const MAX_DEPTH = 8;

export class StaticValidator {
  constructor(
    private readonly actions: ReadonlySet<string>,
    private readonly resolveFlow?: (name: string) => FlowProgram | undefined,
    private readonly resolveGuard?: (name: string) => GuardTemplate | undefined,
  ) {}

  validate(program: FlowProgram): FlowProgram {
    const issues: FlowValidationIssue[] = [];
    let normalized: FlowProgram;
    try {
      normalized = normalizeFlowProgram(program);
    } catch (e) {
      if (e instanceof ExprNormalizationError) {
        issues.push({ path: e.path, message: e.message });
        throw new FlowValidationError(issues);
      }
      throw e;
    }
    const stack = new Map<string, FlowProgram>();
    if (normalized.name) stack.set(normalized.name, normalized);
    this.definition(normalized, '', 0, stack, issues);
    if (issues.length > 0) throw new FlowValidationError(issues);
    return normalized;
  }

  validateGuard(template: GuardTemplate): GuardTemplate {
    const issues: FlowValidationIssue[] = [];
    let normalized: GuardTemplate;
    try {
      normalized = normalizeGuardTemplate(template);
    } catch (e) {
      if (e instanceof ExprNormalizationError) {
        issues.push({ path: e.path, message: e.message });
        throw new FlowValidationError(issues);
      }
      throw e;
    }
    for (const [name, schema] of Object.entries(normalized.params ?? {})) {
      this.param(schema, `params.${name}`, issues);
    }
    const scope = new Set(Object.keys(normalized.params ?? {}));
    this.expr(normalized.guard.when, scope, 'guard.when', issues);
    if (issues.length > 0) throw new FlowValidationError(issues);
    return normalized;
  }

  private definition(
    program: FlowProgram,
    path: string,
    depth: number,
    stack: Map<string, FlowProgram>,
    issues: FlowValidationIssue[],
  ): void {
    const prefix = path.length > 0 ? `${path}.` : '';
    for (const [name, schema] of Object.entries(program.params ?? {})) {
      this.param(schema, `${prefix}params.${name}`, issues);
    }
    const scope = new Set(Object.keys(program.params ?? {}));
    for (const [i, expr] of (program.preconditions ?? []).entries()) {
      this.expr(expr, scope, `${prefix}preconditions[${i}]`, issues);
    }
    this.steps(program.steps, scope, `${prefix}steps`, depth, stack, issues);
    for (const [i, expr] of (program.postconditions ?? []).entries()) {
      this.expr(expr, scope, `${prefix}postconditions[${i}]`, issues);
    }
  }

  private param(schema: ParamSchema, path: string, issues: FlowValidationIssue[]): void {
    if (!PARAM_KINDS.has(schema.kind)) {
      issues.push({ path, message: `unknown param kind ${schema.kind}` });
      return;
    }
    try {
      paramSchemaToJsonSchema(schema);
    } catch (e) {
      issues.push({ path, message: String((e as Error)?.message ?? e) });
      return;
    }
    if (schema.kind === 'array') this.param(schema.items, `${path}.items`, issues);
    if (schema.kind === 'object') for (const [k, v] of Object.entries(schema.properties)) this.param(v, `${path}.${k}`, issues);
  }

  private steps(
    stmts: Stmt[],
    scope: Set<string>,
    path: string,
    depth: number,
    stack: Map<string, FlowProgram>,
    issues: FlowValidationIssue[],
  ): void {
    if (depth > MAX_DEPTH) {
      issues.push({ path, message: 'nesting depth exceeds 8' });
      return;
    }
    for (const [i, stmt] of stmts.entries()) this.stmt(stmt, scope, `${path}[${i}]`, depth, stack, issues);
  }

  private stmt(
    stmt: Stmt,
    scope: Set<string>,
    path: string,
    depth: number,
    stack: Map<string, FlowProgram>,
    issues: FlowValidationIssue[],
  ): void {
    switch (stmt.op) {
      case 'let':
        this.expr(stmt.value, scope, `${path}.value`, issues);
        scope.add(stmt.name);
        return;
      case 'call': {
        const target = this.resolveFlow?.(stmt.action) ?? stack.get(stmt.action);
        for (const [k, v] of Object.entries(stmt.args ?? {})) {
          if (stmt.action === 'watch.add' && k === 'spec') this.watchSpec(v, scope, `${path}.args.${k}`, issues);
          else if (stmt.action === 'act.nav.goto' && k === 'guards') this.guardInputs(v, scope, `${path}.args.${k}`, issues);
          else this.expr(v, scope, `${path}.args.${k}`, issues);
        }
        if (stmt.save) scope.add(stmt.save);
        if (target) {
          const supplied = stmt.args ?? {};
          for (const [param, schema] of Object.entries(target.params ?? {})) {
            if (schema.required && !(param in supplied)) {
              issues.push({ path, message: `missing required argument ${param} for ${stmt.action}` });
            }
          }
          if (stack.has(stmt.action)) {
            issues.push({ path, message: `cyclic flow call ${stmt.action}` });
          } else if (depth + 1 > MAX_DEPTH) {
            issues.push({ path, message: 'flow nesting depth exceeds 8' });
          } else {
            let normalizedTarget: FlowProgram;
            try {
              normalizedTarget = normalizeFlowProgram(target);
            } catch (e) {
              if (e instanceof ExprNormalizationError) {
                issues.push({ path: `${path}.flow`, message: e.message });
                return;
              }
              throw e;
            }
            const innerStack = new Map(stack);
            innerStack.set(stmt.action, normalizedTarget);
            this.definition(normalizedTarget, `${path}.flow`, depth + 1, innerStack, issues);
          }
        } else if (!this.actions.has(stmt.action)) {
          issues.push({ path, message: `unknown action ${stmt.action}` });
        } else {
          const argErr = validateStaticOpArgs(stmt.action, stmt.args);
          if (argErr) issues.push({ path: `${path}.args`, message: argErr });
        }
        return;
      }
      case 'seq':
        this.steps(stmt.steps, scope, `${path}.steps`, depth + 1, stack, issues);
        return;
      case 'for_each': {
        if (stmt.maxRetries !== undefined && (stmt.maxRetries < 0 || stmt.maxRetries > 3)) issues.push({ path, message: 'maxRetries must be 0..3' });
        const sourcePath = `${path}.source`;
        if (stmt.source === null || typeof stmt.source !== 'object' || 'object' in stmt.source) {
          issues.push({ path: sourcePath, message: 'for_each source must evaluate to an array (e.g. {"array": [...]})' });
        }
        this.expr(stmt.source, scope, sourcePath, issues);
        const inner = new Set(scope);
        inner.add(stmt.as);
        if (stmt.indexAs) inner.add(stmt.indexAs);
        this.steps(stmt.body, inner, `${path}.body`, depth + 1, stack, issues);
        return;
      }
      case 'loop':
        this.expr(stmt.maxIters, scope, `${path}.maxIters`, issues);
        if (stmt.until) this.expr(stmt.until, scope, `${path}.until`, issues);
        this.steps(stmt.body, new Set(scope), `${path}.body`, depth + 1, stack, issues);
        return;
      case 'branch':
        this.expr(stmt.cond, scope, `${path}.cond`, issues);
        this.steps(stmt.then, new Set(scope), `${path}.then`, depth + 1, stack, issues);
        if (stmt.else) this.steps(stmt.else, new Set(scope), `${path}.else`, depth + 1, stack, issues);
        if (Array.isArray(stmt.onUnknown)) this.steps(stmt.onUnknown, new Set(scope), `${path}.onUnknown`, depth + 1, stack, issues);
        return;
      case 'assert':
        this.expr(stmt.predicate, scope, `${path}.predicate`, issues);
        if (stmt.onFail === 'recover' && (!stmt.recover || stmt.recover.length === 0)) issues.push({ path, message: 'recover is required' });
        if (stmt.recover) this.steps(stmt.recover, new Set(scope), `${path}.recover`, depth + 1, stack, issues);
        return;
      case 'guard':
        for (const [i, g] of stmt.invariants.entries()) this.guardInput(g, scope, `${path}.invariants[${i}]`, issues);
        if (stmt.extraInvariants) this.expr(stmt.extraInvariants, scope, `${path}.extraInvariants`, issues);
        this.steps(stmt.body, new Set(scope), `${path}.body`, depth + 1, stack, issues);
        if (stmt.onTrip) this.steps(stmt.onTrip, new Set(scope), `${path}.onTrip`, depth + 1, stack, issues);
        return;
      case 'try':
        this.steps(stmt.body, new Set(scope), `${path}.body`, depth + 1, stack, issues);
        if (stmt.catch) this.steps(stmt.catch, new Set(scope), `${path}.catch`, depth + 1, stack, issues);
        if (stmt.finally) this.steps(stmt.finally, new Set(scope), `${path}.finally`, depth + 1, stack, issues);
        return;
    }
  }


  private guardInputs(value: unknown, scope: Set<string>, path: string, issues: FlowValidationIssue[]): void {
    if (Array.isArray(value)) {
      value.forEach((item, i) => this.guardInput(item, scope, `${path}[${i}]`, issues));
      return;
    }
    this.expr(value as Expr, scope, path, issues);
  }

  private guardInput(value: unknown, scope: Set<string>, path: string, issues: FlowValidationIssue[]): void {
    if (!value || typeof value !== 'object') {
      issues.push({ path, message: 'guard must be an object' });
      return;
    }
    const rec = value as Record<string, unknown>;
    if ('ref' in rec) {
      if (typeof rec.ref !== 'string' || rec.ref.length === 0) {
        issues.push({ path: `${path}.ref`, message: 'guard ref must be a non-empty string' });
        return;
      }
      const tmpl = this.resolveGuard?.(rec.ref);
      if (this.resolveGuard && !tmpl) {
        issues.push({ path: `${path}.ref`, message: `unknown or inactive guard ${rec.ref}` });
      }
      if (rec.params !== undefined) {
        if (!rec.params || typeof rec.params !== 'object' || Array.isArray(rec.params)) {
          issues.push({ path: `${path}.params`, message: 'guard params must be an object' });
          return;
        }
        for (const [k, v] of Object.entries(rec.params as Record<string, unknown>)) {
          this.expr(v as Expr, scope, `${path}.params.${k}`, issues);
        }
      }
      if (tmpl?.params) {
        const supplied = (rec.params && typeof rec.params === 'object' && !Array.isArray(rec.params))
          ? rec.params as Record<string, unknown>
          : {};
        for (const [pName, schema] of Object.entries(tmpl.params)) {
          if (schema.required && !(pName in supplied)) {
            issues.push({ path: `${path}.params`, message: `missing required parameter ${pName} for guard ${rec.ref}` });
          }
        }
      }
      return;
    }
    if ('when' in rec) {
      this.expr(rec.when as Expr, scope, `${path}.when`, issues);
      return;
    }
    this.expr(value as Expr, scope, path, issues);
  }

  private watchSpec(value: unknown, scope: Set<string>, path: string, issues: FlowValidationIssue[]): void {
    const spec = value as {
      kind?: string;
      predicate?: Expr;
      afterTicks?: Expr;
      serverTick?: Expr;
      branches?: unknown[];
      when?: Expr;
      repeat?: string;
      resetWhen?: Expr;
      onTrigger?: string;
      ifBusy?: string;
      flow?: unknown;
      params?: Record<string, Expr>;
    };
    if (!spec || typeof spec !== 'object') return;
    if (spec.kind === 'predicate' && spec.predicate) this.expr(spec.predicate, scope, `${path}.predicate`, issues);
    if (spec.kind === 'timer' && spec.afterTicks !== undefined && typeof spec.afterTicks !== 'number') this.expr(spec.afterTicks, scope, `${path}.afterTicks`, issues);
    if (spec.kind === 'at_tick' && spec.serverTick !== undefined && typeof spec.serverTick !== 'number') this.expr(spec.serverTick, scope, `${path}.serverTick`, issues);
    if (spec.kind === 'any_of' && Array.isArray(spec.branches)) spec.branches.forEach((branch, i) => this.watchSpec(branch, scope, `${path}.branches[${i}]`, issues));
    if (spec.kind === 'session') {
      if (spec.when !== undefined) this.expr(spec.when, scope, `${path}.when`, issues);
      else issues.push({ path, message: 'session rule requires when' });
      const repeat = spec.repeat ?? (spec.resetWhen !== undefined ? 'untilReset' : 'once');
      if (repeat !== 'once' && repeat !== 'untilReset') {
        issues.push({ path, message: 'session repeat must be once|untilReset' });
      }
      if (spec.resetWhen !== undefined) {
        this.expr(spec.resetWhen, new Set([...scope, 'previous', 'current']), `${path}.resetWhen`, issues);
      } else if (repeat === 'untilReset') {
        issues.push({ path, message: 'session rule with repeat untilReset requires resetWhen' });
      }
      const onTrigger = spec.onTrigger;
      if (onTrigger !== 'record' && onTrigger !== 'stop' && onTrigger !== 'runFlow') {
        issues.push({ path, message: 'session onTrigger must be record|stop|runFlow' });
        return;
      }
      if (spec.ifBusy !== undefined && spec.ifBusy !== 'keepRunning' && spec.ifBusy !== 'queueAfter' && spec.ifBusy !== 'interruptNow') {
        issues.push({ path, message: 'session ifBusy must be keepRunning|queueAfter|interruptNow' });
      }
      if (onTrigger === 'runFlow') {
        if (typeof spec.flow !== 'string' || spec.flow.length === 0) {
          issues.push({ path, message: 'session runFlow requires flow' });
        } else if (!this.actions.has(spec.flow) && !this.resolveFlow?.(spec.flow)) {
          issues.push({ path, message: `unknown reflex flow ${spec.flow}` });
        }
        const paramScope = new Set([...scope, 'previous', 'current']);
        for (const [key, expr] of Object.entries(spec.params ?? {})) {
          this.expr(expr, paramScope, `${path}.params.${key}`, issues);
        }
      }
    }
  }

  private expr(expr: Expr, scope: Set<string>, path: string, issues: FlowValidationIssue[]): void {
    if (expr === null || typeof expr !== 'object') return;
    if ('var' in expr) {
      const root = expr.var.split('.')[0]!;
      if (!scope.has(root)) issues.push({ path, message: `unbound variable ${expr.var}` });
      return;
    }
    if ('array' in expr) { expr.array.forEach((e, i) => this.expr(e, scope, `${path}[${i}]`, issues)); return; }
    if ('object' in expr) { for (const [k, v] of Object.entries(expr.object)) this.expr(v, scope, `${path}.${k}`, issues); return; }
    if ('query' in expr) {
      for (const [k, v] of Object.entries(expr.query)) {
        if (k === 'kind' || v === null || typeof v !== 'object') continue;
        if (k === 'filter') {
          for (const [fk, fv] of Object.entries(v as Record<string, unknown>)) {
            this.expr(fv as Expr, scope, `${path}.query.filter.${fk}`, issues);
          }
        } else {
          this.expr(v as Expr, scope, `${path}.query.${k}`, issues);
        }
      }
      return;
    }
    if ('op' in expr) {
      if (expr.op === 'basis') {
        const arg = expr.args[0];
        if (typeof arg === 'string' && !['north', 'east', 'south', 'west'].includes(arg)) issues.push({ path, message: `invalid basis ${arg}` });
        if (arg && typeof arg === 'object') this.expr(arg, scope, `${path}.basis`, issues);
      } else if (expr.op === 'map' || expr.op === 'filter' || expr.op === 'sort_by' || expr.op === 'any' || expr.op === 'every') {
        this.expr(expr.source, scope, `${path}.source`, issues);
        const inner = new Set(scope); inner.add(expr.as);
        this.expr(expr.expr, inner, `${path}.expr`, issues);
      } else if ('args' in expr) {
        expr.args.forEach((e, i) => this.expr(e, scope, `${path}.args[${i}]`, issues));
      } else if ('origin' in expr) {
        this.expr(expr.origin, scope, `${path}.origin`, issues);
        if ('grid' in expr) this.expr(expr.grid, scope, `${path}.grid`, issues);
        if ('pattern' in expr) this.expr(expr.pattern, scope, `${path}.pattern`, issues);
        if ('facing' in expr) this.expr(expr.facing, scope, `${path}.facing`, issues);
      }
    }
  }
}
