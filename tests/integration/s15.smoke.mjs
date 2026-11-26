// S15 smoke: v2 ResidentRuntime assembles the seven-root MCP surface and answers
// real look/inventory/flow calls over an injected WorldPort/BodyPort pair.
import { ResidentRuntime } from '../../apps/agent/dist/runtime.js';
import { toMcpName } from '../../packages/interfaces/mcp/dist/index.js';

const fact = (value, tick = 100) => ({ value, source: 'authoritative', observedTick: tick, coverage: { loaded: true, truncated: false } });
const self = {
  pos: [0.5, 64, 0.5], feetCell: [0, 64, 0], eyeHeight: 1.62, vel: [0, 0, 0], yaw: 0, pitch: 0, facing: 'south',
  dimension: 'minecraft:overworld', biome: 'minecraft:plains', dayTime: 6000, weather: 'clear',
  hp: 20, maxHp: 20, food: 20, airTicks: 300, maxAirTicks: 300, airPct: 100,
  blockLight: 0, skyLight: 15, light: 15, onGround: true, inLava: false, inWater: false,
  attackCooldown: 1, windowId: 0, windowType: 'minecraft:inventory', mainHand: null, offHand: null, effects: [],
};
const blocks = [];
for (let x = -3; x <= 3; x++) for (let z = -3; z <= 3; z++) blocks.push({ pos: [x, 63, z], spec: { id: 'minecraft:stone' }, exposed: true });
const worldPort = {
  async health() { return { ok: true, serverTick: 100, mc: '1.20.1', modVersion: 'test', epoch: 1, seq: 0 }; },
  async tags() { return fact({ blocks: {}, entities: {}, items: {} }); },
  async snapshot() {
    return fact({
      serverTick: 100, dimension: 'minecraft:overworld', coverage: { loaded: true, truncated: false },
      self, blocks, entities: [], inventory: [{ invSlot: 0, item: 'minecraft:stone', count: 8 }],
      window: { windowId: 0, type: 'minecraft:inventory', carried: null, slots: [] },
    });
  },
  async events() { return { cursor: { epoch: 1, seq: 0 }, hasMore: false, events: [] }; },
  async *stream() {},
  async raycast() { return fact({ block: null, entity: null, distance: 0 }); },
  async recipes() { return fact({ item: 'minecraft:stone', recipes: [] }); },
};
const receipt = { accepted: true, code: 'ok' };
const bodyPort = {
  motion: { aim: async () => receipt, steer: async () => receipt, walk: async () => receipt, track: async () => receipt, stop: async () => {} },
  hand: { select: async () => receipt, mine: async () => receipt, useBlock: async () => receipt, useEntity: async () => receipt, attack: async () => receipt, hold: async () => receipt },
  window: { click: async () => receipt, button: async () => receipt, rename: async () => receipt, trade: async () => receipt, close: async () => receipt },
  session: {
    state: async () => ({ connected: true, sessionControllable: true, backend: 'mineflayer' }),
    join: async () => receipt, leave: async () => receipt, respawn: async () => receipt,
    chat: async () => receipt, command: async () => receipt,
  },
};

const runtime = new ResidentRuntime(worldPort, bodyPort, {
  username: 'SmokeBot', actionsPath: '.mc-agent/actions.json', skillsPath: '/tmp/opencode/s15-smoke-skills.json',
});
await runtime.start();
const names = runtime.registry.list().map((t) => t.name);
const mcpNames = names.map(toMcpName);
const required = ['obs.look', 'obs.inventory', 'body.motion.stop', 'watch.add', 'act.block.mine', 'flow.run', 'lib.std.blueprint3d', 'skill.list'];
for (const n of required) {
  if (!names.includes(n)) throw new Error(`missing tool ${n}`);
}
if (mcpNames.some((n) => n.includes('.'))) throw new Error('MCP name mapping left dots');
const look = await runtime.call('obs.look', { detail: 'brief' });
if (look.effectStatus !== 'pass') throw new Error(`obs.look ${JSON.stringify(look)}`);
const inv = await runtime.call('obs.inventory', { detail: 'slots' });
if (inv.effectStatus !== 'pass') throw new Error(`obs.inventory ${JSON.stringify(inv)}`);
const flow = await runtime.call('flow.run', {
  program: {
    name: 'lib.agent.smoke',
    steps: [{ op: 'call', action: 'obs.inventory', args: { detail: 'summary' } }],
    postconditions: [{ op: '>=', args: [{ query: { kind: 'inv_count', item: 'minecraft:stone' } }, 1] }],
  },
});
if (flow.effectStatus !== 'pass') throw new Error(`flow.run ${JSON.stringify(flow)}`);
await runtime.stop();
console.log('S15 PASS', JSON.stringify({ tools: names.length, mcpNames: mcpNames.slice(0, 8), look: look.data?.detail, flow: flow.effectStatus }));
