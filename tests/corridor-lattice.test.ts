import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import Database from 'better-sqlite3';

import {
  CORRIDOR_FLAG_DOORWAY,
  CorridorLattice,
  DEFAULT_CORRIDOR_MAX_NODES,
  VoxelMap,
  corridorBucketCoords,
  corridorBucketKey,
  createCorridorLattice,
} from '../src/index.js';
import { MAX_CORRIDOR_RELAY_RETRIES } from '../src/navigation/corridor-lattice.js';
import type { BlockState, CorridorCellRecord, Observation } from '../src/index.js';
import { openSpatialSession } from '../dist/storage/sqlite/index.js';

const WORLD = 'world';
const DIM = 'overworld';

const AIR: BlockState = { name: 'minecraft:air', properties: {} };
const STONE: BlockState = { name: 'minecraft:stone', properties: {} };
const DOOR: BlockState = { name: 'minecraft:oak_door', properties: { open: 'true' } };
const LADDER: BlockState = { name: 'minecraft:ladder', properties: {} };
const WATER: BlockState = { name: 'minecraft:water', properties: {} };
const LAVA: BlockState = { name: 'minecraft:lava', properties: {} };
const TORCH: BlockState = { name: 'minecraft:wall_torch', properties: {} };

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

function makeDbPath(): string {
  const dir = mkdtempSync(join(tmpdir(), 'corridor-lattice-'));
  tempDirs.push(dir);
  return join(dir, 'spatial.sqlite');
}

function bucketKey(x: number, y: number, z: number): string {
  return corridorBucketKey(DIM, Math.floor(x / 2), Math.floor(y / 2), Math.floor(z / 2));
}

function directionTo(from: { x: number; y: number; z: number }, to: { x: number; y: number; z: number }): number {
  const dx = Math.floor(to.x / 2) - Math.floor(from.x / 2);
  const dy = Math.floor(to.y / 2) - Math.floor(from.y / 2);
  const dz = Math.floor(to.z / 2) - Math.floor(from.z / 2);
  const slot = (dx + 1) * 9 + (dy + 1) * 3 + (dz + 1);
  return slot < 13 ? slot : slot - 1;
}

function hasEdge(
  lattice: CorridorLattice,
  from: { x: number; y: number; z: number },
  to: { x: number; y: number; z: number },
): boolean {
  const cell = lattice.cell(DIM, Math.floor(from.x / 2), Math.floor(from.y / 2), Math.floor(from.z / 2));
  if (cell === null) return false;
  return (cell.outMask & (1 << directionTo(from, to))) !== 0;
}

/** One persisted bucket row, with directed bits for the given outgoing anchors. */
function snapshotCell(
  anchor: { x: number; y: number; z: number },
  outgoing: readonly { x: number; y: number; z: number }[],
): CorridorCellRecord {
  const { bx, by, bz } = corridorBucketCoords(anchor);
  let outMask = 0;
  for (const target of outgoing) outMask |= 1 << directionTo(anchor, target);
  return {
    dim: DIM,
    bx,
    by,
    bz,
    anchor,
    outMask,
    hits: 1,
    lastVisitedAt: 1_000,
    flags: 0,
    fromPriorSession: true,
  };
}

let observationSequence = 1;

/** Structural seam so the same helper can drive src and built VoxelMap instances. */
interface ObservingMap {
  observe(observation: Observation): unknown;
}

function observe(map: ObservingMap, state: BlockState, pos: { x: number; y: number; z: number }, observedAt: number): void {
  const observation: Observation = {
    worldId: WORLD,
    dim: DIM,
    sessionId: 's1',
    observedAt,
    sequence: observationSequence++,
    source: 'vision',
    evidence: 'seen',
    stateComplete: true,
    state,
    pos: { ...pos },
  };
  map.observe(observation);
}

function seedAir(map: ObservingMap, pos: { x: number; y: number; z: number }, observedAt: number): void {
  observe(map, AIR, pos, observedAt);
  observe(map, AIR, { x: pos.x, y: pos.y + 1, z: pos.z }, observedAt);
}

describe('corridor lattice coordinates and directed adjacency', () => {
  it('uses floor division for negative coordinates and records only the walked direction', () => {
    const lattice = createCorridorLattice();
    const from = { x: -1, y: 64, z: -1 };
    const to = { x: -3, y: 64, z: -1 };

    expect(lattice.recordMeasuredTransition({ dim: DIM, position: from, observedAt: 1_000, operationId: 'walk' })).toEqual({
      updated: true,
      edgeAdded: false,
    });
    expect(lattice.recordMeasuredTransition({ dim: DIM, position: to, observedAt: 1_200, operationId: 'walk' })).toEqual({
      updated: true,
      edgeAdded: true,
    });

    // Buckets: x -1 -> -1, x -3 -> -2; the recorded delta is (-1, 0, 0).
    expect(hasEdge(lattice, from, to)).toBe(true);
    expect(hasEdge(lattice, to, from)).toBe(false);
    expect(lattice.cell(DIM, -1, 32, -1)?.anchor).toEqual(from);
  });

  it('allows a measured 3-block drop but never fabricates the reverse upward edge', () => {
    const lattice = new CorridorLattice();
    const high = { x: 0, y: 5, z: 0 };
    const low = { x: 0, y: 2, z: 0 };

    lattice.recordMeasuredTransition({ dim: DIM, position: high, observedAt: 1_000 });
    const result = lattice.recordMeasuredTransition({ dim: DIM, position: low, observedAt: 1_200 });

    expect(result.edgeAdded).toBe(true);
    expect(hasEdge(lattice, high, low)).toBe(true);
    expect(hasEdge(lattice, low, high)).toBe(false);
  });

  it('never connects parallel corridors that were walked separately', () => {
    const lattice = new CorridorLattice();
    lattice.recordMeasuredTransition({ dim: DIM, position: { x: 0, y: 64, z: 0 }, observedAt: 1_000, operationId: 'west' });
    lattice.recordMeasuredTransition({ dim: DIM, position: { x: 2, y: 64, z: 0 }, observedAt: 1_100, operationId: 'west' });
    // Re-establish continuity far away rather than crossing the wall.
    lattice.recordMeasuredTransition({ dim: DIM, position: { x: 0, y: 64, z: 2 }, observedAt: 10_000, operationId: 'east' });
    lattice.recordMeasuredTransition({ dim: DIM, position: { x: 2, y: 64, z: 2 }, observedAt: 10_100, operationId: 'east' });

    expect(lattice.resolveCorridorRelays({
      dim: DIM,
      from: { x: 0, y: 64, z: 0 },
      to: { x: 0, y: 64, z: 2 },
    })).toBeNull();
  });

  it('rejects teleports, long gaps, cross-dimension steps and impossible vertical jumps', () => {
    const cases: { name: string; first: { x: number; y: number; z: number }; second: { x: number; y: number; z: number }; at: number; dim?: string }[] = [
      { name: 'teleport', first: { x: 0, y: 64, z: 0 }, second: { x: 20, y: 64, z: 0 }, at: 1_100 },
      { name: 'long gap', first: { x: 0, y: 64, z: 0 }, second: { x: 2, y: 64, z: 0 }, at: 5_100 },
      { name: 'vertical jump', first: { x: 0, y: 64, z: 0 }, second: { x: 0, y: 67, z: 0 }, at: 1_100 },
      { name: 'deep drop', first: { x: 0, y: 64, z: 0 }, second: { x: 0, y: 59, z: 0 }, at: 1_100 },
    ];
    for (const testCase of cases) {
      const lattice = new CorridorLattice();
      lattice.recordMeasuredTransition({ dim: DIM, position: testCase.first, observedAt: 1_000 });
      lattice.recordMeasuredTransition({ dim: DIM, position: testCase.second, observedAt: testCase.at });
      expect(hasEdge(lattice, testCase.first, testCase.second), testCase.name).toBe(false);
    }

    const lattice = new CorridorLattice();
    lattice.recordMeasuredTransition({ dim: DIM, position: { x: 0, y: 64, z: 0 }, observedAt: 1_000 });
    lattice.recordMeasuredTransition({ dim: 'the_nether', position: { x: 2, y: 64, z: 0 }, observedAt: 1_100 });
    expect(hasEdge(lattice, { x: 0, y: 64, z: 0 }, { x: 2, y: 64, z: 0 })).toBe(false);
    const nether = lattice.cell('the_nether', 1, 32, 0);
    expect(nether).not.toBeNull();
    expect(nether?.outMask).toBe(0);
  });
});

