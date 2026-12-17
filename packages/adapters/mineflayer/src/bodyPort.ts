// Thin Mineflayer BodyPort (spec §4.3). No L1 policy: only player-legal primitives.
// Strict LOS for mining, pure walking (canDig=false), 7 native click modes, 1-tick stop.

import { once } from 'node:events';
import mineflayer from 'mineflayer';
import pathfinderPkg from 'mineflayer-pathfinder';
import mcDataFactory from 'minecraft-data';
import vec3 from 'vec3';
import type {
  AbortOpts,
  BodyPort,
  BodyState,
  ClickMode,
  ConnectOptions,
  ControlFlags,
  Face,
  Hand,
  HoldAimTarget,
  HoldOpts,
  Receipt,
  ResolvedWalkProfile,
  TrackAimOpts,
  Vec3,
  WindowOpOpts,
} from '@mc-agent/schema';
import { DEFAULT_WALK_PROFILE, MOTION_STREAM_GRACE_MS, predictInterceptPoint, resolveWalkProfile, resolveWalkSearch } from '@mc-agent/schema';

/* eslint-disable @typescript-eslint/no-explicit-any */
const { pathfinder, Movements, goals } = pathfinderPkg as any;
const V = (p: Vec3): any => new (vec3 as any)(p[0], p[1], p[2]);
const FACE_VEC: Record<Face, Vec3> = {
  north: [0, 0, -1], south: [0, 0, 1], east: [1, 0, 0], west: [-1, 0, 0], up: [0, 1, 0], down: [0, -1, 0],
};
const FACE_NUM: Record<Face, number> = { down: 0, up: 1, north: 2, south: 3, west: 4, east: 5 };
const MODE: Record<ClickMode, { button: number; mode: number }> = {
  left: { button: 0, mode: 0 },
  right: { button: 1, mode: 0 },
  shift_left: { button: 0, mode: 1 },
  shift_right: { button: 1, mode: 1 },
  swap_hotbar: { button: 0, mode: 2 },
  drop_one: { button: 0, mode: 4 },
  drop_stack: { button: 1, mode: 4 },
};

export interface MineflayerBodyOptions {
  host?: string;
  port?: number;
  username?: string;
  version?: string;
}

const ok = (detail?: string): Receipt => ({ accepted: true, code: 'ok', ...(detail ? { detail } : {}) });
const no = (code: NonNullable<Receipt['code']>, detail?: string): Receipt => ({ accepted: false, code, ...(detail ? { detail } : {}) });
const cancelled = (): Receipt => ({ accepted: true, code: 'cancelled' });


function nativeWindow(bot: any): any {
  // Window 0 is represented by bot.inventory with currentWindow === null.
  return bot.currentWindow ?? bot.inventory;
}

function windowGuard(bot: any, opts?: WindowOpOpts, boundWindowId?: number): Receipt | null {
  if (opts?.signal?.aborted) return cancelled();
  const expected = opts?.expectedWindowId ?? boundWindowId;
  const current = nativeWindow(bot);
  if (expected !== undefined && current?.id !== expected) {
    return no('invalid_window', `window ${current?.id ?? 'closed'} is not ${expected}`);
  }
  return null;
}


export class MineflayerBodyAdapter implements BodyPort {
  private bot: any = null;
  private opts: MineflayerBodyOptions;
  /** Internal stop controllers for pending motion/hand calls (body.motion.stop must cancel them). */
  private readonly active = new Set<AbortController>();

  constructor(opts: MineflayerBodyOptions = {}) {
    this.opts = { ...opts };
  }

  get ready(): boolean {
    return this.bot !== null && this.bot.entity != null;
  }

  private endpoint(o: MineflayerBodyOptions = this.opts): { host: string; port: number; username: string; version: string } {
    return {
      host: o.host ?? process.env.MC_HOST ?? '127.0.0.1',
      port: o.port ?? Number(process.env.MC_PORT ?? 25565),
      username: o.username ?? process.env.MC_USER ?? 'Bot',
      version: o.version ?? process.env.MC_VERSION ?? '1.20.1',
    };
  }

