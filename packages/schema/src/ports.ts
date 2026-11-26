// Body/world ports (spec §3.3, §3.6). Adapters implement these; no policy lives here.

import type { Face, Hand, Vec3 } from './core.js';

/** The seven click modes both backends support natively (spec §3.3). */
export const CLICK_MODES = Object.freeze([
  'left', 'right', 'shift_left', 'shift_right', 'swap_hotbar', 'drop_one', 'drop_stack',
] as const);
export type ClickMode = (typeof CLICK_MODES)[number];

export interface ControlFlags {
  forward?: boolean;
  back?: boolean;
  left?: boolean;
  right?: boolean;
  jump?: boolean;
  sprint?: boolean;
  sneak?: boolean;
}

export const RECEIPT_CODES = Object.freeze([
  'ok', 'cancelled', 'blocked_by', 'out_of_reach', 'no_path',
  'stalled', 'invalid_window', 'busy', 'error',
] as const);
export type ReceiptCode = (typeof RECEIPT_CODES)[number];

export interface Receipt {
  accepted: boolean;
  code?: ReceiptCode;
  detail?: string;
  blocker?: { pos: Vec3; block?: string };
}

export interface ConnectOptions {
  host?: string;
  port?: number;
  username?: string;
  version?: string;
}

export interface BodyState {
  connected: boolean;
  /** Whether the program may join/leave; unrelated to whether the body can be driven. */
  sessionControllable: boolean;
  backend: 'mineflayer' | 'client-mod';
  server?: string;
  username?: string;
}

export interface AbortOpts {
  signal?: AbortSignal;
}

/** Window actions bind the menu identity they were authorized against at the execution point. */
export interface WindowOpOpts extends AbortOpts {
  expectedWindowId?: number;
}

export interface BodyPort {
  readonly motion: {
    aim(target: { yaw: number; pitch: number } | { pos: Vec3 }): Promise<Receipt>;
    steer(controls: ControlFlags, maxTicks: number, opts?: AbortOpts): Promise<Receipt>;
    /** Pure walking: canDig=false, canPlace=false; fails fast with no_path. */
    walk(pos: Vec3, opts: { range: number; maxNodes?: number; thinkTimeoutMs?: number; signal?: AbortSignal }): Promise<Receipt>;
    /** 20Hz closed-loop aim at the entity centre; ends on maxTicks, target loss, signal or stop(). */
    track(entityId: number, maxTicks: number, opts?: AbortOpts): Promise<Receipt>;
    /** Highest priority 1-tick hard stop: keys, pathing, digging, item use, pending tasks. */
    stop(): Promise<void>;
  };
  // Both backends bind the view first and enforce strict line of sight; no wall mining, no digging through blockers.
  readonly hand: {
    select(slot: number): Promise<Receipt>;
    mine(pos: Vec3, face: Face, opts?: AbortOpts): Promise<Receipt>;
    useBlock(pos: Vec3, face: Face, opts?: { hitUv?: [number, number]; hand?: Hand; sneak?: boolean }): Promise<Receipt>;
    useEntity(entityId: number, opts?: { hand?: Hand; sneak?: boolean }): Promise<Receipt>;
    attack(entityId: number): Promise<Receipt>;
    hold(hand: Hand, maxTicks: number, opts?: AbortOpts): Promise<Receipt>;
  };
  // 1:1 vanilla container protocol. Ordinary slots wait at most 1 tick; result slots wait for an update or time out.
  // Authoritative confirmation comes from the server window_changed / inventory_changed frames (spec §2.1-6).
  readonly window: {
    click(menuSlot: number, mode: ClickMode, hotbar?: number, opts?: WindowOpOpts): Promise<Receipt>;
    button(buttonId: number, opts?: WindowOpOpts): Promise<Receipt>;
    rename(text: string, opts?: WindowOpOpts): Promise<Receipt>;
    trade(index: number, opts?: WindowOpOpts): Promise<Receipt>;
    /** Sends the close packet only, zero policy; cursor handling lives in L1 body.window.close. */
    close(opts?: WindowOpOpts): Promise<Receipt>;
  };
  readonly session: {
    state(): Promise<BodyState>;
    /** Non-controllable backends return { accepted: false, code: 'error', detail: 'session not controllable' }. */
    join(opts?: ConnectOptions): Promise<Receipt>;
    leave(): Promise<Receipt>;
    respawn(): Promise<Receipt>;
    chat(message: string): Promise<Receipt>;
    command(cmd: string): Promise<Receipt>;
  };
}
