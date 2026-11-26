// Observation middle layer (spec §5.1-5): turns WorldStore facts into three LOD views,
// the ambient HUD, and the inventory projection. It never touches WorldPort.

import type {
  AmbientHud,
  BlockSpec,
  Box,
  InvItemStack,
  LookParams,
  MaybeFact,
  SelfState,
  TagTable,
  TagSelector,
  Vec3,
  WatchAlert,
} from '@mc-agent/schema';
import { isUnknown, normalizeId, unknown } from '@mc-agent/schema';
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
import { bboxOf, cardinalOf, clampText, directionOf, dist, heldLabel, key, timeOfDay } from './util.js';

const BACKGROUND = new Set([
  'minecraft:stone',
  'minecraft:dirt',
  'minecraft:grass_block',
  'minecraft:deepslate',
  'minecraft:netherrack',
  'minecraft:sand',
  'minecraft:gravel',
  'minecraft:andesite',
  'minecraft:diorite',
  'minecraft:granite',
  'minecraft:tuff',
  'minecraft:calcite',
  'minecraft:snow_block',
  'minecraft:ice',
]);

const TOOL_FOR: ReadonlyArray<{ match: (id: string) => boolean; tool: string }> = [
  { match: (id) => id.endsWith('_ore') || id.includes('stone') || id.includes('deepslate'), tool: 'pickaxe' },
  { match: (id) => id.endsWith('_log') || id.endsWith('_wood') || id.endsWith('_planks'), tool: 'axe' },
  { match: (id) => id.includes('dirt') || id.includes('sand') || id.includes('gravel') || id.includes('clay'), tool: 'shovel' },
  { match: (id) => id.endsWith('_leaves') || id.includes('wool'), tool: 'shears' },
];

const FUNCTIONAL = new Set([
  'minecraft:crafting_table',
  'minecraft:furnace',
  'minecraft:blast_furnace',
  'minecraft:smoker',
  'minecraft:chest',
  'minecraft:barrel',
  'minecraft:hopper',
  'minecraft:anvil',
  'minecraft:enchanting_table',
  'minecraft:brewing_stand',
  'minecraft:stonecutter',
  'minecraft:loom',
  'minecraft:cartography_table',
  'minecraft:smithing_table',
  'minecraft:grindstone',
  'minecraft:composter',
  'minecraft:cauldron',
]);

export class ObservationProjector {
  constructor(private readonly store: WorldStore) {}

  buildHud(alerts: WatchAlert[] = []): AmbientHud {
    const self = this.store.self?.value;
    const tick = this.store.serverTick;
    if (!self) return emptyHud(tick, alerts);
    const threats = this._threats(self).slice(0, 12);
    const dropsNear = this._drops(self).slice(0, 12);
    const hud: AmbientHud = {
      tick,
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
    };
    return this._fitHud(hud, LOOK_DEFAULTS.hudMaxChars);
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
    const vertical = detail === 'voxel' ? height : detail === 'brief' ? 12 : 8;
    const box: Box = {
      min: [center[0] - radius, center[1] - vertical, center[2] - radius],
      max: [center[0] + radius, center[1] + vertical, center[2] + radius],
    };
    const shellRadius = this.store.activeShell?.radius ?? 24;
    const fact = await this.store.readCells(box, { allowExtended: radius > shellRadius });
    if (isUnknown(fact)) return fact;
    const selector = this._selector(params.filter);
    const cells = fact.value.cells.filter((c) => selector(c.spec));
    const base = { detail, tick: fact.value.tick, radius, height: detail === 'voxel' ? height : undefined, extended: fact.value.extended, cells: cells.length };
    if (detail === 'brief') return { value: this._brief(self, cells, base, params.maxChars ?? LOOK_DEFAULTS.briefMaxChars), source: fact.source, observedTick: fact.observedTick, coverage: fact.coverage };
    if (detail === 'voxel') return { value: this._voxel(self, cells, fact.value.air ?? [], box, radius, height, base), source: fact.source, observedTick: fact.observedTick, coverage: fact.coverage };
    return { value: this._standard(self, cells, params, base), source: fact.source, observedTick: fact.observedTick, coverage: fact.coverage };
  }

  projectInventory(detail: 'summary' | 'slots' = 'summary'): MaybeFact<InventoryProjection> {
    const fact = this.store.inventory;
    if (!fact) return unknown('inventory not observed');
    const slots = fact.value;
    if (detail === 'slots') {
      return { value: { detail: 'slots', slots, text: slotsText(slots) }, source: fact.source, observedTick: fact.observedTick, coverage: fact.coverage };
    }
    const summary = summarizeInventory(slots);
    return { value: { detail: 'summary', summary }, source: fact.source, observedTick: fact.observedTick, coverage: fact.coverage };
  }

