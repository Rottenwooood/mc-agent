// Observation middle layer (spec §5.1-5): turns WorldStore facts into three LOD views,
// the ambient HUD, and the inventory projection. It never touches WorldPort.

import type {
  AmbientHud,
  BlockSpec,
  Box,
  InvItemStack,
  LookParams,
  MaybeFact,
  ProjectionConfig,
  SelfState,
  TagSelector,
  Vec3,
  WatchAlert,
} from '@mc-agent/schema';
import { isUnknown, matchBlockSelector, normalizeId, unknown } from '@mc-agent/schema';
import { LOOK_DEFAULTS } from '@mc-agent/schema';
import type { WorldStore } from './store.js';
import type {
  ExposedCell,
  InventoryProjection,
  InventorySummary,
  LookResult,
  VoxelProjection,
  VoxelStateOverride,
  WorldObject,
} from './types.js';
import { clampText, directionOf, dist, heldLabel, key, timeOfDay } from './util.js';
import { classifyBlock, projectObjects } from './objects.js';

export class ObservationProjector {
  private readonly config: {
    background?: TagSelector;
    categories?: Record<string, TagSelector>;
    focusWeights?: Record<string, number>;
    hudRadius: number;
    hudDropRadius: number;
    hudMaxChars: number;
    hudEntityIds: number[];
  };

  constructor(private readonly store: WorldStore, config: Partial<ProjectionConfig> = {}) {
    this.config = {
      ...(config.background ? { background: config.background } : {}),
      ...(config.categories ? { categories: config.categories } : {}),
      ...(config.focusWeights ? { focusWeights: config.focusWeights } : {}),
      hudRadius: config.hudRadius ?? 12,
      hudDropRadius: config.hudDropRadius ?? 8,
      hudMaxChars: config.hudMaxChars ?? 600,
      hudEntityIds: config.hudEntityIds ?? [],
    };
  }

  buildHud(alerts: WatchAlert[] = [], intervention = 0): AmbientHud {
    const self = this.store.self?.value;
    const tick = this.store.serverTick;
    if (!self) return emptyHud(tick, alerts, this.version(intervention));
    const threats = this._threats(self).slice(0, 12);
    const dropsNear = this._drops(self).slice(0, 12);
    const inventory = this.store.inventory?.value;
    const sounds = this.store.recentSounds()
      .filter((sound) => sound.category === 'hostile' || sound.category === 'weather' || (sound.category === 'ambient' && sound.dist <= 16))
      .slice(-3)
      .map(({ soundId, dist, relDir }) => ({ soundId, dist: round(dist), ...(relDir ? { relDir } : {}) }));
    const hud: AmbientHud = {
      tick,
      observationVersion: this.version(intervention),
      timeOfDay: timeOfDay(self.dayTime),
      weather: self.weather,
      self: {
        pos: self.pos,
        biome: self.biome,
        hp: self.hp,
        maxHp: self.maxHp,
        food: self.food,
        airPct: self.airPct,
        light: self.light,
        onGround: self.onGround,
        held: heldLabel(self.mainHand),
        windowOpen: self.windowId > 0 ? `${self.windowType}#${self.windowId}` : null,
      },
      threats,
      dropsNear,
      alerts: alerts.map((a) => ({ ...a })),
      ...(inventory ? { freeSlots: 36 - inventory.filter((stack) => stack.invSlot >= 0 && stack.invSlot < 36).length } : {}),
      ...(sounds.length ? { sounds } : {}),
    };
    return this._fitHud(hud, this.config.hudMaxChars);
  }

  private version(intervention: number): AmbientHud['observationVersion'] {
    return {
      epoch: this.store.streamEpoch,
      seq: this.store.eventSeq,
      serverTick: this.store.serverTick,
      intervention,
    };
  }

