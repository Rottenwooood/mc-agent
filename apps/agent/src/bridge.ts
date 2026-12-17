// Thin MCP stdio bridge: ensures the resident is running, then forwards tools/list and
// tools/call over the Unix socket. It holds no execution logic (framework §0).
//
// The resident is long-lived and may be restarted (code changes), so the bridge reconnects
// on demand: if the socket closes, pending calls reject and the next request re-attaches.

import net from 'node:net';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { ListToolsRequestSchema, CallToolRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { DEFAULT_FLOW_IDLE_TIMEOUT_MS, MAX_FLOW_IDLE_TIMEOUT_MS } from '@mc-agent/schema';
import { socketPath, type Req, type Res, type ResidentMsg, type ToolSummary } from './protocol.js';

const log = (...a: unknown[]) => console.error('[bridge]', ...a);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function tryConnect(sockPath: string, timeoutMs = 800): Promise<net.Socket | null> {
  return new Promise((resolve) => {
    const s = net.connect(sockPath);
    let done = false;
    const finish = (v: net.Socket | null) => {
      if (done) return;
      done = true;
      if (v) s.off('error', onErr);
      resolve(v);
    };
    const onErr = () => {
      s.destroy();
      finish(null);
    };
    s.once('error', onErr);
    s.once('connect', () => finish(s));
    setTimeout(() => {
      if (!done) {
        s.destroy();
        finish(null);
      }
    }, timeoutMs);
  });
}

async function connectResident(sockPath: string): Promise<net.Socket> {
  let s = await tryConnect(sockPath);
  if (s) return s;
  if (process.env.MCAGENT_SPAWN !== '0') {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const residentMain = path.join(here, 'main-resident.js');
    log('no resident; spawning', residentMain);
    const child = spawn(process.execPath, [residentMain], { detached: true, stdio: 'ignore', env: process.env });
    child.unref();
  }
  for (let i = 0; i < 100; i++) {
    await sleep(250);
    s = await tryConnect(sockPath);
    if (s) return s;
  }
  throw new Error('resident did not come up at ' + sockPath);
}

interface Pending {
  resolve: (m: Res) => void;
  reject: (e: Error) => void;
  progress?: () => void;
}

export class ResidentClient {
  private sock: net.Socket | null = null;
  private buf = '';
  private readonly pending = new Map<number, Pending>();
  private id = 1;
  private attaching: Promise<void> | null = null;
  private attachedOnce = false;
  /** Invoked when the resident reports that its tool surface changed (tools/list_changed). */
  onToolsChanged: (() => void) | null = null;
  /** Invoked when the resident broadcasts an asynchronous runtime event (interrupt_started / reflex_completed). */
  onRuntimeEvent: ((event: unknown) => void) | null = null;

  constructor(private readonly sockPath: string) {}

  private async attach(): Promise<void> {
    const sock = await connectResident(this.sockPath);
    this.sock = sock;
    this.buf = '';
    sock.setEncoding('utf8');
    sock.on('data', (d) => { if (this.sock === sock) this.onData(String(d)); });
    sock.on('error', () => this.onClose(sock));
    sock.on('close', () => this.onClose(sock));
    // Re-attached after a drop/retry: ask the client to re-list (the earlier list may have been
    // empty because the resident was not up yet).
    if (this.attachedOnce) this.onToolsChanged?.();
    this.attachedOnce = true;
  }

  private async ensure(): Promise<void> {
    if (this.sock) return;
    if (!this.attaching) {
      this.attaching = this.attach().finally(() => {
        this.attaching = null;
      });
    }
    await this.attaching;
  }

  private onClose(sock: net.Socket): void {
    if (this.sock !== sock) return;
    this.sock = null;
    const err = new Error('resident disconnected');
    for (const p of this.pending.values()) p.reject(err);
    this.pending.clear();
  }

  private onData(d: string): void {
    this.buf += d;
    let i: number;
    while ((i = this.buf.indexOf('\n')) >= 0) {
      const line = this.buf.slice(0, i).trim();
      this.buf = this.buf.slice(i + 1);
      if (!line) continue;
      let m: ResidentMsg;
      try {
        m = JSON.parse(line) as ResidentMsg;
      } catch {
        continue;
      }
      if (!m || typeof m !== 'object') continue;
      if ('op' in m) {
        if (m.op === 'progress') this.pending.get(m.id)?.progress?.();
        else if (m.op === 'tools_changed') this.onToolsChanged?.();
        else if (m.op === 'event') this.onRuntimeEvent?.(m.event);
      } else if (typeof m.ok === 'boolean') {
        const cb = this.pending.get(m.id);
        this.pending.delete(m.id);
        cb?.resolve(m);
      }
    }
  }

  private attempt(op: 'list' | 'call', name?: string, args?: Record<string, unknown>): Promise<Res> {
    const sock = this.sock;
    if (!sock) return Promise.reject(new Error('resident disconnected'));
    const id = this.id++;
    const msg: Req = op === 'list' ? { id, op: 'list' } : { id, op: 'call', name: name ?? '', args: args ?? {} };
    return new Promise((resolve, reject) => {
      const flow = op === 'call' && name === 'flow__run';
      const idle = args?.idleTimeoutMs;
      const idleMs = flow && typeof idle === 'number' && Number.isInteger(idle) && idle > 0 && idle <= MAX_FLOW_IDLE_TIMEOUT_MS
        ? idle : DEFAULT_FLOW_IDLE_TIMEOUT_MS;
      let t: ReturnType<typeof setTimeout>;
      const expire = () => {
        this.pending.delete(id);
        if (this.sock === sock) {
          try {
            sock.write(JSON.stringify({ id: this.id++, op: 'cancel', targetId: id }) + '\n');
          } catch {
            /* socket may already be closing */
          }
        }
        reject(new Error(`resident ${flow ? 'transport idle ' : ''}timeout: ${op}`));
      };
      const renew = () => {
        clearTimeout(t);
        t = setTimeout(expire, idleMs + (flow ? 10_000 : 0));
      };
      this.pending.set(id, {
        ...(flow ? { progress: renew } : {}),
        resolve: (m) => {
          clearTimeout(t);
          resolve(m);
        },
        reject: (e) => {
          clearTimeout(t);
          reject(e);
        },
      });
      renew();
      try {
        sock.write(JSON.stringify(msg) + '\n');
      } catch (err) {
        this.pending.delete(id);
        clearTimeout(t!);
        reject(err);
      }
    });
  }

  async request(op: 'list' | 'call', name?: string, args?: Record<string, unknown>): Promise<Res> {
    await this.ensure();
    try {
      return await this.attempt(op, name, args);
    } catch (e) {
      // Only list is replayable after losing a response to a sent request.
      if (op === 'list' && !this.sock) {
        await this.ensure();
        return await this.attempt(op, name, args);
      }
      throw e;
    }
  }
}

export async function startBridge(): Promise<void> {
  const sockPath = socketPath();
  const client = new ResidentClient(sockPath);

  const server = new Server({ name: 'mc-agent', version: '0.1.0' }, { capabilities: { tools: { listChanged: true }, logging: {} } });

  // The resident reports tool-surface changes; forward them as MCP tools/list_changed.
  client.onToolsChanged = () => {
    void server.sendToolListChanged();
  };
  // Forward asynchronous kernel interrupt/reflex events as standard MCP logging notifications.
  client.onRuntimeEvent = (event) => {
    void server.sendLoggingMessage({
      level: 'warning',
      logger: 'mc-agent',
      data: event,
    }).catch(() => {});
  };

  server.setRequestHandler(ListToolsRequestSchema, async () => {
    try {
      const r = await client.request('list');
      if (r.ok && 'tools' in r) {
        const tools = r.tools as unknown as ToolSummary[];
        return { tools };
      }
      return { tools: [] };
    } catch {
      // Resident not up yet — return an empty list instead of rejecting, so the MCP still loads
      // (OpenCode marks a server "failed" if its first tools/list errors out). It re-lists later.
      return { tools: [] };
    }
  });

  server.setRequestHandler(CallToolRequestSchema, async (req) => {
    const name = req.params.name;
    const args = (req.params.arguments ?? {}) as Record<string, unknown>;
    let r: Res;
    try {
      r = await client.request('call', name, args);
    } catch (e) {
      return {
        content: [{ type: 'text', text: JSON.stringify({ tool: name, effectStatus: 'unobservable', controlStatus: 'needs_replan', reason: 'backend_error', error: String((e as Error)?.message ?? e) }) }],
        isError: true,
      };
    }
    if (!r.ok || !('result' in r)) {
      return {
        content: [{ type: 'text', text: JSON.stringify({ tool: name, effectStatus: 'unobservable', controlStatus: 'needs_replan', reason: 'backend_error', error: (r as { error?: string }).error }) }],
        isError: true,
      };
    }
    const { _images, ...result } = r.result as Record<string, unknown>;
    const content = [{ type: 'text' as const, text: JSON.stringify({ tool: name, ...result }) }];
    const images = Array.isArray(_images)
      ? _images.filter((image): image is string => typeof image === 'string')
          .map((data) => ({ type: 'image' as const, mimeType: 'image/png', data }))
      : [];
    return { content: [...content, ...images], isError: false };
  });

  await server.connect(new StdioServerTransport());
  log('bridge ready -> resident at ' + sockPath);
}
