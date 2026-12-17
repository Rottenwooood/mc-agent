// Default survival preset list is empty by design (zero black-box presets).
// The Agent inspects upcoming phase risks and registers explicit stage-scoped watch rules.

import type { SurvivalRuleConfig } from '@mc-agent/schema';

export const DEFAULT_SURVIVAL_RULES: readonly SurvivalRuleConfig[] = Object.freeze([]);
