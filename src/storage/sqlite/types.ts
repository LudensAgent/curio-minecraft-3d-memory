/**
 * Public types for the SQLite voxel/facts/ledger/journal persistence entry.
 *
 * The retired history and topology domains are not part of this contract. One
 * worker owns the committed voxel sections, the world-scoped ledger, the
 * append-only journal, and the semantic facts domain; `checkpoint()` is the
 * only explicit save trigger.
 *
 * `LegacyStoreSummary` is the sole remnant of the old route tables: a read-only
 * count/marker projection. The worker never writes those tables and never
 * restores their data.
 */

import type { ActionRecord } from '../../navigation/types.js';
import type { CorridorCellKey, CorridorCellRecord, CorridorLattice, CorridorLatticeOptions } from '../../navigation/corridor-lattice.js';
import type { Observation, ObservationGap } from '../../observation/types.js';
import type {
  FactCheckpointSnapshot,
  FactMigrationState,
  FactStore,
} from '../../facts/types.js';
import type { LedgerDelta, LedgerStore } from './ledger.js';
import type { Vec3Like } from '../../types.js';
import type { SectionKey } from '../../voxel/section.js';
import type {
  ResidencyLimits,
  ResolvedResidencyLimits,
  SectionResidencyInfo,
  UnloadSectionsResult,
  VoxelDirectoryEntry,
  VoxelDirectoryPage,
  VoxelDirectorySummary,
} from '../../voxel/residency.js';
import type { VoxelCheckpointSnapshot, VoxelSectionSnapshot } from '../../voxel/snapshot.js';
import type { VoxelMap, VoxelMapOptions } from '../../voxel/voxel-map.js';

/** Lifecycle of a persistence session. */
export type SessionLifecycle = 'open' | 'closing' | 'closed';

/** Distinct persistence failure modes. Thrown as `PersistenceError`. */
export type PersistenceErrorKind =
  | 'busy'
  | 'closing'
  | 'closed'
  | 'capacity'
  | 'invalid_argument'
  | 'sql'
  | 'worker_start'
  | 'worker_communication'
  | 'timeout_unconfirmed'
  | 'timeout'
  | 'schema'
  | 'data'
  /** A replay used an already-recorded scoped id with a different canonical payload. */
  | 'conflict';

/** A typed persistence failure. `kind` is machine-readable; `message` is for humans. */
export class PersistenceError extends Error {
  readonly kind: PersistenceErrorKind;

  constructor(kind: PersistenceErrorKind, message: string) {
    super(message);
    this.name = 'PersistenceError';
    this.kind = kind;
  }
}

/** Bounded snapshot capacity limits. These are implementation capacities, not game rules. */
export interface SnapshotLimits {
  /** Maximum voxel sections captured in one checkpoint. Default 10000. */
  maxVoxelSections?: number;
  /** Maximum observed voxel cells (evidence entries) captured in one checkpoint. Default 1_000_000. */
  maxObservedCells?: number;
  /** Maximum total palette entries across all voxel sections. Default 200_000. */
  maxPaletteEntries?: number;
  /** Maximum total serialized snapshot size in bytes (string + nested data). Default 64 MiB. */
  maxBytes?: number;
  /** Maximum place + resource + container records in the facts domain. Default 200_000. */
  maxFacts?: number;
  /** Maximum canonical JSON bytes of the facts-domain capture. Default 32 MiB. */
  maxFactBytes?: number;
}

/** `SnapshotLimits` with every default resolved. Shared with the worker for load/write bounds. */
export interface ResolvedSnapshotLimits {
  maxVoxelSections: number;
  maxObservedCells: number;
  maxPaletteEntries: number;
  maxBytes: number;
  maxFacts: number;
  maxFactBytes: number;
}

export const DEFAULT_SNAPSHOT_LIMITS: ResolvedSnapshotLimits = {
  maxVoxelSections: 10_000,
  maxObservedCells: 1_000_000,
  maxPaletteEntries: 200_000,
  maxBytes: 64 * 1024 * 1024,
  maxFacts: 200_000,
  maxFactBytes: 32 * 1024 * 1024,
};

/**
 * Bounded capacities for the append-only event/action journal. These are storage
 * capacities, not game rules. Journal bytes count canonical UTF-8 JSON payload
 * bytes (SQL framing/index overhead is excluded).
 */
export interface JournalLimits {
  /** Maximum accepted but not yet ACK-confirmed records across actions + events. Default 10000. */
  maxPendingRecords?: number;
  /** Maximum accepted but not yet ACK-confirmed canonical payload bytes. Default 16 MiB. */
  maxPendingBytes?: number;
  /** Maximum canonical payload bytes of one record. Default 1 MiB. */
  maxRecordBytes?: number;
  /** Maximum element count of any array nested in one record. Default 100000. */
  maxRecordArrayLength?: number;
  /** Maximum nesting depth of one record. Default 32. */
  maxRecordDepth?: number;
  /** Maximum records sent in one checkpoint. Default 1000. */
  maxBatchRecords?: number;
  /** Maximum canonical payload bytes sent in one checkpoint. Default 8 MiB. */
  maxBatchBytes?: number;
  /** Maximum committed action + event rows per world. Default 1_000_000. */
  maxCommittedRecords?: number;
  /** Maximum committed canonical payload bytes per world. Default 512 MiB. */
  maxCommittedBytes?: number;
  /** Maximum rows returned by one journal query page. Default 200. */
  maxPageRecords?: number;
  /** Maximum decoded payload bytes returned by one journal query page. Default 1 MiB. */
  maxPageBytes?: number;
}

