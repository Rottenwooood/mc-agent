import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { describe, expect, it } from 'vitest';

const root = new URL('../..', import.meta.url).pathname;
const block = { id: 'minecraft:stripped_oak_log', props: { axis: 'y' } };
const air = { id: 'minecraft:air', props: {} };
let mode = 'mine';

const server = createServer((req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  const send = (body) => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(body)); };
  if (url.pathname === '/health') return send({ event_epoch: 1, event_seq: 0 });
  if (url.pathname === '/tags') return send({ blocks: { 'minecraft:logs': ['minecraft:stripped_oak_log'] } });
  if (url.pathname === '/events') {
    return send({
      cursor: { epoch: 1, seq: 2 },
      has_more: false,
      events: mode === 'repair'
        ? [
            { seq: 1, actor: 'Setup', pos: [1, 64, 1], before: { id: 'minecraft:mangrove_planks', props: {} }, after: air },
            { seq: 2, actor: 'Bot', pos: [1, 64, 1], before: air, after: { id: 'minecraft:mangrove_planks', props: {} } },
          ]
        : [{ seq: 1, actor: 'Bot', pos: [2, 65, 1], before: block, after: air }],
    });
  }
  if (url.pathname === '/snapshot') {
    let raw = '';
    req.on('data', (d) => { raw += d; });
    req.on('end', () => {
      const body = JSON.parse(raw || '{}');
      if (body.want?.includes('inventory')) return send({ inventory: [{ item: 'minecraft:stripped_oak_log', count: 3 }] });
      if (mode === 't3') {
        return send({ blocks: [[0, 64, 0], [0, 64, 1], [1, 64, 0], [1, 64, 1]].map((pos) => ({ pos, spec: { id: 'minecraft:mangrove_planks' }, exposed: true })) });
      }
      return send({ blocks: [{ pos: [1, 64, 1], spec: { id: mode === 'repair' ? 'minecraft:mangrove_planks' : 'minecraft:stripped_oak_log' }, exposed: true }] });
    });
    return;
  }
  res.statusCode = 404; res.end('{}');
});

const run = (file, args) => new Promise((resolve) => {
  const child = spawn(process.execPath, [file, ...args], { cwd: root, env: { ...process.env, MCAGENT_OBSERVER: `http://127.0.0.1:${server.address().port}` } });
  let out = ''; let err = '';
  child.stdout.on('data', (d) => { out += d; });
  child.stderr.on('data', (d) => { err += d; });
  child.on('exit', (code) => resolve({ code, out, err }));
});

describe('v2 verifier wire', () => {
  it('g1/t1 read BlockSpec.id from events and pass unchanged thresholds', async () => {
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      mode = 'mine';
      const g1 = await run('tests/eval/g1-verifier.mjs', ['verify', '--epoch', '1', '--since', '0', '--before-log-count', '0', '--player', 'Bot']);
      expect(g1.code, g1.err).toBe(0);
      const t1 = await run('tests/eval/verifiers/t1.mjs', ['--epoch', '1', '--since', '0', '--before-log-count', '0', '--player', 'Bot', '--min', '1']);
      expect(t1.code, t1.err).toBe(0);
      mode = 'mine';
      const build = await run('tests/eval/g2-verifier.mjs', ['verify-build', '--box', '1,64,1,1,64,1', '--block', 'minecraft:stripped_oak_log']);
      expect(build.code, build.err).toBe(0);
      mode = 'repair';
      const repair = await run('tests/eval/g2-verifier.mjs', ['verify-repair', '--pos', '1,64,1', '--block', 'minecraft:mangrove_planks', '--epoch', '1', '--since', '0', '--player', 'Bot']);
      expect(repair.code, repair.err).toBe(0);
      mode = 't3';
      const t3 = await run('tests/eval/verifiers/t3.mjs', ['--box', '0,64,0,1,64,1', '--block', 'minecraft:mangrove_planks']);
      expect(t3.code, t3.err).toBe(0);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