  readonly motion: BodyPort['motion'] = {
    aim: async (target) => {
      const bot = this.b();
      try {
        if ('yaw' in target) {
          const { yaw, pitch } = mineflayerLookAngles(target.yaw, target.pitch);
          await bot.look(yaw, pitch, true);
        } else {
          await bot.lookAt(V(target.pos), true);
        }
        return ok();
      } catch (e) {
        return no('error', msg(e));
      }
    },
    steer: async (controls, maxTicks, opts) => {
      if (opts?.signal?.aborted) return cancelled();
      const op = this.begin(opts?.signal);
      try {
        this.applyControls(controls);
        const aborted = await sleep(maxTicks * 50, op.signal);
        return aborted ? cancelled() : ok();
      } finally {
        this.applyControls({});
        op.end();
      }
    },
    stream: async (request, opts) => {
      const op = this.begin(opts.signal);
      if (this.streamTail) clearTimeout(this.streamTail);
      this.streamTail = undefined;
      const bot = this.b();
      const rad = Math.PI / 180;
      try {
        for (const chunk of request.chunks) {
          if (op.signal.aborted) return cancelled();
          if (chunk.slot !== undefined) bot.setQuickBarSlot(chunk.slot);
          this.applyControls(chunk.keys);
          for (let i = 0; i < chunk.ticks; i += 1) {
            if (chunk.aim) {
              const aim = chunk.aim;
              const entity = 'entityId' in aim ? bot.entities[aim.entityId] : undefined;
              const point = 'pos' in aim ? V(aim.pos) : entity?.position.offset(0, entity.height / 2, 0);
              if (!point) return no('out_of_reach', 'stream target unavailable');
              await bot.lookAt(point, true);
              if (op.signal.aborted) return cancelled();
            } else if (chunk.yawDelta || chunk.pitchDelta) {
              void bot.look(bot.entity.yaw - (chunk.yawDelta ?? 0) * rad / chunk.ticks,
                Math.max(-Math.PI / 2, Math.min(Math.PI / 2, bot.entity.pitch - (chunk.pitchDelta ?? 0) * rad / chunk.ticks)), true)
                .catch(() => {});
            }
            if (chunk.press && i === 0) this.updateStreamHand('none');
            this.updateStreamHand(chunk.press && i > 0 ? 'none' : chunk.hand ?? 'none', chunk.press);
            if (!await physicsTick(bot, op.signal)) {
              return op.signal.aborted ? cancelled() : no('stalled', 'physics tick timed out');
            }
          }
        }
        if (request.holdTail) this.streamTail = setTimeout(() => this.hardStop(), MOTION_STREAM_GRACE_MS);
        return ok();
      } catch (error) {
        return no('error', msg(error));
      } finally {
        if (!this.streamTail) this.hardStop();
        op.end();
      }
    },
    walk: async (pos, opts) => {
      const bot = this.b();
      if (opts.signal?.aborted) return cancelled();
      let profile: ResolvedWalkProfile;
      let search: { maxNodes: number; thinkTimeoutMs: number };
      try {
        profile = resolveWalkProfile(opts.profile);
        search = resolveWalkSearch(opts);
      } catch (e) {
        return no('error', msg(e));
      }
      const op = this.begin(opts.signal);
      try {
        this.strictMovements(bot, profile);
        const goal = new goals.GoalNear(pos[0], pos[1], pos[2], Math.max(0, Math.floor(opts.range)));
        const paths = bot.pathfinder.getPathFromTo(bot.pathfinder.movements, bot.entity.position, goal, {
          timeout: search.thinkTimeoutMs,
        });
        let pre = paths.next().value?.result;
        while (pre?.status === 'partial') {
          await sleep(0, op.signal);
          pre = paths.next().value?.result;
        }
        if (!pre || pre.status !== 'success') return no('no_path', `path status ${pre?.status ?? 'none'}`);
        if (op.signal.aborted) return cancelled();
        await raceOp(bot.pathfinder.goto(goal), op.signal, () => this.hardStop());
        if (op.signal.aborted) return cancelled();
        // Some mineflayer-pathfinder versions resolve goto with an empty path even when the
        // final replan failed, or on the first airborne tick of a step-down. Wait briefly for
        // gravity to settle before checking physical arrival.
        for (let i = 0; i < 12 && bot.entity?.onGround === false && !op.signal.aborted; i += 1) {
          await sleep(50, op.signal);
        }
        if (op.signal.aborted) return cancelled();
        const p = bot.entity.position;
        const tol = Math.max(0, opts.range) + 0.75;
        const cx = Math.floor(pos[0]) + 0.5;
        const cz = Math.floor(pos[2]) + 0.5;
        const reached = Math.hypot(p.x - pos[0], p.y - pos[1], p.z - pos[2]) <= tol
          || Math.hypot(p.x - cx, p.y - pos[1], p.z - cz) <= tol;
        if (!reached) {
          this.hardStop();
          return no('no_path', 'did not reach target');
        }
        return ok();
      } catch (e) {
        if (op.signal.aborted) return cancelled();
        return no('no_path', msg(e));
      } finally {
        op.end();
      }
    },
    track: async (entityId, maxTicks, opts?: TrackAimOpts) => {
      if (opts?.signal?.aborted) return cancelled();
      const bot = this.b();
      const op = this.begin(opts?.signal);
      try {
        const end = Date.now() + maxTicks * 50;
        while (Date.now() < end) {
          if (op.signal.aborted) return cancelled();
          const e = bot.entities[entityId];
          if (!e) return no('out_of_reach', 'track target unavailable');
          await aimMineflayerAt(bot, e, opts);
          const aborted = await sleep(50, op.signal);
          if (aborted) return cancelled();
        }
        return ok();
      } finally {
        op.end();
      }
    },
    stop: async () => {
      for (const ctl of this.active) ctl.abort();
      this.hardStop();
    },
  };