/** `JournalLimits` with every default resolved. */
export interface ResolvedJournalLimits {
  maxPendingRecords: number;
  maxPendingBytes: number;
  maxRecordBytes: number;
  maxRecordArrayLength: number;
  maxRecordDepth: number;
  maxBatchRecords: number;
  maxBatchBytes: number;
  maxCommittedRecords: number;
  maxCommittedBytes: number;
  maxPageRecords: number;
  maxPageBytes: number;
}

export const DEFAULT_JOURNAL_LIMITS: ResolvedJournalLimits = {
  maxPendingRecords: 10_000,
  maxPendingBytes: 16 * 1024 * 1024,
  maxRecordBytes: 1024 * 1024,
  maxRecordArrayLength: 100_000,
  maxRecordDepth: 32,
  maxBatchRecords: 1_000,
  maxBatchBytes: 8 * 1024 * 1024,
  maxCommittedRecords: 1_000_000,
  maxCommittedBytes: 512 * 1024 * 1024,
  maxPageRecords: 200,
  maxPageBytes: 1024 * 1024,
};

/** Resolve optional journal limits with every default filled and relationally validated. */
export function resolveJournalLimits(options: JournalLimits | undefined): ResolvedJournalLimits {
  const limits: ResolvedJournalLimits = { ...DEFAULT_JOURNAL_LIMITS };
  if (options === undefined) return limits;
  const keys = [
    'maxPendingRecords',
    'maxPendingBytes',
    'maxRecordBytes',
    'maxRecordArrayLength',
    'maxRecordDepth',
    'maxBatchRecords',
    'maxBatchBytes',
    'maxCommittedRecords',
    'maxCommittedBytes',
    'maxPageRecords',
    'maxPageBytes',
  ] as const;
  for (const key of keys) {
    const value = options[key];
    if (value === undefined) continue;
    if (!Number.isSafeInteger(value) || value < 1) {
      throw new PersistenceError('invalid_argument', `${key} must be a positive safe integer: ${String(value)}`);
    }
    limits[key] = value;
  }
  if (limits.maxRecordBytes > limits.maxPendingBytes) {
    throw new PersistenceError(
      'invalid_argument',
      `maxRecordBytes (${limits.maxRecordBytes}) must not exceed maxPendingBytes (${limits.maxPendingBytes})`,
    );
  }
  if (limits.maxRecordBytes > limits.maxBatchBytes) {
    throw new PersistenceError(
      'invalid_argument',
      `maxRecordBytes (${limits.maxRecordBytes}) must not exceed maxBatchBytes (${limits.maxBatchBytes})`,
    );
  }
  return limits;
}

/**
 * Logical placement ledger (design §9, §9.1).
 *
 * `key` is the canonical `worldId:dim:x,y,z` for attributed records. Legacy
 * placement data has only `x,y,z`, so records whose world/dimension cannot be
 * proven are kept as unattributed history with a null scope and their original
 * source key — they are never projected into a live world.
 */
export interface PlacedBlockRecord {
  key: string;
  /** Owning world. Null only for a raw schema row opened outside a world-bound ledger. */
  worldId: string | null;
  /**
   * Dimension, or null for a legacy placement whose sidecar did not record one.
   * The owning world remains known; dimension-scoped queries do not match these.
   */
  dim: string | null;
  /** Integer grid position. */
  pos: Vec3Like;
  name: string;
  /**
   * Legacy LRU serial. It increases when a block is placed or looked up; it is
   * **not** a placement time or an observation time and is never decayed.
   */
  lruAt: number;
  source: 'legacy' | 'live';
}

/** One chunk visit counter. `key` is `worldId:dim:cx:cz`. */
export interface ChunkVisitRecord {
  key: string;
  worldId: string;
  dim: string;
  cx: number;
  cz: number;
  count: number;
  source: 'legacy' | 'live';
}

/**
 * Raw orientation label of one portal crossing. Legacy travel files do not
 * distinguish outbound and return crossings, so imported records stay
 * `unclassified`; a return is proven by the reverse crossing, not relabeled.
 */
export type PortalTraversalDirection = 'outbound' | 'return' | 'unclassified';

export type PortalTraversalKind = 'traversal' | 'gateway';

/** Raw endpoint evidence as observed at the time of the crossing. */
export interface PortalEndpointEvidence {
  id: string;
  worldId: string;
  dim: string;
  pos: Vec3Like;
  kind: 'nether_portal' | 'end_portal' | 'end_gateway';
  portalObserved: boolean;
  observedAt: number;
}

/**
 * One raw portal/gateway crossing. All identity, session, observation-id and time
 * fields are preserved verbatim; `fromEndpoint`/`toEndpoint` keep the endpoint
 * evidence that was present when the crossing was recorded. `returnVerified` is
 * derived from a reverse crossing and is never stored as current truth.
 */
