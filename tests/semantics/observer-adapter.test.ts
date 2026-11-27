// Observer WorldPort adapter (spec §3.6 B1): the only place wire snake_case becomes
// schema camelCase, plus SSE reconnect/dedupe and the recovery data contract.

import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, expect, it } from 'vitest';
import { ObserverWorldPort } from '@mc-agent/adapters-observer';
import type { StreamFrame } from '@mc-agent/schema';
import { isUnknown } from '@mc-agent/schema';

interface Seen {
  method: string;
  url: string;
  body: unknown;
}

interface Fake {
  url: string;
  seen: Seen[];
  close(): Promise<void>;
}

type Handler = (req: http.IncomingMessage, res: http.ServerResponse, body: unknown, index: number) => void;

function sse(res: http.ServerResponse, event: string, data: unknown): void {
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

async function fakeObserver(handler: Handler): Promise<Fake> {
  const seen: Seen[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      let body: unknown = undefined;
      try {
        body = raw ? JSON.parse(raw) : undefined;
      } catch {
        body = raw;
      }
      seen.push({ method: req.method ?? 'GET', url: req.url ?? '/', body });
      handler(req, res, body, seen.length - 1);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    seen,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

const json = (res: http.ServerResponse, body: unknown): void => {
  const bytes = Buffer.from(JSON.stringify(body));
  res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': String(bytes.length) });
  res.end(bytes);
};

function wireSelf(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    pos: [1.5, 64, 2.5],
    feet_cell: [1, 64, 2],
    eye_height: 1.62,
    vel: [0.1, -0.2, 0.3],
    yaw: 90,
    pitch: -10,
    facing: 'west',
    dimension: 'minecraft:overworld',
    biome: 'minecraft:plains',
    day_time: 6000,
    weather: 'clear',
    hp: 18,
    max_hp: 20,
    food: 17,
    air: 300,
    max_air: 300,
    air_pct: 100,
    block_light: 3,
    sky_light: 15,
    light: 15,
    on_ground: true,
    in_lava: false,
    in_water: false,
    sneaking: false,
    game_mode: 'survival',
    attack_cooldown: 0.9,
    window_id: 3,
    window_type: 'minecraft:furnace',
    main_hand: { item: 'minecraft:iron_pickaxe', count: 1, damage: 58, max_damage: 250 },
    off_hand: null,
    effects: [{ id: 'minecraft:speed', amplifier: 1, duration_ticks: 200 }],
    ...over,
  };
}

const wireItem = (item: string, count: number, extra: Record<string, unknown> = {}) => ({ item, count, ...extra });

function wireSnapshot(): Record<string, unknown> {
  return {
    ok: true,
    snapshot_seq: 12,
    server_tick: 400,
    dimension: 'minecraft:overworld',
    revision: 77,
    coverage: { loaded: true, truncated: false, boxes: [[1, 60, 2], [5, 68, 6]] },
    self: wireSelf(),
    blocks: [
      {
        pos: [2, 63, 2],
        spec: { id: 'minecraft:water', props: { level: '0' }, fluid: { amount: 8, falling: false, source: true } },
        exposed: true,
      },
    ],
    entities: [
      {
        id: 42,
        type: 'minecraft:zombie',
        pos: [3, 64, 3],
        vel: [0, 0, 0],
        yaw: 0,
        pitch: 0,
        hp: 20,
        max_hp: 20,
        hostile: true,
        projectile: false,
        on_ground: true,
      },
      {
        id: 43,
        type: 'minecraft:item',
        pos: [3.5, 64, 3.5],
        vel: [0, 0, 0],
        yaw: 0,
        pitch: 0,
        hostile: false,
        projectile: false,
        on_ground: true,
        item_drop: { item: 'minecraft:oak_log', count: 2 },
      },
    ],
    inventory: [
      { inv_slot: 0, item: 'minecraft:iron_pickaxe', count: 1, damage: 58, max_damage: 250 },
      { inv_slot: 36, item: 'minecraft:diamond_boots', count: 1 },
    ],
    window: {
      window_id: 3,
      type: 'minecraft:furnace',
      carried: null,
      slots: [
        { menu_slot: 0, section: 'input', stack: wireItem('minecraft:raw_iron', 4) },
        { menu_slot: 2, section: 'output', stack: wireItem('minecraft:iron_ingot', 1) },
        { menu_slot: 39, section: 'main', inv_index: 30, stack: null },
      ],
      furnace: { lit_time: 120, lit_duration: 200, cooking_progress: 80, cooking_total_time: 200 },
    },
  };
}

async function takeStream(port: ObserverWorldPort, limit: number, signal: AbortSignal): Promise<StreamFrame[]> {
  const frames: StreamFrame[] = [];
  for await (const frame of port.stream({ epoch: 1, seq: 5 }, signal)) {
    frames.push(frame);
    if (frames.length >= limit) break;
  }
  return frames;
}

const boundary = (epoch: number, seq: number, reason: string) => ({ kind: 'stream_reset', epoch, seq, reason });

describe('ObserverWorldPort wire conversion', () => {
  it('sends snake_case requests and converts a full snapshot to camelCase', async () => {
    const fake = await fakeObserver((_req, res) => json(res, wireSnapshot()));
    try {
      const port = new ObserverWorldPort({ config: { baseUrl: fake.url, timeoutMs: 2000 }, player: 'Agent' });
      const fact = await port.snapshot({
        dimension: 'minecraft:overworld',
        scope: { kind: 'box', min: [1, 60, 2], max: [5, 68, 6] },
        want: ['self', 'blocks', 'entities', 'inventory', 'window'],
        exposedOnly: true,
        includeProps: true,
        blockIds: ['minecraft:stone'],
        maxItems: 2048,
      });
      expect(isUnknown(fact)).toBe(false);
      if (isUnknown(fact)) return;

      expect(fake.seen[0]?.url).toBe('/snapshot');
      expect(fake.seen[0]?.body).toEqual({
        player: 'Agent',
        scope: { kind: 'box', min: [1, 60, 2], max: [5, 68, 6] },
        want: ['self', 'blocks', 'entities', 'inventory', 'window'],
        dimension: 'minecraft:overworld',
        exposed_only: true,
        include_props: true,
        filters: { block_ids: ['minecraft:stone'] },
        max_items: 2048,
      });

      const snap = fact.value;
      expect(fact.observedTick).toBe(400);
      expect(fact.coverage.box).toEqual({ min: [1, 60, 2], max: [5, 68, 6] });
      expect(snap.self).toMatchObject({
        pos: [1.5, 64, 2.5],
        feetCell: [1, 64, 2],
        airTicks: 300,
        maxAirTicks: 300,
        airPct: 100,
        blockLight: 3,
        skyLight: 15,
        mainHand: { item: 'minecraft:iron_pickaxe', count: 1, meta: { damage: 58, maxDamage: 250 } },
        offHand: null,
        effects: [{ id: 'minecraft:speed', amplifier: 1, durationTicks: 200 }],
      });
      expect(snap.blocks?.[0]).toEqual({
        pos: [2, 63, 2],
        spec: {
          id: 'minecraft:water',
          props: { level: '0' },
          fluid: { amount: 8, falling: false, source: true },
        },
        exposed: true,
      });
      expect(snap.entities?.[0]).toMatchObject({ id: 42, hp: 20, maxHp: 20, hostile: true, onGround: true });
      expect(snap.entities?.[1]?.itemDrop).toEqual({ item: 'minecraft:oak_log', count: 2 });
      expect(snap.inventory).toEqual([
        { invSlot: 0, item: 'minecraft:iron_pickaxe', count: 1, meta: { damage: 58, maxDamage: 250 } },
        { invSlot: 36, item: 'minecraft:diamond_boots', count: 1 },
      ]);
      expect(snap.window).toMatchObject({
        windowId: 3,
        type: 'minecraft:furnace',
        carried: null,
        furnace: { litTime: 120, litDuration: 200, cookProgress: 80, cookTotal: 200 },
      });
      expect(snap.window?.slots[1]).toEqual({
        menuSlot: 2,
        section: 'output',
        stack: { item: 'minecraft:iron_ingot', count: 1 },
      });
      expect(snap.window?.slots[2]).toEqual({ menuSlot: 39, section: 'main', invIndex: 30, stack: null });
    } finally {
      await fake.close();
    }
  });

  it('converts health, tags, raycast and recipes', async () => {
    const fake = await fakeObserver((req, res) => {
      if (req.url === '/health') {
        json(res, { ok: true, server_tick: 10, mc: '1.20.1', mod_version: '0.1.0', event_epoch: 2, event_seq: 99 });
      } else if (req.url === '/tags') {
        json(res, { ok: true, server_tick: 11, blocks: { 'minecraft:logs': ['minecraft:oak_log'] }, entities: {}, items: { 'minecraft:coals': ['minecraft:coal'] } });
      } else if (req.url === '/raycast') {
        json(res, {
          ok: true,
          server_tick: 12,
          block: { pos: [4, 64, 4], face: 'up', block: { id: 'minecraft:stone' }, dist: 2.5 },
          entity: { id: 7, type: 'minecraft:pig', pos: [4, 64, 4], dist: 3.1 },
          clear_to_target: true,
        });
      } else if (req.url === '/recipes') {
        json(res, {
          ok: true,
          server_tick: 13,
          recipes: [
            {
              kind: 'crafting_shaped',
              result: { item: 'minecraft:stick', count: 4 },
              requires_table: false,
              width: 2,
              height: 1,
              ingredients: [{ slot: 0, items: ['minecraft:oak_planks'], count: 1 }],
            },
          ],
          fuel_ticks: { 'minecraft:coal': 1600 },
        });
      } else {
        res.writeHead(404).end();
      }
    });
    try {
      const port = new ObserverWorldPort({ config: { baseUrl: fake.url, timeoutMs: 2000 } });
      expect(await port.health()).toEqual({
        ok: true,
        serverTick: 10,
        mc: '1.20.1',
        modVersion: '0.1.0',
        epoch: 2,
        seq: 99,
      });

      const tags = await port.tags();
      expect(isUnknown(tags)).toBe(false);
      if (!isUnknown(tags)) expect(tags.value.items['minecraft:coals']).toEqual(['minecraft:coal']);

      const hit = await port.raycast({ targetPos: [4, 64, 4], face: 'up', maxDistance: 4.5 });
      expect(isUnknown(hit)).toBe(false);
      if (!isUnknown(hit)) {
        expect(hit.value.block).toEqual({ pos: [4, 64, 4], face: 'up', block: { id: 'minecraft:stone' }, dist: 2.5 });
        expect(hit.value.clearToTarget).toBe(true);
        expect(hit.observedTick).toBe(12);
      }
      expect(fake.seen.find((s) => s.url === '/raycast')?.body).toEqual({
        target_pos: [4, 64, 4],
        face: 'up',
        max_distance: 4.5,
      });

      const recipes = await port.recipes('minecraft:stick', { includeSmelting: true });
      expect(isUnknown(recipes)).toBe(false);
      if (!isUnknown(recipes)) {
        expect(recipes.value.recipes[0]).toMatchObject({ requiresTable: false, width: 2, ingredients: [{ slot: 0, count: 1 }] });
        expect(recipes.value.fuelTicks['minecraft:coal']).toBe(1600);
        expect(recipes.observedTick).toBe(13);
      }
      expect(fake.seen.find((s) => s.url === '/recipes')?.body).toEqual({
        item: 'minecraft:stick',
        include_smelting: true,
      });
    } finally {
      await fake.close();
    }
  });

  it('stamps facts with the response tick instead of a monotonic local high-water mark', async () => {
    let call = 0;
    const fake = await fakeObserver((_req, res) => {
      call += 1;
      json(res, {
        ok: true,
        // First call models the old process's high tick; the second a new epoch with a low tick.
        server_tick: call === 1 ? 9000 : 5,
        block: { pos: [0, 64, 0], face: 'up', block: { id: 'minecraft:stone' }, dist: 1 },
      });
    });
    try {
      const port = new ObserverWorldPort({ config: { baseUrl: fake.url, timeoutMs: 2000 } });
      const first = await port.raycast({ maxDistance: 3 });
      const second = await port.raycast({ maxDistance: 3 });
      expect(isUnknown(first)).toBe(false);
      expect(isUnknown(second)).toBe(false);
      if (isUnknown(first) || isUnknown(second)) return;
      expect(first.observedTick).toBe(9000);
      expect(second.observedTick).toBe(5);
    } finally {
      await fake.close();
    }
  });

  it('converts an event page and its cursor', async () => {
    const fake = await fakeObserver((_req, res) =>
      json(res, {
        ok: true,
        epoch: 4,
        cursor: { epoch: 4, seq: 12 },
        has_more: true,
        reset_required: true,
        events: [
          {
            seq: 12,
            tick: 300,
            type: 'block_changed',
            dimension: 'minecraft:overworld',
            pos: [1, 64, 1],
            before: { id: 'minecraft:stone' },
            after: { id: 'minecraft:air' },
            actor: 'Agent',
          },
        ],
      }),
    );
    try {
      const port = new ObserverWorldPort({ config: { baseUrl: fake.url, timeoutMs: 2000 } });
      const page = await port.events({ epoch: 3, seq: 9 }, 50);
      expect(fake.seen[0]?.url).toBe('/events?epoch=3&seq=9&max=50');
      expect(page).toEqual({
        cursor: { epoch: 4, seq: 12 },
        hasMore: true,
        resetRequired: true,
        events: [
          {
            seq: 12,
            tick: 300,
            type: 'block_changed',
            dimension: 'minecraft:overworld',
            pos: [1, 64, 1],
            before: { id: 'minecraft:stone' },
            after: { id: 'minecraft:air' },
            actor: 'Agent',
          },
        ],
      });
    } finally {
      await fake.close();
    }
  });

  it('returns Unknown instead of throwing when the observer is unreachable', async () => {
    const port = new ObserverWorldPort({ config: { baseUrl: 'http://127.0.0.1:1', timeoutMs: 300 } });
    expect(isUnknown(await port.snapshot({ scope: { kind: 'egocentric', radius: 0 }, want: ['self'] }))).toBe(true);
    expect(isUnknown(await port.tags())).toBe(true);
    expect(isUnknown(await port.raycast())).toBe(true);
    expect(isUnknown(await port.recipes('minecraft:stick'))).toBe(true);
  });
});

describe('ObserverWorldPort stream recovery', () => {
  it('resumes from the server boundary, replays the gap and drops duplicate seq frames', async () => {
    let streamCalls = 0;
    const fake = await fakeObserver((req, res) => {
      if (!req.url?.startsWith('/stream')) {
        res.writeHead(404).end();
        return;
      }
      streamCalls += 1;
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      if (streamCalls === 1) {
        sse(res, 'stream_reset', { epoch: 1, seq: 5, reason: 'subscribed' });
        sse(res, 'self_tick', { tick: 10, dimension: 'minecraft:overworld', self: wireSelf() });
        sse(res, 'block_changed', {
          seq: 6,
          tick: 10,
          dimension: 'minecraft:overworld',
          pos: [0, 64, 0],
          before: { id: 'minecraft:stone' },
          after: { id: 'minecraft:air' },
          actor: 'Agent',
        });
        sse(res, 'block_changed', {
          seq: 7,
          tick: 10,
          dimension: 'minecraft:overworld',
          pos: [0, 64, 1],
          before: { id: 'minecraft:dirt' },
          after: { id: 'minecraft:air' },
          actor: 'Agent',
        });
        res.end(); // peer loss: the adapter must resume from seq 7
        return;
      }
      // The server replays seq 7 (already applied) then the missed inventory frame.
      sse(res, 'stream_reset', { epoch: 1, seq: 7, reason: 'subscribed' });
      sse(res, 'block_changed', {
        seq: 7,
        tick: 10,
        dimension: 'minecraft:overworld',
        pos: [0, 64, 1],
        before: { id: 'minecraft:dirt' },
        after: { id: 'minecraft:air' },
        actor: 'Agent',
      });
      sse(res, 'inventory_changed', {
        seq: 8,
        tick: 11,
        slot_diffs: [{ inv_slot: 0, before: null, after: { item: 'minecraft:stone', count: 3 } }],
      });
      sse(res, 'stream_reset', { epoch: 2, seq: 0, reason: 'epoch_changed' });
      res.end();
    });
    const controller = new AbortController();
    try {
      const port = new ObserverWorldPort({ config: { baseUrl: fake.url, timeoutMs: 2000 } });
      const frames = await takeStream(port, 7, controller.signal);
      controller.abort();

      const seqs = frames.filter((f) => f.kind === 'block_changed' || f.kind === 'inventory_changed').map((f) => (f as { seq: number }).seq);
      expect(seqs).toEqual([6, 7, 8]);
      expect(frames[0]).toEqual(boundary(1, 5, 'subscribed'));
      expect(frames[4]).toEqual(boundary(1, 7, 'subscribed'));
      expect(frames.at(-1)).toEqual({ kind: 'stream_reset', epoch: 2, seq: 0, reason: 'epoch_changed' });
      expect(streamCalls).toBe(2);
      expect(fake.seen.filter((s) => s.url?.startsWith('/stream')).map((s) => s.url)).toEqual([
        '/stream?epoch=1&seq=5',
        '/stream?epoch=1&seq=7',
      ]);

      const inventory = frames.find((f) => f.kind === 'inventory_changed');
      expect(inventory).toEqual({
        kind: 'inventory_changed',
        seq: 8,
        tick: 11,
        slotDiffs: [{ invSlot: 0, before: null, after: { item: 'minecraft:stone', count: 3 } }],
      });
    } finally {
      controller.abort();
      await fake.close();
    }
  });

  it('keeps block, inventory and window state recoverable across a disconnect', async () => {
    let streamCalls = 0;
    const fake = await fakeObserver((req, res) => {
      if (req.url?.startsWith('/snapshot')) {
        json(res, wireSnapshot());
        return;
      }
      if (req.url?.startsWith('/stream')) {
        streamCalls += 1;
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        sse(res, 'stream_reset', { epoch: 1, seq: 76, reason: 'subscribed' });
        if (streamCalls === 1) {
          sse(res, 'self_tick', { tick: 10, dimension: 'minecraft:overworld', self: wireSelf() });
          res.end(); // disconnect while the world keeps changing
          return;
        }
        // Reconnect replay of the block changed during the disconnect.
        sse(res, 'block_changed', {
          seq: 77,
          tick: 399,
          dimension: 'minecraft:overworld',
          pos: [2, 63, 2],
          before: { id: 'minecraft:stone' },
          after: { id: 'minecraft:water' },
          actor: 'world',
        });
        res.end();
        return;
      }
      res.writeHead(404).end();
    });
    const controller = new AbortController();
    try {
      const port = new ObserverWorldPort({ config: { baseUrl: fake.url, timeoutMs: 2000 } });
      const frames: StreamFrame[] = [];
      for await (const frame of port.stream({ epoch: 1, seq: 76 }, controller.signal)) {
        frames.push(frame);
        if (frame.kind === 'block_changed') break;
      }
      const snapFact = await port.snapshot({
        scope: { kind: 'egocentric', radius: 0 },
        want: ['self', 'blocks', 'entities', 'inventory', 'window'],
      });
      expect(isUnknown(snapFact)).toBe(false);
      if (isUnknown(snapFact)) return;
      const snap = snapFact.value;

      // Non-block state changed during the disconnect is carried by the snapshot…
      expect(snap.inventory?.find((i) => i.item === 'minecraft:iron_pickaxe')?.meta?.damage).toBe(58);
      expect(snap.window?.furnace?.litTime).toBe(120);
      expect(snap.window?.slots.find((s) => s.section === 'output')?.stack).toEqual({ item: 'minecraft:iron_ingot', count: 1 });

      // …and the missed block change by the replayed stream frame.
      const missed = frames.find((f) => f.kind === 'block_changed');
      expect(missed).toMatchObject({ kind: 'block_changed', seq: 77, tick: 399, after: { id: 'minecraft:water' } });

      // Interleaving rule: only frames newer than the snapshot tick extend the snapshot.
      const newer = frames.filter((f) => f.kind !== 'self_tick' && f.kind !== 'stream_reset' && f.tick > snap.serverTick);
      expect(newer).toEqual([]);
    } finally {
      controller.abort();
      await fake.close();
    }
  });

  it('recovers an inventory-only loss through the server boundary while live frames keep arriving', async () => {
    let streamCalls = 0;
    const fake = await fakeObserver((req, res) => {
      if (req.url?.startsWith('/snapshot')) {
        json(res, {
          ok: true,
          snapshot_seq: 99,
          server_tick: 500,
          dimension: 'minecraft:overworld',
          revision: 90,
          coverage: { loaded: true, truncated: false, boxes: [[1, 64, 2], [1, 64, 2]] },
          self: wireSelf(),
          // The inventory changed only while the client was away: no diff frame exists.
          inventory: [{ inv_slot: 0, item: 'minecraft:stone', count: 4 }],
          window: { window_id: 0, type: 'minecraft:inventory', carried: null, slots: [] },
        });
        return;
      }
      if (req.url?.startsWith('/stream')) {
        streamCalls += 1;
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        sse(res, 'stream_reset', { epoch: 1, seq: 50, reason: 'subscribed' });
        if (streamCalls === 1) {
          sse(res, 'self_tick', { tick: 10, dimension: 'minecraft:overworld', self: wireSelf() });
          res.end(); // drop the connection; the inventory then changes with no diff frame
          return;
        }
        sse(res, 'self_tick', { tick: 499, dimension: 'minecraft:overworld', self: wireSelf() });
        sse(res, 'self_tick', { tick: 500, dimension: 'minecraft:overworld', self: wireSelf() });
        sse(res, 'self_tick', { tick: 501, dimension: 'minecraft:overworld', self: wireSelf() });
        return; // keep the live stream open
      }
      res.writeHead(404).end();
    });
    const controller = new AbortController();
    try {
      const port = new ObserverWorldPort({ config: { baseUrl: fake.url, timeoutMs: 2000 } });
      const iterator = port.stream({ epoch: 1, seq: 50 }, controller.signal)[Symbol.asyncIterator]();

      expect((await iterator.next()).value).toEqual(boundary(1, 50, 'subscribed'));
      expect((await iterator.next()).value).toMatchObject({ kind: 'self_tick', tick: 10 });
      expect((await iterator.next()).value).toEqual(boundary(1, 50, 'subscribed'));

      // The consumer snapshots at the boundary; live frames are buffered by the socket meanwhile.
      const snapFact = await port.snapshot({
        scope: { kind: 'egocentric', radius: 0 },
        want: ['self', 'inventory', 'window'],
      });
      expect(isUnknown(snapFact)).toBe(false);
      if (isUnknown(snapFact)) return;
      const snapshotTick = snapFact.value.serverTick;

      const applied: StreamFrame[] = [];
      for (;;) {
        const next = await iterator.next();
        if (next.done) break;
        expect(next.value.kind).toBe('self_tick');
        if (next.value.kind === 'self_tick' && next.value.tick > snapshotTick) {
          applied.push(next.value);
          break;
        }
      }
      controller.abort();

      // The inventory is complete even though no inventory_changed frame ever arrived…
      expect(snapFact.value.inventory).toEqual([{ invSlot: 0, item: 'minecraft:stone', count: 4 }]);
      expect(snapFact.value.window?.windowId).toBe(0);
      // …and only frames newer than the snapshot tick are applied.
      expect(applied).toEqual([{ kind: 'self_tick', tick: 501, dimension: 'minecraft:overworld', self: expect.anything() }]);
    } finally {
      controller.abort();
      await fake.close();
    }
  });

  it('accepts new events after a server restart because the epoch reset moves the cursor back', async () => {
    let streamCalls = 0;
    const fake = await fakeObserver((req, res) => {
      if (!req.url?.startsWith('/stream')) {
        res.writeHead(404).end();
        return;
      }
      streamCalls += 1;
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      // A fresh JVM seeded a new wall-clock epoch and restarted seq at 1.
      sse(res, 'stream_reset', { epoch: 1_700_000_000_000, seq: 0, reason: 'epoch_changed' });
      sse(res, 'block_changed', {
        seq: 1,
        tick: 1,
        dimension: 'minecraft:overworld',
        pos: [0, 64, 0],
        before: { id: 'minecraft:stone' },
        after: { id: 'minecraft:air' },
        actor: 'Agent',
      });
      res.end();
    });
    const controller = new AbortController();
    try {
      const port = new ObserverWorldPort({ config: { baseUrl: fake.url, timeoutMs: 2000 } });
      const frames = await takeStream(port, 2, controller.signal);
      controller.abort();
      expect(frames[0]).toEqual({ kind: 'stream_reset', epoch: 1_700_000_000_000, seq: 0, reason: 'epoch_changed' });
      // seq=1 would have been discarded by the old cursor (seq=5); the reset must re-base it.
      expect(frames[1]).toMatchObject({ kind: 'block_changed', seq: 1 });
      expect(fake.seen.filter((s) => s.url?.startsWith('/stream')).map((s) => s.url)).toEqual(['/stream?epoch=1&seq=5']);
    } finally {
      controller.abort();
      await fake.close();
    }
  });

  it('propagates a surface_dirty boundary so the consumer can re-read the shell', async () => {
    const fake = await fakeObserver((req, res) => {
      if (!req.url?.startsWith('/stream')) {
        res.writeHead(404).end();
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      sse(res, 'stream_reset', { epoch: 1, seq: 5, reason: 'subscribed' });
      sse(res, 'stream_reset', { epoch: 1, seq: 9, reason: 'surface_dirty' });
      res.end();
    });
    const controller = new AbortController();
    try {
      const port = new ObserverWorldPort({ config: { baseUrl: fake.url, timeoutMs: 2000 } });
      const frames = await takeStream(port, 2, controller.signal);
      controller.abort();
      expect(frames).toEqual([boundary(1, 5, 'subscribed'), boundary(1, 9, 'surface_dirty')]);
    } finally {
      controller.abort();
      await fake.close();
    }
  });

  it('reconnects when an established stream sends no bytes for the idle timeout', async () => {
    let streamCalls = 0;
    const fake = await fakeObserver((req, res) => {
      if (!req.url?.startsWith('/stream')) {
        res.writeHead(404).end();
        return;
      }
      streamCalls += 1;
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.flushHeaders();
      if (streamCalls === 1) return; // headers only, then silence: a half-open socket
      sse(res, 'stream_reset', { epoch: 1, seq: 5, reason: 'subscribed' });
      sse(res, 'self_tick', { tick: 7, dimension: 'minecraft:overworld', self: wireSelf() });
    });
    const controller = new AbortController();
    try {
      const port = new ObserverWorldPort({
        config: { baseUrl: fake.url, timeoutMs: 2000 },
        streamIdleTimeoutMs: 150,
      });
      const frames: StreamFrame[] = [];
      for await (const frame of port.stream({ epoch: 1, seq: 5 }, controller.signal)) {
        frames.push(frame);
        if (frame.kind === 'self_tick') break;
      }
      controller.abort();
      expect(streamCalls).toBeGreaterThanOrEqual(2);
      expect(frames[0]).toEqual(boundary(1, 5, 'subscribed'));
      expect(frames[1]).toMatchObject({ kind: 'self_tick', tick: 7 });
      expect(fake.seen.filter((s) => s.url?.startsWith('/stream')).map((s) => s.url)).toEqual([
        '/stream?epoch=1&seq=5',
        '/stream?epoch=1&seq=5',
      ]);
    } finally {
      controller.abort();
      await fake.close();
    }
  });

  it('reconnects when the SSE response headers never arrive', async () => {
    let streamCalls = 0;
    const fake = await fakeObserver((req, res) => {
      if (!req.url?.startsWith('/stream')) {
        res.writeHead(404).end();
        return;
      }
      streamCalls += 1;
      if (streamCalls === 1) return; // accept the request, never send headers
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      sse(res, 'stream_reset', { epoch: 1, seq: 5, reason: 'subscribed' });
      sse(res, 'self_tick', { tick: 7, dimension: 'minecraft:overworld', self: wireSelf() });
    });
    const controller = new AbortController();
    try {
      const port = new ObserverWorldPort({
        config: { baseUrl: fake.url, timeoutMs: 2000 },
        streamConnectTimeoutMs: 150,
        streamIdleTimeoutMs: 5000,
      });
      const frames: StreamFrame[] = [];
      for await (const frame of port.stream({ epoch: 1, seq: 5 }, controller.signal)) {
        frames.push(frame);
        if (frame.kind === 'self_tick') break;
      }
      controller.abort();
      expect(streamCalls).toBeGreaterThanOrEqual(2);
      expect(frames[0]).toEqual(boundary(1, 5, 'subscribed'));
      expect(frames[1]).toMatchObject({ kind: 'self_tick', tick: 7 });
    } finally {
      controller.abort();
      await fake.close();
    }
  });
});

describe('ObserverWorldPort tool capability', () => {
  it('normalizes the empty-hand candidate when the wire omits inv_slot', async () => {
    const fake = await fakeObserver((_req, res) => json(res, {
      ok: true,
      cursor: { epoch: 2, seq: 9 },
      dimension: 'minecraft:overworld',
      server_tick: 77,
      inventory: [{ inv_slot: 0, item: 'minecraft:wooden_pickaxe', count: 1 }],
      targets: [{
        pos: [3, 64, 3],
        spec: { id: 'minecraft:oak_log' },
        requires_correct_tool_for_drops: false,
        tools: [
          { inv_slot: 0, correct_for_drops: true, base_destroy_speed: 2 },
          { correct_for_drops: true, base_destroy_speed: 1 },
        ],
      }],
      caveat: 'base_destroy_speed_only',
    }));
    try {
      const port = new ObserverWorldPort({ config: { baseUrl: fake.url, timeoutMs: 2000 }, player: 'Agent' });
      const fact = await port.toolEval({
        dimension: 'minecraft:overworld',
        targets: [{ pos: [3, 64, 3], expected: { id: 'minecraft:oak_log' } }],
      });
      expect(isUnknown(fact)).toBe(false);
      if (isUnknown(fact)) return;
      expect(fake.seen[0]?.url).toBe('/tool_eval');
      expect(fact.value.targets[0]?.tools).toEqual([
        { invSlot: 0, correctForDrops: true, baseDestroySpeed: 2 },
        { invSlot: null, correctForDrops: true, baseDestroySpeed: 1 },
      ]);
    } finally {
      await fake.close();
    }
  });
});
