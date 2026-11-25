import { describe, expect, it } from 'vitest';
import { EventBus } from '@mc-agent/world/v2';
import type { StreamFrame } from '@mc-agent/schema';
import { FakeWorldPort, selfState } from '../helpers/fakePort.js';

const selfTick = (tick: number): StreamFrame => ({
  kind: 'self_tick',
  tick,
  dimension: 'minecraft:overworld',
  self: selfState(),
});

const settle = () => new Promise((r) => setTimeout(r, 15));

describe('EventBus', () => {
  it('dispatches typed frames and keeps the reconnect cursor', async () => {
    const port = new FakeWorldPort();
    const bus = new EventBus(port, { retryMs: 5 });
    const seen: string[] = [];
    bus.on('self_tick', (f) => seen.push(`self:${f.tick}`));
    bus.on('block_changed', (f) => seen.push(`block:${f.seq}`));
    bus.on('stream_reset', (f) => seen.push(`reset:${f.epoch}`));
    bus.start();

    port.frames.push(selfTick(10));
    port.frames.push({
      kind: 'block_changed',
      seq: 5,
      tick: 11,
      dimension: 'minecraft:overworld',
      pos: [1, 64, 1],
      before: { id: 'minecraft:stone' },
      after: { id: 'minecraft:air' },
      actor: 'Agent',
    });
    port.frames.push({ kind: 'stream_reset', epoch: 2, seq: 0, reason: 'surface_dirty' });
    await settle();
    bus.stop();

    expect(seen).toEqual(['self:10', 'block:5', 'reset:2']);
    expect(port.streamCalls[0]).toBeUndefined();
    expect(bus.streamCursor).toEqual({ epoch: 2, seq: 0 });
  });

  it('resumes from the acknowledged cursor after start/stop', async () => {
    const port = new FakeWorldPort();
    const bus = new EventBus(port, { retryMs: 5 });
    bus.start();
    port.frames.push({ kind: 'inventory_changed', seq: 7, tick: 12, slotDiffs: [] });
    await settle();
    bus.stop();
    expect(bus.streamCursor).toEqual({ epoch: 0, seq: 7 });

    bus.start();
    await settle();
    bus.stop();
    expect(port.streamCalls[1]).toEqual({ epoch: 0, seq: 7 });
  });

  it('isolates listener failures and supports unsubscribe', async () => {
    const port = new FakeWorldPort();
    const bus = new EventBus(port, { retryMs: 5, onError: () => {} });
    const seen: number[] = [];
    bus.on('self_tick', () => {
      throw new Error('boom');
    });
    const off = bus.on('self_tick', (f) => seen.push(f.tick));
    bus.start();
    port.frames.push(selfTick(1));
    await settle();
    off();
    port.frames.push(selfTick(2));
    await settle();
    bus.stop();
    expect(seen).toEqual([1]);
  });
});
