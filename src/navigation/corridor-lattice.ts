/**
 * Fixed-grid measured corridor lattice (design: hotspot corridor lattice §4).
 *
 * The lattice is a *derived* index over actually measured grounded stances. It
 * never stores a planned path, a free polyline or a candidate route: a bucket
 * edge exists only after the agent was observed walking from one 2×2×2 bucket
 * into an adjacent one. It is deliberately disposable — clearing it never
 * changes voxel truth, and every read is an optimisation hint rather than a
 * traversability conclusion.
 *
 * Coordinates are integer block coordinates. Bucket coordinates are
 * `Math.floor(block / 2)`. Directed adjacency is a 26-bit mask whose bit index
 * is the compact index of a `(dx, dy, dz)` offset in `{-1,0,1}³ \ {(0,0,0)}`.
 */

import type { Vec3Like } from '../types.js';
import type { ChangeReport, VoxelMap } from '../voxel/voxel-map.js';

/** Edge length of one lattice bucket in blocks. */
export const CORRIDOR_BUCKET_SIZE = 2;

/** Hard per-dimension bucket cap before Hot-Protected LRU eviction runs. */
export const MAX_CORRIDOR_CELLS_PER_DIM = 16_384;

/** Saturated traversal counter ceiling. */
export const CORRIDOR_HITS_SATURATION = 65_535;

/** Bit 0 of `CorridorCellRecord.flags`: a doorway/gate/trapdoor was observed. */
export const CORRIDOR_FLAG_DOORWAY = 1;

/** Default maximum spacing between emitted relay waypoints, in metres. */
export const DEFAULT_CORRIDOR_MAX_SPACING_METERS = 14;

/** Default directed A* hop bound. */
export const DEFAULT_CORRIDOR_MAX_HOPS = 256;

/** Default directed A* node-expansion bound. */
export const DEFAULT_CORRIDOR_MAX_NODES = 16_384;

/** Maximum number of edge-cooling retries after a blocked relay waypoint. */
export const MAX_CORRIDOR_RELAY_RETRIES = 4;

/** Maximum elapsed time between two grounded stances for continuity. */
export const CORRIDOR_CONTINUITY_MAX_GAP_MS = 4_000;

/** Minimum interval for counting a bucket hit when no `operationId` is given. */
export const CORRIDOR_HIT_THROTTLE_MS = 10_000;

/** Directed-edge cooldown after a reported obstruction or a voxel change. */
export const CORRIDOR_EDGE_COOLDOWN_MS = 60_000;

/** Default online-active age (4h) before single-visit spurs/redundant tracks expire. */
export const DEFAULT_CORRIDOR_PRUNE_TTL_MS = 4 * 60 * 60 * 1_000;

/** Default online-active age (12h) before deep single-visit dead-end shafts expire. */
export const DEFAULT_CORRIDOR_DEEP_SHAFT_PRUNE_TTL_MS = 12 * 60 * 60 * 1_000;

/** Minimum resident buckets in a dimension before periodic pruning activates. */
export const DEFAULT_CORRIDOR_PRUNE_MIN_CELLS = 2_000;

/** Maximum kept-graph directed hops verified to guarantee zero path fragmentation. */
export const DEFAULT_CORRIDOR_PRUNE_MAX_DETOUR_HOPS = 24;

/** Vertical span (blocks) above which an expired single-visit component gets deep-shaft protection. */
export const DEFAULT_CORRIDOR_PRUNE_DEEP_SPAN_Y = 10;

const DIRECTION_COUNT = 26;

interface DirectionOffset {
  readonly dx: number;
  readonly dy: number;
  readonly dz: number;
}

/** 26 neighbour offsets, ordered by `(dx, dy, dz)` with each component -1..1. */
const DIRECTION_OFFSETS: readonly DirectionOffset[] = (() => {
  const offsets: DirectionOffset[] = [];
  for (let dx = -1; dx <= 1; dx += 1) {
    for (let dy = -1; dy <= 1; dy += 1) {
      for (let dz = -1; dz <= 1; dz += 1) {
        if (dx === 0 && dy === 0 && dz === 0) continue;
        offsets.push({ dx, dy, dz });
      }
    }
  }
  return offsets;
})();

/** Compact bit index for a 26-neighbour offset, or -1 if zero or out of range. */
function directionIndex(dx: number, dy: number, dz: number): number {
  if (
    dx < -1 || dx > 1 ||
    dy < -1 || dy > 1 ||
    dz < -1 || dz > 1 ||
    (dx === 0 && dy === 0 && dz === 0)
  ) {
    return -1;
  }
  const slot = (dx + 1) * 9 + (dy + 1) * 3 + (dz + 1);
  return slot < 13 ? slot : slot - 1;
}

const OPPOSITE_DIRECTION: readonly number[] = DIRECTION_OFFSETS.map((offset) =>
  directionIndex(-offset.dx, -offset.dy, -offset.dz),
);

/** Key of the bucket containing an integer block position. */
export function corridorBucketKey(dim: string, bx: number, by: number, bz: number): string {
  return `${dim}|${bx},${by},${bz}`;
}

/** Bucket coordinates of an integer block position. */
export function corridorBucketCoords(position: Vec3Like): { bx: number; by: number; bz: number } {
  return {
    bx: Math.floor(position.x / CORRIDOR_BUCKET_SIZE),
    by: Math.floor(position.y / CORRIDOR_BUCKET_SIZE),
    bz: Math.floor(position.z / CORRIDOR_BUCKET_SIZE),
  };
}

function bucketKeyForPosition(dim: string, position: Vec3Like): string {
  const { bx, by, bz } = corridorBucketCoords(position);
  return corridorBucketKey(dim, bx, by, bz);
}

/** Representative measured grounded stance inside a 2×2×2 bucket. */
export interface CorridorCellRecord {
  readonly dim: string;
  readonly bx: number;
  readonly by: number;
  readonly bz: number;
  /** Representative measured grounded stance inside this 2×2×2 bucket. */
  readonly anchor: { readonly x: number; readonly y: number; readonly z: number };
  /** 26-bit directed adjacency mask for observed walking/stepping/drop transitions. */
  readonly outMask: number;
  /** Saturated traversal count (deduplicated per operationId, cap 65535). */
  readonly hits: number;
  readonly lastVisitedAt: number;
  /** Bit flags: bit0 = doorway/gate observed nearby. */
  readonly flags: number;
  readonly fromPriorSession: boolean;
}

/** Coordinates identifying one persistable bucket row. */
export interface CorridorCellKey {
  readonly dim: string;
  readonly bx: number;
  readonly by: number;
  readonly bz: number;
}

/** Full in-memory capture, used to hydrate a fresh lattice. */
export interface CorridorLatticeSnapshot {
  readonly cells: readonly CorridorCellRecord[];
}

/** Dirty capture for one checkpoint; confirm it with `confirmCapturedRevision`. */
export interface CorridorLatticeDirtyBatch {
  readonly upserts: readonly CorridorCellRecord[];
  readonly deletes: readonly CorridorCellKey[];
  readonly capturedRevision: number;
}

export interface CorridorLatticeOptions {
  /** Per-dimension bucket cap. Defaults to `MAX_CORRIDOR_CELLS_PER_DIM`. */
  readonly maxCellsPerDim?: number;
  /** Clock for cooldowns and change-report invalidation. Defaults to `Date.now`. */
  readonly now?: () => number;
  /** Runtime cooldown applied to an invalidated edge. Defaults to 60s. */
  readonly edgeCooldownMs?: number;
}

export interface CorridorMeasuredTransitionInput {
  readonly dim: string;
  readonly position: Vec3Like;
  readonly observedAt: number;
  readonly operationId?: string;
  readonly isDoorway?: boolean;
  /**
   * When true and the measured vertical step is reversible (`|Δy| <= 1`),
   * also record the reverse directed edge (`curr -> prev`). Drops (`|Δy| > 1`)
   * never receive a reverse upward edge even when this flag is set.
   */
  readonly bidirectional?: boolean;
  /**
   * Optional continuity time-gap override (ms) for slow step-by-step movement
   * such as excavation. Defaults to `CORRIDOR_CONTINUITY_MAX_GAP_MS`.
   */
  readonly maxGapMs?: number;
}

export interface CorridorMeasuredTransitionResult {
  readonly updated: boolean;
  readonly edgeAdded: boolean;
}

export interface CorridorRelayPlan {
  readonly waypoints: readonly Vec3Like[];
  readonly bucketKeys: readonly string[];
  readonly totalHops: number;
  readonly source: 'corridor_lattice';
}

export interface CorridorRelayRequest {
  readonly dim: string;
  readonly from: Vec3Like;
  readonly to: Vec3Like;
  readonly maxSpacingMeters?: number;
  readonly maxHops?: number;
  /**
   * When true, non-lava fluid cells (`water`, `bubble_column`) do not block
   * relay waypoints and may support vertical rises. Defaults to `false` so dry
   * walking routes avoid flooded corridor buckets.
   */
  readonly allowFluid?: boolean;
}

export interface CorridorBlockedRequest {
  readonly dim: string;
  readonly fromBucketKey: string;
  readonly toBucketKey: string;
  readonly reason: 'blocked_geometry' | 'door_closed' | 'budget_exhausted';
}

export interface CorridorEntryFact {
  readonly entry: Vec3Like;
  /** Lowest-Y measured anchor in the same connected vertical corridor component. */
  readonly bottom: Vec3Like;
  readonly distance: number;
  readonly minY: number;
  readonly maxY: number;
  readonly hits: number;
}

export interface CorridorEntriesRequest {
  readonly dim: string;
  readonly reference: Vec3Like;
  readonly minVerticalSpan?: number;
  readonly limit?: number;
}