  readonly hand: BodyPort['hand'] = {
    select: async (slot) => {
      const bot = this.b();
      if (!Number.isInteger(slot) || slot < 0 || slot > 8) return no('error', 'slot must be 0..8');
      if (bot.quickBarSlot === slot) {
        // Re-sync held slot packet if Mineflayer cached state drifted from server inventory.
        bot._client?.write?.('held_item_slot', { slotId: slot });
        bot.updateHeldItem?.();
      } else {
        bot.setQuickBarSlot(slot);
      }
      return ok();
    },
    mine: async (pos, face, opts) => {
      const bot = this.b();
      if (opts?.signal?.aborted) return cancelled();
      const op = this.begin(opts?.signal);
      try {
        const block = bot.blockAt(V(pos));
        if (!block) return no('error', 'no block at position');
        const target = block.position;
        const direction = FACE_VEC[face];
        const checkLos = (): { faceCenter: any; blocker?: any } => {
          const faceCenter = target.offset(0.5 + direction[0] * 0.5, 0.5 + direction[1] * 0.5, 0.5 + direction[2] * 0.5);
          const eye = bot.entity.position.offset(0, bot.entity.eyeHeight ?? 1.62, 0);
          const dir = faceCenter.minus(eye);
          if (dir.norm() > 4.5) return { faceCenter, blocker: { pos: [target.x, target.y, target.z], block: 'out_of_reach' } };
          dir.normalize();
          // Prismarine WorldSync only fills face/intersect on its default branch. Supplying a
          // matcher returns the block without the face, so use the same default intersection
          // that will also supply the face sent to dig.
          const hit = bot.world.raycast(eye, dir, 4.5);
          if (!hit || !hit.position.equals(target)) {
            return {
              faceCenter,
              blocker: hit ? { pos: [hit.position.x, hit.position.y, hit.position.z], block: hit.name } : { pos: [target.x, target.y, target.z], block: 'no_hit' },
            };
          }
          if (hit.face !== FACE_NUM[face]) {
            return {
              faceCenter,
              blocker: { pos: [target.x, target.y, target.z], block: `wrong_face:${String(hit.face)}` },
            };
          }
          return { faceCenter };
        };
        let los = checkLos();
        if (los.blocker) {
          return { accepted: false, code: los.blocker.block === 'out_of_reach' ? 'out_of_reach' : 'blocked_by', detail: 'first LOS hit is not the target', blocker: los.blocker };
        }
        if (bot.digTime(block) === Infinity) {
          return {
            accepted: false, code: 'blocked_by', detail: `${block.name} cannot be broken`,
            blocker: { pos, block: block.name },
          };
        }
        await bot.lookAt(los.faceCenter, true);
        await sleep(50, op.signal);
        if (op.signal.aborted) return cancelled();
        // The first collision hit is the physical guard; re-confirm it immediately before
        // the destructive call so a stale pre-aim observation cannot tunnel through.
        los = checkLos();
        if (los.blocker) {
          return { accepted: false, code: los.blocker.block === 'out_of_reach' ? 'out_of_reach' : 'blocked_by', detail: 'LOS changed before dig', blocker: los.blocker };
        }
        await raceOp(bot.dig(block, true, V(direction)), op.signal, () => {
          try { bot.stopDigging(); } catch { /* ignore */ }
        });
        return op.signal.aborted ? cancelled() : ok();
      } catch (e) {
        if (op.signal.aborted) return cancelled();
        return no('error', msg(e));
      } finally {
        op.end();
      }
    },
    useBlock: async (pos, face, opts) => {
      const bot = this.b();
      if (opts?.signal?.aborted) return cancelled();
      const block = bot.blockAt(V(pos));
      if (!block) return no('error', 'no block at position');
      const op = this.begin(opts?.signal);
      const direction = FACE_VEC[face];
      const cursor = blockCursor(face, opts?.hitUv ?? [0.5, 0.5]);
      const oldSneak = Boolean((bot as any).controlState?.sneak);
      try {
        if (opts?.sneak) bot.setControlState('sneak', true);
        await raceOp(
          // Forced look resolves before Mineflayer's movement loop sends its rotation.
          bot.lookAt(block.position.offset(...cursor), !opts?.hitUv),
          op.signal,
          () => {},
          { timeoutMs: 3000, label: 'use_block.lookAt' },
        );
        if (op.signal.aborted) return cancelled();
        // activateBlock re-aims at the block center, changing the simulated placement yaw/pitch.
        const hand = opts?.hand === 'off' ? 1 : 0;
        if (!(opts?.hitUv || hand) || !sendUseBlock(bot, block, face, cursor, hand)) {
          if (hand) return no('error', 'offhand block interaction unsupported by this version');
          await raceOp(
            bot.activateBlock(block, V(direction), V(cursor)),
            op.signal,
            () => {},
            { timeoutMs: 5000, label: 'use_block.activate' },
          );
        }
        return op.signal.aborted ? cancelled() : ok();
      } catch (e) {
        if (op.signal.aborted) return cancelled();
        return no('error', msg(e));
      } finally {
        if (opts?.sneak) {
          try { bot.setControlState('sneak', oldSneak); } catch { /* ignore */ }
        }
        op.end();
      }
    },
    useEntity: async (entityId, opts) => {
      const bot = this.b();
      if (opts?.signal?.aborted) return cancelled();
      const e = bot.entities[entityId];
      if (!e) return no('error', 'entity not found');
      const op = this.begin(opts?.signal);
      const oldSneak = Boolean((bot as any).controlState?.sneak);
      try {
        if (opts?.sneak) bot.setControlState('sneak', true);
        if (typeof bot.lookAt === 'function' && e.position) {
          const targetPos = typeof e.position.offset === 'function'
            ? e.position.offset(0, (e.height ?? 1.8) * 0.5, 0)
            : e.position;
          await raceOp(
            bot.lookAt(targetPos, true),
            op.signal,
            () => {},
            { timeoutMs: 3000, label: 'use_entity.lookAt' },
          );
          if (op.signal.aborted) return cancelled();
        }
        if (opts?.hand === 'off') {
          bot._client.write('use_entity', {
            target: e.id,
            mouse: 2,
            x: 0,
            y: 0,
            z: 0,
            hand: 1,
            sneaking: !!opts?.sneak,
            location: new (vec3 as any)(0, 0, 0),
          });
        } else {
          bot.useOn(e);
        }
        return op.signal.aborted ? cancelled() : ok();
      } catch (err) {
        if (op.signal.aborted) return cancelled();
        return no('error', msg(err));
      } finally {
        if (opts?.sneak) {
          try { bot.setControlState('sneak', oldSneak); } catch { /* ignore */ }
        }
        op.end();
      }
    },
    attack: async (entityId) => {
      const bot = this.b();
      const e = bot.entities[entityId];
      try {
        if (e) {
          await bot.lookAt(e.position.offset(0, (e.height ?? 1.8) * 0.5, 0), true);
          bot.attack(e);
          return ok();
        }
        // Multi-part boss sub-entity (e.g. EnderDragonPart) is authoritative on the server even though
        // Mineflayer only indexes the parent entity in bot.entities.
        bot._client.write('use_entity', {
          target: entityId,
          mouse: 1,
          sneaking: Boolean((bot as any).controlState?.sneak),
        });
        bot.swingArm('right');
        return ok();
      } catch (err) {
        return no('error', msg(err));
      }
    },
    hold: async (hand, maxTicks, opts?: HoldOpts) => {
      const bot = this.b();
      if (opts?.signal?.aborted) return cancelled();
      const op = this.begin(opts?.signal);
      try {
        const aim = opts?.aim;
        if (aim) {
          await applyMineflayerHoldAim(bot, aim);
          // Let Mineflayer's physics loop flush the updated yaw/pitch packet to the server before use_item.
          const lookAborted = await sleep(60, op.signal);
          if (lookAborted) return cancelled();
        }
        bot.activateItem(hand === 'off');
        if (!aim) {
          const aborted = await sleep(maxTicks * 50, op.signal);
          return aborted ? cancelled() : ok();
        }
        const end = Date.now() + maxTicks * 50;
        while (Date.now() < end) {
          if (op.signal.aborted) return cancelled();
          await applyMineflayerHoldAim(bot, aim);
          const aborted = await sleep(50, op.signal);
          if (aborted) return cancelled();
        }
        return ok();
      } catch (e) {
        return no('error', msg(e));
      } finally {
        try { bot.deactivateItem(); } catch { /* ignore */ }
        op.end();
      }
    },
  };