describe('corridor lattice hit accounting and Hot-Protected LRU', () => {
  it('deduplicates per operationId and throttles un-attributed hits to 10s', () => {
    const lattice = new CorridorLattice();
    for (let i = 0; i < 5; i += 1) {
      lattice.recordMeasuredTransition({
        dim: DIM,
        position: { x: 0, y: 64, z: 0 },
        observedAt: 1_000 + i * 100,
        operationId: 'same-operation',
      });
    }
    expect(lattice.cell(DIM, 0, 32, 0)?.hits).toBe(1);

    lattice.recordMeasuredTransition({
      dim: DIM,
      position: { x: 0, y: 64, z: 0 },
      observedAt: 1_600,
      operationId: 'next-operation',
    });
    expect(lattice.cell(DIM, 0, 32, 0)?.hits).toBe(2);

    const free = new CorridorLattice();
    free.recordMeasuredTransition({ dim: DIM, position: { x: 0, y: 64, z: 0 }, observedAt: 1_000 });
    free.recordMeasuredTransition({ dim: DIM, position: { x: 0, y: 64, z: 0 }, observedAt: 3_000 });
    free.recordMeasuredTransition({ dim: DIM, position: { x: 0, y: 64, z: 0 }, observedAt: 6_000 });
    expect(free.cell(DIM, 0, 32, 0)?.hits).toBe(1);
    free.recordMeasuredTransition({ dim: DIM, position: { x: 0, y: 64, z: 0 }, observedAt: 9_000 });
    free.recordMeasuredTransition({ dim: DIM, position: { x: 0, y: 64, z: 0 }, observedAt: 11_000 });
    expect(free.cell(DIM, 0, 32, 0)?.hits).toBe(2);
  });

  it('evicts cold cells before hot trunk or doorway cells under capacity pressure', () => {
    const lattice = new CorridorLattice({ maxCellsPerDim: 20 });

    // Hot trunk: one bucket measured by five distinct delegations.
    for (let i = 0; i < 5; i += 1) {
      lattice.recordMeasuredTransition({
        dim: DIM,
        position: { x: 0, y: 64, z: 0 },
        observedAt: 1_000 + i,
        operationId: `trunk-${i}`,
      });
    }
    // Hot doorway bucket.
    for (let i = 0; i < 2; i += 1) {
      lattice.recordMeasuredTransition({
        dim: DIM,
        position: { x: 100, y: 64, z: 100 },
        observedAt: 2_000 + i,
        operationId: `door-${i}`,
        isDoorway: true,
      });
    }

    let at = 10_000;
    for (let i = 0; i < 220; i += 1) {
      at += 5_000;
      lattice.recordMeasuredTransition({ dim: DIM, position: { x: 1_000 + i * 4, y: 64, z: 0 }, observedAt: at });
    }

    expect(lattice.cellCount(DIM)).toBeLessThanOrEqual(20);
    const trunk = lattice.cell(DIM, 0, 32, 0);
    const doorway = lattice.cell(DIM, 50, 32, 50);
    expect(trunk?.hits).toBe(5);
    expect(doorway?.hits).toBe(2);
    expect(doorway?.flags).toBe(CORRIDOR_FLAG_DOORWAY);
    expect(trunk).not.toBeNull();
  });

  it('rejects out-of-26-neighborhood bucket deltas without corrupting outMask bits', () => {
    const lattice = new CorridorLattice();
    // Valid 4-block drop from even y=64 (by=32) to y=60 (by=30) spans Δby=-2 (>1 bucket).
    lattice.recordMeasuredTransition({ dim: DIM, position: { x: 0, y: 64, z: 0 }, observedAt: 1_000, operationId: 'drop4' });
    const res = lattice.recordMeasuredTransition({ dim: DIM, position: { x: 0, y: 60, z: 0 }, observedAt: 1_500, operationId: 'drop4' });
    expect(res.edgeAdded).toBe(false);
    expect(lattice.cell(DIM, 0, 32, 0)?.outMask).toBe(0);

    // Non-adjacent reportCorridorBlocked must never clear or corrupt an unrelated valid bit.
    lattice.recordMeasuredTransition({ dim: DIM, position: { x: 0, y: 64, z: 0 }, observedAt: 6_000, operationId: 'adj' });
    lattice.recordMeasuredTransition({ dim: DIM, position: { x: 2, y: 64, z: 0 }, observedAt: 6_200, operationId: 'adj' });
    const maskBefore = lattice.cell(DIM, 0, 32, 0)?.outMask;
    expect(maskBefore).not.toBe(0);
    for (let i = 0; i < 3; i += 1) {
      lattice.reportCorridorBlocked({
        dim: DIM,
        fromBucketKey: `${DIM}|0,32,0`,
        toBucketKey: `${DIM}|3,32,0`,
        reason: 'blocked_geometry',
      });
    }
    expect(lattice.cell(DIM, 0, 32, 0)?.outMask).toBe(maskBefore);
  });
});

describe('corridor lattice VoxelMap change-report invalidation', () => {
  it('cools lower Y-neighbor bucket when a solid block is placed at head height on an even y', () => {
    const map = new VoxelMap(WORLD);
    const lattice = new CorridorLattice();
    lattice.attachVoxelMap(map);

    // Stance at y=63 lives in by=31; its head cell is at y=64 (by=32).
    const a = { x: 0, y: 63, z: 0 };
    const b = { x: 2, y: 63, z: 0 };
    seedAir(map, a, 100);
    seedAir(map, b, 110);
    lattice.recordMeasuredTransition({ dim: DIM, position: a, observedAt: 1_000, operationId: 'head' });
    lattice.recordMeasuredTransition({ dim: DIM, position: b, observedAt: 1_100, operationId: 'head' });
    expect(lattice.resolveCorridorRelays({ dim: DIM, from: a, to: b })).not.toBeNull();

    observe(map, STONE, { x: 2, y: 64, z: 0 }, 2_000);
    expect(lattice.resolveCorridorRelays({ dim: DIM, from: a, to: b })).toBeNull();
  });

  it('cools incident edges when a wall is built and revives after a measured walk', () => {
    const map = new VoxelMap(WORLD);
    const lattice = new CorridorLattice();
    lattice.attachVoxelMap(map);

    const a = { x: 0, y: 64, z: 0 };
    const b = { x: 2, y: 64, z: 0 };
    seedAir(map, a, 100);
    seedAir(map, b, 110);
    lattice.recordMeasuredTransition({ dim: DIM, position: a, observedAt: 1_000, operationId: 'build' });
    lattice.recordMeasuredTransition({ dim: DIM, position: b, observedAt: 1_100, operationId: 'build' });

    expect(lattice.resolveCorridorRelays({ dim: DIM, from: a, to: b })).not.toBeNull();

    observe(map, STONE, b, 2_000); // air -> stone: wall built at the destination
    expect(lattice.resolveCorridorRelays({ dim: DIM, from: a, to: b })).toBeNull();

    observe(map, AIR, b, 3_000); // stone -> air (still cooled; not evidence of a route)
    lattice.recordMeasuredTransition({ dim: DIM, position: a, observedAt: 4_000, operationId: 'rebuild' });
    lattice.recordMeasuredTransition({ dim: DIM, position: b, observedAt: 4_100, operationId: 'rebuild' });
    expect(lattice.resolveCorridorRelays({ dim: DIM, from: a, to: b })).not.toBeNull();

    observe(map, DOOR, b, 5_000); // door toggle preserves the directed bit
    expect(lattice.cell(DIM, 1, 32, 0)?.flags).toBe(CORRIDOR_FLAG_DOORWAY);
    expect(hasEdge(lattice, a, b)).toBe(true);
    expect(lattice.resolveCorridorRelays({ dim: DIM, from: a, to: b })).not.toBeNull();
  });

  it('cools the bucket above when floor support is removed', () => {
    const map = new VoxelMap(WORLD);
    const lattice = new CorridorLattice();
    lattice.attachVoxelMap(map);

    const a = { x: 0, y: 66, z: 0 };
    const b = { x: 2, y: 66, z: 0 };
    const floor = { x: 2, y: 65, z: 0 };
    seedAir(map, a, 100);
    seedAir(map, b, 110);
    observe(map, STONE, floor, 120);

    lattice.recordMeasuredTransition({ dim: DIM, position: a, observedAt: 1_000, operationId: 'bridge' });
    lattice.recordMeasuredTransition({ dim: DIM, position: b, observedAt: 1_100, operationId: 'bridge' });
    expect(lattice.resolveCorridorRelays({ dim: DIM, from: a, to: b })).not.toBeNull();

    observe(map, AIR, floor, 2_000); // stone -> air: the bridge under the stance is gone
    expect(lattice.resolveCorridorRelays({ dim: DIM, from: a, to: b })).toBeNull();
  });

  it('skips a start snap candidate hidden behind an observed solid wall', () => {
    const map = new VoxelMap(WORLD);
    const lattice = new CorridorLattice();
    lattice.attachVoxelMap(map);

    observe(map, STONE, { x: 1, y: 64, z: 0 }, 100);
    observe(map, STONE, { x: 1, y: 65, z: 0 }, 110);
    lattice.recordMeasuredTransition({ dim: DIM, position: { x: 2, y: 64, z: 0 }, observedAt: 1_000 });
    lattice.recordMeasuredTransition({ dim: DIM, position: { x: -2, y: 64, z: 0 }, observedAt: 10_000 });

    const plan = lattice.resolveCorridorRelays({
      dim: DIM,
      from: { x: 0, y: 64, z: 0 },
      to: { x: -2, y: 64, z: 0 },
    });
    expect(plan).not.toBeNull();
    expect(plan?.waypoints[0]).toEqual({ x: -2, y: 64, z: 0 });
  });
});

