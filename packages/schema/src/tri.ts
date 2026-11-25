// Kleene three-valued helpers (spec §1.1-6). unknown never collapses to false.

import type { EffectStatus } from './result.js';
import type { Tri, Unknown } from './core.js';

export function unknown(reason: string): Unknown {
  return { unknown: true, reason };
}

export function isUnknown<T>(value: T | Unknown): value is Unknown {
  return typeof value === 'object' && value !== null && (value as Unknown).unknown === true;
}

/** false wins over unknown; all true => true; otherwise unknown. */
export function kleeneAnd(values: readonly Tri[]): Tri {
  if (values.some((v) => v === false)) return false;
  return values.every((v) => v === true) ? true : undefined;
}

/** true wins over unknown; all false => false; otherwise unknown. */
export function kleeneOr(values: readonly Tri[]): Tri {
  if (values.some((v) => v === true)) return true;
  return values.every((v) => v === false) ? false : undefined;
}

export function kleeneNot(value: Tri): Tri {
  return value === undefined ? undefined : !value;
}

export function triToEffect(value: Tri): EffectStatus {
  if (value === true) return 'pass';
  if (value === false) return 'fail';
  return 'unobservable';
}
