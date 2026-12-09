// One checkpoint/diff implementation producing the standard WorldDelta (spec §5.1-4).
// All state lives on the instance; no module-level cursors.

import type { ItemStackData, SelfState, Vec3, WorldDelta } from '@mc-agent/schema';
import type { WorldStore } from './store.js';
import type { CheckpointDrop, StateCheckpoint, WorldDiff } from './types.js';
import { dist } from './util.js';

const DROP_RADIUS = 8;

export class StateDiffEngine {
  constructor(private readonly store: WorldStore) {}

  checkpoint(): StateCheckpoint {
    const fresh = this.store.isFresh();
    const self = this.store.self?.value ?? null;
    const inventory = new Map<number, ItemStackData>();
    for (const stack of this.store.inventory?.value ?? []) {
      inventory.set(stack.invSlot, {
        item: stack.item,
        count: stack.count,
        ...(stack.meta ? { meta: stack.meta } : {}),
      });
    }
    const entities = new Map<number, { type: string; hp?: number; pos: Vec3 }>();
    for (const entity of this.store.entities.values()) {
      entities.set(entity.id, {
        type: entity.type,
        pos: entity.pos,
        ...(entity.hp !== undefined ? { hp: entity.hp } : {}),
      });
    }
    const dropsNear = new Map<number, CheckpointDrop>();
    if (self) {
      for (const entity of this.store.entities.values()) {
        if (!entity.itemDrop) continue;
        const d = dist(entity.pos, self.pos);
        if (d > DROP_RADIUS) continue;
        dropsNear.set(entity.id, { item: entity.itemDrop.item, count: entity.itemDrop.count, pos: entity.pos, dist: d });
      }
    }
    return {
      eventSeq: this.store.eventSeq,
      epoch: this.store.streamEpoch,
      fresh,
      tick: this.store.serverTick,
      wallMs: Date.now(),
      self,
      inventory,
      window: this.store.window?.value ?? null,
      entities,
      dropsNear,
    };
  }

  diff(cp: StateCheckpoint): WorldDiff {
    const span = {
      fromTick: cp.tick,
      toTick: this.store.serverTick,
      elapsedMs: Math.max(0, Date.now() - cp.wallMs),
    };
    // An unreadable baseline or end state must not be rendered as "everything changed".
    if (!cp.fresh || !this.store.isFresh()) {
      return {
        span,
        blocks: { changes: [] },
        inventory: { slotDiffs: [], netCounts: {} },
        drops: { spawned: [], remainingNearby: [] },
        entities: { damaged: [], killed: [] },
        self: { hpDelta: 0, foodDelta: 0, airTicksDelta: 0 },
        incomplete: 'stale_recovery',
      };
    }
    const self = this.store.self?.value ?? null;
    const epochChanged = cp.epoch !== this.store.streamEpoch;
    const blocks = this.store.blockChangesSince(epochChanged ? -1 : cp.eventSeq);
    const inventory = this._inventoryDiff(cp);
    const window = this._windowDiff(cp);
    const drops = this._drops(cp, self);
    const entities = this._entityDiff(cp);
    const out: WorldDiff = {
      span,
      blocks: {
        changes: blocks.changes.map((c) => ({
          pos: c.pos,
          before: c.before,
          after: c.after,
          ...(c.actor !== undefined ? { actor: c.actor } : {}),
        })),
        ...(blocks.truncated || epochChanged
          ? {
              truncated: blocks.truncated ?? {
                total: blocks.changes.length,
                summary: blocks.changes.reduce<Record<string, number>>((acc, c) => {
                  const k = `${c.before.id}->${c.after.id}`;
                  acc[k] = (acc[k] ?? 0) + 1;
                  return acc;
                }, {}),
              },
            }
          : {}),
      },
      inventory,
      ...(window ? { window } : {}),
      drops,
      entities,
      self: this._selfDiff(cp.self, self),
    };
    if (!epochChanged && cp.self?.dimension === self?.dimension) {
      const messages = this.store.messagesSince(cp.eventSeq, cp.tick);
      if (messages.length) out.systemMessages = messages;
    }
    if (epochChanged || out.blocks.truncated) out.incomplete = 'evidence_gap';
    return out;
  }

  private _inventoryDiff(cp: StateCheckpoint): WorldDelta['inventory'] {
    const before = cp.inventory;
    const after = new Map<number, ItemStackData>();
    for (const stack of this.store.inventory?.value ?? []) {
      after.set(stack.invSlot, {
        item: stack.item,
        count: stack.count,
        ...(stack.meta ? { meta: stack.meta } : {}),
      });
    }
    const slotDiffs: WorldDelta['inventory']['slotDiffs'] = [];
    const slots = new Set([...before.keys(), ...after.keys()]);
    for (const slot of [...slots].sort((a, b) => a - b)) {
      const a = before.get(slot);
      const b = after.get(slot);
      if (sameStack(a ?? null, b ?? null)) continue;
      slotDiffs.push({ invSlot: slot, before: a ?? null, after: b ?? null });
    }
    const netBefore = new Map<string, number>();
    for (const stack of before.values()) netBefore.set(stack.item, (netBefore.get(stack.item) ?? 0) + stack.count);
    const netAfter = new Map<string, number>();
    for (const stack of after.values()) netAfter.set(stack.item, (netAfter.get(stack.item) ?? 0) + stack.count);
    const netCounts: Record<string, number> = {};
    for (const item of new Set([...netBefore.keys(), ...netAfter.keys()])) {
      const delta = (netAfter.get(item) ?? 0) - (netBefore.get(item) ?? 0);
      if (delta !== 0) netCounts[item] = delta;
    }
    return { slotDiffs, netCounts };
  }