describe('corridor lattice blocked reporting', () => {
  it('preserves a doorway-closed edge, cools once, clears on the second geometry failure and revives on a walk', () => {
    const lattice = new CorridorLattice();
    const a = { x: 0, y: 64, z: 0 };
    const b = { x: 2, y: 64, z: 0 };
    lattice.recordMeasuredTransition({ dim: DIM, position: a, observedAt: 1_000 });
    lattice.recordMeasuredTransition({ dim: DIM, position: b, observedAt: 1_100 });
    const fromKey = bucketKey(a.x, a.y, a.z);
    const toKey = bucketKey(b.x, b.y, b.z);

    lattice.reportCorridorBlocked({ dim: DIM, fromBucketKey: fromKey, toBucketKey: toKey, reason: 'door_closed' });
    expect(hasEdge(lattice, a, b)).toBe(true);
    expect(lattice.resolveCorridorRelays({ dim: DIM, from: a, to: b })).not.toBeNull();

    lattice.reportCorridorBlocked({ dim: DIM, fromBucketKey: fromKey, toBucketKey: toKey, reason: 'blocked_geometry' });
    expect(hasEdge(lattice, a, b)).toBe(true); // first failure only cools
    expect(lattice.resolveCorridorRelays({ dim: DIM, from: a, to: b })).toBeNull();

    lattice.reportCorridorBlocked({ dim: DIM, fromBucketKey: fromKey, toBucketKey: toKey, reason: 'blocked_geometry' });
    expect(hasEdge(lattice, a, b)).toBe(false); // second failure clears the directed bit
    expect(lattice.resolveCorridorRelays({ dim: DIM, from: a, to: b })).toBeNull();

    // Actually walking the transition again revives the edge and clears cooldown.
    lattice.recordMeasuredTransition({ dim: DIM, position: a, observedAt: 10_000 });
    lattice.recordMeasuredTransition({ dim: DIM, position: b, observedAt: 10_100 });
    expect(hasEdge(lattice, a, b)).toBe(true);
    expect(lattice.resolveCorridorRelays({ dim: DIM, from: a, to: b })).not.toBeNull();
  });
});

describe('corridor relay resolution', () => {
  it('thins a multi-turn corridor while preserving doorway buckets and the turn', () => {
    const lattice = new CorridorLattice();
    let at = 1_000;
    lattice.recordMeasuredTransition({ dim: DIM, position: { x: 0, y: 64, z: 0 }, observedAt: at, operationId: 'path' });
    for (let x = 2; x <= 16; x += 2) {
      at += 100;
      lattice.recordMeasuredTransition({ dim: DIM, position: { x, y: 64, z: 0 }, observedAt: at, operationId: 'path' });
    }
    for (let z = 2; z <= 16; z += 2) {
      at += 100;
      lattice.recordMeasuredTransition({ dim: DIM, position: { x: 16, y: 64, z }, observedAt: at, operationId: 'path' });
    }
    // Mark an interior straight-run bucket as a doorway; it must survive thinning.
    lattice.recordMeasuredTransition({
      dim: DIM,
      position: { x: 8, y: 64, z: 0 },
      observedAt: at + 100,
      operationId: 'door',
      isDoorway: true,
    });

    const plan = lattice.resolveCorridorRelays({
      dim: DIM,
      from: { x: 0, y: 64, z: 0 },
      to: { x: 16, y: 64, z: 16 },
      maxSpacingMeters: 14,
    });
    expect(plan).not.toBeNull();
    expect(plan?.source).toBe('corridor_lattice');
    expect(plan?.totalHops).toBe(16);
    expect(plan?.waypoints[0]).toEqual({ x: 0, y: 64, z: 0 });
    expect(plan?.waypoints.at(-1)).toEqual({ x: 16, y: 64, z: 16 });
    const points = plan?.waypoints.map((point) => `${point.x},${point.y},${point.z}`) ?? [];
    expect(points).toContain('16,64,0'); // the 90° turn
    expect(points).toContain('8,64,0'); // the doorway bucket
    expect(plan?.bucketKeys.length).toBe(17);
  });

  it('retries once with an alternative path when resident voxels block a sampled waypoint', () => {
    const map = new VoxelMap(WORLD);
    const lattice = new CorridorLattice();
    lattice.attachVoxelMap(map);

    const a = { x: 0, y: 64, z: 0 };
    const blocked = { x: 0, y: 64, z: 2 };
    const goal = { x: 2, y: 64, z: 2 };
    const d = { x: 2, y: 64, z: 0 };
    const e = { x: 4, y: 64, z: 0 };
    const f = { x: 4, y: 64, z: 2 };

    seedAir(map, a, 100);
    seedAir(map, blocked, 110);
    seedAir(map, goal, 120);
    seedAir(map, d, 130);
    seedAir(map, e, 140);
    seedAir(map, f, 150);
    // The direct corner bucket is blocked before any lattice edge exists.
    observe(map, STONE, blocked, 160);

    let at = 1_000;
    const walk = (position: { x: number; y: number; z: number }): void => {
      at += 100;
      lattice.recordMeasuredTransition({ dim: DIM, position, observedAt: at, operationId: 'network' });
    };
    // Direct route: a -> blocked -> goal (the blocked cell is a 90° turn, kept).
    walk(a);
    walk(blocked);
    walk(goal);
    // Alternative route: a -> d -> e -> f -> goal.
    walk(a);
    walk(d);
    walk(e);
    walk(f);
    walk(goal);

    const plan = lattice.resolveCorridorRelays({ dim: DIM, from: a, to: goal });
    expect(plan).not.toBeNull();
    const points = plan?.waypoints.map((point) => `${point.x},${point.y},${point.z}`) ?? [];
    expect(points).not.toContain('0,64,2');
    expect(points.length).toBeGreaterThanOrEqual(2);
  });
});

describe('corridor read-only queries', () => {
  it('lists vertical shaft entries by horizontal distance and filters shallow components', () => {
    const lattice = new CorridorLattice();
    let at = 1_000;
    // Deep shaft at x=5, closest to the reference.
    for (let y = 40; y <= 60; y += 2) {
      at += 100;
      lattice.recordMeasuredTransition({ dim: DIM, position: { x: 5, y, z: 0 }, observedAt: at, operationId: 'shaft-a' });
    }
    // Deep shaft at x=30.
    at += 10_000;
    for (let y = 30; y <= 50; y += 2) {
      at += 100;
      lattice.recordMeasuredTransition({ dim: DIM, position: { x: 30, y, z: 0 }, observedAt: at, operationId: 'shaft-b' });
    }
    // Shallow component that must be filtered out.
    at += 10_000;
    lattice.recordMeasuredTransition({ dim: DIM, position: { x: 100, y: 64, z: 0 }, observedAt: at });
    at += 100;
    lattice.recordMeasuredTransition({ dim: DIM, position: { x: 100, y: 66, z: 0 }, observedAt: at });

    const entries = lattice.queryCorridorEntries({
      dim: DIM,
      reference: { x: 10, y: 64, z: 0 },
      minVerticalSpan: 10,
      limit: 5,
    });
    expect(entries).toHaveLength(2);
    expect(entries[0]?.entry).toEqual({ x: 5, y: 60, z: 0 });
    expect(entries[0]?.distance).toBe(5);
    expect(entries[0]?.minY).toBe(40);
    expect(entries[0]?.maxY).toBe(60);
    expect(entries[0]?.hits).toBe(11);
    expect(entries[1]?.entry.x).toBe(30);
    expect(entries[1]?.distance).toBe(20);
  });

  it('reports the nearest corridor point with directed reachability from a reference', () => {
    const lattice = new CorridorLattice();
    lattice.recordMeasuredTransition({ dim: DIM, position: { x: 0, y: 64, z: 0 }, observedAt: 1_000, operationId: 'a' });
    lattice.recordMeasuredTransition({ dim: DIM, position: { x: 2, y: 64, z: 0 }, observedAt: 1_100, operationId: 'a' });
    lattice.recordMeasuredTransition({ dim: DIM, position: { x: 40, y: 64, z: 0 }, observedAt: 10_000 });

    const connected = lattice.queryNearestCorridor({
      dim: DIM,
      target: { x: 2, y: 64, z: 0 },
      reference: { x: 0, y: 64, z: 0 },
    });
    expect(connected).toMatchObject({
      nearestPoint: { x: 2, y: 64, z: 0 },
      distance: 0,
      connectedFromReference: true,
    });

    const disconnected = lattice.queryNearestCorridor({
      dim: DIM,
      target: { x: 39, y: 64, z: 0 },
      reference: { x: 0, y: 64, z: 0 },
    });
    expect(disconnected?.nearestPoint).toEqual({ x: 40, y: 64, z: 0 });
    expect(disconnected?.distance).toBe(1);
    expect(disconnected?.connectedFromReference).toBe(false);

    const unknown = lattice.queryNearestCorridor({ dim: DIM, target: { x: 2, y: 64, z: 0 } });
    expect(unknown?.connectedFromReference).toBe('unknown');

    expect(lattice.queryNearestCorridor({ dim: DIM, target: { x: 100, y: 64, z: 0 }, maxRadius: 10 })).toBeNull();
  });
});

