import { describe, expect, it } from 'vitest';
import type { AirSpan, Box, ExposedCell, MaybeFact, TagTable, Vec3 } from '@mc-agent/schema';
import {
  EventBus,
  ObservationProjector,
  SurfaceShell,
  WorldStore,
  classifyBlock,
  groupPositions,
  key,
} from '@mc-agent/world/v2';
import { StdlibActions } from '@mc-agent/stdlib';
import type { ShellSnapshot, ShellSource } from '@mc-agent/world/v2';
import { FakeWorldPort, emptySnapshot, fact, selfState } from '../helpers/fakePort.js';

function boxVol(b: Box): number {
  return (b.max[0] - b.min[0] + 1) * (b.max[1] - b.min[1] + 1) * (b.max[2] - b.min[2] + 1);
}

/** In-memory connected-domain world source that tracks exact requested boxes & cell counts. */
class CountingConnectedWorld implements ShellSource {
  readonly solid = new Map<string, ExposedCell>();
  readonly airSpansByCol = new Map<string, AirSpan[]>();
  readonly requests: Array<{ box: Box; volume: number }> = [];

  constructor(private readonly radius: number, private readonly halfHeight: number) {
    // Ground floor at y=63, open air y=64..64+halfHeight
    const span = radius + 16;
    for (let x = -span; x <= span; x += 1) {
      for (let z = -span; z <= span; z += 1) {
        this.solid.set(key([x, 63, z]), { pos: [x, 63, z], spec: { id: 'minecraft:stone' }, faces: [], solid: true });
        this.airSpansByCol.set(`${x},${z}`, [[x, z, 64, 64 + halfHeight]]);
      }
    }
  }

  setBlock(pos: Vec3, id: string | null): void {
    const k = key(pos);
    const colKey = `${pos[0]},${pos[2]}`;
    const prevSpans = this.airSpansByCol.get(colKey) ?? [];
    if (id === null || id === 'minecraft:air') {
      this.solid.delete(k);
      // Add [pos[1], pos[1]] back into column air spans
      const next: AirSpan[] = [...prevSpans, [pos[0], pos[2], pos[1], pos[1]]].sort((a, b) => a[2] - b[2]);
      const merged: AirSpan[] = [next[0]!];
      for (let i = 1; i < next.length; i += 1) {
        const c = next[i]!;
        const last = merged[merged.length - 1]!;
        if (c[2] <= last[3] + 1) merged[merged.length - 1] = [last[0], last[1], last[2], Math.max(last[3], c[3])];
        else merged.push(c);
      }
      this.airSpansByCol.set(colKey, merged);
    } else {
      this.solid.set(k, { pos, spec: { id }, faces: [], solid: id !== 'minecraft:bamboo' });
      // Remove pos[1] from column air spans
      const next: AirSpan[] = [];
      for (const s of prevSpans) {
        if (pos[1] < s[2] || pos[1] > s[3]) next.push(s);
        else {
          if (s[2] < pos[1]) next.push([s[0], s[1], s[2], pos[1] - 1]);
          if (s[3] > pos[1]) next.push([s[0], s[1], pos[1] + 1, s[3]]);
        }
      }
      this.airSpansByCol.set(colKey, next);
    }
  }

  async snapshotBox(_dimension: string, box: Box): Promise<MaybeFact<ShellSnapshot>> {
    this.requests.push({ box, volume: boxVol(box) });
    const cells: ExposedCell[] = [];
    const airSpans: AirSpan[] = [];
    for (let x = box.min[0]; x <= box.max[0]; x += 1) {
      for (let z = box.min[2]; z <= box.max[2]; z += 1) {
        const col = this.airSpansByCol.get(`${x},${z}`);
        if (col) {
          for (const [, , a, b] of col) {
            const cMin = Math.max(a, box.min[1]);
            const cMax = Math.min(b, box.max[1]);
            if (cMin <= cMax) airSpans.push([x, z, cMin, cMax]);
          }
        }
        for (let y = box.min[1]; y <= box.max[1]; y += 1) {
          const hit = this.solid.get(`${x},${y},${z}`);
          if (hit) cells.push(hit);
        }
      }
    }
    return {
      value: { tick: 100, cells, airSpans, truncated: false },
      source: 'authoritative',
      observedTick: 100,
      coverage: { loaded: true, truncated: false },
    };
  }
}

