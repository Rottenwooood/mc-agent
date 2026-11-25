// @mc-agent/adapters-observer — the single WorldPort implementation over the read-only
// observer mod (HTTP + SSE, spec §2.2 / §3.6 B1).
//
// Responsibilities kept here and nowhere else:
//   - snake_case wire parsing → @mc-agent/schema camelCase models (convert.ts);
//   - SSE reconnection with the (epoch, seq) cursor, so a dropped connection resumes the
//     server-replayed gap instead of silently forgetting block changes;
//   - a resync boundary on every successful attach, plus idle-read timeout reconnects;
//   - stream_reset propagation; the consumer decides how to re-synchronise its store.

import { SseDecoder, getJson, observerConfigFromEnv, postJson, type ObserverConfig } from '@mc-agent/foundation';
import type {
  EventCursor,
  Face,
  EventPage,
  MaybeFact,
  RaycastResult,
  RecipesResponse,
  SnapshotRequest,
  StreamFrame,
  TagTable,
  Vec3,
  WorldPort,
  WorldSnapshot,
} from '@mc-agent/schema';
import { unknown } from '@mc-agent/schema';
import { coverage, eventPage, frameCursor, health, raycast, recipes as convertRecipes, snapshot, streamFrame, tags } from './convert.js';
import type {
  WireEvents,
  WireHealth,
  WireRaycast,
  WireRecipes,
  WireSnapshot,
  WireTags,
} from './wire.js';

const RECONNECT_MIN_MS = 200;
const RECONNECT_MAX_MS = 3000;

export interface ObserverWorldPortOptions {
  config?: ObserverConfig;
  /** Bot name when several players share the server; omitted = the first online player. */
  player?: string;
  /**
   * Reconnect when no SSE byte arrives for this long. The server pings every 15 s, so the
   * default is deliberately above that; a hung half-open socket must not stall consumers.
   */
  streamIdleTimeoutMs?: number;
}

function reasonOf(e: unknown): string {
  return String((e as Error)?.message ?? e);
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const timer = setTimeout(done, ms);
    function done(): void {
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      resolve();
    }
    signal?.addEventListener('abort', done, { once: true });
  });
}

export class ObserverWorldPort implements WorldPort {
  private readonly cfg: ObserverConfig;
  private readonly player: string | undefined;
  private readonly streamIdleTimeoutMs: number;
  private lastCursor: EventCursor | undefined;
  /** Last server tick observed through health/snapshot/stream; stamps request/response facts. */
  private lastTick = 0;

  constructor(opts: ObserverWorldPortOptions = {}) {
    this.cfg = opts.config ?? observerConfigFromEnv();
    this.player = opts.player;
    this.streamIdleTimeoutMs = opts.streamIdleTimeoutMs ?? 45_000;
  }

  private httpOpts(): { timeoutMs: number; token?: string } {
    return this.cfg.token ? { timeoutMs: this.cfg.timeoutMs, token: this.cfg.token } : { timeoutMs: this.cfg.timeoutMs };
  }

  private async get<T>(path: string): Promise<T> {
    return getJson<T>(this.cfg.baseUrl + path, this.httpOpts());
  }

  private async post<T>(path: string, body: unknown): Promise<T> {
    return postJson<T>(this.cfg.baseUrl + path, body, this.httpOpts());
  }

  private withPlayer(body: Record<string, unknown>): Record<string, unknown> {
    return this.player ? { ...body, player: this.player } : body;
  }

  async health() {
    const w = await this.get<WireHealth>('/health');
    this.lastTick = Math.max(this.lastTick, w.server_tick);
    return health(w);
  }

  async tags(): Promise<MaybeFact<TagTable>> {
    try {
      const w = await this.get<WireTags>('/tags');
      this.lastTick = Math.max(this.lastTick, w.server_tick);
      return {
        value: tags(w),
        source: 'authoritative',
        observedTick: w.server_tick,
        coverage: { loaded: true, truncated: false },
      };
    } catch (e) {
      return unknown(reasonOf(e));
    }
  }

  async snapshot(req: SnapshotRequest): Promise<MaybeFact<WorldSnapshot>> {
    const scope =
      req.scope.kind === 'box'
        ? { kind: 'box', min: [...req.scope.min], max: [...req.scope.max] }
        : {
            kind: 'egocentric',
            radius: req.scope.radius,
            ...(req.scope.height !== undefined ? { height: req.scope.height } : {}),
          };
    const body = this.withPlayer({
      scope,
      want: req.want,
      ...(req.dimension !== undefined ? { dimension: req.dimension } : {}),
      ...(req.exposedOnly !== undefined ? { exposed_only: req.exposedOnly } : {}),
      ...(req.includeProps !== undefined ? { include_props: req.includeProps } : {}),
      ...(req.blockIds && req.blockIds.length > 0 ? { filters: { block_ids: req.blockIds } } : {}),
      ...(req.maxItems !== undefined ? { max_items: req.maxItems } : {}),
    });
    try {
      const w = await this.post<WireSnapshot>('/snapshot', body);
      if (!w.coverage.loaded) return unknown('region not loaded');
      this.lastTick = Math.max(this.lastTick, w.server_tick);
      return {
        value: snapshot(w),
        source: 'authoritative',
        observedTick: w.server_tick,
        coverage: coverage(w.coverage),
      };
    } catch (e) {
      return unknown(reasonOf(e));
    }
  }