export interface PortalTraversalRecord {
  /** Deterministic canonical id derived from the raw crossing fields. */
  id: string;
  /** Proven endpoint world, or null when the legacy evidence does not locate one. */
  worldId: string | null;
  kind: PortalTraversalKind;
  direction: PortalTraversalDirection;
  fromId: string;
  toId: string;
  ts: number;
  fromSession: string;
  toSession: string;
  fromObservation: number;
  toObservation: number;
  fromEndpoint: PortalEndpointEvidence | null;
  toEndpoint: PortalEndpointEvidence | null;
  source: 'legacy' | 'live';
}

/** Full placement/visit/portal ledger for one world, as captured by a checkpoint. */
export interface LedgerSnapshot {
  worldId: string;
  /** Ascending `lruAt` (oldest first); `lruAt` values are preserved verbatim. */
  placed: PlacedBlockRecord[];
  /** Deterministic key order. */
  visits: ChunkVisitRecord[];
  /** Ascending `ts`, then canonical id. */
  traversals: PortalTraversalRecord[];
}

/**
 * Storage capacities for the ledger batch. These are implementation limits, not
 * game rules, and are enforced before a checkpoint is sent and again inside the
 * worker transaction.
 */
export interface LedgerLimits {
  /** Maximum placed records for one world. Default 50000. */
  maxPlacedBlocks?: number;
  /** Maximum chunk visit records for one world. Default 200000. */
  maxChunkVisits?: number;
  /** Maximum portal traversal records for one world. Default 5000. */
  maxPortalTraversals?: number;
  /** Maximum canonical JSON bytes of one endpoint evidence payload. Default 64 KiB. */
  maxEndpointBytes?: number;
  /** Maximum canonical JSON bytes of the whole ledger snapshot. Default 8 MiB. */
  maxBytes?: number;
}

/** `LedgerLimits` with every default resolved. */
export interface ResolvedLedgerLimits {
  maxPlacedBlocks: number;
  maxChunkVisits: number;
  maxPortalTraversals: number;
  maxEndpointBytes: number;
  maxBytes: number;
}

export const DEFAULT_LEDGER_LIMITS: ResolvedLedgerLimits = {
  maxPlacedBlocks: 50_000,
  maxChunkVisits: 200_000,
  maxPortalTraversals: 5_000,
  maxEndpointBytes: 64 * 1024,
  maxBytes: 8 * 1024 * 1024,
};

/** Resolve optional ledger limits with every default filled and validated. */
export function resolveLedgerLimits(options: LedgerLimits | undefined): ResolvedLedgerLimits {
  const limits: ResolvedLedgerLimits = { ...DEFAULT_LEDGER_LIMITS };
  if (options === undefined) return limits;
  const keys = ['maxPlacedBlocks', 'maxChunkVisits', 'maxPortalTraversals', 'maxEndpointBytes', 'maxBytes'] as const;
  for (const key of keys) {
    const value = options[key];
    if (value === undefined) continue;
    if (!Number.isSafeInteger(value) || value < 1) {
      throw new PersistenceError('invalid_argument', `${key} must be a positive safe integer: ${String(value)}`);
    }
    limits[key] = value;
  }
  if (limits.maxEndpointBytes > limits.maxBytes) {
    throw new PersistenceError(
      'invalid_argument',
      `maxEndpointBytes (${limits.maxEndpointBytes}) must not exceed maxBytes (${limits.maxBytes})`,
    );
  }
  return limits;
}

/**
 * The explicit event vocabulary accepted by the journal. This is deliberately a
 * closed union rather than an arbitrary JSON blob: every variant names the
 * original evidence and scope it rests on.
 */
export type SpatialEvent =
  | {
      kind: 'observed_cell_change';
      /** Caller-supplied stable id, unique within (worldId, sessionId). */
      id: string;
      /** Real time the change observation was acquired, preserved verbatim. */
      observedAt: number;
      worldId: string;
      dim: string;
      sessionId: string;
      pos: Vec3Like;
      /**
       * The actual previous observation, when one was retained. Absence means the
       * prior cell state is unknown — never that it was air.
       */
      previous?: Observation;
      /** The actual new observation that established this change. Required. */
      current: Observation;
      /** Only a confirmed own-action attribution; never inferred from time proximity. */
      actionId?: string;
    }
  | {
      /** Important traversability reclassification for one cell (design §9). */
      kind: 'cell_blocked' | 'cell_cleared' | 'cell_revalidated';
      /** Caller-supplied stable id, unique within (worldId, sessionId). */
      id: string;
      /** Real time the evidence was acquired, preserved verbatim. */
      observedAt: number;
      worldId: string;
      dim: string;
      sessionId: string;
      pos: Vec3Like;
      /** The actual observation that established this classification. Required. */
      evidence: Observation;
      /**
       * The previous observation when one was retained. Absence means the prior
       * cell state is unknown — never that it was air.
       */
      previous?: Observation;
      /** Only a confirmed own-action attribution; never inferred from time proximity. */
      actionId?: string;
    }
  | {
      kind: 'observation_gap';
      id: string;
      /** Real time the gap started or was observed, preserved verbatim. */
      observedAt: number;
      worldId: string;
      dim: string;
      sessionId: string;
      reason: ObservationGap['reason'] | 'disconnected' | 'paused' | 'scope_changed' | 'not_ready';
      /** Present only when the gap concerns one specific cell. */
      pos?: Vec3Like;
    };