describe('corridor lattice SQLite persistence', () => {
  it('round-trips buckets as prior-session state and clears only the lattice', async () => {
    const dbPath = makeDbPath();
    const first = await openSpatialSession({ databasePath: dbPath, worldId: WORLD, gameVersion: '1.20.1' });
    first.voxel.beginSession('s1');
    observe(first.voxel, STONE, { x: 10, y: 64, z: 10 }, 1_000);
    const a = { x: 0, y: 64, z: 0 };
    const b = { x: 2, y: 64, z: 0 };
    first.corridor.recordMeasuredTransition({ dim: DIM, position: a, observedAt: 1_000, operationId: 's1' });
    first.corridor.recordMeasuredTransition({ dim: DIM, position: b, observedAt: 1_100, operationId: 's1' });
    await first.checkpoint();
    await first.close();

    const inspect = new Database(dbPath, { readonly: true });
    expect((inspect.prepare('SELECT COUNT(*) AS n FROM corridor_lattice_cells').get() as { n: number }).n).toBe(2);
    expect((inspect.prepare('SELECT COUNT(*) AS n FROM spatial_sections').get() as { n: number }).n).toBe(1);
    inspect.close();

    const reopened = await openSpatialSession({ databasePath: dbPath, worldId: WORLD });
    try {
      const restored = reopened.corridor.cell(DIM, 0, 32, 0);
      expect(restored).not.toBeNull();
      expect(restored?.anchor).toEqual(a);
      expect(restored?.fromPriorSession).toBe(true);
      expect(restored !== null && (restored.outMask & (1 << directionTo(a, b))) !== 0).toBe(true);
      expect(reopened.voxel.cellAt(DIM, 10, 64, 10)).toMatchObject({ observed: true });

      await reopened.clearCorridorLattice();
      expect(reopened.corridor.cell(DIM, 0, 32, 0)).toBeNull();
      expect(reopened.voxel.cellAt(DIM, 10, 64, 10)).toMatchObject({ observed: true });
    } finally {
      await reopened.close();
    }

    const afterClear = new Database(dbPath, { readonly: true });
    expect((afterClear.prepare('SELECT COUNT(*) AS n FROM corridor_lattice_cells').get() as { n: number }).n).toBe(0);
    expect((afterClear.prepare('SELECT COUNT(*) AS n FROM spatial_sections').get() as { n: number }).n).toBe(1);
    afterClear.close();

    const reopenedAgain = await openSpatialSession({ databasePath: dbPath, worldId: WORLD });
    try {
      expect(reopenedAgain.corridor.cell(DIM, 0, 32, 0)).toBeNull();
      expect(reopenedAgain.voxel.cellAt(DIM, 10, 64, 10)).toMatchObject({ observed: true });
    } finally {
      await reopenedAgain.close();
    }
  });
});

describe('corridor relay standable recovery, retries and reachable prefixes', () => {
  it('recovers a staircase waypoint one block below the measured anchor from observed floor support', () => {
    const map = new VoxelMap(WORLD);
    const lattice = new CorridorLattice();
    lattice.attachVoxelMap(map);

    const a = { x: 0, y: 64, z: 0 };
    const stair = { x: 2, y: 64, z: 0 };
    const c = { x: 2, y: 64, z: 2 };

    // The staircase bucket stored its anchor one block above the real tread:
    // body cells y-1 and y are air, the solid support sits at y-2.
    observe(map, AIR, { x: 2, y: 63, z: 0 }, 100);
    observe(map, AIR, { x: 2, y: 64, z: 0 }, 110);
    observe(map, STONE, { x: 2, y: 62, z: 0 }, 120);

    lattice.recordMeasuredTransition({ dim: DIM, position: a, observedAt: 1_000, operationId: 'stairs' });
    lattice.recordMeasuredTransition({ dim: DIM, position: stair, observedAt: 1_100, operationId: 'stairs' });
    lattice.recordMeasuredTransition({ dim: DIM, position: c, observedAt: 1_200, operationId: 'stairs' });

    const plan = lattice.resolveCorridorRelays({ dim: DIM, from: a, to: c });
    expect(plan).not.toBeNull();
    expect(plan?.waypoints).toEqual([
      { x: 0, y: 64, z: 0 },
      { x: 2, y: 63, z: 0 },
      { x: 2, y: 64, z: 2 },
    ]);
    // Recovery never rewrites the measured anchor.
    expect(lattice.cell(DIM, 1, 32, 0)?.anchor).toEqual({ x: 2, y: 64, z: 0 });
  });

  it('does not recover a staircase waypoint when the tread support was never observed', () => {
    const map = new VoxelMap(WORLD);
    const lattice = new CorridorLattice();
    lattice.attachVoxelMap(map);

    const a = { x: 0, y: 64, z: 0 };
    const stair = { x: 2, y: 64, z: 0 };
    const c = { x: 2, y: 64, z: 2 };

    observe(map, AIR, { x: 2, y: 63, z: 0 }, 100);
    observe(map, AIR, { x: 2, y: 64, z: 0 }, 110);
    // y-2 is deliberately left unobserved: it may not be assumed solid.

    lattice.recordMeasuredTransition({ dim: DIM, position: a, observedAt: 1_000, operationId: 'stairs' });
    lattice.recordMeasuredTransition({ dim: DIM, position: stair, observedAt: 1_100, operationId: 'stairs' });
    lattice.recordMeasuredTransition({ dim: DIM, position: c, observedAt: 1_200, operationId: 'stairs' });

    expect(lattice.resolveCorridorRelays({ dim: DIM, from: a, to: c })).toBeNull();
  });

  it('recovers an adjacent standable cell inside the blocked waypoint bucket', () => {
    const map = new VoxelMap(WORLD);
    const lattice = new CorridorLattice();
    lattice.attachVoxelMap(map);

    const a = { x: -2, y: 64, z: 0 };
    const blocked = { x: 0, y: 64, z: 0 };
    const c = { x: 0, y: 64, z: 2 };

    // The measured anchor is buried in stone; the neighbouring cell of the same
    // 2x2x2 bucket has an observed solid floor and a clear body.
    observe(map, STONE, { x: 0, y: 64, z: 0 }, 100);
    observe(map, AIR, { x: 1, y: 64, z: 0 }, 110);
    observe(map, AIR, { x: 1, y: 65, z: 0 }, 120);
    observe(map, STONE, { x: 1, y: 63, z: 0 }, 130);

    lattice.recordMeasuredTransition({ dim: DIM, position: a, observedAt: 1_000, operationId: 'bucket' });
    lattice.recordMeasuredTransition({ dim: DIM, position: blocked, observedAt: 1_100, operationId: 'bucket' });
    lattice.recordMeasuredTransition({ dim: DIM, position: c, observedAt: 1_200, operationId: 'bucket' });

    const plan = lattice.resolveCorridorRelays({ dim: DIM, from: a, to: c });
    expect(plan).not.toBeNull();
    expect(plan?.waypoints).toEqual([
      { x: -2, y: 64, z: 0 },
      { x: 1, y: 64, z: 0 },
      { x: 0, y: 64, z: 2 },
    ]);
    expect(lattice.cell(DIM, 0, 32, 0)?.anchor).toEqual({ x: 0, y: 64, z: 0 });
  });

  it('cools multiple blocked layers before resolving a clear bypass', () => {
    const map = new VoxelMap(WORLD);
    const lattice = new CorridorLattice();
    lattice.attachVoxelMap(map);

    const a = { x: 0, y: 64, z: 0 };
    const b1 = { x: 2, y: 64, z: 0 };
    const c1 = { x: 2, y: 64, z: 2 };
    const g = { x: 4, y: 64, z: 2 };
    const b2 = { x: 0, y: 64, z: 2 };
    // Third route detours north of the two blocked corner buckets.
    const s1 = { x: 0, y: 64, z: -2 };
    const s2 = { x: 2, y: 64, z: -2 };
    const s3 = { x: 4, y: 64, z: -2 };
    const s4 = { x: 4, y: 64, z: 0 };

    observe(map, STONE, b1, 100);
    observe(map, STONE, b2, 110);

    let at = 1_000;
    const walk = (positions: { x: number; y: number; z: number }[]): void => {
      for (const position of positions) {
        at += 100;
        lattice.recordMeasuredTransition({
          dim: DIM,
          position,
          observedAt: at,
          operationId: `route-${at}`,
        });
      }
      at += 10_000;
    };
    walk([a, b1, c1, g]);
    walk([a, b2, c1, g]);
    walk([a, s1, s2, s3, s4, g]);

    const plan = lattice.resolveCorridorRelays({ dim: DIM, from: a, to: g });
    expect(plan).not.toBeNull();
    const points = plan?.waypoints.map((point) => `${point.x},${point.y},${point.z}`) ?? [];
    expect(points).not.toContain('2,64,0');
    expect(points).not.toContain('0,64,2');
    expect(points).toContain('0,64,-2');
    expect(MAX_CORRIDOR_RELAY_RETRIES).toBe(4);
  });

  it('returns the reachable prefix of a single shaft with a mid-shaft obstruction', () => {
    const cases: {
      name: string;
      blockedY: number;
      expectedWaypoints: string[] | null;
      expectedHops?: number;
      expectedLastBucket?: string;
    }[] = [
      {
        name: 'mid-shaft block stops right before the obstructed bucket',
        blockedY: 68,
        expectedWaypoints: ['0,80,0', '0,74,0', '0,70,0'],
        expectedHops: 5,
        expectedLastBucket: `${DIM}|0,35,0`,
      },
      {
        name: 'block at an unthinned intermediate bucket still stops before it',
        blockedY: 74,
        expectedWaypoints: ['0,80,0', '0,76,0'],
        expectedHops: 2,
        expectedLastBucket: `${DIM}|0,38,0`,
      },
      { name: 'block at the first waypoint returns null', blockedY: 80, expectedWaypoints: null },
      { name: 'block at the immediate next hop returns null', blockedY: 78, expectedWaypoints: null },
    ];
    for (const testCase of cases) {
      const map = new VoxelMap(WORLD);
      const lattice = new CorridorLattice();
      lattice.attachVoxelMap(map);
      observe(map, STONE, { x: 0, y: testCase.blockedY, z: 0 }, 100);

      let at = 1_000;
      for (let y = 80; y >= 60; y -= 2) {
        lattice.recordMeasuredTransition({
          dim: DIM,
          position: { x: 0, y, z: 0 },
          observedAt: at,
          operationId: 'shaft',
          bidirectional: true,
        });
        at += 100;
      }

      const plan = lattice.resolveCorridorRelays({
        dim: DIM,
        from: { x: 0, y: 80, z: 0 },
        to: { x: 0, y: 60, z: 0 },
      });
      if (testCase.expectedWaypoints === null) {
        expect(plan, testCase.name).toBeNull();
        continue;
      }
      expect(plan, testCase.name).not.toBeNull();
      expect(plan?.waypoints.map((point) => `${point.x},${point.y},${point.z}`), testCase.name)
        .toEqual(testCase.expectedWaypoints);
      expect(plan?.totalHops, testCase.name).toBe(testCase.expectedHops);
      expect(plan?.bucketKeys, testCase.name).toHaveLength((testCase.expectedHops ?? 0) + 1);
      expect(plan?.bucketKeys[0], testCase.name).toBe(`${DIM}|0,40,0`);
      expect(plan?.bucketKeys.at(-1), testCase.name).toBe(testCase.expectedLastBucket);
    }
  });
});

