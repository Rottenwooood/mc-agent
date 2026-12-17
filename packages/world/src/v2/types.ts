// Shared value types of the v2 world layer. Everything here is @mc-agent/schema only;
// no package outside world may extend these.

import type {
  AmbientHud,
  AirSpan,
  BlockSpec,
  Box,
  CardinalDir,
  EntityFact,
  Face,
  InvItemStack,
  LookDetail,
  MaybeFact,
  SelfState,
  TagSelector,
  Vec3,
  WatchAlert,
  WindowState,
  WorldDelta,
} from '@mc-agent/schema';

export interface ExposedCell {
  pos: Vec3;
  spec: BlockSpec;
  /** Best-effort exposed normals; membership of `pos` itself is authoritative. */
  faces: Face[];
  /** Authoritative collision presence from the observer; absent means not sampled. */
  solid?: boolean;
}

export interface ShellSnapshot {
  tick: number;
  /** Cells inside the requested window (a one-block skirt may have been used for faces). */
  cells: ExposedCell[];
  airSpans?: AirSpan[];
  truncated: boolean;
}

/** The shell's only read dependency: an authoritative exposed-only block scan. */
export interface ShellSource {
  snapshotBox(dimension: string, box: Box, opts?: { includeProps?: boolean; extended?: boolean }): Promise<MaybeFact<ShellSnapshot>>;
}

export interface BlockChangeRecord {
  seq: number;
  tick: number;
  dimension: string;
  pos: Vec3;
  before: BlockSpec;
  after: BlockSpec;
  actor?: string;
}

export interface ReadCellsResult {
  tick: number;
  cells: ExposedCell[];
  /** Explicit air evidence inside the requested box; missing cells are unknown. */
  air: ExposedCell[];
  extended: boolean;
  truncated: boolean;
}

export type LosHint = 'likely' | 'unknown';

export interface ObjectAffordance {
  handle: string;
  label: string;
  anchor: Vec3;
  size: number;
  dir: CardinalDir;
  edgeDist: number;
  bbox: [Vec3, Vec3];
  touchable: boolean;
  losHint: LosHint;
  needTool: boolean | undefined;
  haveTool: boolean | undefined;
  stateSummary?: string;
  hazardsAdjacent: boolean;
}

export interface WorldObject extends ObjectAffordance {
  kind: string;
  cells: number;
}

export interface VoxelLayer {
  y: number;
  /** One string per z row; each row is `width` cells along x. */
  rows: string[];
}

export interface VoxelStateOverride {
  pos: Vec3;
  props: Record<string, string>;
  fluid?: { amount: number; falling: boolean; source: boolean; flow?: string };
}

export interface VoxelProjection {
  origin: Vec3;
  width: number;
  layers: VoxelLayer[];
  legend: Record<string, string>;
  stateOverrides: VoxelStateOverride[];
}

/** The single tool-facing content form: a budgeted text projection plus small metadata. */
export interface LookResult {
  detail: LookDetail;
  tick: number;
  radius: number;
  height?: number;
  extended: boolean;
  cells: number;
  text: string;
  omittedCount?: number;
  overviewMap?: import('@mc-agent/schema').OverviewMapFact;
  imagePath?: string;
}

export interface ToolSummary {
  item: string;
  count: number;
  invSlot: number;
  damage?: number;
  maxDamage?: number;
  enchants?: Record<string, number>;
}

export interface InventorySummary {
  totalItems: number;
  distinct: number;
  counts: Record<string, number>;
  hotbar: Array<{ invSlot: number; item: string; count: number }>;
  equipment: Array<{ invSlot: number; item: string; count: number }>;
  tools: ToolSummary[];
  offhand: { item: string; count: number } | null;
  text: string;
}

export type InventoryProjection =
  | { detail: 'summary'; summary: InventorySummary }
  | { detail: 'slots'; slots: InvItemStack[]; text: string };

export interface CheckpointDrop {
  item: string;
  count: number;
  pos: Vec3;
  dist: number;
}

export type WorldDiff = WorldDelta & {
  /** Set when either side of the diff was not readable or the evidence history has a gap. */
  incomplete?: 'stale_recovery' | 'evidence_gap';
};

export interface StateCheckpoint {
  eventSeq: number;
  epoch: number;
  /** The store was fresh when this baseline was captured. */
  fresh: boolean;
  tick: number;
  wallMs: number;
  self: SelfState | null;
  inventory: Map<number, import('@mc-agent/schema').ItemStackData>;
  window: WindowState | null;
  entities: Map<number, { type: string; hp?: number; pos: Vec3 }>;
  dropsNear: Map<number, CheckpointDrop>;
}

export type { AmbientHud, BlockSpec, Box, EntityFact, InvItemStack, SelfState, TagSelector, Vec3, WatchAlert, WindowState, WorldDelta };