  async projectLook(params: LookParams = {}): Promise<MaybeFact<LookResult>> {
    const self = this.store.self?.value;
    if (!self) return unknown('self not observed');
    const detail = params.detail ?? LOOK_DEFAULTS.detail;
    const radius =
      params.radius ??
      (detail === 'brief' ? LOOK_DEFAULTS.briefRadius : detail === 'standard' ? LOOK_DEFAULTS.standardRadius : LOOK_DEFAULTS.voxelRadius);
    const height = params.height ?? LOOK_DEFAULTS.voxelHeight;
    const center = self.feetCell;
    const vertical = detail === 'brief' ? 12 : 8;
    const yBottom = center[1] - (detail === 'voxel' ? Math.floor((height - 1) / 2) : vertical);
    const box: Box = {
      min: [center[0] - radius, yBottom, center[2] - radius],
      max: [center[0] + radius, detail === 'voxel' ? yBottom + height - 1 : center[1] + vertical, center[2] + radius],
    };
    const shellRadius = this.store.activeShell?.radius ?? 24;
    const fact = await this.store.readCells(box, { allowExtended: radius > shellRadius, includeAir: detail === 'voxel' });
    if (isUnknown(fact)) return fact;
    const selector = this._selector(params.filter);
    const cells = fact.value.cells.filter((c) => selector(c.spec));
    const base = { detail, tick: fact.value.tick, radius, height: detail === 'voxel' ? height : undefined, extended: fact.value.extended, cells: cells.length };
    if (detail === 'brief') return { value: this._brief(self, cells, base, params.maxChars ?? LOOK_DEFAULTS.briefMaxChars), source: fact.source, observedTick: fact.observedTick, coverage: fact.coverage };
    if (detail === 'voxel') return { value: this._voxel(self, cells, fact.value.air ?? [], box, radius, height, base), source: fact.source, observedTick: fact.observedTick, coverage: fact.coverage };
    const shell = this.store.activeShell;
    let identityCells = shell?.ready ? shell.all() : [];
    if (fact.value.extended) {
      const byPos = new Map(identityCells.map((cell) => [key(cell.pos), cell]));
      for (const cell of fact.value.cells) byPos.set(key(cell.pos), cell);
      identityCells = [...byPos.values()];
    }
    return { value: this._standard(self, cells, identityCells, params, base), source: fact.source, observedTick: fact.observedTick, coverage: fact.coverage };
  }

  projectInventory(detail: 'summary' | 'slots' = 'summary'): MaybeFact<InventoryProjection> {
    const fact = this.store.inventory;
    if (!fact) return unknown('inventory not observed');
    const slots = fact.value;
    if (detail === 'slots') {
      return { value: { detail: 'slots', slots, text: slotsText(slots) }, source: fact.source, observedTick: fact.observedTick, coverage: fact.coverage };
    }
    const summary = summarizeInventory(slots, this.store.tags?.value.items);
    return { value: { detail: 'summary', summary }, source: fact.source, observedTick: fact.observedTick, coverage: fact.coverage };
  }

  // ---- HUD ----

  hasThreats(): boolean {
    const self = this.store.self?.value;
    return !!self && this._threats(self).length > 0;
  }

  private _threats(self: SelfState): AmbientHud['threats'] {
    const extra = new Set(this.config.hudEntityIds);
    return this.store
      .entityList()
      .filter((e) => (e.hostile || e.projectile || extra.has(e.id)) && dist(e.pos, self.pos) <= this.config.hudRadius)
      .map((e) => ({
        id: e.id,
        type: e.type,
        dir: directionOf([e.pos[0] - self.pos[0], e.pos[1] - self.pos[1], e.pos[2] - self.pos[2]]),
        dist: round(dist(e.pos, self.pos)),
        ...(e.hp !== undefined ? { hp: e.hp } : {}),
      }))
      .sort((a, b) => a.dist - b.dist);
  }

  private _drops(self: SelfState): AmbientHud['dropsNear'] {
    return this.store
      .entityList()
      .filter((e) => e.itemDrop && dist(e.pos, self.pos) <= this.config.hudDropRadius)
      .map((e) => ({
        id: e.id,
        item: e.itemDrop!.item,
        count: e.itemDrop!.count,
        dir: directionOf([e.pos[0] - self.pos[0], e.pos[1] - self.pos[1], e.pos[2] - self.pos[2]]),
        dist: round(dist(e.pos, self.pos)),
      }))
      .sort((a, b) => a.dist - b.dist);
  }