export type SpatialEventKind = SpatialEvent['kind'];

/** Result of a synchronous, unsaved journal acceptance. */
export interface JournalAcceptResult {
  accepted: true;
  /** True when an identical scoped record was already pending (no quota consumed). */
  duplicate: boolean;
  /** Local journal revision after this call (not a save confirmation). */
  revision: number;
  pendingRecords: number;
  pendingBytes: number;
}

/** Atomic batch input for `journal.recordBatch`. */
export interface JournalBatchInput {
  actions?: readonly ActionRecord[];
  events?: readonly SpatialEvent[];
}

/** Result of an atomic batch acceptance. */
export interface JournalBatchAcceptResult {
  /** Newly accepted records (duplicates are excluded). */
  accepted: number;
  /** Identical duplicates already pending or repeated within the batch. */
  duplicates: number;
  revision: number;
  pendingRecords: number;
  pendingBytes: number;
}

/**
 * Bounded snapshot of caller-accepted records not yet confirmed by a checkpoint
 * ACK, for explicit recovery. Entries are isolated copies; mutating them cannot
 * change the session's pending queue.
 */
export interface PendingJournalSnapshot {
  revision: number;
  actions: ActionRecord[];
  events: SpatialEvent[];
  bytes: number;
}

/** Exact scoped ids to withdraw from the pending queue. */
export interface JournalWithdrawalSelector {
  actions?: readonly { sessionId: string; id: string }[];
  events?: readonly { sessionId: string; id: string }[];
}

/** Result of an explicit pending withdrawal. Committed rows are never touched. */
export interface JournalWithdrawalResult {
  withdrawn: {
    actions: ActionRecord[];
    events: SpatialEvent[];
  };
  missing: { kind: 'action' | 'event'; sessionId: string; id: string }[];
  revision: number;
  pendingRecords: number;
  pendingBytes: number;
}

/** Common filters/bounds for committed journal pages. */
export interface JournalQueryBase {
  /** Exact dimension filter. */
  dim?: string;
  /** Exact original sessionId filter. */
  sessionId?: string;
  /**
   * Page row bound; must not exceed the resolved maxPageRecords (larger values are
   * rejected with `invalid_argument`, never clamped).
   */
  maxRecords?: number;
  /**
   * Page decoded-payload byte bound; must not exceed the resolved maxPageBytes
   * (larger values are rejected with `invalid_argument`, never clamped).
   */
  maxBytes?: number;
  /** Opaque continuation from a previous page. */
  cursor?: string;
}

export interface ActionJournalQuery extends JournalQueryBase {
  /** Exact action record id filter. */
  actionId?: string;
}

export interface EventJournalQuery extends JournalQueryBase {
  /** Exact spatial event id filter. */
  eventId?: string;
  /** Exact event variant filter. */
  kind?: SpatialEventKind;
}

/** One stable-insertion-order page of committed journal records. */
export interface JournalPage<T> {
  records: T[];
  /** Continuation, or null when this is the last page. */
  nextCursor: string | null;
  hasMore: boolean;
}

/** Synchronous pending-journal API exposed as `session.journal`. */
export interface JournalController {
  recordAction(record: ActionRecord): JournalAcceptResult;
  recordEvent(event: SpatialEvent): JournalAcceptResult;
  recordBatch(batch: JournalBatchInput): JournalBatchAcceptResult;
  readPending(): PendingJournalSnapshot;
  withdraw(selector: JournalWithdrawalSelector): JournalWithdrawalResult;
}

/** Default bound for every worker operation timeout. */
export const DEFAULT_TIMEOUT_MS = 30_000;

/**
 * Fixed byte cost of the outer voxel snapshot envelope (`{"worldId":…,"sections":[
 * …]}`), excluding the JSON-escaped `worldId` value and inter-section commas.
 */
export const VOXEL_FRAME_BYTES = 30;

/** How a combined spatial session loads voxel sections at open. */
export type VoxelLoading = 'eager' | 'manual';

/** Row counts of one world's retired history/topology domains, read at open. */
export interface LegacyStoreSummary {
  fragments: number;
  traversals: number;
  nodes: number;
  edges: number;
  /** Whether the older cutover marker node (`curio:migration`) exists for this world. */
  migrationMarker: boolean;
}

/** Options for `openSpatialSession`. */
export interface OpenSpatialSessionOptions {
  /** Absolute path to the SQLite database file. Required. */
  databasePath: string;
  /** The world this session persists. Required. */
  worldId: string;
  voxelOptions?: VoxelMapOptions;
  snapshotLimits?: SnapshotLimits;
  /**
   * Per-checkpoint voxel dirty-batch byte cap. Defaults to `snapshotLimits.maxBytes`.
   * A smaller value makes each checkpoint commit a bounded dirty prefix; remaining
   * dirty sections stay pending and require a later checkpoint.
   */
  voxelBatchMaxBytes?: number;
  /** Bounded journal capacities. Defaults are in `DEFAULT_JOURNAL_LIMITS`. */
  journalLimits?: JournalLimits;
  /** Bounded placement/visit/portal ledger capacities. Defaults are in `DEFAULT_LEDGER_LIMITS`. */
  ledgerLimits?: LedgerLimits;
  /**
   * Explicit Minecraft game version the caller is writing under. It is forwarded
   * to every checkpoint and recorded on the committed voxel rows and checkpoint
   * row. When omitted, checkpoints record `'unknown'` — never a guessed version.
   */
  gameVersion?: string;
  /**
   * Voxel loading mode. `eager` (default) restores every committed section into
   * memory at open. `manual` reads only the committed section directory at open
   * and requires explicit `loadSections`.
   */
  voxelLoading?: VoxelLoading;
  /** Working-set bounds used when `voxelLoading` is `manual`. */
  residencyLimits?: ResidencyLimits;
  /** Bound for worker open/checkpoint/close/flush waits. Default 30000 ms. */
  timeoutMs?: number;
  /** Options for the disposable measured corridor lattice. */
  corridorOptions?: CorridorLatticeOptions;
}

