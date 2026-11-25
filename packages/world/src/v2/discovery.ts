// Sparse, explicitly-stale discovery memory (planning only, never postcondition evidence).

import type { Vec3 } from '@mc-agent/schema';
import { dist, key } from './util.js';

export type DiscoveryKind = 'resource' | 'structure' | 'waypoint' | 'terrain';

export interface DiscoveryEntry {
  id: string;
  kind: DiscoveryKind;
  pos: Vec3;
  label: string;
  source: 'memory' | 'observed';
  observedTick: number;
  /** 0..1 */
  confidence: number;
  stale: boolean;
}

export interface DiscoveryQuery {
  kind?: DiscoveryKind;
  around?: Vec3;
  radius?: number;
  includeStale?: boolean;
}

export class DiscoveryGraph {
  private readonly entries = new Map<string, DiscoveryEntry>();

  record(entry: DiscoveryEntry): void {
    this.entries.set(entry.id, entry);
  }

  query(q: DiscoveryQuery = {}): DiscoveryEntry[] {
    const radius = q.radius ?? 32;
    return [...this.entries.values()].filter((e) => {
      if (!q.includeStale && e.stale) return false;
      if (q.kind && e.kind !== q.kind) return false;
      if (q.around && dist(e.pos, q.around) > radius) return false;
      return true;
    });
  }

  get(id: string): DiscoveryEntry | undefined {
    return this.entries.get(id);
  }

  forget(id: string): void {
    this.entries.delete(id);
  }

  /** Marks entries older than the ttl as stale; they remain queryable when asked. */
  age(tick: number, ttlTicks: number): void {
    for (const e of this.entries.values()) {
      if (tick - e.observedTick > ttlTicks) e.stale = true;
    }
  }

  toModel(): DiscoveryEntry[] {
    return [...this.entries.values()];
  }

  static fromModel(entries: readonly DiscoveryEntry[]): DiscoveryGraph {
    const g = new DiscoveryGraph();
    for (const e of entries) g.entries.set(key(e.pos) + ':' + e.kind + ':' + e.id, e);
    return g;
  }
}