  /** Keeps the serialized HUD inside the budget by dropping the lowest-priority tail. */
  private _fitHud(hud: AmbientHud, maxChars: number): AmbientHud {
    // The mailbox record is caller-owned. This HUD copy may be trimmed, but short
    // alert.data must survive whenever the total stays within budget.
    for (const alert of hud.alerts) {
      if (alert.reason.length > 120) alert.reason = alert.reason.slice(0, 117) + '...';
    }
    let omitted = 0;
    while (JSON.stringify(hud).length > maxChars) {
      if (hud.dropsNear.length > 0) hud.dropsNear.pop();
      else if (hud.sounds?.length) {
        hud.sounds.shift();
        if (!hud.sounds.length) delete hud.sounds;
      } else if (hud.threats.length > 0) hud.threats.pop();
      else {
        const withData = hud.alerts.find((alert) => alert.data !== undefined);
        if (withData) {
          delete withData.data;
          withData.reason = `${withData.reason} (data omitted)`.slice(0, 140);
        } else if (hud.alerts.length > 0) {
          hud.alerts.pop();
        } else break;
      }
      omitted += 1;
    }
    if (omitted > 0) {
      const marker: WatchAlert = {
        watchId: '_hud_omitted',
        tick: hud.tick,
        policy: 'notify',
        reason: `${omitted} HUD entries omitted`,
      };
      if (JSON.stringify({ ...hud, alerts: [...hud.alerts, marker] }).length <= maxChars) {
        hud.alerts.push(marker);
      }
    }
    return hud;
  }

  // ---- brief ----

  private _brief(self: SelfState, cells: ExposedCell[], base: Omit<LookResult, 'text'>, maxChars: number): LookResult {
    const sectors = new Map<string, { n: number; minY: number; maxY: number; counts: Map<string, number> }>();
    const up = { n: 0 };
    const down = { n: 0 };
    let ores = 0;
    let logs = 0;
    let fluids = 0;
    let functional = 0;
    const tags = this.store.tags?.value;
    for (const cell of cells) {
      const dy = cell.pos[1] - self.feetCell[1];
      if (dy > 2) up.n += 1;
      if (dy < -2) down.n += 1;
      const id = normalizeId(cell.spec.id);
      const kind = classifyBlock(id, cell.spec, tags);
      if (kind === 'ore') ores += 1;
      if (kind === 'log') logs += 1;
      if (cell.spec.fluid) fluids += 1;
      if (kind === 'functional') functional += 1;
      const sector = sectorOf(cell.pos[0] - self.feetCell[0], cell.pos[2] - self.feetCell[2]);
      let agg = sectors.get(sector);
      if (!agg) {
        agg = { n: 0, minY: cell.pos[1], maxY: cell.pos[1], counts: new Map() };
        sectors.set(sector, agg);
      }
      agg.n += 1;
      agg.minY = Math.min(agg.minY, cell.pos[1]);
      agg.maxY = Math.max(agg.maxY, cell.pos[1]);
      agg.counts.set(id, (agg.counts.get(id) ?? 0) + 1);
    }
    const lines = [
      `look brief r=${base.radius} cells=${cells.length}${base.extended ? ' extended' : ''}`,
      `self=${fmt(self.pos)} biome=${self.biome} ${timeOfDay(self.dayTime)}`,
      `ores=${ores} logs=${logs} fluids=${fluids} functional=${functional} up=${up.n} down=${down.n}`,
    ];
    for (const name of ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW']) {
      const agg = sectors.get(name);
      if (!agg) continue;
      const dominant = [...agg.counts.entries()].sort((a, b) => b[1] - a[1])[0];
      lines.push(`${name}: n=${agg.n} y=${agg.minY}..${agg.maxY} ${dominant ? shortId(dominant[0]) + '×' + dominant[1] : ''}`);
    }
    const fitted = clampText(lines.join('\n'), maxChars);
    return { ...base, text: fitted.text, ...(fitted.truncated ? { omittedCount: 1 } : {}) };
  }

  // ---- standard ----

