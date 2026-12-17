// Observation parameters and their single source of defaults (spec §3.6, §5.1).

import type { TagSelector } from './self.js';

export type LookDetail = 'brief' | 'standard' | 'voxel' | 'overviewMap';
export type LookFocus = 'general' | 'mining' | 'building' | 'combat' | 'farming';

export interface LookParams {
  detail?: LookDetail;
  /** Default depends on detail; see LOOK_DEFAULTS. */
  radius?: number;
  /** Only used by 'voxel'; see LOOK_DEFAULTS. */
  height?: number;
  focus?: LookFocus;
  filter?: TagSelector;
  /** Default depends on detail; 'voxel' is naturally bounded and uses no explicit cap. */
  maxChars?: number;
  /** Only used by 'overviewMap': optionally render a top-down overview PNG. */
  renderImage?: boolean;
}

/** Display-only preferences; never changes handles, objects or capabilities. */
export interface ProjectionConfig {
  background?: TagSelector;
  categories?: Record<string, TagSelector>;
  focusWeights?: Record<string, number>;
  hudRadius?: number;
  hudDropRadius?: number;
  hudMaxChars?: number;
  hudEntityIds?: number[];
}

export const DEFAULT_PROJECTION_CONFIG: Required<Pick<ProjectionConfig, 'hudRadius' | 'hudDropRadius' | 'hudMaxChars'>> = Object.freeze({
  hudRadius: 12,
  hudDropRadius: 8,
  hudMaxChars: 600,
});

export const LOOK_DEFAULTS = Object.freeze({
  detail: 'standard' as LookDetail,
  briefRadius: 24,
  standardRadius: 20,
  voxelRadius: 5,
  voxelHeight: 3,
  overviewMapRadius: 128,
  focus: 'general' as LookFocus,
  briefMaxChars: 1200,
  standardMaxChars: 3200,
  overviewMapMaxChars: 4800,
  /** Ambient HUD budget; every tool response carries it. */
  hudMaxChars: 600,
} as const);
