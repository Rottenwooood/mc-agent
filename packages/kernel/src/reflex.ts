// Idle reflex (spec §6.1-3): only runs when the lease is idle, preempts at P0,
// executes one deterministic defensive micro-action, and exposes a reflex epoch.

import type { BodyPort, EntityFact, SelfState, Vec3 } from '@mc-agent/schema';
import { isUnknown } from '@mc-agent/schema';
import { dist } from '@mc-agent/world/v2';
import type { WorldStore } from '@mc-agent/world/v2';
import type { AlertMailbox } from './alerts.js';
import type { BodyLease } from './lease.js';

export interface ReflexConfig {
  hostileRadius: number;
  creeperRadius: number;
  criticalHp: number;
  cooldownTicks: number;
}

export const DEFAULT_REFLEX_CONFIG: ReflexConfig = Object.freeze({
  hostileRadius: 6,
  creeperRadius: 4.5,
  criticalHp: 4,
  cooldownTicks: 20,
});

export interface ReflexTicket {
  epoch: number;
  pos: Vec3;
  hp: number;
}

export interface ReflexState {
  epoch: number;
  lastTick: number;
  lastPos: Vec3 | null;
  lastHp: number | null;
}

export class IdleReflex {
  private readonly unsubs: Array<() => void> = [];
  private started = false;
  private stopped = false;
  private lastTriggerTick = -Infinity;
  private state: ReflexState = { epoch: 0, lastTick: -1, lastPos: null, lastHp: null };

  constructor(
    private readonly store: WorldStore,
    private readonly lease: BodyLease,
    private readonly body: BodyPort,
    private readonly alerts: AlertMailbox,
    private readonly cfg: ReflexConfig = DEFAULT_REFLEX_CONFIG,
    private readonly onTrigger?: (state: ReflexState, reason: string) => void,
  ) {}

  start(): void {
    if (this.started || this.stopped) return;
    this.started = true;
    this.unsubs.push(this.store.eventBus.on('self_tick', () => this.assess()));
    this.unsubs.push(this.store.eventBus.on('entity_delta', () => this.assess()));
  }

  stop(): void {
    this.stopped = true;
    for (const unsub of this.unsubs.splice(0)) unsub();
  }

  get current(): ReflexState {
    return this.state;
  }

  ticket(): ReflexTicket {
    const self = this.store.self?.value;
    return {
      epoch: this.state.epoch,
      pos: self?.pos ?? [0, 0, 0],
      hp: self?.hp ?? 0,
    };
  }

  /** True when a reflex happened after the ticket was issued and it moved or cost health. */
  staleSince(ticket: ReflexTicket): boolean {
    if (this.state.epoch <= ticket.epoch) return false;
    const moved = this.state.lastPos !== null && dist(this.state.lastPos, ticket.pos) > 0.2;
    const hurt = this.state.lastHp !== null && this.state.lastHp < ticket.hp;
    return moved || hurt;
  }

  private assess(): void {
    if (this.stopped || !this.lease.idle) return;
    const self = this.store.self?.value;
    if (!self) return;
    const tick = this.store.serverTick;
    if (tick - this.lastTriggerTick < this.cfg.cooldownTicks) return;
    const prevHp = this.state.lastHp;
    this.state = { ...this.state, lastHp: self.hp, lastPos: self.pos, lastTick: tick };
    const reason = this.threat(self, prevHp);
    if (!reason) return;
    this.lastTriggerTick = tick;
    void this.run(reason, self).catch(() => {});
  }

  private threat(self: SelfState, prevHp: number | null): string | null {
    if (self.inLava) return 'lava';
    const feet = this.store.blockAt(self.feetCell);
    if (!isUnknown(feet) && this.store.hazards.isHazard(feet.value)) return 'hazard_block';
    if (self.hp <= this.cfg.criticalHp) return 'critical_hp';
    const entities = this.store.entityList();
    const creeper = entities.find((e) => e.type === 'minecraft:creeper' && dist(e.pos, self.pos) <= this.cfg.creeperRadius);
    if (creeper) return 'creeper_nearby';
    const hostile = entities.find((e) => e.hostile && dist(e.pos, self.pos) <= this.cfg.hostileRadius);
    if (hostile && prevHp !== null && self.hp < prevHp) return 'damaged_with_hostile';
    return null;
  }

  private async run(reason: string, self: SelfState): Promise<void> {
    const tick = this.store.serverTick;
    this.state = {
      epoch: this.state.epoch + 1,
      lastTick: tick,
      lastPos: self.pos,
      lastHp: self.hp,
    };
    this.alerts.push({
      watchId: '_idle_reflex',
      tick,
      policy: 'preempt',
      reason: 'reflex_triggered',
      data: { trigger: reason, pos: self.pos, hp: self.hp },
    });
    this.onTrigger?.(this.state, reason);
    await this.lease.preempt(0, 'reflex_triggered', reason);
    try {
      await this.lease.acquire(0, `idle_reflex:${reason}`, async (signal) => {
        if (self.offHand?.item === 'minecraft:shield' && reason !== 'lava' && reason !== 'hazard_block') {
          await this.body.hand.hold('off', 20, { signal });
          return;
        }
        const nearest = nearestHostile(this.store.entityList(), self.pos);
        if (reason === 'lava' || reason === 'hazard_block') {
          await this.body.motion.steer({ jump: true, forward: true }, 10, { signal });
        } else if (nearest) {
          const away = awayControls(self.pos, nearest, self.yaw);
          await this.body.motion.steer(away, 12, { signal });
        } else {
          await this.body.motion.steer({ jump: true }, 6, { signal });
        }
      });
    } catch {
      /* a newer P0 may have superseded this reflex */
    } finally {
      // stale-intent detection compares the ticket against where the reflex actually left us.
      const now = this.store.self?.value;
      if (now) this.state = { ...this.state, lastPos: now.pos, lastHp: now.hp };
    }
  }
}

function nearestHostile(entities: readonly EntityFact[], from: Vec3): EntityFact | null {
  let best: EntityFact | null = null;
  let bestD = Infinity;
  for (const e of entities) {
    if (!e.hostile) continue;
    const d = dist(e.pos, from);
    if (d < bestD) {
      best = e;
      bestD = d;
    }
  }
  return best;
}

function awayControls(from: Vec3, threat: EntityFact, yaw: number): { forward?: boolean; back?: boolean; left?: boolean; right?: boolean } {
  const dx = from[0] - threat.pos[0];
  const dz = from[2] - threat.pos[2];
  // SelfState.yaw is in degrees; Minecraft yaw 0 looks +Z, with local right +X.
  const rad = yaw * Math.PI / 180;
  const forward = -Math.sin(rad) * dx + Math.cos(rad) * dz;
  const right = Math.cos(rad) * dx + Math.sin(rad) * dz;
  if (Math.abs(forward) >= Math.abs(right)) return forward >= 0 ? { forward: true } : { back: true };
  return right >= 0 ? { right: true } : { left: true };
}