  async events(cursor?: EventCursor, max = 256): Promise<EventPage> {
    const params = new URLSearchParams();
    if (cursor) {
      params.set('epoch', String(cursor.epoch));
      params.set('seq', String(cursor.seq));
    }
    params.set('max', String(max));
    if (this.player) params.set('player', this.player);
    const w = await this.get<WireEvents>('/events?' + params.toString());
    this.lastTick = Math.max(this.lastTick, ...w.events.map((e) => e.tick), 0);
    if (w.cursor) this.lastCursor = { epoch: w.cursor.epoch, seq: w.cursor.seq };
    return eventPage(w);
  }

  async *stream(cursor?: EventCursor, signal?: AbortSignal): AsyncIterable<StreamFrame> {
    let current = cursor ?? this.lastCursor;
    if (!current) {
      try {
        const h = await this.health();
        current = { epoch: h.epoch, seq: h.seq };
      } catch {
        // The mod may still be booting: attach without a cursor, the server then streams
        // live frames only and the next reconnect picks up the real cursor.
      }
    }
    if (current) this.lastCursor = current;

    let backoff = RECONNECT_MIN_MS;
    let connections = 0;
    while (!signal?.aborted) {
      let sawFrame = false;
      const controller = new AbortController();
      const onAbort = (): void => controller.abort();
      signal?.addEventListener('abort', onAbort, { once: true });
      try {
        const params = new URLSearchParams();
        if (this.player) params.set('player', this.player);
        if (current) {
          params.set('epoch', String(current.epoch));
          params.set('seq', String(current.seq));
        }
        const res = await fetch(this.cfg.baseUrl + '/stream?' + params.toString(), {
          headers: this.cfg.token ? { Authorization: `Bearer ${this.cfg.token}` } : {},
          signal: controller.signal,
        });
        if (!res.ok || !res.body) throw new Error(`stream HTTP ${res.status}`);
        const reader = res.body.getReader();
        const text = new TextDecoder();
        const decoder = new SseDecoder();
        // Undici does not reliably reject a body read when its signal aborts, so the idle
        // guard races the read itself; the finally below then cancels the pending read.
        const readChunk = async () => {
          let timer: ReturnType<typeof setTimeout> | undefined;
          const idle = new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error('stream idle timeout')), this.streamIdleTimeoutMs);
          });
          try {
            return await Promise.race([reader.read(), idle]);
          } finally {
            if (timer !== undefined) clearTimeout(timer);
          }
        };
        try {
          // Unified recovery path (spec §5.1): every successful attach starts with a resync
          // boundary, so the consumer snapshots inventory/window/entities and buffers live
          // frames until that snapshot's serverTick. Block replay follows this boundary.
          connections += 1;
          yield { kind: 'stream_reset', epoch: current?.epoch ?? 0, seq: current?.seq ?? 0, reason: connections === 1 ? 'connected' : 'reconnected' };
          while (!signal?.aborted) {
            const { value, done } = await readChunk();
            if (done) break;
            for (const event of decoder.push(text.decode(value, { stream: true }))) {
              if (!event.data) continue;
              let frame: StreamFrame | null;
              try {
                frame = streamFrame(event.event, event.data);
              } catch (e) {
                throw new Error(`bad ${event.event} frame: ${reasonOf(e)}`);
              }
              if (!frame) continue;
              sawFrame = true;
              if (frame.kind === 'stream_reset') {
                current = { epoch: frame.epoch, seq: frame.seq };
                this.lastCursor = current;
                yield frame;
                continue;
              }
              if (frame.kind !== 'self_tick') {
                // Reconnect replay may overlap live frames: the sequence is the dedupe key.
                if (current && frame.seq <= current.seq) continue;
                current = frameCursor(frame, current) ?? current;
                this.lastCursor = current;
              }
              if (frame.kind === 'self_tick') this.lastTick = Math.max(this.lastTick, frame.tick);
              yield frame;
            }
          }
        } finally {
          await reader.cancel().catch(() => {});
          controller.abort();
        }
      } catch {
        if (signal?.aborted) return;
        // Connection lost or the server restarted: retry from the last acknowledged cursor.
      } finally {
        signal?.removeEventListener('abort', onAbort);
      }
      if (signal?.aborted) return;
      if (sawFrame) backoff = RECONNECT_MIN_MS;
      await sleep(backoff, signal);
      backoff = Math.min(RECONNECT_MAX_MS, backoff * 2);
    }
  }

  async raycast(opts?: { targetPos?: Vec3; face?: Face; maxDistance?: number }): Promise<MaybeFact<RaycastResult>> {
    const body = this.withPlayer({
      ...(opts?.targetPos !== undefined ? { target_pos: [...opts.targetPos] } : {}),
      ...(opts?.face !== undefined ? { face: opts.face } : {}),
      ...(opts?.maxDistance !== undefined ? { max_distance: opts.maxDistance } : {}),
    });
    try {
      const w = await this.post<WireRaycast>('/raycast', body);
      return {
        value: raycast(w),
        source: 'authoritative',
        observedTick: this.lastTick,
        coverage: { loaded: true, truncated: false },
      };
    } catch (e) {
      return unknown(reasonOf(e));
    }
  }

  async recipes(item: string, opts?: { includeSmelting?: boolean }): Promise<MaybeFact<RecipesResponse>> {
    try {
      const w = await this.post<WireRecipes>('/recipes', {
        item,
        ...(opts?.includeSmelting !== undefined ? { include_smelting: opts.includeSmelting } : {}),
      });
      return {
        value: convertRecipes(w),
        source: 'authoritative',
        observedTick: this.lastTick,
        coverage: { loaded: true, truncated: false },
      };
    } catch (e) {
      return unknown(reasonOf(e));
    }
  }
}