  private _standard(self: SelfState, cells: ExposedCell[], identityCells: ExposedCell[], params: LookParams, base: Omit<LookResult, 'text'>): LookResult {
    const tags = this.store.tags?.value;
    const counts = new Map<string, number>();
    const sampleSpec = new Map<string, BlockSpec>();
    for (const cell of cells) {
      const id = normalizeId(cell.spec.id);
      counts.set(id, (counts.get(id) ?? 0) + 1);
      if (!sampleSpec.has(id)) sampleSpec.set(id, cell.spec);
    }
    const folded = new Set<string>();
    const threshold = Math.max(8, cells.length * 0.1);
    for (const [id, n] of counts) {
      const spec = sampleSpec.get(id)!;
      const kind = classifyBlock(id, spec, tags);
      const explicitBg = this.config.background
        ? matchBlockSelector(id, this.config.background, tags?.blocks) === true
        : false;
      const autoFoldable = kind === 'object' || kind === 'foliage';
      if ((explicitBg && n >= 4) || (autoFoldable && n >= threshold)) folded.add(id);
    }
    const remaining = cells.filter((c) => !folded.has(normalizeId(c.spec.id)));
    const backgroundSummary = folded.size
      ? [...folded].sort().map((id) => `${shortId(id)}×${counts.get(id) ?? 0}`).join(' ')
      : undefined;

    const identityRemaining = identityCells.filter((c) => !folded.has(normalizeId(c.spec.id)));
    const objects = this._objects(self, identityRemaining, new Set(remaining.map((c) => key(c.pos))), params.focus ?? 'general');
    const limit = params.maxChars ?? LOOK_DEFAULTS.standardMaxChars;
    const header = [
      `look standard r=${base.radius} cells=${cells.length}${base.extended ? ' extended' : ''}`,
      `self=${fmt(self.pos)} biome=${self.biome} ${timeOfDay(self.dayTime)}`,
      ...(backgroundSummary ? [`background: ${backgroundSummary}`] : []),
    ];
    const lines = [...header];
    let appended = 0;
    for (const obj of objects) {
      const line = objectLine(obj);
      if ([...lines, line].join('\n').length > limit) break;
      lines.push(line);
      appended += 1;
    }
    const omitted = objects.length - appended;
    const fitted = clampText(lines.join('\n'), limit);
    return {
      ...base,
      text: fitted.text,
      ...(omitted > 0 || fitted.truncated ? { omittedCount: Math.max(omitted, fitted.truncated ? 1 : 0) } : {}),
    };
  }

  private _objects(self: SelfState, cells: ExposedCell[], visible: ReadonlySet<string>, focus: string): WorldObject[] {
    return projectObjects(
      cells,
      self,
      this.store.inventory?.value ?? [],
      this.store.hazards,
      (pos) => this._hazardAdjacent(pos),
      focus,
      visible,
      undefined,
      (pos) => this.store.peekToolCapability(pos),
      this.store.tags?.value,
      this.config.categories,
      this.config.focusWeights,
    );
  }