  // ---- HUD ----

  private _threats(self: SelfState): AmbientHud['threats'] {
    return this.store
      .entityList()
      .filter((e) => (e.hostile || e.projectile) && dist(e.pos, self.pos) <= 12)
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
      .filter((e) => e.itemDrop && dist(e.pos, self.pos) <= 8)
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
    for (const alert of hud.alerts) {
      if (alert.reason.length > 120) alert.reason = alert.reason.slice(0, 117) + '...';
      if (alert.data !== undefined) {
        const data = JSON.stringify(alert.data);
        if (data.length > 120) alert.reason = `${alert.reason} (data omitted)`.slice(0, 140);
        delete alert.data;
      }
    }
    let omitted = 0;
    while (JSON.stringify(hud).length > maxChars) {
      if (hud.threats.length > 0) hud.threats.pop();
      else if (hud.dropsNear.length > 0) hud.dropsNear.pop();
      else if (hud.alerts.length > 0) hud.alerts.pop();
      else break;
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
    for (const cell of cells) {
      const dy = cell.pos[1] - self.feetCell[1];
      if (dy > 2) up.n += 1;
      if (dy < -2) down.n += 1;
      const id = normalizeId(cell.spec.id);
      if (id.endsWith('_ore') || id === 'minecraft:ancient_debris') ores += 1;
      if (id.endsWith('_log') || id.endsWith('_wood')) logs += 1;
      if (cell.spec.fluid) fluids += 1;
      if (FUNCTIONAL.has(id)) functional += 1;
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

  private _standard(self: SelfState, cells: ExposedCell[], params: LookParams, base: Omit<LookResult, 'text'>): LookResult {
    const counts = new Map<string, number>();
    for (const cell of cells) counts.set(normalizeId(cell.spec.id), (counts.get(normalizeId(cell.spec.id)) ?? 0) + 1);
    const folded = new Set<string>();
    for (const [id, n] of counts) {
      if (BACKGROUND.has(id) && n >= Math.max(8, cells.length * 0.1)) folded.add(id);
    }
    const remaining = cells.filter((c) => !folded.has(normalizeId(c.spec.id)));
    const backgroundSummary = folded.size
      ? [...folded].sort().map((id) => `${shortId(id)}×${counts.get(id) ?? 0}`).join(' ')
      : undefined;

    const objects = this._objects(self, remaining, params.focus ?? 'general');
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

  private _objects(self: SelfState, cells: ExposedCell[], focus: string): WorldObject[] {
    const byKey = new Map(cells.map((c) => [key(c.pos), c]));
    const seen = new Set<string>();
    const objects: WorldObject[] = [];
    const inventory = this.store.inventory?.value ?? [];
    const haveTool = (tool: string | null): boolean =>
      tool !== null && inventory.some((s) => normalizeId(s.item).includes(tool));
    for (const cell of cells) {
      if (seen.has(key(cell.pos))) continue;
      const component: ExposedCell[] = [];
      const queue = [cell];
      seen.add(key(cell.pos));
      while (queue.length > 0) {
        const cur = queue.pop()!;
        component.push(cur);
        for (const [dx, dy, dz] of [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]] as const) {
          const nk = key([cur.pos[0] + dx, cur.pos[1] + dy, cur.pos[2] + dz]);
          if (seen.has(nk)) continue;
          const next = byKey.get(nk);
          if (!next) continue;
          seen.add(nk);
          queue.push(next);
        }
      }
      const anchorCell = component.reduce((best, c) =>
        dist(c.pos, self.pos) < dist(best.pos, self.pos) ? c : best,
      );
      const ids = new Map<string, number>();
      for (const c of component) ids.set(normalizeId(c.spec.id), (ids.get(normalizeId(c.spec.id)) ?? 0) + 1);
      const dominant = [...ids.entries()].sort((a, b) => b[1] - a[1])[0]![0];
      const kind = classify(dominant, anchorCell.spec);
      const [min, max] = bboxOf(component.map((c) => c.pos));
      const tool = TOOL_FOR.find((t) => t.match(dominant))?.tool ?? null;
      const danger = component.some((c) => this.store.hazards.isHazard(c.spec)) || component.some((c) => this._hazardAdjacent(c.pos));
      const d = dist(anchorCell.pos, self.pos);
      objects.push({
        handle: `obj:${kind}:${anchorCell.pos.join(',')}`,
        label: `${shortId(dominant)}×${component.length}`,
        kind,
        anchor: anchorCell.pos,
        size: component.length,
        dir: cardinalOf(anchorCell.pos[0] - self.feetCell[0], anchorCell.pos[2] - self.feetCell[2]),
        edgeDist: round(d),
        bbox: [min, max],
        touchable: d <= 4.5,
        losHint: d <= 4.5 ? 'likely' : 'unknown',
        needTool: tool,
        haveTool: haveTool(tool),
        ...(stateSummary(anchorCell.spec) ? { stateSummary: stateSummary(anchorCell.spec)! } : {}),
        hazardsAdjacent: danger,
        cells: component.length,
      });
    }
    return objects.sort((a, b) => {
      const weight = focusWeight(b, focus) - focusWeight(a, focus);
      return weight !== 0 ? weight : a.edgeDist - b.edgeDist;
    });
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
    const yTop = self.feetCell[1] + height - 1;
    const yBottom = self.feetCell[1];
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
    const tags: TagTable | undefined = this.store.tags?.value;
    const ids = (selector: TagSelector): Set<string> => {
      if (selector.kind === 'block') return new Set([normalizeId(selector.id)]);
      if (selector.kind === 'tag') return new Set((tags?.blocks[selector.tag] ?? []).map((id) => normalizeId(id)));
      return new Set(selector.ids.map((id) => normalizeId(id)));
    };
    const allowed = ids(filter);
    return (spec) => allowed.has(normalizeId(spec.id));
  }
}

function emptyHud(tick: number, alerts: WatchAlert[]): AmbientHud {
  return {
    tick,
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

function classify(id: string, spec: BlockSpec): string {
  if (spec.fluid) return 'fluid';
  if (id.endsWith('_ore') || id === 'minecraft:ancient_debris') return 'ore';
  if (id.endsWith('_log') || id.endsWith('_wood')) return 'log';
  if (/wheat|carrots|potatoes|beetroots|_crop/.test(id)) return 'crop';
  if (id === 'minecraft:farmland') return 'farmland';
  if (FUNCTIONAL.has(id)) return 'functional';
  if (id.endsWith('_leaves')) return 'foliage';
  if (BACKGROUND.has(id)) return 'terrain';
  return 'object';
}

function focusWeight(obj: WorldObject, focus: string): number {
  if (focus === 'mining') {
    if (obj.kind === 'ore') return 100;
    if (obj.kind === 'fluid' || obj.hazardsAdjacent) return 80;
    if (obj.kind === 'log') return 30;
  } else if (focus === 'farming') {
    if (obj.kind === 'crop' || obj.kind === 'farmland') return 100;
    if (obj.kind === 'fluid') return 70;
  } else if (focus === 'building') {
    if (obj.kind === 'functional') return 90;
    if (obj.kind === 'object') return 60;
  } else if (focus === 'combat') {
    if (obj.hazardsAdjacent) return 50;
    if (obj.kind === 'object' || obj.kind === 'terrain') return 40;
  }
  return 10 - obj.edgeDist;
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
    obj.needTool ? `tool=${obj.needTool}${obj.haveTool ? '(have)' : '(missing)'}` : 'tool=none',
    obj.hazardsAdjacent ? 'hazard≈' : 'hazard=none',
    obj.stateSummary ? `state=${obj.stateSummary}` : '',
  ]
    .filter(Boolean)
    .join(' ');
}

function stateSummary(spec: BlockSpec): string | undefined {
  const entries = Object.entries(spec.props ?? {});
  if (entries.length === 0) return undefined;
  return entries.slice(0, 4).map(([k, v]) => `${k}=${v}`).join(',');
}

function summarizeInventory(slots: readonly InvItemStack[]): InventorySummary {
  const counts: Record<string, number> = {};
  let totalItems = 0;
  for (const s of slots) {
    counts[s.item] = (counts[s.item] ?? 0) + s.count;
    totalItems += s.count;
  }
  const hotbar = slots.filter((s) => s.invSlot >= 0 && s.invSlot <= 8).map((s) => ({ invSlot: s.invSlot, item: s.item, count: s.count }));
  const equipment = slots.filter((s) => s.invSlot >= 36 && s.invSlot <= 39).map((s) => ({ invSlot: s.invSlot, item: s.item, count: s.count }));
  const tools = slots
    .filter((s) => toolLike(s.item) || s.meta?.maxDamage !== undefined)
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

function toolLike(id: string): boolean {
  return /pickaxe|axe|shovel|sword|hoe|shears|bow|crossbow|trident|fishing_rod|flint_and_steel/.test(id);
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