export interface CorridorProximityFact {
  readonly nearestPoint: Vec3Like;
  readonly distance: number;
  readonly connectedFromReference: boolean | 'unknown';
}

export interface CorridorNearestRequest {
  readonly dim: string;
  readonly target: Vec3Like;
  readonly reference?: Vec3Like;
  readonly maxRadius?: number;
}

export interface CorridorPruneOptions {
  /** Current wall-clock timestamp (ms). Defaults to the lattice clock. */
  readonly now?: number;
  /**
   * Accumulated offline or paused duration (ms) inside the current session that
   * must not count toward cell expiration. Defaults to `0`.
   */
  readonly currentSessionOfflineMs?: number;
  /**
   * Online-active age threshold (ms) for single-visit (`hits === 1`) non-doorway
   * cells outside deep vertical shafts. Defaults to `DEFAULT_CORRIDOR_PRUNE_TTL_MS` (4h).
   */
  readonly maxAgeMs?: number;
  /**
   * Online-active age threshold (ms) for deep (`spanY >= 10`) single-visit dead-end
   * shaft components. Defaults to `DEFAULT_CORRIDOR_DEEP_SHAFT_PRUNE_TTL_MS` (12h).
   */
  readonly deepShaftMaxAgeMs?: number;
  /**
   * Skip pruning in any dimension with fewer than this many resident buckets.
   * Defaults to `DEFAULT_CORRIDOR_PRUNE_MIN_CELLS` (2,000).
   */
  readonly minCellsPerDim?: number;
  /**
   * Maximum directed hops inside the kept graph when verifying an existing bypass
   * `u ~> v` for every boundary pair `(u -> C -> v)`. Defaults to `24`.
   */
  readonly maxDetourHops?: number;
  /** Limit pruning to a single dimension; omit to prune all resident dimensions. */
  readonly dim?: string;
}

export interface CorridorPruneResult {
  readonly prunedCells: number;
  readonly protectedBridgeCells: number;
  readonly protectedDeepShaftCells: number;
  readonly byDim: Readonly<Record<string, number>>;
}

interface CorridorCell {
  readonly dim: string;
  readonly bx: number;
  readonly by: number;
  readonly bz: number;
  readonly key: string;
  anchor: { x: number; y: number; z: number };
  outMask: number;
  hits: number;
  lastVisitedAt: number;
  flags: number;
  fromPriorSession: boolean;
  /** Internal throttle for hit counting without an `operationId`. */
  lastCountedAt: number;
}

interface GroundedSample {
  readonly position: Vec3Like;
  readonly bucketKey: string;
  readonly at: number;
}

interface OperationCount {
  readonly keys: Set<string>;
}

interface HeapNode {
  readonly key: string;
  readonly priority: number;
}

/** Small binary min-heap; A* never expands more than `maxNodes` nodes. */
class MinHeap {
  private readonly items: HeapNode[] = [];

  get size(): number {
    return this.items.length;
  }

  push(node: HeapNode): void {
    this.items.push(node);
    let index = this.items.length - 1;
    while (index > 0) {
      const parent = (index - 1) >> 1;
      if (this.items[parent]!.priority <= this.items[index]!.priority) break;
      this.swap(parent, index);
      index = parent;
    }
  }

  pop(): HeapNode | undefined {
    const first = this.items[0];
    if (first === undefined) return undefined;
    const last = this.items.pop();
    if (last !== undefined && this.items.length > 0) {
      this.items[0] = last;
      let index = 0;
      for (;;) {
        const left = index * 2 + 1;
        const right = left + 1;
        let smallest = index;
        if (left < this.items.length && this.items[left]!.priority < this.items[smallest]!.priority) {
          smallest = left;
        }
        if (right < this.items.length && this.items[right]!.priority < this.items[smallest]!.priority) {
          smallest = right;
        }
        if (smallest === index) break;
        this.swap(index, smallest);
        index = smallest;
      }
    }
    return first;
  }

  private swap(a: number, b: number): void {
    const value = this.items[a]!;
    this.items[a] = this.items[b]!;
    this.items[b] = value;
  }
}

function assertNonEmptyString(value: string, what: string): void {
  if (typeof value !== 'string' || value.length === 0) {
    throw new Error(`${what} must be a non-empty string`);
  }
}

function assertIntegerPosition(value: Vec3Like, what: string): void {
  if (!Number.isInteger(value.x) || !Number.isInteger(value.y) || !Number.isInteger(value.z)) {
    throw new Error(`${what} must have integer block coordinates`);
  }
}

function assertFiniteNumber(value: number, what: string): void {
  if (!Number.isFinite(value)) throw new Error(`${what} must be a finite number`);
}

function clonePoint(point: Vec3Like): Vec3Like {
  return { x: point.x, y: point.y, z: point.z };
}

function distance3(a: Vec3Like, b: Vec3Like): number {
  return Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
}

function horizontalDistance(a: Vec3Like, b: Vec3Like): number {
  return Math.hypot(a.x - b.x, a.z - b.z);
}

/**
 * Deterministic "closer to the reference" test for a vertical shaft entry:
 * nearest in 3D wins, then the upper opening on an equidistant tie, then the
 * smaller horizontal offset, then the smaller `x` and `z`.
 */
function closerEntry(reference: Vec3Like, candidate: Vec3Like, current: Vec3Like): boolean {
  const candidateDistance = distance3(reference, candidate);
  const currentDistance = distance3(reference, current);
  if (candidateDistance !== currentDistance) return candidateDistance < currentDistance;
  if (candidate.y !== current.y) return candidate.y > current.y;
  const candidateHorizontal = horizontalDistance(reference, candidate);
  const currentHorizontal = horizontalDistance(reference, current);
  if (candidateHorizontal !== currentHorizontal) return candidateHorizontal < currentHorizontal;
  if (candidate.x !== current.x) return candidate.x < current.x;
  return candidate.z < current.z;
}

function edgeKey(fromKey: string, direction: number): string {
  return `${fromKey}#${direction}`;
}

function bareBlockName(name: string): string {
  const colon = name.indexOf(':');
  return colon === -1 ? name : name.slice(colon + 1);
}

function isAirBlockName(name: string): boolean {
  const bare = bareBlockName(name);
  return bare === 'air' || bare === 'cave_air' || bare === 'void_air';
}

function isFluidBlockName(name: string): boolean {
  const bare = bareBlockName(name);
  return bare === 'water' || bare === 'lava' || bare === 'bubble_column';
}

function isLavaBlockName(name: string): boolean {
  return bareBlockName(name) === 'lava';
}

function isDoorwayBlockName(name: string): boolean {
  const bare = bareBlockName(name);
  return bare.endsWith('_door') || bare.endsWith('_fence_gate') || bare.endsWith('_trapdoor');
}

/** Non-solid fixtures commonly placed inside mine corridors that never block movement. */
const PASSABLE_FIXTURE_BLOCK_NAMES: ReadonlySet<string> = new Set([
  'torch',
  'wall_torch',
  'soul_torch',
  'soul_wall_torch',
  'redstone_torch',
  'redstone_wall_torch',
]);

function isPassableFixtureBlockName(name: string): boolean {
  return PASSABLE_FIXTURE_BLOCK_NAMES.has(bareBlockName(name));
}

/** A non-door, non-air, non-fluid, non-fixture block that blocks a body cell. */
function isBlockingBlockName(name: string): boolean {
  return !isAirBlockName(name)
    && !isFluidBlockName(name)
    && !isDoorwayBlockName(name)
    && !isPassableFixtureBlockName(name);
}

function isBodyBlocked(name: string, allowFluid: boolean): boolean {
  if (isBlockingBlockName(name) || isLavaBlockName(name)) return true;
  return !allowFluid && isFluidBlockName(name);
}

function isFloorUnsupported(name: string, allowFluid: boolean): boolean {
  if (isAirBlockName(name) || isLavaBlockName(name) || isPassableFixtureBlockName(name)) return true;
  return !allowFluid && isFluidBlockName(name);
}

/** Dry climbable blocks that make an otherwise vertical rise traversable. */
const DRY_CLIMBABLE_BLOCK_NAMES: ReadonlySet<string> = new Set([
  'ladder',
  'vine',
  'weeping_vines',
  'weeping_vines_plant',
  'twisting_vines',
  'twisting_vines_plant',
  'cave_vines',
  'cave_vines_plant',
  'scaffolding',
]);

/** Buoyant fluid blocks that support a vertical rise only when fluid traversal is allowed. */
const BUOYANT_CLIMBABLE_BLOCK_NAMES: ReadonlySet<string> = new Set([
  'water',
  'bubble_column',
]);

function isClimbableBlockName(name: string, allowFluid: boolean): boolean {
  const bare = bareBlockName(name);
  return DRY_CLIMBABLE_BLOCK_NAMES.has(bare) || (allowFluid && BUOYANT_CLIMBABLE_BLOCK_NAMES.has(bare));
}

/** Create an empty measured corridor lattice. */
export function createCorridorLattice(options: CorridorLatticeOptions = {}): CorridorLattice {
  return new CorridorLattice(options);
}

/**
 * Fixed 2×2×2 bucket lattice of measured, directed walking transitions.
 *
 * The class is pure in-memory. Persistence is a separate concern: callers
 * capture `dirtyBatch()` and confirm it after a successful commit. The lattice
 * can subscribe to a `VoxelMap` change report to cool edges near edited blocks.
 */
