// @mc-agent/world/v2 — the single world state and observation projection (spec §5).

export { EventBus } from './eventBus.js';
export type { EventBusOptions, WorldFrameKind, WorldFrameMap } from './eventBus.js';
export { WorldStore, DEFAULT_RAYCAST_DISTANCE } from './store.js';
export type { LostDropMemory, WorldStoreOptions } from './store.js';
export { SurfaceShell, computeFaces, groupPositions } from './surfaceShell.js';
export type { PatchOptions, SurfaceShellOptions } from './surfaceShell.js';
export { HazardRegistry } from './hazard.js';
export type { HazardCellSource } from './hazard.js';
export { StateDiffEngine } from './diff.js';
export { planRecipe } from './recipes.js';
export type { PlanRecipeOptions, RecipePlan, RecipeMissing } from './recipes.js';
export { ToolCapabilityCache, stableInventoryKey, stableSpecKey } from './toolCapability.js';
export type { ToolCapabilityEntry } from './toolCapability.js';
export { ObservationProjector } from './projector.js';
export { classifyBlock, objectHandle, parseObjectHandle, projectObjects, resolveObjectHandle } from './objects.js';
export type { CellLookup, ObjectBuildStats, ParsedObjectHandle, ResolvedObject } from './objects.js';
export { DiscoveryGraph } from './discovery.js';
export type { DiscoveryEntry, DiscoveryKind, DiscoveryQuery } from './discovery.js';
export type {
  BlockChangeRecord,
  CheckpointDrop,
  ExposedCell,
  InventoryProjection,
  InventorySummary,
  LookResult,
  ObjectAffordance,
  ReadCellsResult,
  ShellSnapshot,
  ShellSource,
  StateCheckpoint,
  ToolSummary,
  VoxelLayer,
  VoxelProjection,
  VoxelStateOverride,
  WorldDiff,
  WorldObject,
} from './types.js';
export { key, inBox, expandBox, boxDiff, dist, dayPhase, timeOfDay, heldLabel, isAirSpec } from './util.js';
