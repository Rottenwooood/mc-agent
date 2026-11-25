import { describe, expect, it } from 'vitest';
import { BodyLease, LeaseBusyError } from '@mc-agent/kernel';
import { FakeBodyPort } from '../helpers/fakeBody.js';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('BodyLease', () => {
  it('P0 preempts P3 through the single preempt entry and hard-stops the body', async () => {
    const body = new FakeBodyPort();
    const lease = new BodyLease(body);
    let aborted = 0;
    const running = lease.acquire(3, 'walk', async (signal) => {
      signal.addEventListener('abort', () => { aborted += 1; }, { once: true });
      await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }));
      return 'done';
    });
    await sleep(5);
    expect(lease.info).toMatchObject({ priority: 3, label: 'walk' });
    await lease.preempt(0, 'reflex_triggered', 'creeper');
    expect(aborted).toBe(1);
    expect(body.stopCalls).toBe(1);
    expect(await running).toBe('done');
    expect(lease.idle).toBe(true);
    expect(lease.lastPreempt).toMatchObject({ priority: 0, reason: 'reflex_triggered' });
  });

  it('same-priority P3 is busy while P1 preempts a P3 holder', async () => {
    const body = new FakeBodyPort();
    const lease = new BodyLease(body);
    let release!: () => void;
    const running = lease.acquire(3, 'held', async (signal) => {
      await new Promise<void>((resolve) => {
        release = resolve;
        signal.addEventListener('abort', () => resolve(), { once: true });
      });
    });
    await sleep(5);
    await expect(lease.acquire(3, 'second', async () => 'x')).rejects.toBeInstanceOf(LeaseBusyError);
    await lease.preempt(1, 'guard_tripped');
    expect(body.stopCalls).toBe(1);
    release();
    await running;
  });


  it('holds a new claimant behind both task exit and the physical stop barrier', async () => {
    const body = new FakeBodyPort();
    const lease = new BodyLease(body);
    let releaseStop!: () => void;
    body.stopGate = new Promise<void>((resolve) => { releaseStop = resolve; });
    let oldExited = false;
    const old = lease.acquire(3, 'old', async (signal) => {
      await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }));
      oldExited = true;
    });
    await sleep(5);
    const preempting = lease.preempt(0, 'reflex_triggered');
    await sleep(5);
    expect(oldExited).toBe(true);
    let newStarted = false;
    const next = lease.acquire(3, 'new', async () => { newStarted = true; return 'new'; });
    await sleep(15);
    expect(newStarted).toBe(false);
    releaseStop();
    await preempting;
    expect(await next).toBe('new');
    await old;
    body.stopGate = null;
  });

  it('does not release the stop barrier as success when stop fails, and retries it', async () => {
    const body = new FakeBodyPort();
    const lease = new BodyLease(body);
    const running = lease.acquire(3, 'old', async (signal) => {
      await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }));
    });
    await sleep(5);
    body.stopError = new Error('driver stuck');
    await expect(lease.preempt(0, 'reflex_triggered')).rejects.toThrow('driver stuck');
    await running;
    await expect(lease.acquire(3, 'blocked', async () => 'bad')).rejects.toThrow('driver stuck');
    body.stopError = null;
    expect(await lease.acquire(3, 'recovered', async () => 'ok')).toBe('ok');
  });

  it('watchdog may end its own P3 lease', async () => {
    const body = new FakeBodyPort();
    const lease = new BodyLease(body);
    let aborted = false;
    const running = lease.acquire(3, 'mine', async (signal) => {
      await new Promise<void>((resolve) => signal.addEventListener('abort', () => {
        aborted = true;
        resolve();
      }, { once: true }));
    });
    await sleep(5);
    await lease.preempt(3, 'stalled');
    expect(aborted).toBe(true);
    await running;
    expect(body.stopCalls).toBe(1);
  });
});