export class CorridorLattice {
  private readonly maxCellsPerDim: number;
  private readonly now: () => number;
  private readonly edgeCooldownMs: number;
  private readonly dims = new Map<string, Map<string, CorridorCell>>();
  private readonly lastGrounded = new Map<string, GroundedSample>();
  private readonly operationCounts = new Map<string, OperationCount>();
  private readonly edgeCooldownUntil = new Map<string, number>();
  private readonly edgeFailStreak = new Map<string, number>();
  /** Dirty bucket key → revision at which it was last changed. */
  private readonly dirty = new Map<string, number>();
  private readonly pendingDeletes = new Map<string, { key: CorridorCellKey; revision: number }>();
  private revisionCounter = 0;
  private sessionStartAt: number;
  private readonly restoredMaxVisitedAt = new Map<string, number>();
  private voxelMap: VoxelMap | null = null;
  private unsubscribeVoxel: (() => void) | null = null;

  constructor(options: CorridorLatticeOptions = {}) {
    const maxCellsPerDim = options.maxCellsPerDim ?? MAX_CORRIDOR_CELLS_PER_DIM;
    if (!Number.isSafeInteger(maxCellsPerDim) || maxCellsPerDim < 1) {
      throw new Error(`maxCellsPerDim must be a positive safe integer: ${String(maxCellsPerDim)}`);
    }
    const cooldown = options.edgeCooldownMs ?? CORRIDOR_EDGE_COOLDOWN_MS;
    if (!Number.isFinite(cooldown) || cooldown < 0) {
      throw new Error(`edgeCooldownMs must be a non-negative finite number: ${String(cooldown)}`);
    }
    this.maxCellsPerDim = maxCellsPerDim;
    this.now = options.now ?? Date.now;
    this.edgeCooldownMs = cooldown;
    this.sessionStartAt = this.now();
  }

  /** Local mutation revision (not a time, observation count or hit count). */
  get revision(): number {
    return this.revisionCounter;
  }

  /** True when a checkpoint still has unconfirmed lattice changes. */
  hasPendingChanges(): boolean {
    return this.dirty.size > 0 || this.pendingDeletes.size > 0;
  }

  /** Number of buckets currently resident in the dimension. */
  cellCount(dim: string): number {
    return this.dims.get(dim)?.size ?? 0;
  }

  /** Read one bucket record, or null when it is not resident. */
  cell(dim: string, bx: number, by: number, bz: number): CorridorCellRecord | null {
    const cell = this.dims.get(dim)?.get(corridorBucketKey(dim, bx, by, bz));
    return cell === undefined ? null : this.toRecord(cell);
  }

  /**
   * Record one observed, grounded stance. Cross-bucket edges are added only
   * inside the per-dimension continuity envelope; an impossible jump resets the
   * continuity chain without fabricating a connection.
   */
  recordMeasuredTransition(input: CorridorMeasuredTransitionInput): CorridorMeasuredTransitionResult {
    assertNonEmptyString(input.dim, 'dim');
    assertIntegerPosition(input.position, 'position');
    assertFiniteNumber(input.observedAt, 'observedAt');
    if (input.operationId !== undefined) assertNonEmptyString(input.operationId, 'operationId');
    if (input.maxGapMs !== undefined) {
      assertFiniteNumber(input.maxGapMs, 'maxGapMs');
      if (input.maxGapMs < 0) throw new Error(`maxGapMs must be non-negative: ${String(input.maxGapMs)}`);
    }

    const dim = input.dim;
    const position = clonePoint(input.position);
    const key = bucketKeyForPosition(dim, position);
    const previous = this.lastGrounded.get(dim);
    const maxGapMs = input.maxGapMs ?? CORRIDOR_CONTINUITY_MAX_GAP_MS;

    const continuityRejected =
      previous !== undefined
      && (input.observedAt - previous.at > maxGapMs
        || input.observedAt < previous.at
        || Math.abs(position.x - previous.position.x) > 2
        || Math.abs(position.z - previous.position.z) > 2
        || position.y - previous.position.y < -4
        || position.y - previous.position.y > 2);

    this.lastGrounded.set(dim, { position, bucketKey: key, at: input.observedAt });

    const { created, cell } = this.upsertCell(dim, position);
    let updated = created;
    if (created || cell.anchor.x !== position.x || cell.anchor.y !== position.y || cell.anchor.z !== position.z) {
      cell.anchor = position;
      updated = true;
    }
    if (input.observedAt > cell.lastVisitedAt) {
      cell.lastVisitedAt = input.observedAt;
      updated = true;
    }
    if (cell.fromPriorSession) {
      cell.fromPriorSession = false;
      updated = true;
    }
    if (input.isDoorway === true && (cell.flags & CORRIDOR_FLAG_DOORWAY) === 0) {
      cell.flags |= CORRIDOR_FLAG_DOORWAY;
      updated = true;
    }

    if (this.countHit(cell, input.operationId, input.observedAt)) updated = true;
    if (updated || created) this.touch(cell);

    let edgeAdded = false;
    if (
      previous !== undefined
      && !continuityRejected
      && previous.bucketKey !== key
      && !this.isImpossibleUpwardStep(dim, previous.position, position)
    ) {
      edgeAdded = this.addDirectedEdge(dim, previous.bucketKey, cell);
      if (input.bidirectional === true && Math.abs(position.y - previous.position.y) <= 1) {
        const previousCell = this.cellByKey(previous.bucketKey);
        if (previousCell !== undefined && this.addDirectedEdge(dim, cell.key, previousCell)) {
          edgeAdded = true;
        }
      }
    }

    this.pruneOperationCounts();
    return { updated, edgeAdded };
  }

  /** Full in-memory capture, ordered deterministically by key. */
  snapshot(): CorridorLatticeSnapshot {
    const cells: CorridorCellRecord[] = [];
    for (const map of this.dims.values()) {
      for (const cell of map.values()) cells.push(this.toRecord(cell));
    }
    cells.sort((a, b) => {
      const ak = corridorBucketKey(a.dim, a.bx, a.by, a.bz);
      const bk = corridorBucketKey(b.dim, b.bx, b.by, b.bz);
      return ak < bk ? -1 : ak > bk ? 1 : 0;
    });
    return { cells };
  }

  /**
   * Replace the in-memory lattice with persisted records. Restored buckets are
   * marked `fromPriorSession: true`: they prove a prior session walked there,
   * not that the connection is still current.
   */
  restoreSnapshot(snapshot: CorridorLatticeSnapshot): void {
    this.clearState();
    this.sessionStartAt = this.now();
    for (const record of snapshot.cells) {
      this.validateRecord(record);
      const cell = this.createCell(record.dim, record.anchor);
      cell.outMask = record.outMask;
      cell.hits = record.hits;
      cell.lastVisitedAt = record.lastVisitedAt;
      cell.lastCountedAt = record.lastVisitedAt;
      cell.flags = record.flags;
      cell.fromPriorSession = true;
      const priorMax = this.restoredMaxVisitedAt.get(record.dim);
      if (priorMax === undefined || record.lastVisitedAt > priorMax) {
        this.restoredMaxVisitedAt.set(record.dim, record.lastVisitedAt);
      }
    }
    // Restoration installs committed state; eviction bookkeeping above is not a
    // new deletion the caller needs to persist.
    this.dirty.clear();
    this.pendingDeletes.clear();
    this.revisionCounter = 0;
  }

  /** Capture changed and deleted rows for the next checkpoint. */
  dirtyBatch(): CorridorLatticeDirtyBatch {
    const upserts: CorridorCellRecord[] = [];
    for (const key of this.dirty.keys()) {
      const cell = this.cellByKey(key);
      if (cell !== undefined) upserts.push(this.toRecord(cell));
    }
    upserts.sort((a, b) => {
      const ak = corridorBucketKey(a.dim, a.bx, a.by, a.bz);
      const bk = corridorBucketKey(b.dim, b.bx, b.by, b.bz);
      return ak < bk ? -1 : ak > bk ? 1 : 0;
    });
    const deletes = [...this.pendingDeletes.values()].map((entry) => ({ ...entry.key }));
    deletes.sort((a, b) => {
      const ak = corridorBucketKey(a.dim, a.bx, a.by, a.bz);
      const bk = corridorBucketKey(b.dim, b.bx, b.by, b.bz);
      return ak < bk ? -1 : ak > bk ? 1 : 0;
    });
    return { upserts, deletes, capturedRevision: this.revisionCounter };
  }

  /**
   * Confirm a captured revision after the worker committed it. Entries changed
   * after the capture keep their newer revision and stay pending.
   */
  confirmCapturedRevision(capturedRevision: number): void {
    if (!Number.isSafeInteger(capturedRevision) || capturedRevision < 0) {
      throw new Error(`capturedRevision must be a non-negative safe integer: ${String(capturedRevision)}`);
    }
    for (const [key, revision] of [...this.dirty]) {
      if (revision <= capturedRevision) this.dirty.delete(key);
    }
    for (const [key, entry] of [...this.pendingDeletes]) {
      if (entry.revision <= capturedRevision) this.pendingDeletes.delete(key);
    }
  }

  /** Drop every resident bucket and mark all persisted rows for deletion. */
  clear(): void {
    for (const map of this.dims.values()) {
      for (const cell of map.values()) {
        this.pendingDeletes.set(cell.key, {
          key: { dim: cell.dim, bx: cell.bx, by: cell.by, bz: cell.bz },
          revision: this.revisionCounter + 1,
        });
      }
    }
    this.revisionCounter += 1;
    this.dims.clear();
    this.dirty.clear();
    this.lastGrounded.clear();
    this.operationCounts.clear();
    this.edgeCooldownUntil.clear();
    this.edgeFailStreak.clear();
  }

  /** Subscribe to accepted `VoxelMap` change reports. Returns an unsubscribe. */
  attachVoxelMap(map: VoxelMap): () => void {
    this.detachVoxelMap();
    this.voxelMap = map;
    const unsubscribe = map.subscribeChanges(
      (report) => this.handleChangeReport(report),
      // A derived-index failure must never fail the accepted voxel write.
      { onError: () => undefined },
    );
    this.unsubscribeVoxel = unsubscribe;
    return () => {
      if (this.voxelMap === map) this.detachVoxelMap();
    };
  }