describe('corridor entries in merged components and A* node budget', () => {
  it('picks the nearest access point in a merged hill-and-shaft component', () => {
    const lattice = new CorridorLattice();
    let at = 1_000;
    let recorded = 0;
    const walk = (position: { x: number; y: number; z: number }): void => {
      at += 100;
      lattice.recordMeasuredTransition({ dim: DIM, position, observedAt: at, operationId: 'merged' });
      recorded += 1;
    };
    for (let y = -60; y <= 60; y += 2) walk({ x: 0, y, z: 0 });
    for (let x = 2; x <= 30; x += 2) walk({ x, y: 60, z: 0 });
    for (let y = 62; y <= 112; y += 2) walk({ x: 30, y, z: 0 });

    const entries = lattice.queryCorridorEntries({
      dim: DIM,
      reference: { x: 0, y: 50, z: 0 },
      minVerticalSpan: 10,
      limit: 5,
    });
    // Flat y=60 surface roads are not sloped, so they no longer fuse the deep
    // shaft and the distant hill into one component. Each vertical branch is
    // reported separately and sorted by horizontal distance.
    expect(entries).toHaveLength(2);
    expect(entries[0]?.entry).toEqual({ x: 0, y: 50, z: 0 });
    expect(entries[0]?.bottom).toEqual({ x: 0, y: -60, z: 0 });
    expect(entries[0]?.distance).toBe(0);
    expect(entries[0]?.minY).toBe(-60);
    expect(entries[0]?.maxY).toBe(60);
    expect(entries[1]?.entry).toEqual({ x: 30, y: 60, z: 0 });
    expect(entries[1]?.bottom).toEqual({ x: 30, y: 60, z: 0 });
    expect(entries[1]?.distance).toBe(30);
    expect(entries[1]?.minY).toBe(60);
    expect(entries[1]?.maxY).toBe(112);
    // 61 shaft buckets and the hill's 26 buckets plus the road-end bucket that
    // is adjacent to the first sloped hill edge.
    expect(entries[0]?.hits).toBe(61);
    expect(entries[1]?.hits).toBe(27);
    expect(recorded).toBe(102);
  });

  it('separates staircases joined by a flat surface road and keeps switchback landings intact', () => {
    const lattice = new CorridorLattice();
    let at = 1_000;
    const walk = (positions: { x: number; y: number; z: number }[]): void => {
      for (const position of positions) {
        at += 100;
        lattice.recordMeasuredTransition({ dim: DIM, position, observedAt: at, operationId: 'branches' });
      }
    };

    // Old-base staircase: measured bottom-up so its top reaches the shared
    // y=64 surface where the flat road attaches. Without a VoxelMap the lattice
    // trusts the measured steps and records the chain as observed.
    const oldBase: { x: number; y: number; z: number }[] = [];
    for (let step = 0; step <= 34; step += 1) {
      oldBase.push({ x: -15, y: 20 + step * 2, z: -30 + step });
    }
    // Descend the old-base shaft back to the y=64 surface at z=4.
    for (let y = 86; y >= 64; y -= 2) {
      oldBase.push({ x: -15, y, z: 4 });
    }
    walk(oldBase);

    // Flat y=64 surface road from the old base to the outpost entrance.
    const road: { x: number; y: number; z: number }[] = [{ x: -15, y: 64, z: 4 }];
    let roadX = -15;
    let roadZ = 4;
    while (roadX !== 28 || roadZ !== 105) {
      roadX += Math.sign(28 - roadX) * Math.min(2, Math.abs(28 - roadX));
      roadZ += Math.sign(105 - roadZ) * Math.min(2, Math.abs(105 - roadZ));
      road.push({ x: roadX, y: 64, z: roadZ });
    }
    walk(road);

    // Outpost staircase descends from the road end to (28, 13, 54).
    const outpost: { x: number; y: number; z: number }[] = [];
    for (let step = 1; step <= 51; step += 1) {
      outpost.push({ x: 28, y: 64 - step, z: 105 - step });
    }
    walk(outpost);

    const entries = lattice.queryCorridorEntries({
      dim: DIM,
      reference: { x: 28, y: 62, z: 103 },
      minVerticalSpan: 10,
      limit: 5,
    });

    // The outpost staircase is its own branch: its own entry, deep bottom and
    // vertical extent, not dragged by the flat surface road.
    expect(entries).toHaveLength(2);
    expect(entries[0]?.entry).toEqual({ x: 28, y: 62, z: 103 });
    expect(entries[0]?.bottom).toEqual({ x: 28, y: 13, z: 54 });
    expect(entries[0]?.distance).toBe(0);
    expect(entries[0]?.minY).toBe(13);
    expect(entries[0]?.maxY).toBe(64);

    // The old base stays a separate branch instead of fusing with the outpost.
    expect(entries[1]?.entry.x).toBe(-15);
    expect(entries[1]?.bottom).toEqual({ x: -15, y: 20, z: -30 });
    expect(entries[1]?.minY).toBe(20);
    expect(entries[1]?.maxY).toBe(88);
    expect(entries[1]!.distance).toBeGreaterThan(entries[0]!.distance);

    // Switchback staircase: two sloped runs joined by a one-bucket horizontal
    // landing must remain one branch instead of splitting into half-shafts.
    const switchback = new CorridorLattice();
    let switchbackAt = 1_000;
    const switchbackWalk = (position: { x: number; y: number; z: number }): void => {
      switchbackAt += 100;
      switchback.recordMeasuredTransition({
        dim: DIM,
        position,
        observedAt: switchbackAt,
        operationId: 'switchback',
      });
    };
    for (const position of [
      { x: 0, y: 76, z: 0 },
      { x: 0, y: 74, z: 0 },
      { x: 0, y: 72, z: 0 },
      { x: 0, y: 70, z: 0 },
      { x: 0, y: 68, z: 0 },
      { x: 0, y: 66, z: 0 },
      { x: 0, y: 66, z: 2 },
      { x: 0, y: 64, z: 2 },
      { x: 0, y: 62, z: 2 },
    ]) {
      switchbackWalk(position);
    }
    const switchbackEntries = switchback.queryCorridorEntries({
      dim: DIM,
      reference: { x: 0, y: 76, z: 0 },
      minVerticalSpan: 10,
      limit: 5,
    });
    expect(switchbackEntries).toHaveLength(1);
    expect(switchbackEntries[0]?.minY).toBe(62);
    expect(switchbackEntries[0]?.maxY).toBe(76);
    expect(switchbackEntries[0]?.bottom).toEqual({ x: 0, y: 62, z: 2 });
  });

  it('resolves paths that expand more than the former 4,096-node budget', () => {
    expect(DEFAULT_CORRIDOR_MAX_NODES).toBe(16_384);

    const lattice = new CorridorLattice();
    const points: { x: number; y: number; z: number }[] = [{ x: 0, y: 64, z: 0 }];
    const target = 4_200;
    const directions = [
      [1, 0],
      [0, 1],
      [-1, 0],
      [0, -1],
    ] as const;
    let x = 0;
    let z = 0;
    let direction = 0;
    let runLength = 1;
    while (points.length < target) {
      for (let repeat = 0; repeat < 2 && points.length < target; repeat += 1) {
        const [dx, dz] = directions[direction % 4]!;
        for (let step = 0; step < runLength && points.length < target; step += 1) {
          x += dx * 2;
          z += dz * 2;
          points.push({ x, y: 64, z });
        }
        direction += 1;
      }
      runLength += 1;
    }

    let at = 1_000;
    for (const point of points) {
      lattice.recordMeasuredTransition({ dim: DIM, position: point, observedAt: at, operationId: 'spiral' });
      at += 100;
    }

    const plan = lattice.resolveCorridorRelays({
      dim: DIM,
      from: points[0]!,
      to: points[points.length - 1]!,
      maxHops: points.length,
    });
    expect(plan).not.toBeNull();
    expect(plan?.totalHops).toBe(points.length - 1);
    expect(plan?.bucketKeys).toHaveLength(points.length);
  });
});

