// @mc-agent/flow — L3 declarative composition engine and built-in stdlib flows (spec §8).

export { StaticValidator, FlowValidationError } from './validator.js';
export type { FlowValidationIssue } from './validator.js';
export { FlowEvaluator, DEFAULT_FLOW_BUDGET, DEFAULT_FLOW_HARD_LIMIT } from './evaluator.js';
export type { FlowEvaluatorOptions, FlowExecution } from './evaluator.js';
export { KernelActionInvoker } from './invoker.js';
export type { FlowActionInvoker, FlowActionResult } from './invoker.js';
export {
  STDLIB_FLOWS,
  BLUEPRINT3D,
  MINE_CLUSTER,
  STAIRCASE_DOWN,
  FARM_CYCLE,
  WOOD_STRIP,
  SMELT_PIPELINE,
  PARKOUR_JUMP,
  COMBAT_MELEE,
  REFLEX_SURVIVAL,
  STACK_UP,
  BRIDGE_FORWARD,
  TRACK_ENDER_EYE,
  AIM_MOVING_TARGET,
  TRAVEL_TO,
} from './stdlibFlows.js';

export {
  parseBlockString,
  formatBlockString,
  compileLayerBlueprint,
  compileObjBlueprint,
  compileSchemBlueprint,
  gridToLayerBlueprint,
  captureWorldBlueprint,
  resolveBlueprintInput,
  renderBlueprintViewsPng,
} from './blueprintCompiler.js';
export type {
  BlueprintGrid,
  BlueprintSourceInput,
  CompactLayerBlueprint,
  CompiledBlueprint,
  LayerBlueprintInput,
  LayerSliceInput,
  ObjCompileOptions,
} from './blueprintCompiler.js';

export {
  STDLIB_GUARDS,
  GUARD_CLIFF_AHEAD,
  GUARD_EXPOSED_BLOCK,
  GUARD_ENTITY_NEAR,
} from './stdlibGuards.js';

import type { FlowEvaluator } from './evaluator.js';
import { STDLIB_FLOWS } from './stdlibFlows.js';

/** Register the fixed `lib.std.*` names; agent-defined flows must use `lib.agent.*`. */
export function registerStdlibFlows(evaluator: FlowEvaluator): void {
  for (const flow of Object.values(STDLIB_FLOWS)) evaluator.define(flow);
}