  /** Stop listening to the currently attached `VoxelMap`. */
  detachVoxelMap(): void {
    this.unsubscribeVoxel?.();
    this.unsubscribeVoxel = null;
    this.voxelMap = null;
  }

  /**
   * Apply a `VoxelMap` change report without scanning the lattice. A solid
   * change or lost floor support cools incident edges; a door change preserves
   * the directed bits and only raises `FLAG_DOORWAY`.
   */
  handleChangeReport(report: ChangeReport): void {
    const now = this.now();
    const until = now + this.edgeCooldownMs;
    for (const section of report.sections) {
      const dim = section.key.dim;
      for (const change of section.cells) {
        if (change.kind !== 'inserted' && change.kind !== 'changed' && change.kind !== 'restored') continue;
        this.applyVoxelChange(dim, change.pos, change.kind, until);
      }
    }
  }

  /**
   * Resolve measured corridor relays between two positions. Returns `null` when
   * either end cannot snap to a visited bucket or no directed path exists.
   */
  resolveCorridorRelays(request: CorridorRelayRequest): CorridorRelayPlan | null {
    assertNonEmptyString(request.dim, 'dim');
    assertIntegerPosition(request.from, 'from');
    assertIntegerPosition(request.to, 'to');
    const maxSpacingMeters = request.maxSpacingMeters ?? DEFAULT_CORRIDOR_MAX_SPACING_METERS;
    assertFiniteNumber(maxSpacingMeters, 'maxSpacingMeters');
    if (maxSpacingMeters <= 0) throw new Error('maxSpacingMeters must be positive');
    const maxHops = request.maxHops ?? DEFAULT_CORRIDOR_MAX_HOPS;
    if (!Number.isSafeInteger(maxHops) || maxHops < 1) {
      throw new Error(`maxHops must be a positive safe integer: ${String(maxHops)}`);
    }

    const allowFluid = request.allowFluid ?? false;
    const dim = request.dim;
    const start = this.findStartCell(dim, request.from);
    if (start === null) return null;
    const goal = this.findEndCell(dim, request.to);
    if (goal === null) return null;

    let attempt = 0;
    // The first attempt's clear prefix stays valid even if later retries cool
    // edges until no full path remains.
    let reachablePrefix: { waypoints: Vec3Like[]; bucketKeys: string[] } | null = null;
    for (;;) {
      const path = this.searchPath(dim, start.key, goal.key, maxHops, allowFluid);
      if (path === null) return this.relayPlanFromPrefix(reachablePrefix);
      const resolvedByKey = new Map<string, Vec3Like | null>();
      let firstBlockedPathIndex = -1;
      for (let index = 0; index < path.length; index += 1) {
        const cell = path[index]!;
        const resolved = this.resolveStandableWaypoint(dim, cell, allowFluid);
        resolvedByKey.set(cell.key, resolved);
        if (resolved === null && firstBlockedPathIndex === -1) {
          firstBlockedPathIndex = index;
        }
      }
      if (firstBlockedPathIndex === -1) {
        const thinned = this.thinPath(path, maxSpacingMeters);
        return {
          waypoints: thinned.map((cell) => resolvedByKey.get(cell.key)!),
          bucketKeys: path.map((cell) => cell.key),
          totalHops: path.length - 1,
          source: 'corridor_lattice',
        };
      }
      if (attempt === 0 && firstBlockedPathIndex >= 2) {
        const clearPath = path.slice(0, firstBlockedPathIndex);
        const thinnedPrefix = this.thinPath(clearPath, maxSpacingMeters);
        const prefixWaypoints = thinnedPrefix
          .map((cell) => resolvedByKey.get(cell.key))
          .filter((waypoint): waypoint is Vec3Like => waypoint !== null);
        const prefixBucketKeys = clearPath.map((cell) => cell.key);
        if (prefixWaypoints.length >= 2 && prefixBucketKeys.length >= 2) {
          reachablePrefix = { waypoints: prefixWaypoints, bucketKeys: prefixBucketKeys };
        }
      }
      if (attempt >= MAX_CORRIDOR_RELAY_RETRIES) return this.relayPlanFromPrefix(reachablePrefix);
      const until = this.now() + this.edgeCooldownMs;
      for (const cell of path) {
        if (resolvedByKey.get(cell.key) === null) this.coolIncidentEdges(dim, cell.key, until);
      }
      attempt += 1;
    }
  }

  /**
   * Feed back a failed directed transition. `door_closed` never deletes a
   * doorway edge; geometry/budget failures cool once and clear on the second.
   */
  reportCorridorBlocked(request: CorridorBlockedRequest): void {
    assertNonEmptyString(request.dim, 'dim');
    const from = this.parseBucketKey(request.dim, request.fromBucketKey);
    const to = this.parseBucketKey(request.dim, request.toBucketKey);
    if (from === null || to === null) return;
    if (request.reason === 'door_closed') return;

    const direction = directionIndex(to.bx - from.bx, to.by - from.by, to.bz - from.bz);
    if (direction < 0) return;
    const fromKey = corridorBucketKey(request.dim, from.bx, from.by, from.bz);
    const fromCell = this.dims.get(request.dim)?.get(fromKey);
    if (fromCell === undefined) return;

    const key = edgeKey(fromKey, direction);
    const streak = (this.edgeFailStreak.get(key) ?? 0) + 1;
    this.edgeFailStreak.set(key, streak);
    if (streak === 1) {
      this.edgeCooldownUntil.set(key, this.now() + this.edgeCooldownMs);
      return;
    }
    const bit = 1 << direction;
    if ((fromCell.outMask & bit) !== 0) {
      fromCell.outMask &= ~bit;
      this.touch(fromCell);
    }
    this.edgeCooldownUntil.set(key, this.now() + this.edgeCooldownMs);
  }

  /**
   * Read-only list of vertical shaft branches reachable in this dimension.
   *
   * Components are collected over the *sloped* subgraph only: a bucket is
   * sloped when it participates in a measured edge with a vertical component.
   * Flat horizontal roads and tunnels are excluded, so they can no longer fuse
   * every shaft in a long-lived world into one giant connected blob. Horizontal
   * edges between two sloped buckets are still traversed, which keeps the
   * landings of a switchback staircase inside one branch.
   */
  queryCorridorEntries(request: CorridorEntriesRequest): readonly CorridorEntryFact[] {
    assertNonEmptyString(request.dim, 'dim');
    assertIntegerPosition(request.reference, 'reference');
    const minVerticalSpan = request.minVerticalSpan ?? 10;
    if (!Number.isFinite(minVerticalSpan) || minVerticalSpan < 1) {
      throw new Error(`minVerticalSpan must be a positive finite number: ${String(minVerticalSpan)}`);
    }
    const limit = request.limit ?? 5;
    if (!Number.isSafeInteger(limit) || limit < 1) {
      throw new Error(`limit must be a positive safe integer: ${String(limit)}`);
    }

    const cells = this.dims.get(request.dim);
    if (cells === undefined) return [];

    const slopedCells = new Set<string>();
    for (const cell of cells.values()) {
      for (let direction = 0; direction < DIRECTION_COUNT; direction += 1) {
        if ((cell.outMask & (1 << direction)) === 0) continue;
        const offset = DIRECTION_OFFSETS[direction]!;
        if (offset.dy === 0) continue;
        const neighborKey = corridorBucketKey(
          cell.dim,
          cell.bx + offset.dx,
          cell.by + offset.dy,
          cell.bz + offset.dz,
        );
        if (!cells.has(neighborKey)) continue;
        slopedCells.add(cell.key);
        slopedCells.add(neighborKey);
      }
    }

    const reference = request.reference;
    const visited = new Set<string>();
    const facts: CorridorEntryFact[] = [];
    for (const startKey of slopedCells) {
      if (visited.has(startKey)) continue;
      const start = cells.get(startKey);
      if (start === undefined) continue;
      const component = this.collectSlopedComponent(cells, slopedCells, start, visited);
      let minY = Number.POSITIVE_INFINITY;
      let maxY = Number.NEGATIVE_INFINITY;
      let hits = 0;
      let entry: CorridorCell | null = null;
      let bottom: CorridorCell | null = null;
      for (const member of component) {
        if (member.anchor.y < minY) minY = member.anchor.y;
        if (member.anchor.y > maxY) maxY = member.anchor.y;
        hits += member.hits;
        if (entry === null || closerEntry(reference, member.anchor, entry.anchor)) {
          entry = member;
        }
        if (
          bottom === null
          || member.anchor.y < bottom.anchor.y
          || (member.anchor.y === bottom.anchor.y
            && horizontalDistance(reference, member.anchor) < horizontalDistance(reference, bottom.anchor))
        ) {
          bottom = member;
        }
      }
      if (entry === null || bottom === null || maxY - minY + 1 < minVerticalSpan) continue;
      facts.push({
        entry: clonePoint(entry.anchor),
        bottom: clonePoint(bottom.anchor),
        distance: horizontalDistance(reference, entry.anchor),
        minY,
        maxY,
        hits,
      });
    }
    facts.sort((a, b) => {
      if (a.distance !== b.distance) return a.distance - b.distance;
      return a.entry.x - b.entry.x || a.entry.z - b.entry.z || a.entry.y - b.entry.y;
    });
    return facts.slice(0, limit);
  }

