import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { validateMcpCall, type ActionResult, type MotionStreamRequest, type Receipt } from '@mc-agent/schema';
import { FLOW_IR_SPEC, SkillLibrary, WorkingMemory } from '@mc-agent/knowledge';
import { ClientModBodyAdapter } from '@mc-agent/adapters-client-mod';
import { BodyLease } from '@mc-agent/kernel';
import { SurfaceShell } from '../../packages/world/src/v2/surfaceShell.js';
import { MotionStream } from '../../packages/kernel/src/motionStream.js';
import { runContextEpisode } from '../../apps/agent/src/contextHost.js';
import { ResidentRuntime } from '../../apps/agent/src/runtime.js';
import { projectedRay } from '../../apps/agent/src/vision.js';
import { emptySnapshot, fact, FakeWorldPort, selfState } from '../helpers/fakePort.js';
import { FakeBodyPort } from '../helpers/fakeBody.js';

describe('Phase 5 contracts', () => {
  it('rejects stale connected air immediately and replaces coverage beyond the changed neighbourhood', async () => {
    let open = true;
    const box = { min: [17, 65, 0] as const, max: [17, 66, 0] as const };
    const shell = new SurfaceShell({
      snapshotBox: async () => fact({
        tick: 100, cells: open ? [] : [{ pos: [1, 65, 0], spec: { id: 'minecraft:stone' }, faces: [] }],
        airSpans: open ? [[17, 0, 65, 66]] : [], truncated: false,
      }),
    }, 'minecraft:overworld');
    await shell.refresh([0, 64, 0]);
    expect(shell.airIn(box)).toHaveLength(2);
    expect(shell.airAt([17, 65, 0])?.id).toBe('minecraft:air');
    open = false;
    shell.patch([1, 65, 0]);
    expect(shell.ready).toBe(false);
    await shell.whenIdle();
    expect(shell.ready).toBe(true);
    expect(shell.airAt([17, 65, 0])).toBeUndefined();
  });

  it('projects using the stored frame rather than the current yaw', () => {
    const frame = { frameId: 'f', tick: 10, capturedAt: 1, dim: 'minecraft:overworld', pos: [3, 64, 4] as const,
      eyeHeight: 1.62, yaw: 0, pitch: 0, fov: 90, width: 1200, height: 600 };
    const center = projectedRay(frame, 0.5, 0.5);
    expect(center.direction[2]).toBeCloseTo(1);
    expect(center.eye).toEqual([3, 65.62, 4]);
    expect(projectedRay(frame, 1, 0.5).yaw).toBeCloseTo(63.4349, 3);
    expect(projectedRay(frame, 0.5, 0).pitch).toBeCloseTo(-45);
    expect(validateMcpCall('obs__query', { op: 'inspect_view', args: { question: '', views: [{ frameId: 'latest' }] } }).ok).toBe(false);
  });

  it('finishes a committed two-file journal on restart and protects built-in skills', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mcagent-working-test-'));
    try {
      const path = join(dir, 'skills.json');
      const skills = SkillLibrary.load(path);
      skills.installBuiltin(FLOW_IR_SPEC);
      const memory = new WorkingMemory(skills, path);
      memory.write('original');
      expect(() => memory.checkpoint('replace', { name: FLOW_IR_SPEC.name, text: 'forged' })).toThrow(/read-only/);
      expect(memory.read()).toBe('original');
      const skill = skills.prepareWrite({ name: 'method', text: 'tested steps' });
      writeFileSync(join(dir, '.working-checkpoint.json'), JSON.stringify({ skill, text: 'checkpoint' }));
      const next = SkillLibrary.load(path);
      const restored = new WorkingMemory(next, path);
      expect(restored.read()).toBe('checkpoint');
      expect(next.get('method')).toEqual(skill);
      expect(new WorkingMemory(SkillLibrary.load(path), path).read()).toBe('checkpoint');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('confirms a checkpoint before discarding old context or dispatching further actions', async () => {
    const call = vi.fn(async (name: string, args: Record<string, unknown> = {}) => ({
      tool: name, effectStatus: 'pass', controlStatus: 'completed',
      ...(args.op === 'working_read' ? { data: { text: 'checkpoint clue' } } : {}),
    }));
    const result = await runContextEpisode({ call, registry: { list: () => [] } } as never, async (messages) => {
      const last = messages.at(-1)?.text ?? '';
      if (last === 'objective') return { text: 'old transcript', contextTokens: 120000 };
      if (last.includes('Context limit') && !messages.some((m) => m.text.includes('act__nav'))) {
        return { tool: { name: 'act__nav' } };
      }
      if (last.includes('Context limit')) return { tool: { name: 'skill', args: { op: 'checkpoint', args: { text: 'checkpoint clue' } } } };
      expect(messages.some((m) => m.text === 'old transcript')).toBe(false);
      expect(messages.some((m) => m.text.includes('checkpoint clue'))).toBe(true);
      return { done: true };
    }, { system: 'system', objective: 'objective' });
    expect(result).toEqual({ resets: 1, outcome: 'done' });
    expect(call.mock.calls.map(([name]) => name)).toEqual(['skill', 'skill', 'obs__look']);
  });

  it('buffers one continuation and normalizes exactly once at the end', async () => {
    const clean = vi.fn(async () => {});
    const drive = vi.fn<() => Promise<Receipt>>();
    let finish!: (receipt: Receipt) => void;
    drive.mockImplementationOnce(() => new Promise((r) => { finish = r; })).mockResolvedValue({ accepted: true });
    const report = (receipt: Receipt): ActionResult => ({
      tool: 'body.motion.stream', effectStatus: receipt.accepted ? 'pass' : 'fail',
      controlStatus: receipt.accepted ? 'completed' : 'blocked', hud: {} as ActionResult['hud'],
    });
    const stream = new MotionStream(async (run) => {
      const receipt = await run(new AbortController().signal, () => {});
      return { ...report(receipt), data: receipt };
    }, async (request, signal) => {
      const receipt = await driven(request, signal);
      return { receipt, report: () => report(receipt) };
    }, clean, report);
    const driven = vi.fn((_request: MotionStreamRequest, _signal: AbortSignal) => drive());
    const request = { streamId: 'moving', chunks: [{ ticks: 2, keys: { forward: true } }] };
    const first = stream.submit({ ...request, holdTail: true });
    const second = stream.submit({ ...request, holdTail: false });
    expect((await stream.submit(request)).controlStatus).toBe('blocked');
    finish({ accepted: true });
    expect((await first).effectStatus).toBe('pass');
    expect((await second).effectStatus).toBe('pass');
    expect(drive).toHaveBeenCalledTimes(2);
    expect(driven.mock.calls.map(([batch]) => batch.holdTail)).toEqual([true, false]);
    expect(clean).toHaveBeenCalledTimes(1);
  });

  it('reports live entity hits, misses, and historical directions separately', async () => {
    const body = new ClientModBodyAdapter();
    const frame = { frameId: 'new', tick: 100, capturedAt: Date.now(), dim: 'minecraft:overworld',
      pos: [0.5, 64, 0.5], eyeHeight: 1.62, yaw: 0, pitch: 0, fov: 90, width: 800, height: 600 };
    const read = vi.spyOn(body, 'readFrame').mockImplementation(async (args) =>
      ({ ...frame, frameId: args.frameId === 'old' ? 'old' : 'new' }));
    const stop = vi.spyOn(body.motion, 'stop').mockResolvedValue();
    vi.spyOn(body.session, 'leave').mockResolvedValue({ accepted: true });
    await withResident(body, async (runtime, world) => {
      const ray = (frameId = 'new') => runtime.call('obs__query',
        { op: 'pixel_raycast', args: { frameId, u: 0.5, v: 0.5 } }) as Promise<ActionResult>;
      const entity = { id: 5, type: 'minecraft:villager', pos: [0, 64, 2] as const, dist: 2 };
      world.raycastResult = fact({ entity });
      expect((await ray()).data).toMatchObject({ rayStatus: 'hit', entity });
      world.raycastResult = fact({});
      expect((await ray()).data).toMatchObject({ rayStatus: 'miss', source: 'live_authoritative' });
      expect((await ray('old')).data).toMatchObject({ rayStatus: 'frame_not_current', directionOnly: true });
      expect(world.raycastRequests).toHaveLength(2);
      expect(read).toHaveBeenCalled();
      expect(stop).not.toHaveBeenCalled();
    });
  });

  it('returns a cancelled ClientMod walk without waiting for a screenshot', async () => {
    const body = new ClientModBodyAdapter();
    const read = vi.spyOn(body, 'readFrame');
    vi.spyOn(body, 'markFrame').mockResolvedValue(undefined);
    vi.spyOn(body.motion, 'walk').mockResolvedValue({ accepted: true, code: 'cancelled' });
    vi.spyOn(body.motion, 'stop').mockResolvedValue();
    vi.spyOn(body.session, 'leave').mockResolvedValue({ accepted: true });
    await withResident(body, async (runtime) => {
      const result = await runtime.call('body__motion', {
        op: 'walk', args: { target: { kind: 'cell', pos: [0, 64, 4] } },
      });
      expect(result).toMatchObject({ controlStatus: 'cancelled' });
      expect(read).not.toHaveBeenCalled();
    });
  });

  it('keeps read-only operations concurrent and isolates a failed batch from its queued successor', async () => {
    const body = new FakeBodyPort();
    let finish!: (receipt: Receipt) => void;
    body.motion.stream = vi.fn().mockImplementationOnce(() => Promise.resolve({ accepted: true, detail: 'first driver' }))
      .mockImplementationOnce(() => new Promise<Receipt>((resolve) => { finish = resolve; }));
    await withResident(body, async (runtime) => {
      const stream = (holdTail = false) => runtime.call('body__motion', {
        op: 'stream', args: { streamId: 'test', chunks: [{ ticks: 1, keys: {} }], holdTail },
      }) as Promise<ActionResult>;
      const first = await stream(true);
      expect(first).toMatchObject({ controlOnly: true, data: { continues: true, receipt: { detail: 'first driver' } } });
      expect(first.delta).toBeDefined();
      await runtime.call('obs__query', { op: 'inventory' });
      await runtime.call('watch', { op: 'list' });
      await runtime.call('skill', { op: 'working_read' });
      expect(body.stopCalls).toBe(0);
      const failed = stream();
      await vi.waitFor(() => expect(body.motion.stream).toHaveBeenCalledTimes(2));
      const queued = stream();
      finish({ accepted: false, code: 'blocked_by', detail: 'second driver' });
      expect(await failed).toMatchObject({ controlOnly: true, data: { receipt: { detail: 'second driver' } } });
      const discarded = await queued;
      expect(discarded).toMatchObject({ controlStatus: 'cancelled', reasonDetail: 'queued batch was not dispatched' });
      expect(discarded.delta).toBeUndefined();
      expect(body.motion.stream).toHaveBeenCalledTimes(2);
    });
  });

  it('settles a held stream before explicit stop returns', async () => {
    const body = new FakeBodyPort();
    body.motion.stream = vi.fn().mockResolvedValue({ accepted: true });
    await withResident(body, async (runtime) => {
      const stream = (streamId: string, holdTail = false) => runtime.call('body__motion', {
        op: 'stream', args: { streamId, chunks: [{ ticks: 1, keys: {} }], holdTail },
      });
      expect(await stream('old', true)).toMatchObject({ data: { continues: true } });
      const stopped = await runtime.call('body__motion', { op: 'stop' });
      expect(body.stopCalls).toBe(1);
      expect(await stream('new')).toMatchObject({ effectStatus: 'pass', controlOnly: true });
      expect(stopped).toMatchObject({ controlStatus: 'completed', data: { stopped: true }, delta: expect.any(Object) });
      expect(body.motion.stream).toHaveBeenCalledTimes(2);
    });
  });

  it('sends a new explicit idle stop after an acknowledged normalization', async () => {
    const body = new FakeBodyPort();
    const lease = new BodyLease(body);
    await lease.finishMotion();
    await lease.stop();
    expect(body.stopCalls).toBe(2);
  });

  it('retries a failed idle normalization on explicit stop', async () => {
    const body = new FakeBodyPort();
    const failure = new Error('stop rejected');
    const stop = vi.spyOn(body.motion, 'stop').mockRejectedValueOnce(failure).mockResolvedValue();
    const lease = new BodyLease(body);
    await expect(lease.finishMotion()).rejects.toBe(failure);
    expect(lease.lastStopFailure).toBe(failure);
    await expect(lease.stop()).resolves.toBeUndefined();
    expect(stop).toHaveBeenCalledTimes(2);
    expect(lease.lastStopFailure).toBeNull();
  });

  it('shares a pending stop but retries after its deadline', async () => {
    vi.useFakeTimers();
    try {
      const body = new FakeBodyPort();
      const stop = vi.spyOn(body.motion, 'stop').mockImplementationOnce(() => new Promise<void>(() => {}))
        .mockResolvedValue();
      const lease = new BodyLease(body);
      const normalization = expect(lease.finishMotion()).rejects.toThrow('body stop timed out');
      const explicit = expect(lease.stop()).rejects.toThrow('body stop timed out');
      expect(stop).toHaveBeenCalledTimes(1);
      await vi.runAllTimersAsync();
      await Promise.all([normalization, explicit]);
      expect(lease.lastStopFailure?.message).toBe('body stop timed out');
      await lease.stop();
      expect(stop).toHaveBeenCalledTimes(2);
      expect(lease.lastStopFailure).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('includes tool schemas in the checkpoint budget', async () => {
    const registry = { list: () => [{ name: 'test', inputSchema: { description: 'x'.repeat(330) } }] };
    const driver = vi.fn().mockResolvedValueOnce({}).mockResolvedValueOnce({ done: true });
    const result = await runContextEpisode({ registry } as never, driver,
      { system: 'system', objective: 'objective', softTokens: 100, maxTurns: 2 });
    expect(result.outcome).toBe('turn_limit');
    expect(driver.mock.calls[1]?.[0].at(-1)?.text).toContain('Context limit');
  });

  it('stops when even the resumed context exceeds the budget', async () => {
    const call = vi.fn(async () => ({ effectStatus: 'pass' }));
    const driver = vi.fn().mockResolvedValueOnce({ contextTokens: 120000 })
      .mockResolvedValueOnce({ tool: { name: 'skill', args: { op: 'checkpoint' } } })
      .mockResolvedValueOnce({ contextTokens: 120000, tool: { name: 'act__nav' } });
    const result = await runContextEpisode({ call, registry: { list: () => [] } } as never, driver,
      { system: 'system', objective: 'objective' });
    expect(result).toEqual({ resets: 1, outcome: 'context_too_large' });
    expect(call.mock.calls).toHaveLength(3);
  });
});

async function withResident(
  body: FakeBodyPort | ClientModBodyAdapter, test: (runtime: ResidentRuntime, world: FakeWorldPort) => Promise<void>,
) {
  const dir = mkdtempSync(join(tmpdir(), 'mcagent-resident-test-'));
  const world = new FakeWorldPort();
  world.snapshotHandler = () => fact(emptySnapshot({ self: selfState(), airSpans: [] }));
  const runtime = new ResidentRuntime(world, body, { autoJoin: false, username: 'Agent', survivalRules: [],
    skillsPath: join(dir, 'skills.json'), actionsPath: join(dir, 'actions.json') });
  try {
    await runtime.start();
    await test(runtime, world);
  } finally {
    world.frames.end();
    await runtime.stop();
    rmSync(dir, { recursive: true, force: true });
  }
}
