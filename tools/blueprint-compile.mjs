#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import {
  compileObjBlueprint,
  renderBlueprintViewsPng,
  resolveBlueprintInput,
} from '../packages/flow/dist/index.js';

const args = process.argv.slice(2);
const getArg = (flag) => {
  const i = args.indexOf(flag);
  return i >= 0 ? args[i + 1] : undefined;
};
const hasFlag = (flag) => args.includes(flag);

const input = getArg('--in');
const outJson = getArg('--out');
const previewPng = getArg('--preview');
if (!input) {
  console.error('Usage: node tools/blueprint-compile.mjs --in <file.{json,obj,schem,nbt}> [--out grid.json] [--preview views.png] [--height 12] [--max-dim 48] [--material minecraft:stone_bricks] [--mtl file.mtl] [--fill] [--name title]');
  process.exit(1);
}

const ext = path.extname(input).toLowerCase();
const title = getArg('--name') ?? path.basename(input, ext);
let compiled;

if (ext === '.obj' && (getArg('--mtl') || getArg('--material-map'))) {
  const objText = fs.readFileSync(input, 'utf8');
  let mtlText = getArg('--mtl') ? fs.readFileSync(getArg('--mtl'), 'utf8') : undefined;
  if (!mtlText) {
    const mtllibMatch = objText.match(/^\s*mtllib\s+(.+)$/im);
    if (mtllibMatch?.[1]) {
      const candidate = path.resolve(path.dirname(input), mtllibMatch[1].trim());
      if (fs.existsSync(candidate)) mtlText = fs.readFileSync(candidate, 'utf8');
    }
  }
  const mapArg = getArg('--material-map');
  compiled = compileObjBlueprint(objText, {
    targetHeight: Number(getArg('--height') ?? 12),
    ...(getArg('--max-dim') ? { maxDim: Number(getArg('--max-dim')) } : {}),
    material: getArg('--material') ?? 'minecraft:stone_bricks',
    ...(mtlText ? { mtlText } : {}),
    ...(mapArg ? { materialMap: JSON.parse(mapArg) } : {}),
    fillInterior: hasFlag('--fill'),
  });
} else {
  compiled = resolveBlueprintInput({
    file: input,
    targetHeight: Number(getArg('--height') ?? 12),
    ...(getArg('--max-dim') ? { maxDim: Number(getArg('--max-dim')) } : {}),
    material: getArg('--material') ?? 'minecraft:stone_bricks',
    fillInterior: hasFlag('--fill'),
  });
}

if (outJson) {
  fs.mkdirSync(path.dirname(outJson), { recursive: true });
  fs.writeFileSync(outJson, JSON.stringify({ name: title, dims: compiled.dims, blockCount: compiled.blockCount, materials: compiled.materials, grid: compiled.grid }, null, 2));
}
if (previewPng) {
  renderBlueprintViewsPng(compiled.grid, previewPng, { name: title });
}
console.log(JSON.stringify({ name: title, dims: compiled.dims, blockCount: compiled.blockCount, materials: compiled.materials, outJson, previewPng }));