  /** Read-only nearest corridor point, with optional directed reachability. */
  queryNearestCorridor(request: CorridorNearestRequest): CorridorProximityFact | null {
    assertNonEmptyString(request.dim, 'dim');
    assertIntegerPosition(request.target, 'target');
    if (request.reference !== undefined) assertIntegerPosition(request.reference, 'reference');
    const maxRadius = request.maxRadius ?? 16;
    if (!Number.isFinite(maxRadius) || maxRadius < 0) {
      throw new Error(`maxRadius must be a non-negative finite number: ${String(maxRadius)}`);
    }

    const cells = this.dims.get(request.dim);
    if (cells === undefined) return null;
    let nearest: CorridorCell | null = null;
    let nearestDistance = Number.POSITIVE_INFINITY;
    for (const cell of cells.values()) {
      const distance = distance3(request.target, cell.anchor);
      if (distance <= maxRadius && distance < nearestDistance) {
        nearest = cell;
        nearestDistance = distance;
      }
    }
    if (nearest === null) return null;

    let connectedFromReference: boolean | 'unknown' = 'unknown';
    if (request.reference !== undefined) {
      const start = this.findStartCell(request.dim, request.reference);
      if (start !== null) {
        const reachable = this.isDirectedReachable(start.key, nearest.key);
        connectedFromReference = reachable === 'inconclusive' ? 'unknown' : reachable;
      }
    }
    return {
      nearestPoint: clonePoint(nearest.anchor),
      distance: nearestDistance,
      connectedFromReference,
    };
  }

  /**
   * Topology-safe expiration of single-visit (`hits === 1`) non-doorway buckets.
   *
   * Offline gaps never count toward expiration (stored `lastVisitedAt` values
   * remain authentic real timestamps). Candidate expired cells are decomposed
   * into weakly-connected components `C`, and `C` is pruned only when deleting
   * it preserves directed reachability for every boundary pair `(u -> C -> v)`
   * through the kept graph `K = V \ expired` within `maxDetourHops`. Unique
   * bridges and doorways are never pruned; deep vertical dead-end shafts
   * (`spanY >= 10`) are retained until `deepShaftMaxAgeMs`.
   */
  pruneExpiredSingleVisitCells(options: CorridorPruneOptions = {}): CorridorPruneResult {
    const now = options.now ?? this.now();
    assertFiniteNumber(now, 'now');
    const currentSessionOfflineMs = options.currentSessionOfflineMs ?? 0;
    assertFiniteNumber(currentSessionOfflineMs, 'currentSessionOfflineMs');
    if (currentSessionOfflineMs < 0) {
      throw new Error(`currentSessionOfflineMs must be non-negative: ${String(currentSessionOfflineMs)}`);
    }
    const maxAgeMs = options.maxAgeMs ?? DEFAULT_CORRIDOR_PRUNE_TTL_MS;
    assertFiniteNumber(maxAgeMs, 'maxAgeMs');
    if (maxAgeMs < 0) throw new Error(`maxAgeMs must be non-negative: ${String(maxAgeMs)}`);
    const deepShaftMaxAgeMs = Math.max(
      maxAgeMs,
      options.deepShaftMaxAgeMs ?? DEFAULT_CORRIDOR_DEEP_SHAFT_PRUNE_TTL_MS,
    );
    assertFiniteNumber(deepShaftMaxAgeMs, 'deepShaftMaxAgeMs');
    const minCellsPerDim = options.minCellsPerDim ?? DEFAULT_CORRIDOR_PRUNE_MIN_CELLS;
    if (!Number.isSafeInteger(minCellsPerDim) || minCellsPerDim < 0) {
      throw new Error(`minCellsPerDim must be a non-negative safe integer: ${String(minCellsPerDim)}`);
    }
    const maxDetourHops = options.maxDetourHops ?? DEFAULT_CORRIDOR_PRUNE_MAX_DETOUR_HOPS;
    if (!Number.isSafeInteger(maxDetourHops) || maxDetourHops < 0) {
      throw new Error(`maxDetourHops must be a non-negative safe integer: ${String(maxDetourHops)}`);
    }
    if (options.dim !== undefined) assertNonEmptyString(options.dim, 'dim');

    const currentSessionOnlineMs = Math.max(0, now - this.sessionStartAt - currentSessionOfflineMs);
    const targetDims = options.dim !== undefined ? [options.dim] : [...this.dims.keys()];
    let prunedCells = 0;
    let protectedBridgeCells = 0;
    let protectedDeepShaftCells = 0;
    const byDim: Record<string, number> = {};

    for (const dim of targetDims) {
      const map = this.dims.get(dim);
      if (map === undefined || map.size < minCellsPerDim) continue;

      const expiredAges = new Map<string, number>();
      for (const cell of map.values()) {
        if (cell.hits !== 1 || (cell.flags & CORRIDOR_FLAG_DOORWAY) !== 0) continue;
        const ageMs = this.effectiveOnlineAgeMs(
          dim,
          cell,
          now,
          currentSessionOfflineMs,
          currentSessionOnlineMs,
        );
        if (ageMs >= maxAgeMs) expiredAges.set(cell.key, ageMs);
      }
      if (expiredAges.size === 0) continue;

      const outAdj = new Map<string, string[]>();
      const inAdj = new Map<string, string[]>();
      for (const key of map.keys()) {
        outAdj.set(key, []);
        inAdj.set(key, []);
      }
      for (const cell of map.values()) {
        const outs = outAdj.get(cell.key)!;
        for (let direction = 0; direction < DIRECTION_COUNT; direction += 1) {
          if ((cell.outMask & (1 << direction)) === 0) continue;
          const offset = DIRECTION_OFFSETS[direction]!;
          const neighborKey = corridorBucketKey(
            dim,
            cell.bx + offset.dx,
            cell.by + offset.dy,
            cell.bz + offset.dz,
          );
          if (!map.has(neighborKey)) continue;
          outs.push(neighborKey);
          inAdj.get(neighborKey)!.push(cell.key);
        }
      }

      const visited = new Set<string>();
      const toDelete: CorridorCell[] = [];
      for (const startKey of expiredAges.keys()) {
        if (visited.has(startKey)) continue;
        const comp: CorridorCell[] = [];
        const inK = new Set<string>();
        const outK = new Set<string>();
        let minY = Number.POSITIVE_INFINITY;
        let maxY = Number.NEGATIVE_INFINITY;
        let minAgeMs = Number.POSITIVE_INFINITY;
        const queue: string[] = [startKey];
        visited.add(startKey);
        while (queue.length > 0) {
          const curKey = queue.pop()!;
          const cell = map.get(curKey)!;
          comp.push(cell);
          if (cell.anchor.y < minY) minY = cell.anchor.y;
          if (cell.anchor.y > maxY) maxY = cell.anchor.y;
          const cellAge = expiredAges.get(curKey)!;
          if (cellAge < minAgeMs) minAgeMs = cellAge;
          for (const nb of outAdj.get(curKey)!) {
            if (expiredAges.has(nb)) {
              if (!visited.has(nb)) {
                visited.add(nb);
                queue.push(nb);
              }
            } else {
              outK.add(nb);
            }
          }
          for (const nb of inAdj.get(curKey)!) {
            if (expiredAges.has(nb)) {
              if (!visited.has(nb)) {
                visited.add(nb);
                queue.push(nb);
              }
            } else {
              inK.add(nb);
            }
          }
        }

        if (maxY - minY >= DEFAULT_CORRIDOR_PRUNE_DEEP_SPAN_Y && minAgeMs < deepShaftMaxAgeMs) {
          protectedDeepShaftCells += comp.length;
          continue;
        }
        if (
          inK.size > 0
          && outK.size > 0
          && !this.areBoundaryPairsCoveredInKept(inK, outK, outAdj, expiredAges, maxDetourHops)
        ) {
          protectedBridgeCells += comp.length;
          continue;
        }
        for (const cell of comp) toDelete.push(cell);
      }

      if (toDelete.length > 0) {
        for (const cell of toDelete) this.deleteCell(map, cell);
        prunedCells += toDelete.length;
        byDim[dim] = toDelete.length;
      }
    }

    return {
      prunedCells,
      protectedBridgeCells,
      protectedDeepShaftCells,
      byDim,
    };
  }

  // --- internals ---------------------------------------------------------

  private clearState(): void {
    this.dims.clear();
    this.dirty.clear();
    this.pendingDeletes.clear();
    this.lastGrounded.clear();
    this.operationCounts.clear();
    this.edgeCooldownUntil.clear();
    this.edgeFailStreak.clear();
    this.restoredMaxVisitedAt.clear();
  }

  private effectiveOnlineAgeMs(
    dim: string,
    cell: CorridorCell,
    now: number,
    currentSessionOfflineMs: number,
    currentSessionOnlineMs: number,
  ): number {
    if (cell.fromPriorSession) {
      const priorMax = this.restoredMaxVisitedAt.get(dim) ?? cell.lastVisitedAt;
      return Math.max(0, priorMax - cell.lastVisitedAt) + currentSessionOnlineMs;
    }
    return Math.max(0, now - cell.lastVisitedAt - currentSessionOfflineMs);
  }

  private areBoundaryPairsCoveredInKept(
    inK: ReadonlySet<string>,
    outK: ReadonlySet<string>,
    outAdj: ReadonlyMap<string, readonly string[]>,
    expired: ReadonlyMap<string, number>,
    maxDetourHops: number,
  ): boolean {
    for (const u of inK) {
      const needed = new Set<string>();
      for (const v of outK) {
        if (v !== u) needed.add(v);
      }
      if (needed.size === 0) continue;
      if (maxDetourHops === 0) return false;
      const dist = new Map<string, number>([[u, 0]]);
      const queue: string[] = [u];
      for (let head = 0; head < queue.length && needed.size > 0; head += 1) {
        const cur = queue[head]!;
        const depth = dist.get(cur)!;
        if (depth >= maxDetourHops) continue;
        const neighbors = outAdj.get(cur);
        if (neighbors === undefined) continue;
        for (const nb of neighbors) {
          if (expired.has(nb) || dist.has(nb)) continue;
          dist.set(nb, depth + 1);
          needed.delete(nb);
          if (needed.size === 0) break;
          queue.push(nb);
        }
      }
      if (needed.size > 0) return false;
    }
    return true;
  }

