import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { validateMcpCall, type ActionResult, type Receipt } from '@mc-agent/schema';
import { FLOW_IR_SPEC, SkillLibrary, WorkingMemory } from '@mc-agent/knowledge';
import { SurfaceShell } from '../../packages/world/src/v2/surfaceShell.js';
import { MotionStream } from '../../packages/kernel/src/motionStream.js';
import { runContextEpisode } from '../../apps/agent/src/contextHost.js';
import { projectedRay } from '../../apps/agent/src/vision.js';
import { fact } from '../helpers/fakePort.js';

describe('Phase 5 contracts', () => {
  it('rejects stale connected air immediately and replaces coverage beyond the changed neighbourhood', async () => {
    let open = true;
    const box = { min: [17, 65, 0] as const, max: [17, 66, 0] as const };
    const shell = new SurfaceShell({
      snapshotBox: async () => fact({ tick: 100, cells: [], airSpans: open ? [[17, 0, 65, 66]] : [], truncated: false }),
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
    const stream = new MotionStream(async (run) => report(await run(new AbortController().signal, () => {})), drive, clean, report);
    const request = { streamId: 'moving', chunks: [{ ticks: 2, keys: { forward: true } }] };
    const first = stream.submit(request);
    const second = stream.submit(request);
    expect((await stream.submit(request)).controlStatus).toBe('blocked');
    finish({ accepted: true });
    expect((await first).effectStatus).toBe('pass');
    expect((await second).effectStatus).toBe('pass');
    expect(drive).toHaveBeenCalledTimes(2);
    expect(clean).toHaveBeenCalledTimes(1);
  });
});