  readonly window: BodyPort['window'] = {
    click: async (menuSlot, mode: ClickMode, hotbar, opts) => {
      const bot = this.b();
      const boundWindowId = opts?.expectedWindowId ?? nativeWindow(bot)?.id;
      const initial = windowGuard(bot, opts, boundWindowId);
      if (initial) return initial;
      const m = MODE[mode]!;
      const button = mode === 'swap_hotbar' ? Math.max(0, Math.min(8, hotbar ?? 0)) : m.button;
      // The inventory plugin waits up to 500 ms after a dig before predicting the
      // click. Do that wait here, with the bound window/signal, so the whole wait is
      // authorized; then invoke the plugin with its wait disabled. No await remains
      // before dispatching the click.
      const lastDig = bot.lastDigTime;
      if (menuSlot >= (bot.QUICK_BAR_START ?? 36) && lastDig != null) {
        const deadline = lastDig + 500;
        while (Date.now() < deadline) {
          const waiting = windowGuard(bot, opts, boundWindowId);
          if (waiting) return waiting;
          await sleep(Math.min(50, Math.max(1, deadline - Date.now())), opts?.signal);
          if (opts?.signal?.aborted) return cancelled();
        }
      }
      const final = windowGuard(bot, opts, boundWindowId);
      if (final) return final;
      try {
        bot.lastDigTime = null;
        const window = bot.currentWindow;
        const click = window?.type === 'minecraft:merchant' && bot.supportFeature('stateIdUsed')
          ? this.clickMerchant(bot, window, menuSlot, button, m.mode, opts?.signal)
          : bot.clickWindow(menuSlot, button, m.mode);
        await raceOp(click, opts?.signal, () => {}, {
          timeoutMs: 5000,
          label: 'window.click',
        });
        return opts?.signal?.aborted ? cancelled() : ok();
      } catch (e) {
        if (opts?.signal?.aborted) return cancelled();
        return no('invalid_window', msg(e));
      } finally {
        bot.lastDigTime = lastDig;
      }
    },
    button: async (buttonId, opts) => {
      const bot = this.b();
      const guard = windowGuard(bot, opts);
      if (guard) return guard;
      const win = bot.currentWindow;
      if (!win) return no('invalid_window', 'no open window');
      bot._client.write('enchant_item', { windowId: win.id, enchantment: buttonId });
      return opts?.signal?.aborted ? cancelled() : ok();
    },
    rename: async (text, opts) => {
      const bot = this.b();
      const guard = windowGuard(bot, opts);
      if (guard) return guard;
      if (!bot.currentWindow) return no('invalid_window', 'no open window');
      bot._client.write('name_item', { name: text });
      return opts?.signal?.aborted ? cancelled() : ok();
    },
    trade: async (index, opts) => {
      const bot = this.b();
      const guard = windowGuard(bot, opts);
      if (guard) return guard;
      if (!bot.currentWindow) return no('invalid_window', 'no open window');
      bot._client.write('select_trade', { slot: index });
      return opts?.signal?.aborted ? cancelled() : ok();
    },
    close: async (opts) => {
      const bot = this.b();
      const guard = windowGuard(bot, opts);
      if (guard) return guard;
      try {
        if (bot.currentWindow) {
          await raceOp(bot.closeWindow(bot.currentWindow), opts?.signal, () => {}, {
            timeoutMs: 5000,
            label: 'window.close',
          });
        }
        return opts?.signal?.aborted ? cancelled() : ok();
      } catch (e) {
        if (opts?.signal?.aborted) return cancelled();
        return no('invalid_window', msg(e));
      }
    },
  };