  private deleteCell(map: Map<string, CorridorCell>, victim: CorridorCell): void {
    map.delete(victim.key);
    this.dirty.delete(victim.key);
    const grounded = this.lastGrounded.get(victim.dim);
    if (grounded?.bucketKey === victim.key) this.lastGrounded.delete(victim.dim);
    for (let direction = 0; direction < DIRECTION_COUNT; direction += 1) {
      if ((victim.outMask & (1 << direction)) !== 0) {
        const key = edgeKey(victim.key, direction);
        this.edgeCooldownUntil.delete(key);
        this.edgeFailStreak.delete(key);
      }
    }
    this.revisionCounter += 1;
    this.pendingDeletes.set(victim.key, {
      key: { dim: victim.dim, bx: victim.bx, by: victim.by, bz: victim.bz },
      revision: this.revisionCounter,
    });
  }

  private createCell(dim: string, position: Vec3Like): CorridorCell {
    const { bx, by, bz } = corridorBucketCoords(position);
    const key = corridorBucketKey(dim, bx, by, bz);
    const cell: CorridorCell = {
      dim,
      bx,
      by,
      bz,
      key,
      anchor: clonePoint(position),
      outMask: 0,
      hits: 0,
      lastVisitedAt: 0,
      flags: 0,
      fromPriorSession: false,
      lastCountedAt: Number.NEGATIVE_INFINITY,
    };
    let map = this.dims.get(dim);
    if (map === undefined) {
      map = new Map<string, CorridorCell>();
      this.dims.set(dim, map);
    }
    // Evict *before* inserting so a freshly created cold cell can never evict
    // itself when the dimension is already full of hot buckets.
    while (map.size >= this.maxCellsPerDim) this.evictOne(dim, map);
    map.set(key, cell);
    this.pendingDeletes.delete(key);
    return cell;
  }

  private upsertCell(dim: string, position: Vec3Like): { created: boolean; cell: CorridorCell } {
    const { bx, by, bz } = corridorBucketCoords(position);
    const key = corridorBucketKey(dim, bx, by, bz);
    const existing = this.dims.get(dim)?.get(key);
    if (existing !== undefined) return { created: false, cell: existing };
    return { created: true, cell: this.createCell(dim, position) };
  }

  private evictOne(dim: string, map: Map<string, CorridorCell>): void {
    let cold: CorridorCell | null = null;
    let hotNonDoorway: CorridorCell | null = null;
    let oldest: CorridorCell | null = null;
    for (const cell of map.values()) {
      if (oldest === null || cell.lastVisitedAt < oldest.lastVisitedAt) oldest = cell;
      if (cell.hits <= 1) {
        if (cold === null || cell.lastVisitedAt < cold.lastVisitedAt) cold = cell;
      } else if ((cell.flags & CORRIDOR_FLAG_DOORWAY) === 0) {
        if (hotNonDoorway === null || cell.lastVisitedAt < hotNonDoorway.lastVisitedAt) {
          hotNonDoorway = cell;
        }
      }
    }
    const victim = cold ?? hotNonDoorway ?? oldest;
    if (victim === null) return;
    this.deleteCell(map, victim);
  }

  private countHit(cell: CorridorCell, operationId: string | undefined, observedAt: number): boolean {
    let count = false;
    if (operationId !== undefined) {
      const operation = this.operationCounts.get(operationId);
      if (operation === undefined) {
        this.operationCounts.set(operationId, { keys: new Set([cell.key]) });
        count = true;
      } else {
        // Dedupe is scoped to the operation id, not to elapsed time. Refresh the
        // bounded LRU position without splitting a long delegation's history.
        this.operationCounts.delete(operationId);
        this.operationCounts.set(operationId, operation);
        if (!operation.keys.has(cell.key)) {
          operation.keys.add(cell.key);
          count = true;
        }
      }
    } else if (observedAt - cell.lastCountedAt >= CORRIDOR_HIT_THROTTLE_MS) {
      count = true;
    }
    if (!count) return false;
    cell.hits = Math.min(CORRIDOR_HITS_SATURATION, cell.hits + 1);
    cell.lastCountedAt = observedAt;
    return true;
  }

  /** Bound per-operation dedupe memory without weakening dedupe inside an operation. */
  private pruneOperationCounts(): void {
    while (this.operationCounts.size > 1_024) {
      const first = this.operationCounts.keys().next();
      if (first.done === true) break;
      this.operationCounts.delete(first.value);
    }
  }

  private addDirectedEdge(dim: string, fromKey: string, toCell: CorridorCell): boolean {
    const fromCell = this.cellByKey(fromKey);
    if (fromCell === undefined) return false;
    const direction = directionIndex(toCell.bx - fromCell.bx, toCell.by - fromCell.by, toCell.bz - fromCell.bz);
    if (direction < 0) return false;
    const key = edgeKey(fromKey, direction);
    // Actually walking the edge revives it and clears any runtime suspension.
    this.edgeCooldownUntil.delete(key);
    this.edgeFailStreak.delete(key);
    const bit = 1 << direction;
    if ((fromCell.outMask & bit) !== 0) return false;
    fromCell.outMask |= bit;
    this.touch(fromCell);
    return true;
  }

  private touch(cell: CorridorCell): void {
    this.revisionCounter += 1;
    this.dirty.set(cell.key, this.revisionCounter);
  }

  private cellByKey(key: string): CorridorCell | undefined {
    const separator = key.indexOf('|');
    if (separator <= 0) return undefined;
    return this.dims.get(key.slice(0, separator))?.get(key);
  }

  private toRecord(cell: CorridorCell): CorridorCellRecord {
    return {
      dim: cell.dim,
      bx: cell.bx,
      by: cell.by,
      bz: cell.bz,
      anchor: { x: cell.anchor.x, y: cell.anchor.y, z: cell.anchor.z },
      outMask: cell.outMask,
      hits: cell.hits,
      lastVisitedAt: cell.lastVisitedAt,
      flags: cell.flags,
      fromPriorSession: cell.fromPriorSession,
    };
  }

  private validateRecord(record: CorridorCellRecord): void {
    assertNonEmptyString(record.dim, 'record dim');
    if (
      !Number.isInteger(record.bx)
      || !Number.isInteger(record.by)
      || !Number.isInteger(record.bz)
    ) {
      throw new Error('record bucket coordinates must be integers');
    }
    assertIntegerPosition(record.anchor, 'record anchor');
    const anchorBucket = corridorBucketCoords(record.anchor);
    if (anchorBucket.bx !== record.bx || anchorBucket.by !== record.by || anchorBucket.bz !== record.bz) {
      throw new Error('record anchor does not lie inside its bucket');
    }
    if (!Number.isSafeInteger(record.outMask) || record.outMask < 0 || record.outMask >= 1 << DIRECTION_COUNT) {
      throw new Error(`record outMask is out of range: ${String(record.outMask)}`);
    }
    if (!Number.isSafeInteger(record.hits) || record.hits < 0 || record.hits > CORRIDOR_HITS_SATURATION) {
      throw new Error(`record hits is out of range: ${String(record.hits)}`);
    }
    if (!Number.isSafeInteger(record.flags) || record.flags < 0) {
      throw new Error(`record flags is out of range: ${String(record.flags)}`);
    }
    if (!Number.isSafeInteger(record.lastVisitedAt) || record.lastVisitedAt < 0) {
      throw new Error(`record lastVisitedAt is out of range: ${String(record.lastVisitedAt)}`);
    }
  }

  private parseBucketKey(dim: string, raw: string): CorridorCellKey | null {
    if (typeof raw !== 'string' || raw.length === 0) return null;
    const prefix = `${dim}|`;
    const body = raw.startsWith(prefix) ? raw.slice(prefix.length) : raw;
    const parts = body.split(',');
    if (parts.length !== 3) return null;
    const [bxRaw, byRaw, bzRaw] = parts;
    if (!/^-?\d+$/.test(bxRaw!) || !/^-?\d+$/.test(byRaw!) || !/^-?\d+$/.test(bzRaw!)) return null;
    const bx = Number(bxRaw);
    const by = Number(byRaw);
    const bz = Number(bzRaw);
    if (![bx, by, bz].every(Number.isSafeInteger)) return null;
    return { dim, bx, by, bz };
  }

  private voxelBlockName(dim: string, x: number, y: number, z: number): string | null {
    if (this.voxelMap === null) return null;
    const view = this.voxelMap.cellAt(dim, x, y, z);
    return view.observed ? view.evidence.observation.state.name : null;
  }

  /** True when a ladder, vine, scaffolding (or buoyant block if fluid is allowed) supports a climb. */
  private hasClimbableAt(dim: string, pos: Vec3Like, allowFluid: boolean): boolean {
    const feet = this.voxelBlockName(dim, pos.x, pos.y, pos.z);
    if (feet !== null && isClimbableBlockName(feet, allowFluid)) return true;
    const head = this.voxelBlockName(dim, pos.x, pos.y + 1, pos.z);
    return head !== null && isClimbableBlockName(head, allowFluid);
  }

