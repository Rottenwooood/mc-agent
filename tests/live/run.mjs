import assert from 'node:assert/strict';
import { parseArgs } from 'node:util';
import { withArena } from './arena.mjs';
import { obs } from './obs.mjs';
import { conf } from './conf.mjs';
import { mine } from './mine.mjs';
import { place } from './place.mjs';
import { work } from './work.mjs';
import { inv } from './inv.mjs';
import { nav } from './nav.mjs';
import { flow } from './flow.mjs';
import { safe } from './safe.mjs';
import { ent } from './ent.mjs';
import { mcp, strictGateCases } from './mcp.mjs';
import { farm } from './farm.mjs';

const cases = [...obs, ...conf, ...mine, ...place, ...work, ...inv, ...nav, ...flow, ...safe, ...ent, ...mcp, ...farm];
assert.equal(new Set(cases.map(({ id }) => id)).size, cases.length, 'duplicate fixture case ID');
const { values, positionals } = parseArgs({
  options: { backend: { type: 'string', default: 'mineflayer' }, list: { type: 'boolean' } },
  allowPositionals: true,
});
assert(['mineflayer', 'client-mod'].includes(values.backend), 'unsupported backend');
for (const selector of positionals) {
  assert(cases.some(({ id }) => id === selector || id.startsWith(`${selector}-`)), `unknown selector: ${selector}`);
}
const selected = cases.filter(({ id }) => positionals.length === 0 || positionals.some(
  (selector) => id === selector || id.startsWith(`${selector}-`),
));
if (values.list) {
  for (const { id, title } of selected) console.log(`${id} ${title}`);
} else {
  let failed = 0;
  const activationThresholds = selected.some(({ id }) => strictGateCases.has(id))
    ? { minUses: 3, minPassRate: 1, minRecentPassRate: 1 }
    : undefined;
  await withArena(values.backend, async (arena) => {
    for (const { id, title, run } of selected) {
      const start = performance.now();
      try {
        await arena.reset();
      } catch (error) {
        throw new Error(`fixture reset failed before ${id}; remaining cases were not run`, { cause: error });
      }
      try {
        await run(arena);
        console.log(`PASS ${values.backend} ${id} ${(performance.now() - start).toFixed(0)}ms ${title}`);
      } catch (error) {
        failed++;
        console.error(`FAIL ${values.backend} ${id} ${(performance.now() - start).toFixed(0)}ms ${title}\n${error.stack}`);
      }
    }
  }, { activationThresholds, cutSse: selected.some(({ id }) => id === 'OBS-22' || id === 'SAFE-14') });
  console.log(`RESULT ${values.backend} passed=${selected.length - failed} failed=${failed}`);
  if (failed) process.exitCode = 1;
}