/** Result of `SpatialSession.loadSections`. */
export interface LoadSectionsResult {
  /** Sections that were loaded (and are now resident). */
  loaded: SectionKey[];
  /** Requested sections with no committed record. */
  missing: SectionKey[];
}

/** Why one requested key was not pruned. */
export type PruneRejectionReason = 'resident' | 'dirty' | 'pinned' | 'not_found';

/** Max sections accepted by one `pruneSections` call (session and worker share it). */
export const MAX_PRUNE_SECTIONS = 512;

/** Result of `SpatialSession.pruneSections`. */
export interface PruneSectionsResult {
  /** Committed sections whose rows were removed. */
  deleted: SectionKey[];
  /** Requested keys left untouched, with the reason. */
  rejected: { key: SectionKey; reason: PruneRejectionReason }[];
  /** Authoritative committed directory totals after the prune. */
  totals: VoxelDirectorySummary;
}

/** First resource whose source-cell version could not be confirmed on disk. */
export interface FactSourceGap {
  resourceId: string;
  reason: 'source_unobserved' | 'source_version_mismatch';
  expectedVersion: number;
  actualVersion?: number;
}

/** Result of a successful combined spatial checkpoint. */
export interface SpatialCheckpointResult {
  checkpointId: string;
  worldId: string;
  voxelRevision: number;
  /**
   * The exact journal revision captured for this checkpoint and confirmed by its
   * ACK. A batch truncated by `maxBatchRecords`/`maxBatchBytes` reports only the
   * captured prefix, never the latest local queue revision.
   */
  journalRevision: number;
  /** Ledger revision captured and committed with this checkpoint. */
  ledgerRevision: number;
  /** Latest confirmed facts revision; unchanged when this batch defers facts. */
  factsRevision: number;
  /** Whether this checkpoint actually committed a captured facts domain. */
  factsCommitted: boolean;
  /** Facts remain pending when a referenced source version is not yet committed. */
  factsDeferred?: FactSourceGap;
}

/**
 * Snapshot of a spatial session's persistence state. Each domain reports its own
 * current and confirmed revisions and its own restore baseline.
 */
export interface SpatialPersistenceState {
  lifecycle: SessionLifecycle;
  voxelRevision: number;
  confirmedVoxelRevision: number;
  /** True when any domain's current revision leads its confirmed revision. */
  dirty: boolean;
  /** Voxel restore baseline checkpoint id (null when voxel has never been saved). */
  voxelBaselineCheckpointId: string | null;
  /** Local journal revision (acceptances/withdrawals); not a save confirmation. */
  journalRevision: number;
  /** Journal revision confirmed by the last committed journal checkpoint. */
  confirmedJournalRevision: number;
  /** Journal restore baseline checkpoint id (null when no journal baseline exists). */
  journalBaselineCheckpointId: string | null;
  /**
   * Minecraft game version recorded on the voxel baseline this session restored
   * from, updated whenever a checkpoint that writes voxel rows is confirmed.
   * `'unknown'` means the baseline rows never recorded a version; null before any
   * voxel baseline exists.
   */
  restoredGameVersion: string | null;
  /** Local placement/visit/portal ledger revision (not a save confirmation). */
  ledgerRevision: number;
  /** Ledger revision confirmed by the last committed checkpoint. */
  confirmedLedgerRevision: number;
  /** Ledger restore baseline checkpoint id (null when no ledger baseline exists). */
  ledgerBaselineCheckpointId: string | null;
  /** Local semantic-facts revision (not a save confirmation). */
  factsRevision: number;
  /** Facts revision confirmed by the last committed checkpoint. */
  confirmedFactsRevision: number;
  /** Facts-domain restore baseline checkpoint id (null when never saved). */
  factsBaselineCheckpointId: string | null;
  /**
   * Facts-domain migration/version record from the same persistence authority.
   * `committed` is false when this world has never written the facts domain.
   */
  factsMigration: FactMigrationState;
  /** Accepted but not yet ACK-confirmed journal records. */
  pendingJournalRecords: number;
  /** Accepted but not yet ACK-confirmed canonical payload bytes. */
  pendingJournalBytes: number;
  /** Committed journal rows for this world. */
  committedJournalRecords: number;
  /** Committed canonical payload bytes for this world. */
  committedJournalBytes: number;
  /** Last checkpoint id confirmed this session (null until the first one). */
  lastConfirmedCheckpointId: string | null;
  /** Checkpoint id currently in flight (null when none). */
  inFlightCheckpointId: string | null;
  /** Checkpoint id whose commit confirmation was lost (timeout/unconfirmed), if any. */
  unconfirmedCheckpointId: string | null;
  lastError: PersistenceError | null;
}