  readonly session: BodyPort['session'] = {
    state: async () => this.state(),
    join: async (opts = {}) => {
      if (this.bot) return ok('already connected');
      try {
        await this.connect(opts);
        return ok();
      } catch (e) {
        return no('error', msg(e));
      }
    },
    leave: async () => {
      const bot = this.bot;
      this.bot = null;
      if (!bot) return ok('not connected');
      try { bot.quit('leave'); } catch { /* ignore */ }
      return ok();
    },
    respawn: async () => {
      const bot = this.b();
      try {
        if (typeof bot.respawn === 'function') bot.respawn();
        else bot._client.write('client_command', { actionId: 0 });
        await sleep(100);
        return ok();
      } catch (e) {
        return no('error', msg(e));
      }
    },
    chat: async (message) => {
      try { this.b().chat(message); return ok(); } catch (e) { return no('error', msg(e)); }
    },
    command: async (cmd) => {
      try { this.b().chat(cmd.startsWith('/') ? cmd : `/${cmd}`); return ok(); } catch (e) { return no('error', msg(e)); }
    },
  };

  async state(): Promise<BodyState> {
    const e = this.endpoint();
    return {
      connected: this.ready,
      sessionControllable: true,
      backend: 'mineflayer',
      server: `${e.host}:${e.port}`,
      username: e.username,
    };
  }

  async connect(opts: ConnectOptions = {}): Promise<void> {
    if (this.bot) return;
    const merged: MineflayerBodyOptions = { ...this.opts };
    if (opts.host !== undefined) merged.host = opts.host;
    if (opts.port !== undefined) merged.port = opts.port;
    if (opts.username !== undefined) merged.username = opts.username;
    if (opts.version !== undefined) merged.version = opts.version;
    const e = this.endpoint(merged);
    const bot = mineflayer.createBot({
      host: e.host,
      port: e.port,
      username: e.username,
      version: e.version,
      auth: 'offline',
      disableChatSigning: true,
    } as mineflayer.BotOptions);
    await new Promise<void>((resolve, reject) => {
      bot.once('spawn', () => resolve());
      bot.once('error', (err: unknown) => reject(err));
      bot.once('kicked', (r: unknown) => reject(new Error(`kicked: ${JSON.stringify(r)}`)));
      bot.once('end', (r: unknown) => reject(new Error(`ended: ${String(r)}`)));
    });
    bot.loadPlugin(pathfinder);
    this.bot = bot;
    this.opts = merged;
    this.strictMovements(bot, DEFAULT_WALK_PROFILE);
  }