describe('corridor lattice bidirectional stairs, slow excavation maxGapMs, and shaft bottom endpoints', () => {
  it('records reverse edges for |Δy| <= 1 when bidirectional is true, but never for drops |Δy| >= 2', () => {
    const lattice = createCorridorLattice();
    const stairSteps = [
      { x: 0, y: 70, z: 0 },
      { x: 1, y: 69, z: 0 },
      { x: 2, y: 68, z: 0 },
      { x: 3, y: 67, z: 0 },
      { x: 4, y: 66, z: 0 },
    ];
    stairSteps.forEach((pos, idx) => {
      lattice.recordMeasuredTransition({
        dim: DIM,
        position: pos,
        observedAt: 1_000 + idx * 12_000, // 12s per step (slow mining)
        operationId: 'excavate-stairs-down',
        bidirectional: idx > 0,
        maxGapMs: 30_000,
      });
    });

    // Walking straight back UP the excavated stairs resolves cleanly immediately.
    const upwardPlan = lattice.resolveCorridorRelays({
      dim: DIM,
      from: { x: 4, y: 66, z: 0 },
      to: { x: 0, y: 70, z: 0 },
    });
    expect(upwardPlan).not.toBeNull();
    expect(upwardPlan?.waypoints[0]).toEqual({ x: 4, y: 66, z: 0 });
    expect(upwardPlan?.waypoints.at(-1)).toEqual({ x: 0, y: 70, z: 0 });

    // A 2-block drop STILL refuses to fabricate a reverse upward edge even with bidirectional=true.
    const dropLattice = createCorridorLattice();
    const top = { x: 0, y: 64, z: 0 };
    const low = { x: 2, y: 62, z: 0 };
    dropLattice.recordMeasuredTransition({ dim: DIM, position: top, observedAt: 1_000, operationId: 'drop' });
    dropLattice.recordMeasuredTransition({
      dim: DIM,
      position: low,
      observedAt: 1_200,
      operationId: 'drop',
      bidirectional: true,
    });
    expect(hasEdge(dropLattice, top, low)).toBe(true);
    expect(hasEdge(dropLattice, low, top)).toBe(false);
  });

  it('reports both entry (top) and bottom coordinates in queryCorridorEntries for diagonal staircases', () => {
    const lattice = createCorridorLattice();
    for (let step = 0; step <= 14; step += 1) {
      lattice.recordMeasuredTransition({
        dim: DIM,
        position: { x: 10, y: 80 - step, z: -step },
        observedAt: 1_000 + step * 500,
        operationId: 'diag-stair',
        bidirectional: true,
      });
    }
    const entries = lattice.queryCorridorEntries({
      dim: DIM,
      reference: { x: 10, y: 80, z: 0 },
      minVerticalSpan: 10,
      limit: 5,
    });
    expect(entries).toHaveLength(1);
    expect(entries[0]?.entry.y).toBe(80);
    expect(entries[0]?.bottom.y).toBe(66);
    expect(entries[0]?.bottom.z).toBe(-14);
  });
});

