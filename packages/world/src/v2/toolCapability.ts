// Bounded cache for authoritative /tool_eval results, keyed by epoch, dimension,
// BlockSpec fingerprint, and inventory fingerprint (spec §3.7, §5.1).

import type {
  BlockSpec,
  InvItemStack,
  ToolCapabilityCandidate,
  Vec3,
} from '@mc-agent/schema';
import { normalizeId } from '@mc-agent/schema';
import { key } from './util.js';

export interface ToolCapabilityEntry {
  epoch: number;
  dimension: string;
  pos: Vec3;
  blockSig: string;
  invSig: string;
  spec: BlockSpec;
  requiresCorrectToolForDrops: boolean;
  tools: ToolCapabilityCandidate[];
}

export function stableSpecKey(spec: BlockSpec): string {
  const props = spec.props
    ? Object.entries(spec.props)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, v]) => [k, String(v)])
    : [];
  const fluid = spec.fluid
    ? {
        ...(spec.fluid.kind !== undefined ? { kind: spec.fluid.kind } : {}),
        amount: spec.fluid.amount,
        falling: spec.fluid.falling,
        source: spec.fluid.source,
      }
    : null;
  return JSON.stringify({ id: normalizeId(spec.id), props, fluid });
}

export function stableInventoryKey(inv: readonly InvItemStack[]): string {
  const normalized = [...inv]
    .filter((s) => s.count > 0)
    .sort((a, b) => a.invSlot - b.invSlot)
    .map((s) => {
      const m = s.meta;
      const enchants = m?.enchants
        ? Object.entries(m.enchants).sort(([a], [b]) => a.localeCompare(b))
        : undefined;
      return {
        invSlot: s.invSlot,
        item: normalizeId(s.item),
        count: s.count,
        damage: m?.damage ?? 0,
        maxDamage: m?.maxDamage ?? 0,
        ...(m?.customName !== undefined ? { customName: m.customName } : {}),
        ...(m?.potion !== undefined ? { potion: m.potion } : {}),
        ...(enchants && enchants.length > 0 ? { enchants } : {}),
      };
    });
  return JSON.stringify(normalized);
}

const MAX_CACHE_ENTRIES = 2048;

export class ToolCapabilityCache {
  private readonly entries = new Map<string, ToolCapabilityEntry>();

  private cacheKey(dimension: string, pos: Vec3): string {
    return `${dimension}|${key(pos)}`;
  }

  get(
    epoch: number,
    dimension: string,
    pos: Vec3,
    spec: BlockSpec,
    invSig: string,
  ): ToolCapabilityEntry | undefined {
    const entry = this.entries.get(this.cacheKey(dimension, pos));
    if (!entry) return undefined;
    if (entry.epoch !== epoch || entry.dimension !== dimension) return undefined;
    if (entry.blockSig !== stableSpecKey(spec) || entry.invSig !== invSig) return undefined;
    return entry;
  }

  set(entry: ToolCapabilityEntry): void {
    const k = this.cacheKey(entry.dimension, entry.pos);
    this.entries.delete(k);
    this.entries.set(k, entry);
    while (this.entries.size > MAX_CACHE_ENTRIES) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
  }

  invalidatePos(dimension: string, pos: Vec3): void {
    this.entries.delete(this.cacheKey(dimension, pos));
  }

  invalidateInventory(): void {
    this.entries.clear();
  }

  clear(): void {
    this.entries.clear();
  }

  get size(): number {
    return this.entries.size;
  }
}