  private _hazardAdjacent(pos: Vec3): boolean {
    for (const [dx, dy, dz] of [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]] as const) {
      const cell = this.store.getCell([pos[0] + dx, pos[1] + dy, pos[2] + dz]);
      if (cell && this.store.hazards.isHazard(cell.spec)) return true;
    }
    return false;
  }

  // ---- voxel ----

  private _voxel(self: SelfState, cells: ExposedCell[], air: ExposedCell[] = [], box: Box, radius: number, height: number, base: Omit<LookResult, 'text'>): LookResult {
    const byKey = new Map(cells.map((c) => [key(c.pos), c]));
    const airByKey = new Set(air.map((c) => key(c.pos)));
    const legend: Record<string, string> = { '@': 'self', '#': 'unexposed/unknown', '.': 'air (observed)' };
    const letters = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ';
    const idToLetter = new Map<string, string>();
    const stateOverrides: VoxelStateOverride[] = [];
    const yTop = box.max[1];
    const yBottom = box.min[1];
    const layers: VoxelProjection['layers'] = [];
    for (let y = yTop; y >= yBottom; y -= 1) {
      const rows: string[] = [];
      for (let z = box.min[2]; z <= box.max[2]; z += 1) {
        let row = '';
        for (let x = box.min[0]; x <= box.max[0]; x += 1) {
          const pos: Vec3 = [x, y, z];
          if (x === self.feetCell[0] && y === self.feetCell[1] && z === self.feetCell[2]) {
            row += '@';
            continue;
          }
          const cell = byKey.get(key(pos));
          if (!cell) {
            // Only an explicit air cell from the observer is known air; any other missing
            // cell is unexposed occupancy, never inferred as air.
            row += airByKey.has(key(pos)) ? '.' : '#';
            continue;
          }
          const id = normalizeId(cell.spec.id);
          let letter = idToLetter.get(id);
          if (!letter) {
            letter = letters[idToLetter.size % letters.length]!;
            idToLetter.set(id, letter);
            legend[letter] = shortId(id);
          }
          row += letter;
          const props = cell.spec.props ?? {};
          if (Object.keys(props).length > 0 || cell.spec.fluid) {
            if (stateOverrides.length < 128) {
              const flow = cell.spec.fluid ? this.store.hazards.fluidFlowDir(this.store.activeShell ?? { get: () => undefined }, pos) : undefined;
              stateOverrides.push({
                pos,
                props: { ...props },
                ...(cell.spec.fluid ? { fluid: { ...cell.spec.fluid, ...(flow ? { flow } : {}) } } : {}),
              });
            }
          }
        }
        rows.push(row);
      }
      layers.push({ y, rows });
    }
    const origin: Vec3 = [box.min[0], yBottom, box.min[2]];
    const voxel: VoxelProjection = { origin, width: box.max[0] - box.min[0] + 1, layers, legend, stateOverrides };
    const lines = [
      `look voxel r=${radius} h=${height} cells=${cells.length}${base.extended ? ' extended' : ''}`,
      `origin=${fmt(origin)} width=${voxel.width} y=${yTop}..${yBottom}`,
      ...layers.flatMap((l) => [`y=${l.y}`, ...l.rows.map((row) => `  ${row}`)]),
      `legend: ${Object.entries(legend).map(([k, v]) => `${k}=${v}`).join(' ')}`,
      ...(stateOverrides.length > 0
        ? [
            `stateOverrides: ${stateOverrides
              .slice(0, 12)
              .map((o) => {
                const props = Object.entries(o.props).map(([k, v]) => `${k}=${v}`).join(',');
                return `${fmt(o.pos)} ${props}${o.fluid ? ` fluid=${JSON.stringify(o.fluid)}` : ''}`;
              })
              .join(' | ')}`,
          ]
        : []),
    ];
    return { ...base, text: lines.join('\n') };
  }

  private _selector(filter: TagSelector | undefined): (spec: BlockSpec) => boolean {
    if (!filter) return () => true;
    const tags = this.store.tags?.value.blocks;
    return (spec) => matchBlockSelector(spec.id, filter, tags) === true;
  }
}

function emptyHud(tick: number, alerts: WatchAlert[], observationVersion: AmbientHud['observationVersion']): AmbientHud {
  return {
    tick,
    observationVersion,
    timeOfDay: 'day 06:00',
    weather: 'clear',
    self: {
      pos: [0, 0, 0],
      biome: 'unknown',
      hp: 0,
      maxHp: 0,
      food: 0,
      airPct: 0,
      light: 0,
      onGround: false,
      held: null,
      windowOpen: null,
    },
    threats: [],
    dropsNear: [],
    alerts: alerts.map((a) => ({ ...a })),
  };
}

function sectorOf(dx: number, dz: number): string {
  const angle = Math.atan2(dx, -dz);
  const names = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'];
  const idx = Math.round(((angle < 0 ? angle + Math.PI * 2 : angle) / (Math.PI * 2)) * 8) % 8;
  return names[idx]!;
}

