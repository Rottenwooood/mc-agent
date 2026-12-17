// @mc-agent/kernel — L1 execution kernel (spec §6).

export { BodyLease, LeaseBusyError, LeaseStepAbortedError } from './lease.js';
export type { LeaseInfo, LeasePriority, PreemptRecord } from './lease.js';
export { GuardEngine, DEFAULT_GUARD_CONFIG } from './guards.js';
export type { GuardConfig, GuardScope, GuardTrip } from './guards.js';
export { IdleReflex, DEFAULT_REFLEX_LIMIT } from './reflex.js';
export type { ReflexCompletionEvent, ReflexInterruptEvent, ReflexOutcome, ReflexState, ReflexTicket } from './reflex.js';
export { ProgressWatchdog } from './watchdog.js';
export type { WatchdogMode, WatchdogOptions } from './watchdog.js';
export { WatcherManager } from './watcher.js';
export { RuleRuntime } from './rules.js';
export type { RuleBatch } from './rules.js';
export { SessionRuleEngine } from './session.js';
export type { SessionRuleDescription } from './session.js';
export { DEFAULT_SURVIVAL_RULES } from './survival.js';
export type { AwaitResult, WatchDescription, WatchPolicy, WatchRegistration, WatchTrigger } from './watcher.js';
export { AlertMailbox } from './alerts.js';
export { evalExpr, evalTri } from './expr.js';
export type { ExprContext } from './expr.js';
export { L1Kernel, DEFAULT_L1_CONFIG, resolveTarget, ActionBudgetExceededError, ActionBudgetInvalidError } from './l1.js';
export type { L1Config, L1Deps } from './l1.js';
export { KernelRuntime } from './runtime.js';
export type { KernelRuntimeOptions } from './runtime.js';