/** The spatial persistence session handed to the caller by `openSpatialSession`. */
export interface SpatialSession {
  /** Explicit host migration receipt; saving facts alone does not establish it. */
  readonly legacyFactsMigrationVersion: number;
  /** Counts/marker of the retired history/topology rows, read at open as metadata only. */
  readonly legacyStoreSummary: LegacyStoreSummary;
  readonly voxel: VoxelMap;
  /**
   * Disposable measured corridor lattice derived from grounded walking
   * transitions. Clearing it never changes voxel truth.
   */
  readonly corridor: CorridorLattice;
  /** World-scoped placement, chunk-visit and portal-crossing ledger. */
  readonly ledger: LedgerStore;
  /**
   * Semantic place/resource/container facts. Synchronous reads and writes are
   * authoritative immediately; `checkpoint()` persists the captured revision.
   */
  readonly facts: FactStore;
  /** Facts-domain migration/version record restored from the same database. */
  readonly factsMigration: FactMigrationState;
  /** How voxel sections are loaded at open (`eager` or `manual`). */
  readonly voxelLoading: VoxelLoading;
  /** The resolved working-set bounds used by the manual residency mode. */
  readonly residencyLimits: ResolvedResidencyLimits;
  /** The session lifecycle (`open` / `closing` / `closed`). */
  readonly lifecycle: SessionLifecycle;
  /** True while a checkpoint, section load, working-set operation or journal query is in flight. */
  readonly busy: boolean;
  /** Synchronous acceptance into the bounded pending journal; acceptance is not a save. */
  readonly journal: JournalController;
  /**
   * Capture and commit voxel state + the pending journal batch + the ledger and
   * facts domains in one transaction. Journal rows are append-only; an empty
   * batch never clears previously committed journal facts.
   */
  checkpoint(options?: { deadlineMs?: number; completeLegacyFactsMigration?: boolean }): Promise<SpatialCheckpointResult>;
  getPersistenceState(): SpatialPersistenceState;
  /** Bounded, read-only page of committed action records (insertion order). */
  queryActions(query?: ActionJournalQuery): Promise<JournalPage<ActionRecord>>;
  /** Bounded, read-only page of committed spatial events (insertion order). */
  queryEvents(query?: EventJournalQuery): Promise<JournalPage<SpatialEvent>>;
  /** Wait only for an already-accepted checkpoint; never captures new memory changes. */
  flush(): Promise<FlushResult>;
  /** Stop accepting writes and shut the persistence channel down within a bounded time. */
  close(): Promise<CloseResult>;
  /** Residency of one section (manual mode); mirrors `VoxelMap.sectionResidency`. */
  sectionResidency(key: SectionKey): SectionResidencyInfo;
  /**
   * Worker-backed page of committed directory metadata. No full directory is
   * materialized in memory; each call reads only one `seq > after` page.
   */
  directoryPage(options?: { after?: number; limit?: number }): Promise<VoxelDirectoryPage>;
  /** Cheap read-only committed directory totals (manual mode; zeros in eager). */
  voxelDirectoryStats(): VoxelDirectorySummary;
  /**
   * Remove committed, currently non-resident sections (manual loading only).
   * Never touches resident or pinned sections; the returned totals are the
   * worker's authoritative committed counts after the delete.
   */
  pruneSections(keys: readonly SectionKey[]): Promise<PruneSectionsResult>;
  /** Explicitly load committed sections into memory (manual mode only). */
  loadSections(keys: readonly SectionKey[]): Promise<LoadSectionsResult>;
  /**
   * Bounded read: decode the requested committed sections *without* installing them,
   * returning their snapshots and their exact resident cost.
   */
  measureSections(keys: readonly SectionKey[]): Promise<MeasureSectionsResult>;
  /** Install already-measured section snapshots into the resident working set. */
  installSections(sections: readonly VoxelSectionSnapshot[]): SectionKey[];
  /** Safely unload resident sections; rejects pinned/dirty/uncommitted with reasons. */
  unloadSections(keys: readonly SectionKey[]): UnloadSectionsResult;
  /** Acquire a bounded pin lease; pass its token to `releasePins` to drop it. */
  pinSections(keys: readonly SectionKey[]): { token: string; keys: SectionKey[] };
  /** Release pin leases by token; releasing an unknown token is a no-op. */
  releasePins(tokens: readonly string[]): void;
  /**
   * Drop every corridor bucket in memory and delete this world's committed
   * corridor rows. Voxel sections and the other domains are untouched.
   */
  clearCorridorLattice(): Promise<void>;
  /**
   * Acquire the session-wide operation gate shared by every working-set manager and
   * the direct load/checkpoint entries. Throws `PersistenceError('busy')` when any
   * operation is already in flight. Call `releaseWorkingSetOperation` in a finally.
   */
  acquireWorkingSetOperation(): void;
  /** Release the session-wide operation gate. */
  releaseWorkingSetOperation(): void;
}

/** Result of `SpatialSession.measureSections` (bounded decode without install). */
export interface MeasureSectionsResult {
  /** Decoded snapshots for the requested keys that had a committed record. */
  sections: VoxelSectionSnapshot[];
  /** Requested keys with no committed record. */
  missing: SectionKey[];
  /** Exact resident working-set cost of `sections` (same billing as install). */
  residentBytes: number;
}