  private _windowDiff(cp: StateCheckpoint): WorldDelta['window'] | undefined {
    const after = this.store.window?.value;
    if (!after && !cp.window) return undefined;
    const before = cp.window;
    const slotDiffs: NonNullable<WorldDelta['window']>['slotDiffs'] = [];
    if (after && before && after.windowId === before.windowId) {
      const beforeSlots = new Map(before.slots.map((s) => [s.menuSlot, s.stack]));
      const afterSlots = new Map(after.slots.map((s) => [s.menuSlot, s.stack]));
      for (const slot of new Set([...beforeSlots.keys(), ...afterSlots.keys()])) {
        const a = beforeSlots.get(slot) ?? null;
        const b = afterSlots.get(slot) ?? null;
        if (sameStack(a, b)) continue;
        slotDiffs.push({ menuSlot: slot, before: a, after: b });
      }
      if (slotDiffs.length === 0 && !sameStack(before.carried, after.carried)) {
        slotDiffs.push({ menuSlot: -999, before: before.carried, after: after.carried });
      }
    }
    if (!after) return undefined;
    return {
      windowId: after.windowId,
      type: after.type,
      slotDiffs,
      ...(after.furnace ? { furnace: after.furnace } : {}),
    };
  }

  private _drops(cp: StateCheckpoint, self: SelfState | null): WorldDelta['drops'] {
    const spawned: WorldDelta['drops']['spawned'] = [];
    const remainingNearby: WorldDelta['drops']['remainingNearby'] = [];
    for (const entity of this.store.entities.values()) {
      if (!entity.itemDrop) continue;
      const d = self ? dist(entity.pos, self.pos) : Infinity;
      if (d <= DROP_RADIUS) {
        remainingNearby.push({ id: entity.id, item: entity.itemDrop.item, count: entity.itemDrop.count, pos: entity.pos, dist: d });
      }
      // A drop that was already known at the checkpoint but merely walked into 8 blocks
      // is not a spawn: compare against the whole known entity baseline, not dropsNear.
      if (!cp.entities.has(entity.id) && d <= DROP_RADIUS) {
        spawned.push({ id: entity.id, item: entity.itemDrop.item, count: entity.itemDrop.count, pos: entity.pos });
      }
    }
    remainingNearby.sort((a, b) => a.dist - b.dist);
    return { spawned, remainingNearby };
  }

  private _entityDiff(cp: StateCheckpoint): WorldDelta['entities'] {
    const damaged: WorldDelta['entities']['damaged'] = [];
    const killed: WorldDelta['entities']['killed'] = [];
    for (const entity of this.store.entities.values()) {
      if (entity.type === 'minecraft:item') continue;
      const before = cp.entities.get(entity.id);
      if (before && entity.hp !== undefined && before.hp !== undefined && entity.hp < before.hp) {
        damaged.push({ id: entity.id, type: entity.type, hpDelta: entity.hp - before.hp });
      }
    }
    for (const [id, before] of cp.entities) {
      if (before.type === 'minecraft:item') continue;
      const now = this.store.entities.get(id);
      if (now) continue;
      // Range exit and death are indistinguishable in entity_delta.removed; only a
      // removal whose last known hp was already <= 0 is reported as a kill.
      const gone = this.store.removedEntities.get(id);
      if (gone?.hp !== undefined && gone.hp <= 0) {
        killed.push({ id, type: gone.type, pos: gone.pos });
      }
    }
    return { damaged, killed };
  }

  private _selfDiff(before: SelfState | null, after: SelfState | null): WorldDelta['self'] {
    const out: WorldDelta['self'] = {
      hpDelta: (after?.hp ?? 0) - (before?.hp ?? 0),
      foodDelta: (after?.food ?? 0) - (before?.food ?? 0),
      airTicksDelta: (after?.airTicks ?? 0) - (before?.airTicks ?? 0),
    };
    if (before && after) {
      if (dist(before.pos, after.pos) > 0.05) {
        out.movedFrom = before.pos;
        out.movedTo = after.pos;
      }
      const heldBefore = before.mainHand?.item ?? null;
      const heldAfter = after.mainHand?.item ?? null;
      if (heldBefore !== heldAfter) out.heldChanged = { before: heldBefore, after: heldAfter };
    }
    return out;
  }
}

function sameStack(a: ItemStackData | null, b: ItemStackData | null): boolean {
  if (a === null || b === null) return a === b;
  return a.item === b.item && a.count === b.count && JSON.stringify(a.meta ?? {}) === JSON.stringify(b.meta ?? {});
}