  /**
   * Detect a measured rise that no walk can perform: a pure vertical climb or a
   * slope steeper than 1:1. Using Manhattan horizontal span (`|dx| + |dz|`)
   * preserves normal 1:1 L-corner staircases (e.g. `dx=±1, dz=±1, dy=+2`) while
   * still rejecting pillar-ups and steeper-than-1:1 cliffs. Without an attached
   * `VoxelMap` there is no observation to contradict the measurement, and an
   * observed climbable block (or water column when `allowFluid` is true)
   * legitimises the climb.
   */
  private isImpossibleUpwardStep(
    dim: string,
    from: Vec3Like,
    to: Vec3Like,
    allowFluid = true,
  ): boolean {
    const dy = to.y - from.y;
    if (dy <= 0) return false;
    const dhManhattan = Math.abs(to.x - from.x) + Math.abs(to.z - from.z);
    if (dhManhattan > 0 && dy <= dhManhattan) return false;
    if (this.voxelMap === null) return false;
    return !this.hasClimbableAt(dim, from, allowFluid) && !this.hasClimbableAt(dim, to, allowFluid);
  }

  private applyVoxelChange(dim: string, pos: Vec3Like, kind: 'inserted' | 'changed' | 'restored', until: number): void {
    const key = bucketKeyForPosition(dim, pos);
    const name = this.voxelBlockName(dim, pos.x, pos.y, pos.z);
    if (name === null) return;
    if (isDoorwayBlockName(name)) {
      this.raiseDoorwayFlag(dim, key);
      return;
    }
    if (isBlockingBlockName(name)) {
      // A newly placed or observed solid block can obstruct feet in `key` or
      // head height for a stance at y - 1 (possibly in bucket `by - 1`).
      this.coolIncidentEdges(dim, key, until);
      const below = bucketKeyForPosition(dim, { x: pos.x, y: pos.y - 1, z: pos.z });
      if (below !== key) this.coolIncidentEdges(dim, below, until);
      return;
    }
    if (kind !== 'changed') return;
    if (isFluidBlockName(name)) {
      // Newly flowing fluid can flood `key`/`below` and remove dry floor support for `above`.
      this.coolIncidentEdges(dim, key, until);
      const below = bucketKeyForPosition(dim, { x: pos.x, y: pos.y - 1, z: pos.z });
      if (below !== key) this.coolIncidentEdges(dim, below, until);
      const above = bucketKeyForPosition(dim, { x: pos.x, y: pos.y + 1, z: pos.z });
      if (above !== key) this.coolIncidentEdges(dim, above, until);
      return;
    }
    if (isAirBlockName(name)) {
      // Mining a block to air only breaks walkability when it removes the floor
      // directly beneath a resident bucket's measured anchor. Clearing wall or
      // headroom obstructions must not lock the corridor for 60s.
      const supportedKey = bucketKeyForPosition(dim, { x: pos.x, y: pos.y + 1, z: pos.z });
      const supportedCell = this.dims.get(dim)?.get(supportedKey);
      if (
        supportedCell !== undefined
        && supportedCell.anchor.x === pos.x
        && supportedCell.anchor.z === pos.z
        && supportedCell.anchor.y === pos.y + 1
      ) {
        this.coolIncidentEdges(dim, supportedKey, until);
      }
    }
  }

  private raiseDoorwayFlag(dim: string, key: string): void {
    const cell = this.dims.get(dim)?.get(key);
    if (cell === undefined || (cell.flags & CORRIDOR_FLAG_DOORWAY) !== 0) return;
    cell.flags |= CORRIDOR_FLAG_DOORWAY;
    this.touch(cell);
  }

  private coolIncidentEdges(dim: string, key: string, until: number): void {
    const cell = this.dims.get(dim)?.get(key);
    if (cell === undefined) return;
    for (let direction = 0; direction < DIRECTION_COUNT; direction += 1) {
      if ((cell.outMask & (1 << direction)) !== 0) {
        this.edgeCooldownUntil.set(edgeKey(key, direction), until);
      }
    }
    const map = this.dims.get(dim);
    if (map === undefined) return;
    for (let direction = 0; direction < DIRECTION_COUNT; direction += 1) {
      const offset = DIRECTION_OFFSETS[direction]!;
      const neighborKey = corridorBucketKey(
        dim,
        cell.bx - offset.dx,
        cell.by - offset.dy,
        cell.bz - offset.dz,
      );
      const neighbor = map.get(neighborKey);
      if (neighbor !== undefined && (neighbor.outMask & (1 << direction)) !== 0) {
        this.edgeCooldownUntil.set(edgeKey(neighborKey, direction), until);
      }
    }
  }

  private findStartCell(dim: string, position: Vec3Like): CorridorCell | null {
    const { bx, by, bz } = corridorBucketCoords(position);
    let best: CorridorCell | null = null;
    let bestDistance = Number.POSITIVE_INFINITY;
    for (let dx = -1; dx <= 1; dx += 1) {
      for (let dy = -1; dy <= 1; dy += 1) {
        for (let dz = -1; dz <= 1; dz += 1) {
          const cell = this.dims.get(dim)?.get(corridorBucketKey(dim, bx + dx, by + dy, bz + dz));
          if (cell === undefined) continue;
          if (this.segmentBlocked(dim, position, cell.anchor)) continue;
          const distance = distance3(position, cell.anchor);
          if (distance < bestDistance) {
            best = cell;
            bestDistance = distance;
          }
        }
      }
    }
    return best;
  }

  private findEndCell(dim: string, position: Vec3Like): CorridorCell | null {
    const { bx, by, bz } = corridorBucketCoords(position);
    let best: CorridorCell | null = null;
    let bestDistance = Number.POSITIVE_INFINITY;
    for (let dx = -2; dx <= 2; dx += 1) {
      for (let dy = -2; dy <= 2; dy += 1) {
        for (let dz = -2; dz <= 2; dz += 1) {
          const cell = this.dims.get(dim)?.get(corridorBucketKey(dim, bx + dx, by + dy, bz + dz));
          if (cell === undefined) continue;
          const distance = distance3(position, cell.anchor);
          if (distance < bestDistance) {
            best = cell;
            bestDistance = distance;
          }
        }
      }
    }
    return best;
  }

  /**
   * Conservative wall check for the start snap: an observed non-door solid at
   * either body cell on the straight segment rejects the candidate. Unknown
   * cells never block; a missing map disables the check entirely.
   */
  private segmentBlocked(dim: string, from: Vec3Like, to: Vec3Like): boolean {
    if (this.voxelMap === null) return false;
    const distance = distance3(from, to);
    const steps = Math.max(1, Math.ceil(distance / 0.5));
    for (let step = 1; step < steps; step += 1) {
      const ratio = step / steps;
      const x = Math.round(from.x + (to.x - from.x) * ratio);
      const y = Math.round(from.y + (to.y - from.y) * ratio);
      const z = Math.round(from.z + (to.z - from.z) * ratio);
      for (const bodyY of [y, y + 1]) {
        const name = this.voxelBlockName(dim, x, bodyY, z);
        if (name !== null && isBlockingBlockName(name)) return true;
      }
    }
    return false;
  }

  private searchPath(
    dim: string,
    startKey: string,
    goalKey: string,
    maxHops: number,
    allowFluid: boolean,
  ): CorridorCell[] | null {
    if (startKey === goalKey) {
      const start = this.cellByKey(startKey);
      return start === undefined ? null : [start];
    }
    const goal = this.cellByKey(goalKey);
    if (goal === undefined) return null;
    const now = this.now();

    const gScore = new Map<string, number>();
    const hops = new Map<string, number>();
    const cameFrom = new Map<string, string>();
    const closed = new Set<string>();
    const queue = new MinHeap();
    gScore.set(startKey, 0);
    hops.set(startKey, 0);
    queue.push({ key: startKey, priority: this.heuristic(this.cellByKey(startKey), goal) });

    let expanded = 0;
    while (queue.size > 0) {
      const node = queue.pop();
      if (node === undefined) break;
      if (closed.has(node.key)) continue;
      if (node.key === goalKey) return this.reconstructPath(cameFrom, goalKey);
      closed.add(node.key);
      expanded += 1;
      if (expanded > DEFAULT_CORRIDOR_MAX_NODES) return null;

      const cell = this.cellByKey(node.key);
      if (cell === undefined) continue;
      const depth = hops.get(node.key) ?? 0;
      if (depth >= maxHops) continue;

      for (let direction = 0; direction < DIRECTION_COUNT; direction += 1) {
        if ((cell.outMask & (1 << direction)) === 0) continue;
        const offset = DIRECTION_OFFSETS[direction]!;
        const neighborKey = corridorBucketKey(
          dim,
          cell.bx + offset.dx,
          cell.by + offset.dy,
          cell.bz + offset.dz,
        );
        const neighbor = this.cellByKey(neighborKey);
        // An evicted neighbour is skipped lazily; no reverse-index cleanup.
        if (neighbor === undefined) continue;
        const suspension = this.edgeCooldownUntil.get(edgeKey(cell.key, direction));
        if (suspension !== undefined && suspension > now) continue;
        // A poisoned historical edge (pillar-up or bucket-anchor shift) is not walkable.
        if (this.isImpossibleUpwardStep(dim, cell.anchor, neighbor.anchor, allowFluid)) continue;

        const stepCost = distance3(cell.anchor, neighbor.anchor)
          * this.hotFactor(neighbor.hits)
          * this.staleFactor(neighbor.fromPriorSession);
        const tentative = (gScore.get(cell.key) ?? Number.POSITIVE_INFINITY) + stepCost;
        if (tentative >= (gScore.get(neighborKey) ?? Number.POSITIVE_INFINITY)) continue;
        gScore.set(neighborKey, tentative);
        hops.set(neighborKey, depth + 1);
        cameFrom.set(neighborKey, cell.key);
        queue.push({ key: neighborKey, priority: tentative + this.heuristic(neighbor, goal) });
      }
    }
    return null;
  }