/** Result of `flush()`. */
export interface FlushResult {
  /** Whether there was an in-flight checkpoint at flush time. */
  pending: boolean;
  /** Whether the awaited checkpoint (if any) committed. */
  completed: boolean;
  /** Whether the memory revisions still lead the confirmed checkpoint. */
  dirty: boolean;
  error: PersistenceError | null;
}

/** Result of `close()`. */
export interface CloseResult {
  /** Whether the persistence channel closed cleanly. */
  completed: boolean;
  /** Last checkpoint id confirmed this session (null if none). */
  lastConfirmedCheckpointId: string | null;
  /** Whether an accepted request was left unconfirmed (failed/timed out). */
  unconfirmedRequest: boolean;
  /** Whether memory revisions still lead the confirmed checkpoint. */
  dirty: boolean;
  error: PersistenceError | null;
}

/**
 * How a checkpoint persists voxel state.
 *
 * - `full`: complete replacement — delete all of this world's sections, then insert
 *   the full set. Used to establish the first voxel save baseline.
 * - `incremental`: upsert only the included sections, leaving all others untouched.
 *   An empty `sections` array means "no voxel change", never "clear the voxel data".
 * - `none`: legacy wire value; new sessions never send it.
 */
export type VoxelSaveMode = 'none' | 'full' | 'incremental';

/**
 * How a checkpoint persists the journal.
 *
 * - `none`: never touches journal rows or the journal baseline.
 * - `append`: appends the captured batch and records a new journal baseline revision.
 *   An empty batch is valid and never deletes committed rows.
 */
export type JournalSaveMode = 'none' | 'append';

/** Wire request messages sent from the session to the worker. */
export type WorkerRequest =
  | {
      type: 'open';
      requestId: number;
      databasePath: string;
      worldId: string;
      limits: ResolvedSnapshotLimits;
      journalLimits: ResolvedJournalLimits;
      /** How voxel sections are loaded at open. */
      voxelLoading: VoxelLoading;
      /** Bounded ledger capacities. */
      ledgerLimits?: ResolvedLedgerLimits;
    }
  | {
      type: 'directory_page';
      requestId: number;
      worldId: string;
      after?: number;
      limit: number;
    }
  | {
      type: 'checkpoint';
      requestId: number;
      checkpointId: string;
      worldId: string;
      /** How this checkpoint persists voxel state (full / incremental). */
      voxelMode: VoxelSaveMode;
      voxelRevision: number;
      /** The full set for `full`, the changed set for `incremental`; ignored for `none`. */
      voxelSnapshot: VoxelCheckpointSnapshot;
      /** How this checkpoint persists the journal. */
      journalMode: JournalSaveMode;
      /** Local journal revision captured with this batch. */
      journalRevision: number;
      /** Captured pending records, in acceptance order (may be empty). */
      journalBatch: { actions: ActionRecord[]; events: SpatialEvent[] };
      /**
       * Ledger persistence mode. `none` never touches ledger rows; `full` replaces
       * this world's ledger rows in the same transaction; `delta` upserts/removes
       * only the changed rows.
       */
      ledgerMode?: 'none' | 'full' | 'delta';
      /** Captured ledger revision. */
      ledgerRevision?: number;
      /** Complete world-scoped ledger snapshot for `full`. */
      ledgerSnapshot?: LedgerSnapshot;
      /** Changed placed/visit rows plus new portal crossings for `delta`. */
      ledgerDelta?: LedgerDelta;
      /**
       * Facts persistence mode. `none` never touches the facts domain; `full`
       * replaces this world's place/resource/container rows in the same transaction.
       */
      factsMode?: 'none' | 'full';
      /** Commit an offline migration receipt in the same transaction as its facts. */
      completeLegacyFactsMigration?: boolean;
      /** Captured local facts revision. */
      factsRevision?: number;
      /** Complete world-scoped facts capture for `full`. */
      factsSnapshot?: FactCheckpointSnapshot;
      /**
       * Explicit Minecraft game version this checkpoint's voxel rows were written
       * under, supplied by the caller (never guessed by the worker).
       */
      gameVersion?: string;
      /**
       * Corridor lattice persistence mode. `none` never touches lattice rows;
       * `delta` upserts the changed buckets and deletes the evicted/cleared ones
       * in the same transaction.
       */
      corridorMode?: 'none' | 'delta';
      /** Captured corridor lattice revision. */
      corridorRevision?: number;
      /** Changed and deleted lattice rows for `delta`. */
      corridorBatch?: { upserts: CorridorCellRecord[]; deletes: CorridorCellKey[] };
    }
  | {
      type: 'load_sections';
      requestId: number;
      worldId: string;
      /** Distinct section coordinates to load. */
      keys: { dim: string; cx: number; cz: number; sy: number }[];
    }
  | {
      type: 'prune_sections';
      requestId: number;
      worldId: string;
      /** Distinct committed section keys to delete. */
      keys: { dim: string; cx: number; cz: number; sy: number }[];
    }
  | {
      type: 'query_actions';
      requestId: number;
      worldId: string;
      /** Exclusive insertion-sequence cursor; 0 starts at the beginning. */
      afterSeq: number;
      maxRecords: number;
      maxBytes: number;
      dim?: string;
      sessionId?: string;
      actionId?: string;
    }
  | {
      type: 'query_events';
      requestId: number;
      worldId: string;
      afterSeq: number;
      maxRecords: number;
      maxBytes: number;
      dim?: string;
      sessionId?: string;
      eventId?: string;
      kind?: SpatialEventKind;
    }
  | { type: 'close'; requestId: number };