function objectLine(obj: WorldObject): string {
  return [
    `- ${obj.handle}`,
    `${obj.kind}`,
    obj.label,
    `n=${obj.size}`,
    `anchor=${fmt(obj.anchor)}`,
    `bbox=${fmt(obj.bbox[0])}..${fmt(obj.bbox[1])}`,
    `dir=${obj.dir}`,
    `d=${obj.edgeDist}`,
    `touch=${obj.touchable ? 'y' : 'n'}`,
    `los=${obj.losHint}`,
    obj.needTool === undefined
      ? 'tool=unknown'
      : obj.needTool
        ? `tool=required(${obj.haveTool === undefined ? 'unknown' : obj.haveTool ? 'have' : 'missing'})`
        : 'tool=none',
    obj.hazardsAdjacent ? 'hazard≈' : 'hazard=none',
    obj.stateSummary ? `state=${obj.stateSummary}` : '',
  ]
    .filter(Boolean)
    .join(' ');
}

function summarizeInventory(slots: readonly InvItemStack[], itemTags?: Record<string, string[]>): InventorySummary {
  const counts: Record<string, number> = {};
  let totalItems = 0;
  for (const s of slots) {
    counts[s.item] = (counts[s.item] ?? 0) + s.count;
    totalItems += s.count;
  }
  const hotbar = slots.filter((s) => s.invSlot >= 0 && s.invSlot <= 8).map((s) => ({ invSlot: s.invSlot, item: s.item, count: s.count }));
  const equipment = slots.filter((s) => s.invSlot >= 36 && s.invSlot <= 39).map((s) => ({ invSlot: s.invSlot, item: s.item, count: s.count }));
  const tools = slots
    .filter((s) => (s.meta?.maxDamage !== undefined && s.meta.maxDamage > 0) || hasToolTag(s.item, itemTags))
    .map((s) => ({
      item: s.item,
      count: s.count,
      invSlot: s.invSlot,
      ...(s.meta?.damage !== undefined ? { damage: s.meta.damage } : {}),
      ...(s.meta?.maxDamage !== undefined ? { maxDamage: s.meta.maxDamage } : {}),
      ...(s.meta?.enchants ? { enchants: s.meta.enchants } : {}),
    }));
  const off = slots.find((s) => s.invSlot === 40);
  const lines = [
    `inventory total=${totalItems} distinct=${Object.keys(counts).length}`,
    `hotbar: ${hotbar.map((s) => `${s.invSlot}:${shortId(s.item)}×${s.count}`).join(' ') || '-'}`,
    `equipment: ${equipment.map((s) => `${s.invSlot}:${shortId(s.item)}`).join(' ') || '-'}`,
    `offhand: ${off ? shortId(off.item) : '-'}`,
    ...(tools.length > 0 ? [`tools: ${tools.map((t) => `${shortId(t.item)}${t.maxDamage ? `(${t.maxDamage - (t.damage ?? 0)}/${t.maxDamage})` : ''}`).join(' ')}`] : []),
    `counts: ${Object.entries(counts).map(([id, n]) => `${shortId(id)}×${n}`).join(' ')}`,
  ];
  return { totalItems, distinct: Object.keys(counts).length, counts, hotbar, equipment, tools, offhand: off ? { item: off.item, count: off.count } : null, text: lines.join('\n') };
}

function slotsText(slots: readonly InvItemStack[]): string {
  return [
    `inventory slots=${slots.length}`,
    ...slots.map((s) => `${s.invSlot}:${s.item}×${s.count}`),
  ].join('\n');
}

const TOOL_TAG_SUFFIXES = [':tools', ':pickaxes', ':axes', ':shovels', ':hoes', ':swords'] as const;

function hasToolTag(id: string, itemTags?: Record<string, string[]>): boolean {
  if (!itemTags) return false;
  const norm = normalizeId(id);
  for (const [tag, members] of Object.entries(itemTags)) {
    const normTag = normalizeId(tag);
    if (!TOOL_TAG_SUFFIXES.some((s) => normTag.endsWith(s))) continue;
    for (const m of members) {
      if (normalizeId(m) === norm) return true;
    }
  }
  return false;
}

function shortId(id: string): string {
  return id.startsWith('minecraft:') ? id.slice('minecraft:'.length) : id;
}

function fmt(pos: Vec3): string {
  return `${pos[0]},${pos[1]},${pos[2]}`;
}

function round(n: number): number {
  return Math.round(n * 10) / 10;
}
