// Frozen pure semantics shared by every layer (spec §3.6 freezes 1, 2 and 6).

import type { BlockSpec, CardinalDir, Vec3 } from './core.js';
import type { ReceiptCode } from './ports.js';
import type { FailureReason } from './result.js';

/** `stone` and `minecraft:stone` denote the same block. */
export function normalizeId(id: string): string {
  return id.includes(':') ? id : `minecraft:${id}`;
}

/**
 * match_block(actual, expect): ids equal after normalisation; an absent/empty `props`
 * matches any state; otherwise a strict string-subset match with no numeric coercion.
 */
export function matchBlockSpec(actual: BlockSpec, expect: BlockSpec): boolean {
  if (normalizeId(actual.id) !== normalizeId(expect.id)) return false;
  const entries = Object.entries(expect.props ?? {});
  if (entries.length === 0) return true;
  return entries.every(([key, value]) => actual.props?.[key] === String(value));
}

/** Cardinal basis, frozen (spec §5.2). right = fwd × up; up is always (0,1,0). */
export function cardinalBasis(dir: CardinalDir): { fwd: Vec3; right: Vec3; up: Vec3 } {
  const up: Vec3 = [0, 1, 0];
  switch (dir) {
    case 'north':
      return { fwd: [0, 0, -1], right: [1, 0, 0], up };
    case 'east':
      return { fwd: [1, 0, 0], right: [0, 0, 1], up };
    case 'south':
      return { fwd: [0, 0, 1], right: [-1, 0, 0], up };
    case 'west':
      return { fwd: [-1, 0, 0], right: [0, 0, -1], up };
  }
}

/** Driver receipt code → closed failure reason. `ok` has no failure reason. */
export function receiptCodeToReason(code: ReceiptCode): FailureReason | null {
  switch (code) {
    case 'ok':
      return null;
    case 'blocked_by':
      return 'blocked_by_obstacle';
    case 'busy':
    case 'invalid_window':
      return 'precondition_failed';
    case 'error':
      return 'backend_error';
    case 'cancelled':
      return 'cancelled';
    case 'out_of_reach':
      return 'out_of_reach';
    case 'no_path':
      return 'no_path';
    case 'stalled':
      return 'stalled';
  }
  const exhaustive: never = code;
  return exhaustive;
}
