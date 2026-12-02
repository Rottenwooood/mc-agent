import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startResident } from '../../apps/agent/dist/resident.js';

const appRequire = createRequire(new URL('../../apps/agent/package.json', import.meta.url));
const { Client } = appRequire('@modelcontextprotocol/sdk/client/index.js');
const { StdioClientTransport } = appRequire('@modelcontextprotocol/sdk/client/stdio.js');
const { ToolListChangedNotificationSchema } = appRequire('@modelcontextprotocol/sdk/types.js');
const bridge = fileURLToPath(new URL('../../apps/agent/dist/main-bridge.js', import.meta.url));

export async function connectMcp(runtime, dir) {
  const sockPath = join(dir, 'mcp.sock');
  const resident = await startResident({ runtime, sockPath, startRuntime: false });
  let client;
  let toolChanges = 0;
  const attach = async () => {
    const transport = new StdioClientTransport({
      command: process.execPath, args: [bridge],
      env: { MCAGENT_SOCK: sockPath, MCAGENT_SPAWN: '0' },
    });
    const connected = new Client({ name: 'live-fixtures', version: '1.0.0' });
    connected.setNotificationHandler(ToolListChangedNotificationSchema, () => { toolChanges++; });
    try { await connected.connect(transport, { timeout: 5000 }); }
    catch (error) { await transport.close(); throw error; }
    return connected;
  };
  const dispatch = async (connected, name, args = {}) => {
    const reply = await connected.callTool({ name, arguments: args }, undefined, { timeout: 10000 });
    assert(!reply.isError, JSON.stringify(reply));
    const text = reply.content.find((part) => part.type === 'text');
    assert(text, `no text result for ${name}`);
    return JSON.parse(text.text);
  };
  try {
    client = await attach();
  } catch (error) {
    await resident.close();
    throw error;
  }
  return {
    list: () => client.listTools(undefined, { timeout: 5000 }),
    toolChanges: () => toolChanges,
    async reconnect() {
      await client.close();
      client = await attach();
    },
    call: (name, args) => dispatch(client, name, args),
    async withPeer(run) {
      const peer = await attach();
      try { return await run((name, args) => dispatch(peer, name, args)); }
      finally { await peer.close(); }
    },
    async close() {
      try { await client.close(); } finally { await resident.close(); }
    },
  };
}