  private heuristic(cell: CorridorCell | undefined, goal: CorridorCell): number {
    // The smallest possible edge factor is 0.85; using it keeps A* admissible.
    return cell === undefined ? 0 : distance3(cell.anchor, goal.anchor) * 0.85;
  }

  private hotFactor(hits: number): number {
    if (hits >= 5) return 0.85;
    if (hits >= 2) return 0.92;
    return 1;
  }

  private staleFactor(fromPriorSession: boolean): number {
    return fromPriorSession ? 1.15 : 1;
  }

  private reconstructPath(cameFrom: Map<string, string>, goalKey: string): CorridorCell[] {
    const keys: string[] = [goalKey];
    let cursor = goalKey;
    for (;;) {
      const previous = cameFrom.get(cursor);
      if (previous === undefined) break;
      keys.push(previous);
      cursor = previous;
    }
    keys.reverse();
    const cells: CorridorCell[] = [];
    for (const key of keys) {
      const cell = this.cellByKey(key);
      if (cell !== undefined) cells.push(cell);
    }
    return cells;
  }

  private thinPath(path: readonly CorridorCell[], maxSpacingMeters: number): CorridorCell[] {
    if (path.length <= 2) return [...path];
    const kept: CorridorCell[] = [path[0]!];
    let verticalSinceKeep = 0;
    let distanceSinceKeep = 0;
    for (let index = 1; index < path.length - 1; index += 1) {
      const previous = path[index - 1]!;
      const current = path[index]!;
      const next = path[index + 1]!;
      const stepDistance = distance3(previous.anchor, current.anchor);
      distanceSinceKeep += stepDistance;
      verticalSinceKeep += Math.abs(current.anchor.y - previous.anchor.y);

      const doorway = (current.flags & CORRIDOR_FLAG_DOORWAY) !== 0;
      const verticalInflection = verticalSinceKeep >= 6;
      const horizontalTurn = this.horizontalTurn(previous.anchor, current.anchor, next.anchor) >= Math.PI / 3;
      const spacing = distanceSinceKeep >= maxSpacingMeters;
      if (doorway || verticalInflection || horizontalTurn || spacing) {
        kept.push(current);
        verticalSinceKeep = 0;
        distanceSinceKeep = 0;
      }
    }
    kept.push(path[path.length - 1]!);
    return kept;
  }

  private horizontalTurn(previous: Vec3Like, current: Vec3Like, next: Vec3Like): number {
    const inX = current.x - previous.x;
    const inZ = current.z - previous.z;
    const outX = next.x - current.x;
    const outZ = next.z - current.z;
    const inLength = Math.hypot(inX, inZ);
    const outLength = Math.hypot(outX, outZ);
    if (inLength === 0 || outLength === 0) return 0;
    const cosine = (inX * outX + inZ * outZ) / (inLength * outLength);
    return Math.acos(Math.max(-1, Math.min(1, cosine)));
  }

  private isWaypointBlocked(dim: string, cell: CorridorCell, allowFluid: boolean): boolean {
    if (this.voxelMap === null) return false;
    const { x, y, z } = cell.anchor;
    for (const bodyY of [y, y + 1]) {
      const name = this.voxelBlockName(dim, x, bodyY, z);
      if (name !== null && isBodyBlocked(name, allowFluid)) return true;
    }
    // A resident floor that is now air, fixture, lava, or (on dry routes) fluid
    // cannot support the stance.
    const floorName = this.voxelBlockName(dim, x, y - 1, z);
    return floorName !== null && isFloorUnsupported(floorName, allowFluid);
  }

  /**
   * Resolve a strictly observed standable position for one corridor cell.
   * The measured anchor is never mutated: staircase buckets regularly store the
   * stance one block above the solid tread, so a blocked anchor is recovered by
   * lowering it one block or by trying the other cells of its own 2×2×2 bucket.
   * A fallback is accepted only when its feet, head and floor support are all
   * explicitly observed; unknown cells never qualify.
   */
  private resolveStandableWaypoint(dim: string, cell: CorridorCell, allowFluid: boolean): Vec3Like | null {
    if (this.voxelMap === null) return clonePoint(cell.anchor);
    if (!this.isWaypointBlocked(dim, cell, allowFluid)) return clonePoint(cell.anchor);

    const stairTread = { x: cell.anchor.x, y: cell.anchor.y - 1, z: cell.anchor.z };
    const candidates: Vec3Like[] = [stairTread];
    for (let dx = 0; dx <= 1; dx += 1) {
      for (let dy = 0; dy <= 1; dy += 1) {
        for (let dz = 0; dz <= 1; dz += 1) {
          candidates.push({
            x: cell.bx * CORRIDOR_BUCKET_SIZE + dx,
            y: cell.by * CORRIDOR_BUCKET_SIZE + dy,
            z: cell.bz * CORRIDOR_BUCKET_SIZE + dz,
          });
        }
      }
    }

    const seen = new Set<string>();
    let best: Vec3Like | null = null;
    let bestDistance = Number.POSITIVE_INFINITY;
    let bestIsStairTread = false;
    for (const candidate of candidates) {
      const key = `${candidate.x},${candidate.y},${candidate.z}`;
      if (seen.has(key)) continue;
      seen.add(key);
      if (!this.isObservedStandable(dim, candidate, allowFluid)) continue;
      const distance = distance3(cell.anchor, candidate);
      const isStairTread = candidate === stairTread;
      if (
        best === null
        || distance < bestDistance
        || (distance === bestDistance && isStairTread && !bestIsStairTread)
        || (distance === bestDistance
          && isStairTread === bestIsStairTread
          && (candidate.x - best.x || candidate.y - best.y || candidate.z - best.z) < 0)
      ) {
        best = candidate;
        bestDistance = distance;
        bestIsStairTread = isStairTread;
      }
    }
    return best === null ? null : clonePoint(best);
  }

  private isObservedStandable(dim: string, position: Vec3Like, allowFluid: boolean): boolean {
    const feet = this.voxelBlockName(dim, position.x, position.y, position.z);
    if (feet === null || isBodyBlocked(feet, allowFluid)) return false;
    const head = this.voxelBlockName(dim, position.x, position.y + 1, position.z);
    if (head === null || isBodyBlocked(head, allowFluid)) return false;
    const floor = this.voxelBlockName(dim, position.x, position.y - 1, position.z);
    return floor !== null && !isFloorUnsupported(floor, allowFluid);
  }

  private relayPlanFromPrefix(
    prefix: { waypoints: Vec3Like[]; bucketKeys: string[] } | null,
  ): CorridorRelayPlan | null {
    if (prefix === null) return null;
    return {
      waypoints: prefix.waypoints.map((point) => clonePoint(point)),
      bucketKeys: prefix.bucketKeys,
      totalHops: prefix.bucketKeys.length - 1,
      source: 'corridor_lattice',
    };
  }

  /**
   * Flood one branch over sloped buckets. Two sloped buckets are adjacent when
   * either direction of a measured edge connects them, including flat edges
   * that bridge two runs of the same staircase.
   */
  private collectSlopedComponent(
    cells: Map<string, CorridorCell>,
    slopedCells: Set<string>,
    start: CorridorCell,
    visited: Set<string>,
  ): CorridorCell[] {
    const component: CorridorCell[] = [];
    const queue: CorridorCell[] = [start];
    visited.add(start.key);
    while (queue.length > 0) {
      const cell = queue.pop()!;
      component.push(cell);
      for (let direction = 0; direction < DIRECTION_COUNT; direction += 1) {
        const offset = DIRECTION_OFFSETS[direction]!;
        const neighborKey = corridorBucketKey(
          cell.dim,
          cell.bx + offset.dx,
          cell.by + offset.dy,
          cell.bz + offset.dz,
        );
        if (!slopedCells.has(neighborKey) || visited.has(neighborKey)) continue;
        const neighbor = cells.get(neighborKey);
        if (neighbor === undefined) continue;
        const outgoing = (cell.outMask & (1 << direction)) !== 0;
        const incoming = (neighbor.outMask & (1 << OPPOSITE_DIRECTION[direction]!)) !== 0;
        if (!outgoing && !incoming) continue;
        visited.add(neighbor.key);
        queue.push(neighbor);
      }
    }
    return component;
  }

  /** Directed reachability over `outMask`; bounded to avoid quadratic reads. */
  private isDirectedReachable(startKey: string, goalKey: string): boolean | 'inconclusive' {
    if (startKey === goalKey) return true;
    const visited = new Set<string>([startKey]);
    const queue: string[] = [startKey];
    let expanded = 0;
    while (queue.length > 0) {
      const key = queue.pop()!;
      const cell = this.cellByKey(key);
      if (cell === undefined) continue;
      expanded += 1;
      if (expanded > DEFAULT_CORRIDOR_MAX_NODES) return 'inconclusive';
      for (let direction = 0; direction < DIRECTION_COUNT; direction += 1) {
        if ((cell.outMask & (1 << direction)) === 0) continue;
        const offset = DIRECTION_OFFSETS[direction]!;
        const neighborKey = corridorBucketKey(
          cell.dim,
          cell.bx + offset.dx,
          cell.by + offset.dy,
          cell.bz + offset.dz,
        );
        const neighbor = this.cellByKey(neighborKey);
        if (neighbor === undefined) continue;
        // Historical pillar-up shortcuts must not claim reachability.
        if (this.isImpossibleUpwardStep(cell.dim, cell.anchor, neighbor.anchor)) continue;
        if (neighborKey === goalKey) return true;
        if (visited.has(neighborKey)) continue;
        visited.add(neighborKey);
        queue.push(neighborKey);
      }
    }
    return false;
  }
}
