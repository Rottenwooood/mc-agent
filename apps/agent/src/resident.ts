// Resident process: the single owner of the v2 world/body/kernel/flow/tool surface.
// The MCP bridge connects to its Unix socket; all model sessions share this one body.

import net from 'node:net';
import fs from 'node:fs';
import path from 'node:path';
import type { ToolSummary } from './protocol.js';
import { socketPath, type Req, type Res } from './protocol.js';
import { createRuntimeFromEnv, type ResidentRuntime } from './runtime.js';

function writeLine(conn: net.Socket, msg: unknown): void {
  try { conn.write(JSON.stringify(msg) + '\n'); } catch { /* peer gone */ }
}

export interface Resident {
  runtime: ResidentRuntime;
  sockPath: string;
  close(): Promise<void>;
}

export async function startResident(opts: {
  runtime?: ResidentRuntime;
  sockPath?: string;
  startRuntime?: boolean;
} = {}): Promise<Resident> {
  const runtime = opts.runtime ?? createRuntimeFromEnv();
  const sockPath = opts.sockPath ?? socketPath();
  fs.mkdirSync(path.dirname(sockPath), { recursive: true });
  try { fs.unlinkSync(sockPath); } catch { /* no stale socket */ }

  const connections = new Set<net.Socket>();
  let signature = '';

  const sync = (): void => {
    // Tools are fixed; this keeps runtime flow definitions synced with active library versions.
    runtime.syncDynamicTools();
    const next = runtime.registry.list().map((t) => t.name).sort().join(',');
    if (next !== signature) {
      signature = next;
      for (const conn of connections) writeLine(conn, { op: 'tools_changed' });
    }
  };

  const tools = (): ToolSummary[] => runtime.registry.list().map((t) => ({
    name: t.name,
    title: t.title,
    description: t.description,
    inputSchema: t.inputSchema,
  }));

  const server = net.createServer((conn) => {
    connections.add(conn);
    conn.setEncoding('utf8');
    const client = new AbortController();
    const inflight = new Map<number, AbortController>();
    let buf = '';
    conn.on('data', (d) => {
      buf += d;
      let i: number;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (!line) continue;
        let msg: Req;
        try { msg = JSON.parse(line) as Req; } catch { continue; }
        void handle(conn, msg, client.signal, inflight);
      }
    });
    conn.on('error', () => {});
    conn.on('close', () => {
      client.abort();
      for (const ctrl of inflight.values()) ctrl.abort();
      inflight.clear();
      connections.delete(conn);
    });
  });

  async function handle(
    conn: net.Socket,
    msg: Req,
    connSignal: AbortSignal,
    inflight: Map<number, AbortController>,
  ): Promise<void> {
    try {
      if (msg.op === 'list') {
        writeLine(conn, { id: msg.id, ok: true, tools: tools() });
        return;
      }
      if (msg.op === 'cancel') {
        inflight.get(msg.targetId)?.abort();
        writeLine(conn, { id: msg.id, ok: true });
        return;
      }
      if (msg.op === 'call') {
        const reqCtrl = new AbortController();
        const onConnAbort = (): void => reqCtrl.abort();
        if (connSignal.aborted) reqCtrl.abort();
        else connSignal.addEventListener('abort', onConnAbort, { once: true });
        inflight.set(msg.id, reqCtrl);
        let lastProgress = -Infinity;
        try {
          const result = await runtime.call(msg.name, msg.args ?? {}, {
            signal: reqCtrl.signal,
            onProgress: () => {
              const now = performance.now();
              if (!reqCtrl.signal.aborted && now - lastProgress >= 250) {
                lastProgress = now;
                writeLine(conn, { id: msg.id, op: 'progress' });
              }
            },
          });
          writeLine(conn, { id: msg.id, ok: true, result });
          sync();
        } finally {
          inflight.delete(msg.id);
          connSignal.removeEventListener('abort', onConnAbort);
        }
        return;
      }
      writeLine(conn, { id: (msg as { id: number }).id, ok: false, error: 'bad_op' });
    } catch (e) {
      writeLine(conn, { id: msg.id, ok: false, error: String((e as Error)?.message ?? e) });
    }
  }

  sync();
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(sockPath, () => resolve());
  });

  // Socket is up first; the slow world/body bootstrap must not block MCP startup.
  if (opts.startRuntime !== false) {
    void runtime.start().catch((e) => console.error('[resident] start failed:', String((e as Error)?.message ?? e)));
  }

  return {
    runtime,
    sockPath,
    close: async () => {
      const closed = new Promise<void>((resolve) => server.close(() => resolve()));
      for (const conn of connections) conn.destroy();
      await closed;
      await runtime.stop();
    },
  };
}