describe('corridor lattice impossible upward steps', () => {
  it('refuses pillar-up and steeper-than-1:1 edges but keeps walkable rises and drops', () => {
    const cases: {
      name: string;
      from: { x: number; y: number; z: number };
      to: { x: number; y: number; z: number };
      expectEdge: boolean;
    }[] = [
      { name: 'pillar up one block', from: { x: 0, y: 65, z: 0 }, to: { x: 0, y: 66, z: 0 }, expectEdge: false },
      { name: 'pillar up two blocks', from: { x: 2, y: 64, z: 0 }, to: { x: 2, y: 66, z: 0 }, expectEdge: false },
      { name: 'two-to-one cliff', from: { x: 5, y: 64, z: 0 }, to: { x: 6, y: 66, z: 0 }, expectEdge: false },
      { name: 'L-corner one-to-one staircase', from: { x: 7, y: 64, z: 2 }, to: { x: 6, y: 66, z: 1 }, expectEdge: true },
      { name: 'one-to-one stair step', from: { x: 9, y: 65, z: 0 }, to: { x: 10, y: 66, z: 0 }, expectEdge: true },
      { name: 'two-to-two stair run', from: { x: 12, y: 64, z: 0 }, to: { x: 14, y: 66, z: 0 }, expectEdge: true },
      { name: 'three-block drop', from: { x: 16, y: 67, z: 0 }, to: { x: 16, y: 64, z: 0 }, expectEdge: true },
    ];

    for (const testCase of cases) {
      const map = new VoxelMap(WORLD);
      for (const pos of [testCase.from, testCase.to]) {
        observe(map, AIR, pos, 100);
        observe(map, AIR, { x: pos.x, y: pos.y + 1, z: pos.z }, 110);
        observe(map, STONE, { x: pos.x, y: pos.y - 1, z: pos.z }, 120);
      }
      const lattice = new CorridorLattice();
      lattice.attachVoxelMap(map);

      lattice.recordMeasuredTransition({
        dim: DIM,
        position: testCase.from,
        observedAt: 1_000,
        operationId: testCase.name,
      });
      const result = lattice.recordMeasuredTransition({
        dim: DIM,
        position: testCase.to,
        observedAt: 1_100,
        operationId: testCase.name,
      });

      expect(result.edgeAdded, testCase.name).toBe(testCase.expectEdge);
      expect(hasEdge(lattice, testCase.from, testCase.to), testCase.name).toBe(testCase.expectEdge);

      if (!testCase.expectEdge) {
        // Only the directed edge is suppressed; the stance is still recorded.
        const { bx, by, bz } = corridorBucketCoords(testCase.to);
        const cell = lattice.cell(DIM, bx, by, bz);
        expect(cell?.anchor, testCase.name).toEqual(testCase.to);
        expect(cell?.hits, testCase.name).toBe(1);
        expect(cell?.lastVisitedAt, testCase.name).toBe(1_100);
      }
    }
  });

  it('keeps vertical climbs supported by an observed ladder or water column', () => {
    // Ladder column: dy = +2 with no horizontal progress. The ladder occupies
    // the head cell of the lower stance, so the relay recovers its stair tread.
    const ladderMap = new VoxelMap(WORLD);
    observe(ladderMap, LADDER, { x: 8, y: 65, z: 0 }, 100);
    observe(ladderMap, AIR, { x: 8, y: 63, z: 0 }, 110);
    observe(ladderMap, AIR, { x: 8, y: 64, z: 0 }, 120);
    observe(ladderMap, STONE, { x: 8, y: 62, z: 0 }, 130);
    const ladderLattice = new CorridorLattice();
    ladderLattice.attachVoxelMap(ladderMap);

    const ladderFrom = { x: 8, y: 64, z: 0 };
    const ladderTo = { x: 8, y: 66, z: 0 };
    ladderLattice.recordMeasuredTransition({ dim: DIM, position: ladderFrom, observedAt: 1_000 });
    const ladderResult = ladderLattice.recordMeasuredTransition({ dim: DIM, position: ladderTo, observedAt: 1_100 });
    expect(ladderResult.edgeAdded).toBe(true);
    expect(hasEdge(ladderLattice, ladderFrom, ladderTo)).toBe(true);

    const ladderPlan = ladderLattice.resolveCorridorRelays({ dim: DIM, from: ladderFrom, to: ladderTo });
    expect(ladderPlan).not.toBeNull();
    expect(ladderPlan?.waypoints[0]).toEqual({ x: 8, y: 63, z: 0 });
    expect(ladderPlan?.waypoints.at(-1)).toEqual(ladderTo);

    // Water column: recorded when observed, rejected by default dry routes,
    // and resolved when the caller explicitly allows fluid traversal.
    const waterMap = new VoxelMap(WORLD);
    observe(waterMap, WATER, { x: 20, y: 66, z: 0 }, 100);
    observe(waterMap, STONE, { x: 20, y: 64, z: 0 }, 110);
    const waterLattice = new CorridorLattice();
    waterLattice.attachVoxelMap(waterMap);

    const waterFrom = { x: 20, y: 65, z: 0 };
    const waterTo = { x: 20, y: 66, z: 0 };
    waterLattice.recordMeasuredTransition({ dim: DIM, position: waterFrom, observedAt: 1_000 });
    const waterResult = waterLattice.recordMeasuredTransition({ dim: DIM, position: waterTo, observedAt: 1_100 });
    expect(waterResult.edgeAdded).toBe(true);
    expect(hasEdge(waterLattice, waterFrom, waterTo)).toBe(true);

    expect(waterLattice.resolveCorridorRelays({ dim: DIM, from: waterFrom, to: waterTo })).toBeNull();
    const waterPlan = waterLattice.resolveCorridorRelays({
      dim: DIM,
      from: waterFrom,
      to: waterTo,
      allowFluid: true,
    });
    expect(waterPlan).not.toBeNull();
    expect(waterPlan?.waypoints).toEqual([waterFrom, waterTo]);
  });

  it('rejects flooded intermediate hops on dry routes, allows swim bypasses, and always rejects lava', () => {
    const map = new VoxelMap(WORLD);
    const lattice = new CorridorLattice();
    lattice.attachVoxelMap(map);

    // Direct 12m flat tunnel with water at an unthinned interior bucket (x=4).
    const direct = [0, 2, 4, 6, 8, 10, 12].map((x) => ({ x, y: 64, z: 0 }));
    // Dry northern bypass around the flooded cell.
    const bypass = [
      { x: 0, y: 64, z: 0 },
      { x: 0, y: 64, z: -2 },
      { x: 2, y: 64, z: -2 },
      { x: 4, y: 64, z: -2 },
      { x: 6, y: 64, z: -2 },
      { x: 8, y: 64, z: -2 },
      { x: 10, y: 64, z: -2 },
      { x: 12, y: 64, z: -2 },
      { x: 12, y: 64, z: 0 },
    ];
    for (const pos of [...direct, ...bypass]) {
      seedAir(map, pos, 100);
      observe(map, STONE, { x: pos.x, y: pos.y - 1, z: pos.z }, 105);
    }
    // Flood the entire 2x2x2 bucket at (4, 64, 0) so no dry cell exists inside it.
    for (let dx = 0; dx <= 1; dx += 1) {
      for (let dz = 0; dz <= 1; dz += 1) {
        observe(map, WATER, { x: 4 + dx, y: 64, z: dz }, 120);
        observe(map, WATER, { x: 4 + dx, y: 65, z: dz }, 125);
      }
    }

    let at = 1_000;
    const walk = (positions: { x: number; y: number; z: number }[]): void => {
      for (const position of positions) {
        at += 100;
        lattice.recordMeasuredTransition({ dim: DIM, position, observedAt: at, operationId: `op-${at}` });
      }
      at += 10_000;
    };
    walk(direct);
    walk(bypass);

    // Dry route detects the unthinned flooded hop at (4,64,0) and takes the dry bypass.
    const dryPlan = lattice.resolveCorridorRelays({
      dim: DIM,
      from: { x: 0, y: 64, z: 0 },
      to: { x: 12, y: 64, z: 0 },
      maxSpacingMeters: 14,
    });
    expect(dryPlan).not.toBeNull();
    expect(dryPlan?.bucketKeys).not.toContain(bucketKey(4, 64, 0));
    expect(dryPlan?.waypoints.some((w) => w.z === -2)).toBe(true);

    // With allowFluid=true on a fresh lattice, the shorter water tunnel is accepted.
    const swimLattice = new CorridorLattice();
    swimLattice.attachVoxelMap(map);
    at = 1_000;
    for (const position of direct) {
      at += 100;
      swimLattice.recordMeasuredTransition({ dim: DIM, position, observedAt: at, operationId: 'swim' });
    }
    const swimPlan = swimLattice.resolveCorridorRelays({
      dim: DIM,
      from: { x: 0, y: 64, z: 0 },
      to: { x: 12, y: 64, z: 0 },
      allowFluid: true,
    });
    expect(swimPlan).not.toBeNull();
    expect(swimPlan?.bucketKeys).toContain(bucketKey(4, 64, 0));

    // Lava is rejected even when allowFluid=true (both via change-report cooling
    // and via direct voxel validation on a freshly attached lattice).
    for (let dx = 0; dx <= 1; dx += 1) {
      for (let dz = 0; dz <= 1; dz += 1) {
        observe(map, LAVA, { x: 4 + dx, y: 64, z: dz }, 200);
      }
    }
    expect(swimLattice.resolveCorridorRelays({
      dim: DIM,
      from: { x: 0, y: 64, z: 0 },
      to: { x: 12, y: 64, z: 0 },
      allowFluid: true,
    })).toBeNull();

    const lavaCheckLattice = new CorridorLattice();
    lavaCheckLattice.attachVoxelMap(map);
    at = 1_000;
    for (const position of direct) {
      at += 100;
      lavaCheckLattice.recordMeasuredTransition({ dim: DIM, position, observedAt: at, operationId: 'lava-check' });
    }
    const lavaPlan = lavaCheckLattice.resolveCorridorRelays({
      dim: DIM,
      from: { x: 0, y: 64, z: 0 },
      to: { x: 12, y: 64, z: 0 },
      allowFluid: true,
    });
    // Prefix stops right before the lava bucket at (2,64,0) and never enters (4,64,0).
    expect(lavaPlan).not.toBeNull();
    expect(lavaPlan?.waypoints).toEqual([{ x: 0, y: 64, z: 0 }, { x: 2, y: 64, z: 0 }]);
    expect(lavaPlan?.bucketKeys).not.toContain(bucketKey(4, 64, 0));
  });

  it('does not cool corridors when clearing side obstacles or placing torches, but cools on floor loss or water inflow', () => {
    const map = new VoxelMap(WORLD);
    const lattice = new CorridorLattice();
    lattice.attachVoxelMap(map);

    const a = { x: 0, y: 64, z: 0 };
    const b = { x: 2, y: 64, z: 0 };
    const c = { x: 4, y: 64, z: 0 };
    for (const pos of [a, b, c]) {
      seedAir(map, pos, 100);
      observe(map, STONE, { x: pos.x, y: pos.y - 1, z: pos.z }, 105);
    }
    // Side wall inside b's 2x2x2 bucket at (3, 64, 1) — not supporting b's anchor.
    observe(map, STONE, { x: 3, y: 64, z: 1 }, 110);

    lattice.recordMeasuredTransition({ dim: DIM, position: a, observedAt: 1_000, operationId: 'clear' });
    lattice.recordMeasuredTransition({ dim: DIM, position: b, observedAt: 1_100, operationId: 'clear' });
    lattice.recordMeasuredTransition({ dim: DIM, position: c, observedAt: 1_200, operationId: 'clear' });

    // Mining the side wall to air must not cool b's incident edges.
    observe(map, AIR, { x: 3, y: 64, z: 1 }, 2_000);
    expect(lattice.resolveCorridorRelays({ dim: DIM, from: a, to: c })).not.toBeNull();

    // Placing a wall torch at b's head height neither cools nor blocks the corridor.
    observe(map, TORCH, { x: 2, y: 65, z: 0 }, 2_500);
    expect(lattice.resolveCorridorRelays({ dim: DIM, from: a, to: c })).not.toBeNull();

    // Water flowing into b cools its incident edges and blocks dry relays.
    observe(map, WATER, b, 3_000);
    expect(lattice.resolveCorridorRelays({ dim: DIM, from: a, to: c })).toBeNull();
  });

  it('skips poisoned vertical shortcuts restored from a historical snapshot', () => {
    const start = { x: -16, y: 88, z: 7 };
    const poisoned = { x: -16, y: 91, z: 7 };
    const ramp = [
      { x: -18, y: 89, z: 7 },
      { x: -20, y: 91, z: 7 },
      { x: -18, y: 92, z: 7 },
      { x: -16, y: 92, z: 7 },
    ];
    const middle = ramp[1]!;
    const goal = ramp[3]!;

    const map = new VoxelMap(WORLD);
    for (const pos of [start, middle, goal]) {
      observe(map, AIR, pos, 100);
      observe(map, AIR, { x: pos.x, y: pos.y + 1, z: pos.z }, 110);
      observe(map, STONE, { x: pos.x, y: pos.y - 1, z: pos.z }, 120);
    }

    const lattice = new CorridorLattice();
    lattice.attachVoxelMap(map);
    lattice.restoreSnapshot({
      cells: [
        snapshotCell(start, [poisoned, ramp[0]!]),
        snapshotCell(poisoned, []),
        snapshotCell(ramp[0]!, [ramp[1]!]),
        snapshotCell(ramp[1]!, [ramp[2]!]),
        snapshotCell(ramp[2]!, [ramp[3]!]),
        snapshotCell(ramp[3]!, []),
      ],
    });

    const plan = lattice.resolveCorridorRelays({ dim: DIM, from: start, to: goal });
    expect(plan).not.toBeNull();
    expect(plan?.waypoints).toEqual([start, middle, goal]);
    expect(plan?.bucketKeys).not.toContain(corridorBucketKey(DIM, -8, 45, 3));

    // The only edge into the poisoned bucket is the fake vertical climb.
    const proximity = lattice.queryNearestCorridor({ dim: DIM, target: poisoned, reference: start });
    expect(proximity?.nearestPoint).toEqual(poisoned);
    expect(proximity?.connectedFromReference).toBe(false);
  });
});