  private b(): any {
    if (!this.bot) throw new Error('bot not connected');
    return this.bot;
  }

  private async clickMerchant(bot: any, window: any, slot: number, mouseButton: number, mode: number, signal?: AbortSignal): Promise<void> {
    // Mineflayer's merchant click prediction requires its own high-level trade session.
    // Request a full server resync with this native click instead of predicting changed slots.
    const controller = new AbortController();
    const synced = once(bot, `setWindowItems:${window.id}`, {
      signal: AbortSignal.any([controller.signal, AbortSignal.timeout(4500), ...(signal ? [signal] : [])]),
    });
    try {
      const cursor = window.selectedItem;
      bot._client.write('window_click', {
        windowId: window.id, stateId: -1, slot, mouseButton, mode, changedSlots: [],
        cursorItem: cursor ? cursor.constructor.toNotch(cursor) : { present: false },
      });
      await synced;
    } finally {
      controller.abort();
      void synced.catch(() => {});
    }
  }

  private strictMovements(bot: any, profile: ResolvedWalkProfile): void {
    const mcData = bot.registry ?? mcDataFactory(bot.version);
    const moves = new Movements(bot, mcData);
    moves.canDig = false;
    moves.allow1by1towers = false;
    moves.allowParkour = false;
    moves.canOpenDoors = true;
    moves.allowSprinting = profile.allowSprint;
    // The pathfinder's landing search measures to the supporting block, one below the feet.
    moves.maxDropDown = profile.maxDrop + 1;
    moves.infiniteLiquidDropdownDistance = false;
    moves.scafoldingBlocks = [];
    const waterIds = new Set<number>();
    const lavaIds = new Set<number>();
    for (const name of ['water', 'flowing_water']) {
      const id = mcData.blocksByName?.[name]?.id;
      if (id !== undefined) waterIds.add(id);
    }
    for (const name of ['lava', 'flowing_lava']) {
      const id = mcData.blocksByName?.[name]?.id;
      if (id !== undefined) {
        lavaIds.add(id);
        moves.blocksToAvoid?.add?.(id);
      }
    }
    if (!profile.allowWater) {
      for (const id of waterIds) moves.blocksToAvoid?.add?.(id);
    } else {
      for (const id of waterIds) moves.blocksToAvoid?.delete?.(id);
      moves.liquidCost = 4;
    }
    moves.exclusionAreasStep = [
      (block: any) => {
        if (!block) return 1000;
        if (lavaIds.has(block.type)) return 1000;
        if (!profile.allowWater && waterIds.has(block.type)) return 1000;
        return 0;
      },
    ];
    const origGetNeighbors = typeof moves.getNeighbors === 'function' ? moves.getNeighbors.bind(moves) : undefined;
    if (origGetNeighbors) {
      moves.getNeighbors = (node: any) => {
        const raw: any[] = origGetNeighbors(node);
        return raw.filter((move) => {
          // Diagonal descents bypass maxDropDown; enforce the feet-to-feet limit on every edge.
          if (node.y - move.y > profile.maxDrop) return false;
          const feetPos = typeof move?.offset === 'function' ? move : V([move.x, move.y, move.z]);
          const feet = bot.blockAt?.(feetPos, false);
          const head = bot.blockAt?.(feetPos.offset(0, 1, 0), false);
          const below = bot.blockAt?.(feetPos.offset(0, -1, 0), false);
          if (!feet || !head || !below) return false;
          const isWaterBlock = (b: any): boolean =>
            waterIds.has(b.type) || b.getProperties?.()?.waterlogged === true;
          if (lavaIds.has(feet.type) || lavaIds.has(head.type) || lavaIds.has(below.type)) return false;
          const canSwim = profile.allowWater && profile.allowSwim;
          if (!canSwim && waterIds.has(below.type)) return false;
          if (isWaterBlock(feet) || isWaterBlock(head)) {
            if (!profile.allowWater) return false;
            // Allow wading when supported by solid ground below; allow unsupported water only when allowSwim is enabled.
            if (!canSwim && below.boundingBox !== 'block') return false;
          }
          return true;
        });
      };
    }
    bot.pathfinder?.setMovements?.(moves);
  }

  private applyControls(flags: ControlFlags): void {
    const bot = this.bot;
    if (!bot) return;
    for (const name of ['forward', 'back', 'left', 'right', 'jump', 'sprint', 'sneak'] as const) {
      try { bot.setControlState(name, flags[name] === true); } catch { /* ignore */ }
    }
  }