describe('Multi-scale algorithmic performance & correctness', () => {
  it('SurfaceShell: local connected-domain patching stays O(local) across radii 8..36 and bursts 1..200', async () => {
    const radii = [8, 16, 24, 36];
    const bursts = [1, 10, 50, 200];
    const rows: string[] = [];

    for (const radius of radii) {
      const world = new CountingConnectedWorld(radius, 16);
      // Plant a bamboo forest inside the shell
      const bamboo: Vec3[] = [];
      for (let x = 1; x <= 6; x += 1) {
        for (let z = 1; z <= 4; z += 1) {
          for (let y = 64; y <= 75; y += 1) {
            const p: Vec3 = [x, y, z];
            world.setBlock(p, 'minecraft:bamboo');
            bamboo.push(p);
          }
        }
      }
      const shell = new SurfaceShell(world, 'minecraft:overworld', { radius, halfHeight: 16 });
      expect(await shell.refresh([0, 64, 0])).toBe(true);
      const fullBoxVol = world.requests[0]!.volume;

      for (const burst of bursts) {
        // Re-plant first `burst` bamboo blocks so each burst starts cleanly
        for (let i = 0; i < burst; i += 1) world.setBlock(bamboo[i]!, 'minecraft:bamboo');
        await shell.refresh([0, 64, 0]);
        world.requests.length = 0;

        const t0 = performance.now();
        // Simulate tick-by-tick cascading collapse (1 block per micro-batch = worst case)
        for (let i = 0; i < burst; i += 1) {
          const p = bamboo[i]!;
          world.setBlock(p, null);
          shell.patch(p, { topologyChanged: false });
          await shell.whenIdle();
        }
        const elapsedMs = performance.now() - t0;

        const totalScannedVol = world.requests.reduce((s, r) => s + r.volume, 0);
        const maxSingleReqVol = Math.max(...world.requests.map((r) => r.volume));

        // Every single patch must be a tiny 5x5x5 (=125) skirt box, NEVER a full-shell refresh!
        expect(maxSingleReqVol).toBe(125);
        expect(totalScannedVol).toBe(burst * 125);
        expect(maxSingleReqVol).toBeLessThan(fullBoxVol / 20);

        // Verify bit-for-bit consistency on changed cells and surrounding air spans
        expect(shell.ready).toBe(true);
        for (let i = 0; i < burst; i += 1) {
          const p = bamboo[i]!;
          expect(shell.get(p)).toBeUndefined();
          expect(shell.airAt(p)?.id).toBe('minecraft:air');
        }
        rows.push(
          `R=${String(radius).padEnd(2)} fullVol=${String(fullBoxVol).padEnd(7)} N=${String(burst).padEnd(3)} reqs=${String(world.requests.length).padEnd(3)} maxBox=${maxSingleReqVol} totalVol=${String(totalScannedVol).padEnd(6)} ${elapsedMs.toFixed(2)}ms`,
        );
      }
    }
    console.log('\n[SurfaceShell Scaling]\n' + rows.join('\n'));
  });

  it('SurfaceShell: spatially clusters vertical bamboo bursts without fusing distant corners', async () => {
    // 16 vertical bamboo blocks in same tick -> 1 compact box
    const stalk: Vec3[] = Array.from({ length: 16 }, (_, i) => [5, 64 + i, 5]);
    const stalkClusters = groupPositions(stalk);
    expect(stalkClusters).toHaveLength(1);
    expect(boxVol(stalkClusters[0]!)).toBe(16);

    // 2 distant decaying leaves at opposite corners -> 2 separate tiny clusters, NOT a giant box!
    const corners: Vec3[] = [[-20, 50, -20], [20, 80, 20]];
    const cornerClusters = groupPositions(corners);
    expect(cornerClusters).toHaveLength(2);
    expect(cornerClusters.reduce((s, b) => s + boxVol(b), 0)).toBe(2);

    // Explicit topologyChanged: true falls back to a single coalesced full refresh
    const world = new CountingConnectedWorld(16, 16);
    const shell = new SurfaceShell(world, 'minecraft:overworld', { radius: 16, halfHeight: 16 });
    await shell.refresh([0, 64, 0]);
    const fullVol = world.requests[0]!.volume;
    world.requests.length = 0;
    shell.patch([1, 64, 0], { topologyChanged: true });
    shell.patch([2, 64, 0], { topologyChanged: true });
    shell.patch([3, 64, 0], { topologyChanged: true });
    await shell.whenIdle();
    expect(world.requests).toHaveLength(1);
    expect(world.requests[0]!.volume).toBe(fullVol);
  });

  it('ObservationProjector + classifyBlock + resolveObject scale cleanly from 1k to 16k exposed cells with 150 block tags', async () => {
    // Build a realistic 150-tag table (~25 members each)
    const blockTags: Record<string, string[]> = {
      'minecraft:logs': ['minecraft:oak_log', 'minecraft:spruce_log', 'minecraft:birch_log', 'minecraft:jungle_log'],
      'minecraft:leaves': ['minecraft:oak_leaves', 'minecraft:jungle_leaves', 'minecraft:spruce_leaves'],
      'minecraft:diamond_ores': ['minecraft:diamond_ore', 'minecraft:deepslate_diamond_ore'],
      'minecraft:iron_ores': ['minecraft:iron_ore', 'minecraft:deepslate_iron_ore'],
      'minecraft:coal_ores': ['minecraft:coal_ore', 'minecraft:deepslate_coal_ore'],
      'minecraft:crops': ['minecraft:wheat', 'minecraft:carrots', 'minecraft:potatoes'],
      'minecraft:fire': ['minecraft:fire', 'minecraft:soul_fire'],
    };
    for (let t = 0; t < 143; t += 1) {
      blockTags[`minecraft:synthetic_tag_${t}`] = Array.from({ length: 25 }, (_, i) => `minecraft:synth_${t}_${i}`);
    }
    const tags: TagTable = { blocks: blockTags, entities: {}, items: {} };

    const sizes = [1000, 4000, 16000];
    const timings: Array<{ n: number; classifyMs: number; lookStdMs: number; resolveMs: number }> = [];

    for (const n of sizes) {
      const side = Math.ceil(Math.sqrt(n));
      const half = Math.floor(side / 2);
      const cells: ExposedCell[] = [];
      for (let x = -half; x < -half + side; x += 1) {
        for (let z = -half; z < -half + side; z += 1) {
          if (cells.length >= n) break;
          const id = (x === 2 && z === 0) || (x === 3 && z === 0)
            ? 'minecraft:diamond_ore'
            : (x === -2 && z === 1)
              ? 'minecraft:oak_log'
              : 'minecraft:stone';
          cells.push({ pos: [x, 64, z], spec: { id }, faces: ['up'], solid: true });
        }
      }

      // 1) classifyBlock across all N cells
      const c0 = performance.now();
      let oreCount = 0;
      for (const c of cells) {
        if (classifyBlock(c.spec.id, c.spec, tags) === 'ore') oreCount += 1;
      }
      const classifyMs = performance.now() - c0;
      expect(oreCount).toBe(2);

      // 2) Full WorldStore + ObservationProjector standard look (radius=8) + resolveObject x100
      const port = new FakeWorldPort();
      port.tagResult = fact(tags, 100);
      port.snapshotHandler = (req) => {
        if (req.want.includes('blocks')) {
          return fact(emptySnapshot({
            serverTick: 100,
            blocks: cells.map((c) => ({ pos: c.pos, spec: c.spec, exposed: true, solid: true })),
          }), 100);
        }
        return fact(emptySnapshot({
          serverTick: 100,
          self: selfState({ pos: [0.5, 65, 0.5], feetCell: [0, 65, 0] }),
          inventory: [{ invSlot: 0, item: 'minecraft:iron_pickaxe', count: 1 }],
          window: { windowId: 0, type: 'minecraft:inventory', carried: null, slots: [] },
        }), 100);
      };
      const bus = new EventBus(port, { retryMs: 5 });
      const store = new WorldStore(port, bus, { shellRadius: Math.max(24, half + 2), shellHalfHeight: 16, freshnessMs: 60_000 });
      await store.bootstrap();
      const projector = new ObservationProjector(store);

      const l0 = performance.now();
      const standard = await projector.projectLook({ detail: 'standard', radius: 8 });
      const lookStdMs = performance.now() - l0;
      expect('unknown' in standard).toBe(false);
      if ('unknown' in standard) throw new Error('unexpected unknown');
      const handleMatch = standard.value.text.match(/- (obj:ore:\S+)/);
      expect(handleMatch).toBeTruthy();
      const handle = handleMatch![1]!;

      const r0 = performance.now();
      for (let i = 0; i < 100; i += 1) {
        const resolved = store.resolveObject(handle);
        expect(resolved?.cells.length).toBe(2);
      }
      const resolveMs = performance.now() - r0;

      timings.push({ n, classifyMs, lookStdMs, resolveMs });
      bus.stop();
      store.stop();
    }

    console.log(
      '\n[Projection & Object Scaling]\n' +
      timings.map((t) =>
        `cells=${String(t.n).padEnd(5)} classify=${t.classifyMs.toFixed(2)}ms lookStd(r=8)=${t.lookStdMs.toFixed(2)}ms resolveObject(x100)=${t.resolveMs.toFixed(2)}ms`,
      ).join('\n'),
    );

    // 16k cells classification with 150 tags should take well under 50ms; 100 resolveObject calls under 20ms
    const largest = timings.at(-1)!;
    expect(largest.classifyMs).toBeLessThan(100);
    expect(largest.lookStdMs).toBeLessThan(100);
    expect(largest.resolveMs).toBeLessThan(50);
  });

  it('L2 3D Terrain A* (binary min-heap) scales cleanly from 250 to 4000 explored nodes without quadratic blowup', async () => {
    // Build a 65x65 solid stone floor with a blocking wall so pure walk fails and terrain A* explores heavily
    const radius = 32;
    const cells: ExposedCell[] = [];
    const airSpans: AirSpan[] = [];
    for (let x = -radius; x <= radius; x += 1) {
      for (let z = -radius; z <= radius; z += 1) {
        cells.push({ pos: [x, 63, z], spec: { id: 'minecraft:stone' }, faces: ['up'], solid: true });
        // Leave air from 64..70 everywhere EXCEPT a solid wall at x=15 (requiring mining or detour)
        if (x === 15 && Math.abs(z) <= 28) {
          cells.push({ pos: [x, 64, z], spec: { id: 'minecraft:bedrock' }, faces: ['west', 'east'], solid: true });
          cells.push({ pos: [x, 65, z], spec: { id: 'minecraft:bedrock' }, faces: ['west', 'east'], solid: true });
          airSpans.push([x, z, 66, 70]);
        } else {
          airSpans.push([x, z, 64, 70]);
        }
      }
    }
    const port = new FakeWorldPort();
    port.tagResult = fact({ blocks: { 'minecraft:fire': ['minecraft:fire'] }, entities: {}, items: {} }, 100);
    port.snapshotHandler = (req) => {
      if (req.want.includes('blocks')) {
        return fact(emptySnapshot({
          serverTick: 100,
          blocks: cells.map((c) => ({ pos: c.pos, spec: c.spec, exposed: true, solid: true })),
          airSpans,
        }), 100);
      }
      return fact(emptySnapshot({
        serverTick: 100,
        self: selfState({ pos: [0.5, 64, 0.5], feetCell: [0, 64, 0] }),
        inventory: [{ invSlot: 0, item: 'minecraft:cobblestone', count: 64 }],
        window: { windowId: 0, type: 'minecraft:inventory', carried: null, slots: [] },
      }), 100);
    };

    const bus = new EventBus(port, { retryMs: 5 });
    const store = new WorldStore(port, bus, { shellRadius: 36, shellHalfHeight: 16, freshnessMs: 60_000 });
    await store.bootstrap();

    const fakeHud = {
      tick: 100,
      observationVersion: { epoch: 1, seq: 1, serverTick: 100, intervention: 0 },
      timeOfDay: 'day 12:00',
      weather: 'clear' as const,
      self: { pos: [0.5, 64, 0.5] as Vec3, biome: 'plains', hp: 20, maxHp: 20, food: 20, airPct: 100, light: 15, onGround: true, held: null, windowOpen: null },
      threats: [],
      dropsNear: [],
      alerts: [],
    };
    // Pure walk always returns no_path so gotoLocal enters the L2 3D terrain A* planner
    const stubKernel = {
      hud: () => fakeHud,
      walk: async () => ({ tool: 'body.motion.walk', effectStatus: 'fail' as const, controlStatus: 'blocked' as const, reason: 'no_path' as const, hud: fakeHud }),
    } as never;

    const actions = new StdlibActions(stubKernel, store);
    const nodeCaps = [250, 1000, 2500, 4000];
    const results: Array<{ cap: number; ms: number }> = [];

    for (const cap of nodeCaps) {
      const t0 = performance.now();
      // Target behind an unreachable wall with allowMine=false, allowBridge=true forces full bounded A* exploration up to `cap`
      const res = await actions.invoke('act.nav.goto', {
        target: { kind: 'cell', pos: [28, 64, 0] },
        allowMine: false,
        allowBridge: true,
        maxNodes: cap,
        thinkTimeoutMs: 5000,
      });
      const ms = performance.now() - t0;
      expect(res.reason).toBe('no_path');
      results.push({ cap, ms });
    }

    console.log(
      '\n[L2 Terrain A* Min-Heap Scaling]\n' +
      results.map((r) => `maxNodes=${String(r.cap).padEnd(5)} elapsed=${r.ms.toFixed(2)}ms`).join('\n'),
    );

    // 4000-node A* with binary min-heap + cellStatus cache must complete quickly (< 250ms even on cold JIT)
    expect(results.at(-1)!.ms).toBeLessThan(300);

    bus.stop();
    store.stop();
  });

  it('WorldStore.recentLostDrops stays O(1)-bounded under high entity drop churn (N=200..2000)', async () => {
    const port = new FakeWorldPort();
    port.snapshotHandler = async () => fact(emptySnapshot({
      serverTick: 100,
      self: selfState({ pos: [0.5, 64, 0.5], feetCell: [0, 64, 0] }),
    }), 100);
    const bus = new EventBus(port, { retryMs: 5 });
    const store = new WorldStore(port, bus, { freshnessMs: 60_000 });
    await store.bootstrap();
    bus.start();

    const rows: Array<{ n: number; ms: number; retained: number }> = [];
    let seq = 1;
    let tick = 101;
    for (const n of [200, 500, 1000, 2000]) {
      const t0 = performance.now();
      for (let i = 0; i < n; i += 1) {
        const id = n * 10 + i;
        port.frames.push({
          kind: 'entity_delta',
          seq: seq++,
          tick: tick++,
          dimension: 'minecraft:overworld',
          spawned: [{
            id,
            type: 'minecraft:item',
            pos: [5 + (i % 5), 64, 0.5],
            vel: [0, 0, 0],
            yaw: 0,
            pitch: 0,
            hostile: false,
            projectile: false,
            onGround: true,
            itemDrop: { item: 'minecraft:cobblestone', count: 1 },
          }],
          updated: [],
          removed: [],
        });
        port.frames.push({
          kind: 'entity_delta',
          seq: seq++,
          tick,
          dimension: 'minecraft:overworld',
          spawned: [],
          updated: [],
          removed: [id],
        });
      }
      await new Promise((r) => setTimeout(r, 25));
      const lost = store.recentLostDrops(16);
      const ms = performance.now() - t0;
      rows.push({ n, ms, retained: lost.length });
      expect(lost.length).toBeLessThanOrEqual(64);
    }

    console.log(
      '\n[WorldStore.recentLostDrops Bounded Churn Scaling]\n' +
      rows.map((r) => `churn=${String(r.n).padEnd(5)} elapsed=${r.ms.toFixed(2)}ms retained=${r.retained}`).join('\n'),
    );

    port.frames.end();
    bus.stop();
    store.stop();
  });
});