describe('corridor lattice topology-safe expiration pruning', () => {
  const HOUR_MS = 60 * 60 * 1_000;

  it('prunes expired spurs and redundant parallel tracks while preserving directed one-way loops, bridges, and doorways', () => {
    let clock = 1_000;
    const lattice = new CorridorLattice({ now: () => clock });
    const walk = (positions: readonly { x: number; y: number; z: number }[], opId: string, startAt: number): void => {
      let at = startAt;
      for (const position of positions) {
        lattice.recordMeasuredTransition({ dim: DIM, position, observedAt: at, operationId: opId });
        at += 100;
      }
    };

    // Hot trunk A -> B -> C -> D (hits = 2).
    const trunk = [
      { x: 0, y: 64, z: 0 },
      { x: 2, y: 64, z: 0 },
      { x: 4, y: 64, z: 0 },
      { x: 6, y: 64, z: 0 },
    ];
    walk(trunk, 'trunk-1', 1_000);
    walk(trunk, 'trunk-2', 20_000);

    // 1. Dead-end single-visit spur off trunk[0]: (0,64,0) -> (0,64,2) -> (0,64,4).
    walk([trunk[0]!, { x: 0, y: 64, z: 2 }, { x: 0, y: 64, z: 4 }], 'spur', 40_000);

    // 2. Redundant single-visit parallel track beside the hot trunk:
    //    (0,64,0) -> (2,64,-2) -> (4,64,-2) -> (6,64,0).
    //    Covered by the kept trunk in 3 directed hops (<= 24).
    walk([trunk[0]!, { x: 2, y: 64, z: -2 }, { x: 4, y: 64, z: -2 }, trunk[3]!], 'parallel', 60_000);

    // 3. Doorway spur (must never be pruned even when hits === 1 and expired).
    lattice.recordMeasuredTransition({
      dim: DIM,
      position: { x: 6, y: 64, z: 2 },
      observedAt: 80_000,
      operationId: 'door-spur',
      isDoorway: true,
    });

    // 4. Directed one-way drop loop: hot drop high(20,66,0) -> low(20,63,0),
    //    plus expired single-visit upward stair return low -> (22,64,0) -> (22,65,2) -> high.
    //    Deleting the single-visit stair would break directed reachability low -> high!
    const high = { x: 20, y: 66, z: 0 };
    const low = { x: 20, y: 63, z: 0 };
    walk([high, low], 'drop-1', 100_000);
    walk([high, low], 'drop-2', 120_000);
    walk([low, { x: 22, y: 64, z: 0 }, { x: 22, y: 65, z: 2 }, high], 'climb-once', 140_000);

    // 5. Unique single-visit bridge connecting trunk[3] (6,64,0) to remote hot hub (10,64,0) -> (12,64,0).
    const hub = [{ x: 10, y: 64, z: 0 }, { x: 12, y: 64, z: 0 }];
    walk(hub, 'hub-1', 160_000);
    walk(hub, 'hub-2', 180_000);
    walk([trunk[3]!, { x: 8, y: 64, z: 0 }, hub[0]!], 'bridge-once', 200_000);

    clock = 5 * HOUR_MS;
    // Default minCellsPerDim=2000 skips small dimensions cleanly.
    const skipped = lattice.pruneExpiredSingleVisitCells({ now: clock });
    expect(skipped.prunedCells).toBe(0);

    const res = lattice.pruneExpiredSingleVisitCells({ now: clock, minCellsPerDim: 0 });
    // Pruned: 2 spur cells + 2 parallel track cells = 4 cells.
    expect(res.prunedCells).toBe(4);
    expect(res.byDim[DIM]).toBe(4);
    // Protected bridges: 2 climb-loop cells + 1 unique bridge cell = 3 cells.
    expect(res.protectedBridgeCells).toBe(3);

    // Spur and parallel bypass are gone.
    expect(lattice.cell(DIM, 0, 32, 1)).toBeNull();
    expect(lattice.cell(DIM, 0, 32, 2)).toBeNull();
    expect(lattice.cell(DIM, 1, 32, -1)).toBeNull();
    expect(lattice.cell(DIM, 2, 32, -1)).toBeNull();

    // Doorway, directed climb loop, and unique bridge survive with full directed reachability.
    expect(lattice.cell(DIM, 3, 32, 1)).not.toBeNull();
    expect(lattice.resolveCorridorRelays({ dim: DIM, from: low, to: high })).not.toBeNull();
    expect(lattice.resolveCorridorRelays({ dim: DIM, from: trunk[0]!, to: hub[1]! })).not.toBeNull();
  });

  it('excludes offline restarts and mid-session offline duration without rewriting timestamps', () => {
    const tShutdown = 10 * HOUR_MS;
    const recentBeforeShutdown = tShutdown - 30 * 60 * 1_000; // 30m before shutdown
    const oldBeforeShutdown = tShutdown - 5 * HOUR_MS; // 5h before shutdown

    // Session 2 starts 24 hours later (offline overnight).
    let clock = tShutdown + 24 * HOUR_MS;
    const lattice = new CorridorLattice({ now: () => clock });
    lattice.restoreSnapshot({
      cells: [
        { ...snapshotCell({ x: 0, y: 64, z: 0 }, []), lastVisitedAt: tShutdown, hits: 2 },
        { ...snapshotCell({ x: 4, y: 64, z: 0 }, []), lastVisitedAt: recentBeforeShutdown, hits: 1 },
        { ...snapshotCell({ x: 8, y: 64, z: 0 }, []), lastVisitedAt: oldBeforeShutdown, hits: 1 },
      ],
    });

    // Immediately after 24h offline restart: only the cell already 5h old at shutdown expires.
    const atRestart = lattice.pruneExpiredSingleVisitCells({ now: clock, minCellsPerDim: 0 });
    expect(atRestart.prunedCells).toBe(1);
    expect(lattice.cell(DIM, 4, 32, 0)).toBeNull();
    const surviving = lattice.cell(DIM, 2, 32, 0);
    expect(surviving).not.toBeNull();
    // Real timestamp is preserved verbatim.
    expect(surviving?.lastVisitedAt).toBe(recentBeforeShutdown);

    // Advance wall clock by 5 hours, but 2 hours were spent offline/paused => only 3h online elapsed.
    // Total online age of surviving cell = 0.5h + 3h = 3.5h (< 4h) => still kept!
    clock += 5 * HOUR_MS;
    const withOfflinePause = lattice.pruneExpiredSingleVisitCells({
      now: clock,
      currentSessionOfflineMs: 2 * HOUR_MS,
      minCellsPerDim: 0,
    });
    expect(withOfflinePause.prunedCells).toBe(0);
    expect(lattice.cell(DIM, 2, 32, 0)).not.toBeNull();

    // Advance 1 more hour online (total online age = 4.5h >= 4h) => now pruned.
    clock += 1 * HOUR_MS;
    const afterOnlineTtl = lattice.pruneExpiredSingleVisitCells({
      now: clock,
      currentSessionOfflineMs: 2 * HOUR_MS,
      minCellsPerDim: 0,
    });
    expect(afterOnlineTtl.prunedCells).toBe(1);
    expect(lattice.cell(DIM, 2, 32, 0)).toBeNull();
  });

  it('protects deep single-visit shafts until 12h online age and persists pruned deletes through SQLite checkpoint', async () => {
    const dbPath = makeDbPath();
    const session = await openSpatialSession({ databasePath: dbPath, worldId: WORLD, gameVersion: '1.20.1' });
    try {
      let at = 1_000;
      // Dead-end deep shaft (spanY = 12, hits = 1) descending from y=64 to y=52.
      for (let step = 0; step <= 12; step += 1) {
        session.corridor.recordMeasuredTransition({
          dim: DIM,
          position: { x: step, y: 64 - step, z: 0 },
          observedAt: at,
          operationId: 'new-mine-shaft',
          bidirectional: true,
        });
        at += 200;
      }
      // Hot anchor outside the shaft so the dimension stays non-empty.
      session.corridor.recordMeasuredTransition({ dim: DIM, position: { x: 40, y: 64, z: 0 }, observedAt: 50_000, operationId: 'base-1' });
      session.corridor.recordMeasuredTransition({ dim: DIM, position: { x: 40, y: 64, z: 0 }, observedAt: 60_000, operationId: 'base-2' });
      await session.checkpoint();

      const beforeCount = session.corridor.cellCount(DIM);
      // At 5h online age: deep shaft (spanY >= 10) is protected.
      const at5h = session.corridor.pruneExpiredSingleVisitCells({
        now: 5 * HOUR_MS,
        minCellsPerDim: 0,
      });
      expect(at5h.prunedCells).toBe(0);
      expect(at5h.protectedDeepShaftCells).toBe(beforeCount - 1);

      // At 13h online age: dead-end deep shaft satisfies Rule B and is pruned.
      const at13h = session.corridor.pruneExpiredSingleVisitCells({
        now: 13 * HOUR_MS,
        minCellsPerDim: 0,
      });
      expect(at13h.prunedCells).toBe(beforeCount - 1);
      expect(session.corridor.cellCount(DIM)).toBe(1);

      await session.checkpoint();
    } finally {
      await session.close();
    }

    // Reopen SQLite and confirm pruned rows were actually removed from disk.
    const reopened = await openSpatialSession({ databasePath: dbPath, worldId: WORLD });
    try {
      expect(reopened.corridor.cellCount(DIM)).toBe(1);
      expect(reopened.corridor.cell(DIM, 20, 32, 0)).not.toBeNull();
    } finally {
      await reopened.close();
    }
  });
});