  private streamTail?: ReturnType<typeof setTimeout>;
  private streamHand: 'none' | 'attack' | 'use' = 'none';
  private streamDig?: string;

  private updateStreamHand(next: 'none' | 'attack' | 'use', press = false): void {
    const bot = this.b();
    const changed = this.streamHand !== next;
    if (changed) {
      if (this.streamHand === 'attack' && this.streamDig) bot.stopDigging();
      if (this.streamHand === 'use') bot.deactivateItem();
      this.streamHand = next;
      this.streamDig = undefined;
    }
    if (next === 'use') {
      const hitBlock = bot.blockAtCursor(4.5);
      const heldName = bot.heldItem?.name ?? '';
      const isBucketLike = heldName.includes('bucket');
      if (hitBlock && !isBucketLike) {
        const faces: readonly Face[] = ['down', 'up', 'north', 'south', 'west', 'east'];
        const face: Face = faces[(hitBlock as any).face ?? 1] ?? 'up';
        sendUseBlock(bot, hitBlock, face, [0.5, 0.5, 0.5], 0);
        bot.swingArm('right');
      } else if (isBucketLike) {
        // MLG water bucket: pulse use_item once ground enters 4.5m reach, and stop as soon as water_bucket empties!
        if (press || (hitBlock && heldName !== 'bucket')) {
          bot.activateItem();
          bot.swingArm('right');
        }
      } else if (changed) {
        bot.activateItem();
      }
      return;
    }
    if (next !== 'attack') return;
    const block = bot.blockAtCursor(4.5);
    const entity = bot.entityAtCursor(3);
    const eye = bot.entity.position.offset(0, bot.entity.eyeHeight ?? 1.62, 0);
    const blockDist = block ? eye.distanceTo(block.position.offset(0.5, 0.5, 0.5)) : Infinity;
    const entityDist = entity ? eye.distanceTo(entity.position.offset(0, (entity.height ?? 1.8) * 0.5, 0)) : Infinity;
    const hitEntity = entity && entityDist < blockDist ? entity : null;
    const hitBlock = hitEntity ? null : block;
    const key = hitBlock?.position.toString();
    if (key !== this.streamDig) {
      if (this.streamDig) bot.stopDigging();
      this.streamDig = key;
      if (hitBlock && bot.canDigBlock(hitBlock)) {
        void bot.dig(hitBlock, false, 'raycast').catch(() => {});
      }
    }
    if (hitEntity) bot.attack(hitEntity);
  }

  private begin(external?: AbortSignal): { signal: AbortSignal; end: () => void } {
    if (this.streamTail) {
      clearTimeout(this.streamTail);
      this.streamTail = undefined;
    }
    const internal = new AbortController();
    this.active.add(internal);
    const linked = anySignal(external, internal.signal);
    return {
      signal: linked.signal,
      end: () => {
        linked.dispose();
        this.active.delete(internal);
      },
    };
  }

  private hardStop(): void {
    if (this.streamTail) clearTimeout(this.streamTail);
    this.streamTail = undefined;
    this.streamDig = undefined;
    this.streamHand = 'none';
    const bot = this.bot;
    if (!bot) return;
    try { bot.pathfinder?.stop(); } catch { /* ignore */ }
    try { bot.clearControlStates(); } catch { /* ignore */ }
    try { bot.stopDigging(); } catch { /* ignore */ }
    try { bot.deactivateItem(); } catch { /* ignore */ }
  }
}

function physicsTick(bot: mineflayer.Bot, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false);
  return new Promise((resolve) => {
    const stop = () => finish(false);
    const step = () => finish(true);
    const timer = setTimeout(stop, 250);
    function finish(ticked: boolean) {
      clearTimeout(timer);
      bot.removeListener('physicsTick', step);
      signal.removeEventListener('abort', stop);
      resolve(ticked);
    }
    signal.addEventListener('abort', stop, { once: true });
    bot.once('physicsTick', step);
  });
}

/** Minecraft yaw/pitch degrees -> Mineflayer's radian yaw/pitch (fromNotchian*). */
export function mineflayerLookAngles(yaw: number, pitch: number): { yaw: number; pitch: number } {
  const rad = Math.PI / 180;
  const mod = (value: number): number => ((value % (Math.PI * 2)) + Math.PI * 2) % (Math.PI * 2);
  return {
    yaw: mod(Math.PI - yaw * rad),
    pitch: mod(-pitch * rad + Math.PI) - Math.PI,
  };
}

function anySignal(a: AbortSignal | undefined, b: AbortSignal): { signal: AbortSignal; dispose: () => void } {
  if (!a) return { signal: b, dispose: () => {} };
  const ctl = new AbortController();
  const done = (): void => ctl.abort();
  if (a.aborted || b.aborted) {
    ctl.abort();
    return { signal: ctl.signal, dispose: () => {} };
  }
  a.addEventListener('abort', done, { once: true });
  b.addEventListener('abort', done, { once: true });
  return {
    signal: ctl.signal,
    dispose: () => {
      a.removeEventListener('abort', done);
      b.removeEventListener('abort', done);
    },
  };
}

