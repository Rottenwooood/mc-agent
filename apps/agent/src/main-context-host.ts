import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { runContextEpisode, type ModelTurn } from './contextHost.js';
import { createRuntimeFromEnv } from './runtime.js';

const [driver, objective] = process.argv.slice(2);
if (!driver || !objective) throw new Error('usage: node main-context-host.js <model-driver-module> <objective>');
const { turn } = await import(pathToFileURL(resolve(driver)).href) as { turn?: ModelTurn };
if (typeof turn !== 'function') throw new Error('model driver must export turn(messages, tools)');
const runtime = createRuntimeFromEnv();
try {
  await runtime.start();
  const system = await readFile('prompts/mc-agent-system.md', 'utf8');
  const result = await runContextEpisode(runtime, turn, { system, objective });
  console.log(JSON.stringify(result));
  if (result.outcome !== 'done') process.exitCode = 1;
} finally {
  await runtime.stop();
}
