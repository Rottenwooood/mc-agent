import type { ResidentRuntime } from './runtime.js';

export type HostMessage = { role: 'system' | 'user' | 'assistant' | 'tool'; text: string; images?: string[] };
export type HostTurn = {
  text?: string;
  tool?: { name: string; args?: Record<string, unknown> };
  /** Input context size of this turn, not a sum of earlier request usage. */
  contextTokens?: number;
  done?: boolean;
};
export type ModelTurn = (messages: readonly HostMessage[], tools: ReturnType<ResidentRuntime['registry']['list']>) => Promise<HostTurn>;

const CHECKPOINT = 'Context limit approaching. Call skill checkpoint now. Keep current objective, open risks, and essential clues with (dim, tick) in the working text. Do not continue actions until the checkpoint succeeds.';

function toolMessage(tool: string, raw: unknown): HostMessage {
  const { _images, ...result } = (raw ?? {}) as Record<string, unknown>;
  return {
    role: 'tool', text: JSON.stringify({ tool, ...result }),
    ...(Array.isArray(_images) ? { images: _images as string[] } : {}),
  };
}

export async function runContextEpisode(
  runtime: ResidentRuntime,
  model: ModelTurn,
  opts: { system: string; objective: string; softTokens?: number; maxTurns?: number },
): Promise<{ resets: number; outcome: 'done' | 'turn_limit' | 'checkpoint_failed' | 'context_too_large' }> {
  const limit = opts.softTokens ?? 120_000;
  const seed: HostMessage[] = [{ role: 'system', text: opts.system }, { role: 'user', text: opts.objective }];
  let messages = [...seed];
  let pending = false;
  let checkpointMisses = 0;
  let resets = 0;
  let recent: string[] = [];
  const tools = runtime.registry.list();
  const schemaTokens = Math.ceil(Buffer.byteLength(JSON.stringify(tools, (key, value) => key === 'handler' ? undefined : value)) / 3);
  const estimate = () => messages.reduce((n, m) =>
    n + Math.ceil(Buffer.byteLength(m.text) / 3) + (m.images?.length ?? 0) * 300, schemaTokens);
  let justResumed = false;
  for (let i = 0; i < (opts.maxTurns ?? 1000); i++) {
    const turn = await model(messages, tools);
    if (turn.text) messages.push({ role: 'assistant', text: turn.text });
    if (turn.done && !pending) return { resets, outcome: 'done' };
    if (justResumed && (turn.contextTokens ?? 0) >= limit) return { resets, outcome: 'context_too_large' };
    justResumed = false;
    if (turn.tool) {
      const { name, args } = turn.tool;
      const checkpoint = name === 'skill' && args?.op === 'checkpoint';
      messages.push({ role: 'assistant', text: JSON.stringify(turn.tool) });
      if (pending && !checkpoint) {
        messages.push({ role: 'system', text: CHECKPOINT });
      } else {
        const result = await runtime.call(name, args) as Record<string, unknown>;
        const output = toolMessage(name, result);
        messages.push(output);
        if (pending && checkpoint && result.effectStatus === 'pass') {
          const note = await runtime.call('skill', { op: 'working_read' });
          const look = await runtime.call('obs__look', { detail: 'brief' });
          messages = [
            ...seed,
            { role: 'system', text: 'Resumed from checkpoint. Notes are clues, not live evidence.' },
            toolMessage('skill.working_read', note),
            { role: 'system', text: `Recent actions: ${recent.join('; ')}` },
            toolMessage('obs__look', look),
          ];
          pending = false;
          checkpointMisses = 0;
          recent = [];
          resets++;
          if (estimate() >= limit) return { resets, outcome: 'context_too_large' };
          justResumed = true;
          continue;
        }
        recent.push(`${String(result.tool ?? name)}: ${String(result.effectStatus ?? 'unknown')}/${String(result.controlStatus ?? 'unknown')}${result.reason ? ` (${String(result.reason)})` : ''}`);
        if (recent.length > 6) recent.shift();
      }
    }
    if (pending && ++checkpointMisses >= 4) return { resets, outcome: 'checkpoint_failed' };
    if (!pending && Math.max(turn.contextTokens ?? 0, estimate()) >= limit) {
      pending = true;
      messages.push({ role: 'system', text: CHECKPOINT });
    }
  }
  return { resets, outcome: 'turn_limit' };
}
