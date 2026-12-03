// Event-driven progress watchdog (spec §6.1-4). No timers; only WorldStore frames count.
// It may only end the step it was attached to; the step owner owns the physical stop.

import type { Vec3 } from '@mc-agent/schema';
import { dist } from '@mc-agent/world/v2';
import type { WorldStore } from '@mc-agent/world/v2';

export type WatchdogMode = 'motion' | 'mine' | 'window' | 'generic';

export interface WatchdogOptions {
  stallTicks: number;
  maxTicks: number;
  mode: WatchdogMode;
  /** Mine anchor; block disappearance or a change at this cell counts as progress. */
  target?: Vec3;
  /** End the attached step; the owner is responsible for the physical stop and its ack. */
  expire: (reason: 'stalled' | 'budget_exceeded', detail: string) => void;
  onProgress?: () => void;
}

export class ProgressWatchdog {
  constructor(
    private readonly store: WorldStore,
    private readonly opts: WatchdogOptions,
  ) {}

  attach(controller: AbortController): () => void {
    const startTick = this.store.serverTick;
    let lastProgressTick = startTick;
    let anchorPos: Vec3 | undefined = this.store.self?.value.pos;
    let lastWindow = this.store.window?.value;
    let lastInventory = this.store.inventory?.value;
    let done = false;
    const unsubs: Array<() => void> = [];

    const fail = (reason: 'stalled' | 'budget_exceeded', detail: string): void => {
      if (done || controller.signal.aborted) return;
      done = true;
      this.opts.expire(reason, detail);
    };

    const progress = (serverTick: number): void => {
      lastProgressTick = serverTick;
      if (!controller.signal.aborted && this.store.isFresh()) this.opts.onProgress?.();
    };
    const tick = (serverTick: number): void => {
      if (done) return;
      if (serverTick - startTick > this.opts.maxTicks) {
        fail('budget_exceeded', `${serverTick - startTick} ticks > ${this.opts.maxTicks}`);
        return;
      }
      // Mining has no intermediate block evidence until the break is observed. Treating
      // unfinished work as a stall would abort valid slow digs; keep only the hard maxTicks.
      if (this.opts.mode !== 'mine' && serverTick - lastProgressTick > this.opts.stallTicks) {
        fail('stalled', `${serverTick - lastProgressTick} ticks without progress (${this.opts.mode})`);
      }
    };

    unsubs.push(
      this.store.eventBus.on('self_tick', (f) => {
        if (done) return;
        if (this.opts.mode === 'motion') {
          const pos = f.self.pos;
          if (!anchorPos || dist(pos, anchorPos) >= 0.45) {
            anchorPos = pos;
            progress(f.tick);
          }
        } else if (this.opts.mode === 'mine' && this.opts.target && this.store.isFresh()) {
          const block = this.store.blockAt(this.opts.target);
          if (block && 'value' in block && block.value.id === 'minecraft:air' && lastProgressTick === startTick) progress(f.tick);
        } else if (this.opts.mode === 'generic') {
          lastProgressTick = f.tick;
        }
        tick(f.tick);
      }),
    );

    if (this.opts.mode === 'motion' || this.opts.mode === 'generic') {
      unsubs.push(
        this.store.eventBus.on('block_changed', (f) => {
          if (done || !this.opts.target) return;
          if (f.pos[0] === this.opts.target[0] && f.pos[1] === this.opts.target[1] && f.pos[2] === this.opts.target[2]) {
            progress(f.tick);
          }
          tick(f.tick);
        }),
      );
    }

    if (this.opts.mode === 'mine' || this.opts.mode === 'generic') {
      unsubs.push(
        this.store.eventBus.on('block_changed', (f) => {
          if (done) return;
          if (!this.opts.target || (f.pos[0] === this.opts.target[0] && f.pos[1] === this.opts.target[1] && f.pos[2] === this.opts.target[2])) {
            if (this.opts.target) progress(f.tick);
            else lastProgressTick = f.tick;
          }
          tick(f.tick);
        }),
      );
    }

    if (this.opts.mode === 'window' || this.opts.mode === 'generic') {
      unsubs.push(
        this.store.eventBus.on('window_changed', (f) => {
          if (done) return;
          if (!lastWindow || JSON.stringify(f.window) !== JSON.stringify(lastWindow)) {
            lastWindow = f.window;
            progress(f.tick);
          }
          tick(f.tick);
        }),
      );
      unsubs.push(
        this.store.eventBus.on('inventory_changed', (f) => {
          if (done) return;
          const now = this.store.inventory?.value;
          if (lastInventory === undefined || JSON.stringify(now) !== JSON.stringify(lastInventory)) {
            lastInventory = now;
            progress(f.tick);
          }
          tick(f.tick);
        }),
      );
    }

    return () => {
      done = true;
      for (const unsub of unsubs.splice(0)) unsub();
    };
  }
}