/** Wire response messages sent from the worker to the session. */
export type WorkerResponse =
  | {
      type: 'open_ok';
      requestId: number;
      /** Voxel baseline checkpoint id, or null when voxel has never been saved. */
      voxelBaselineCheckpointId: string | null;
      voxelSnapshot: VoxelCheckpointSnapshot | null;
      /** Exact committed key membership (manual loading); empty when eager. */
      voxelDirectoryKeys: SectionKey[];
      /** Aggregate committed metadata; per-page details are queried on demand. */
      voxelDirectorySummary: VoxelDirectorySummary;
      /** Journal metadata only — payloads are never decoded at open. */
      journalBaselineCheckpointId: string | null;
      journalRevision: number;
      journalRecordCount: number;
      journalRecordBytes: number;
      /** Ledger restore baseline (null when never saved). */
      ledgerBaselineCheckpointId: string | null;
      /** Restored world-scoped ledger. */
      ledgerSnapshot: LedgerSnapshot | null;
      /** Facts baseline checkpoint id (null when the facts domain was never saved). */
      factsBaselineCheckpointId: string | null;
      /**
       * Restored facts-domain capture (including gone/revoked records), or null
       * when this world has no committed facts domain.
       */
      factsSnapshot: FactCheckpointSnapshot | null;
      /** Migration/version record read from the same persistence authority. */
      factsMigration: FactMigrationState;
      legacyFactsMigrationVersion: number;
      /** Row counts + old cutover marker of this world's retired history/topology domains. */
      legacyStore: LegacyStoreSummary;
      /** Minecraft game version recorded on the voxel baseline, or null. */
      gameVersion: string | null;
      /** Committed measured corridor rows for this world (empty when none). */
      corridorCells: CorridorCellRecord[];
    }
  | {
      type: 'directory_page_ok';
      requestId: number;
      page: VoxelDirectoryPage;
    }
  | {
      type: 'prune_sections_ok';
      requestId: number;
      deleted: SectionKey[];
      /** Requested keys with no committed row at delete time. */
      notFound: SectionKey[];
      /** Committed totals after the delete. */
      totals: VoxelDirectorySummary;
    }
  | {
      type: 'load_ok';
      requestId: number;
      /** Decoded payloads for the requested keys that had a committed record. */
      sections: VoxelCheckpointSnapshot['sections'];
      /** Requested coordinates with no committed record. */
      missing: { dim: string; cx: number; cz: number; sy: number }[];
    }
  | {
      type: 'query_actions_ok';
      requestId: number;
      records: ActionRecord[];
      nextCursor: string | null;
      hasMore: boolean;
    }
  | {
      type: 'query_events_ok';
      requestId: number;
      records: SpatialEvent[];
      nextCursor: string | null;
      hasMore: boolean;
    }
  | {
      type: 'checkpoint_ok';
      requestId: number;
      checkpointId: string;
      /** Actual committed payload octet_length per section, for the directory's exact byte count. */
      voxelBytes: { dim: string; cx: number; cz: number; sy: number; bytes: number }[];
      /** Highest committed section seq after this checkpoint (-1 when empty). */
      voxelMaxSeq: number;
      /** Committed journal row count/bytes for this world after the transaction. */
      journalRecordCount: number;
      journalRecordBytes: number;
      factsCommitted: boolean;
      factsDeferred?: FactSourceGap;
      /** Committed ledger row count/bytes for this world, when this checkpoint wrote the ledger. */
      ledgerRecordCount?: number;
      ledgerRecordBytes?: number;
    }
  | { type: 'closed'; requestId: number }
  | { type: 'error'; requestId: number; kind: PersistenceErrorKind; message: string };

/** Resolve the optional snapshot limits with every default filled and validated. */
export function resolveSnapshotLimits(options: SnapshotLimits | undefined): ResolvedSnapshotLimits {
  const limits: ResolvedSnapshotLimits = { ...DEFAULT_SNAPSHOT_LIMITS };
  if (options === undefined) return limits;
  const keys = [
    'maxVoxelSections',
    'maxObservedCells',
    'maxPaletteEntries',
    'maxBytes',
    'maxFacts',
    'maxFactBytes',
  ] as const;
  for (const key of keys) {
    const value = options[key];
    if (value === undefined) continue;
    if (!Number.isSafeInteger(value) || value < 1) {
      throw new PersistenceError('invalid_argument', `${key} must be a positive safe integer: ${String(value)}`);
    }
    limits[key] = value;
  }
  return limits;
}

/** Validate and resolve a finite, positive operation timeout. */
export function resolveTimeoutMs(value: number | undefined): number {
  if (value === undefined) return DEFAULT_TIMEOUT_MS;
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new PersistenceError('invalid_argument', `timeoutMs must be a positive safe integer: ${String(value)}`);
  }
  return value;
}
