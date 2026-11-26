// Controllable BodyPort double for kernel tests.

import type {
  AbortOpts,
  BodyPort,
  BodyState,
  ClickMode,
  ConnectOptions,
  ControlFlags,
  Face,
  Hand,
  Receipt,
  Vec3,
} from '@mc-agent/schema';

const ok: Receipt = { accepted: true, code: 'ok' };

export class FakeBodyPort implements BodyPort {
  readonly calls: string[] = [];
  readonly steerControls: ControlFlags[] = [];
  readonly mineFaces: Face[] = [];
  stopCalls = 0;
  stopGate: Promise<void> | null = null;
  stopError: Error | null = null;
  signal: AbortSignal | undefined;
  delayMs = 0;
  holdOpen = false;
  private releases: Array<() => void> = [];

  private async done(opts?: AbortOpts, call = ''): Promise<Receipt> {
    this.calls.push(call);
    this.signal = opts?.signal;
    if (this.holdOpen) {
      await new Promise<void>((resolve) => {
        this.releases.push(resolve);
        opts?.signal?.addEventListener('abort', () => resolve(), { once: true });
      });
    }
    if (this.delayMs > 0) await new Promise((r) => setTimeout(r, this.delayMs));
    return opts?.signal?.aborted ? { accepted: true, code: 'cancelled' } : ok;
  }

  release(): void {
    for (const r of this.releases.splice(0)) r();
  }

  readonly motion: BodyPort['motion'] = {
    aim: async (target) => this.done(undefined, 'aim'),
    steer: async (controls: ControlFlags, maxTicks: number, opts?: AbortOpts) => {
      this.steerControls.push({ ...controls });
      return this.done(opts, 'steer');
    },
    walk: async (pos: Vec3, opts) => this.done(opts, 'walk'),
    track: async (entityId: number, maxTicks: number, opts?: AbortOpts) => this.done(opts, 'track'),
    stop: async () => {
      this.stopCalls += 1;
      this.release();
      if (this.stopGate) await this.stopGate;
      if (this.stopError) throw this.stopError;
    },
  };

  readonly hand: BodyPort['hand'] = {
    select: async (slot: number) => this.done(undefined, 'select'),
    mine: async (pos: Vec3, face: Face, opts?: AbortOpts) => {
      this.mineFaces.push(face);
      return this.done(opts, 'mine');
    },
    useBlock: async (pos: Vec3, face: Face, opts?: { hitUv?: [number, number]; hand?: Hand; sneak?: boolean }) => this.done(undefined, 'useBlock'),
    useEntity: async (entityId: number, opts?: { hand?: Hand; sneak?: boolean }) => this.done(undefined, 'useEntity'),
    attack: async (entityId: number) => this.done(undefined, 'attack'),
    hold: async (hand: Hand, maxTicks: number, opts?: AbortOpts) => this.done(opts, 'hold'),
  };

  readonly window: BodyPort['window'] = {
    click: async (menuSlot: number, mode: ClickMode, hotbar?: number) => this.done(undefined, 'click'),
    button: async (buttonId: number) => this.done(undefined, 'button'),
    rename: async (text: string) => this.done(undefined, 'rename'),
    trade: async (index: number) => this.done(undefined, 'trade'),
    close: async () => this.done(undefined, 'close'),
  };

  readonly session: BodyPort['session'] = {
    state: async (): Promise<BodyState> => ({ connected: true, sessionControllable: true, backend: 'mineflayer' }),
    join: async (opts?: ConnectOptions) => this.done(undefined, 'join'),
    leave: async () => this.done(undefined, 'leave'),
    respawn: async () => this.done(undefined, 'respawn'),
    chat: async (message: string) => this.done(undefined, 'chat'),
    command: async (cmd: string) => this.done(undefined, 'command'),
  };
}