/** Face-local hitUv -> block-local cursor, matching the ClientMod's BlockHitResult. */
export function blockCursor(face: Face, uv: [number, number]): [number, number, number] {
  const [u, v] = uv;
  switch (face) {
    case 'up': return [u, 1, v];
    case 'down': return [u, 0, v];
    case 'north': return [u, v, 0];
    case 'south': return [u, v, 1];
    case 'east': return [1, v, u];
    case 'west': return [0, v, u];
  }
}

function sendUseBlock(bot: any, block: any, face: Face, cursor: [number, number, number], hand: 0 | 1): boolean {
  const dirNum: Record<Face, number> = { down: 0, up: 1, north: 2, south: 3, west: 4, east: 5 };
  const packet: any = { location: block.position, direction: dirNum[face], hand };
  if (bot.supportFeature('blockPlaceHasHandAndIntCursor')) {
    packet.cursorX = Math.floor(cursor[0] * 16);
    packet.cursorY = Math.floor(cursor[1] * 16);
    packet.cursorZ = Math.floor(cursor[2] * 16);
  } else if (bot.supportFeature('blockPlaceHasHandAndFloatCursor')) {
    packet.cursorX = cursor[0];
    packet.cursorY = cursor[1];
    packet.cursorZ = cursor[2];
  } else if (bot.supportFeature('blockPlaceHasInsideBlock')) {
    packet.cursorX = cursor[0];
    packet.cursorY = cursor[1];
    packet.cursorZ = cursor[2];
    packet.insideBlock = false;
    packet.sequence = 0;
  } else {
    return false;
  }
  bot._client.write('block_place', packet);
  bot.swingArm(hand === 1 ? 'left' : 'right');
  return true;
}

function msg(e: unknown): string {
  return String((e as Error)?.message ?? e);
}

function sleep(ms: number, signal?: AbortSignal): Promise<boolean> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve(true);
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', done);
      resolve(false);
    }, Math.max(0, ms));
    const done = (): void => {
      clearTimeout(timer);
      resolve(true);
    };
    signal?.addEventListener('abort', done, { once: true });
  });
}

function raceOp<T>(
  p: Promise<T>,
  signal: AbortSignal | undefined,
  onAbort: () => void,
  opts?: { timeoutMs?: number; label?: string },
): Promise<T> {
  if (signal?.aborted) {
    p.catch(() => {});
    onAbort();
    return Promise.reject(new Error('cancelled'));
  }
  const hasTimeout = opts?.timeoutMs !== undefined && opts.timeoutMs > 0;
  if (!signal && !hasTimeout) return p;
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const cleanup = (): void => {
      if (timer !== undefined) clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
    };
    const fail = (err: Error): void => {
      if (settled) return;
      settled = true;
      cleanup();
      onAbort();
      reject(err);
    };
    const abort = (): void => fail(new Error('cancelled'));
    signal?.addEventListener('abort', abort, { once: true });
    if (hasTimeout) {
      timer = setTimeout(() => fail(new Error(`${opts?.label ?? 'op'} timeout`)), opts!.timeoutMs);
    }
    p.then(
      (v) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(v);
      },
      (e) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(e);
      },
    );
  });
}

async function aimMineflayerAt(bot: any, e: any, opts?: TrackAimOpts): Promise<void> {
  const halfH = e.name === 'ender_dragon' ? 2.5 : (e.height ? e.height * 0.5 : 0.9);
  const center: Vec3 = [e.position.x, e.position.y + halfH, e.position.z];
  let target: Vec3 = center;
  if (opts?.aimMode === 'lead' && bot.entity?.position) {
    const eye: Vec3 = [
      bot.entity.position.x,
      bot.entity.position.y + (bot.entity.eyeHeight ?? 1.62),
      bot.entity.position.z,
    ];
    const vel: Vec3 = [e.velocity?.x ?? 0, e.velocity?.y ?? 0, e.velocity?.z ?? 0];
    target = predictInterceptPoint(eye, center, vel, opts.projectileSpeed ?? 3.0, opts.gravity ?? 0.05);
  }
  try {
    await bot.lookAt(V(target), true);
  } catch {
    /* transient view errors do not end tracking */
  }
}

async function applyMineflayerHoldAim(bot: any, aim: HoldAimTarget): Promise<void> {
  if ('pos' in aim) {
    try {
      await bot.lookAt(V(aim.pos), true);
    } catch {
      /* transient view errors do not end hold */
    }
    return;
  }
  const e = bot.entities?.[aim.entityId];
  if (e) {
    await aimMineflayerAt(bot, e, aim);
  }
}
