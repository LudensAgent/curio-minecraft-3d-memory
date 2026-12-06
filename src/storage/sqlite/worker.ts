/**
 * SQLite persistence worker thread (phase 5A → 5B).
 *
 * One worker owns one `better-sqlite3` connection and serializes load, checkpoint
 * transactions and JSON encode/decode. Its synchronous SQL API runs here, never on
 * the control thread. The worker never reads mineflayer, never judges what the
 * agent saw, and never controls the body — it only persists and restores the
 * historical facts and voxel sections handed to it, with their original binding
 * snapshots and observation metadata.
 */

import { parentPort } from 'node:worker_threads';
import { randomUUID } from 'node:crypto';
import Database from 'better-sqlite3';
import { VOXEL_SECTION_PAYLOAD_VERSION } from '../../constants.js';
import { MAX_PRUNE_SECTIONS, VOXEL_FRAME_BYTES } from './types.js';
import type { ActionRecord } from '../../navigation/types.js';
import type { CorridorCellKey, CorridorCellRecord } from '../../navigation/corridor-lattice.js';
import { JournalConflictError, canonicalizeJournalRecord } from './journal.js';
import type {
  FactSourceGap,
  LegacyStoreSummary,
  ResolvedJournalLimits,
  ResolvedSnapshotLimits,
  SpatialEvent,
  VoxelSaveMode,
  WorkerRequest,
  WorkerResponse,
} from './types.js';
import {
  estimateVoxelSectionSnapshotBytes,
  type VoxelCheckpointSnapshot,
  type VoxelSectionSnapshot,
} from '../../voxel/snapshot.js';
import type { SectionKey } from '../../voxel/section.js';
import type { VoxelDirectorySummary } from '../../voxel/residency.js';
import { blockToSection, cellIndex } from '../../voxel/coordinates.js';
import {
  FACT_MIGRATION_TARGET,
  FACT_MIGRATION_VERSION,
  type ContainerAnchorFact,
  type FactCheckpointSnapshot,
  type FactMigrationState,
  type PlaceFact,
  type ResourceAnchorFact,
} from '../../facts/types.js';
import { validateFactCheckpointSnapshot } from '../../facts/validation.js';
import {
  decodeVoxelSectionPayload,
  encodeVoxelSectionPayload,
  UNKNOWN_GAME_VERSION,
} from '../../voxel/serialization.js';
import { chunkVisitKey, placedBlockKey, portalTraversalIdentity } from './ledger.js';
import type { LedgerDelta } from './ledger.js';
import { DEFAULT_LEDGER_LIMITS } from './types.js';
import type {
  ChunkVisitRecord,
  LedgerSnapshot,
  PlacedBlockRecord,
  PortalEndpointEvidence,
  PortalTraversalRecord,
  ResolvedLedgerLimits,
} from './types.js';
import {
  MIGRATION_BATCH_BYTES,
  MIGRATION_BATCH_ROWS,
  MIGRATION_MAX_SECTION_BYTES,
  selectMigrationBatch,
} from './migration.js';
import type { MigrationRowMeta } from './migration.js';

const SCHEMA_VERSION = 11;

/** v11 adds the disposable measured corridor lattice index. */
const CORRIDOR_LATTICE_TABLE = 'corridor_lattice_cells';

/** Retired route tables. They may exist in an older database but are never written. */
const RETIRED_ROUTE_TABLES = new Set([
  'path_fragments',
  'traversal_evidence',
  'spatial_nodes',
  'spatial_edges',
]);

const KNOWN_TABLES_V1 = new Set([
  'schema_meta',
  'checkpoints',
  ...RETIRED_ROUTE_TABLES,
]);

const KNOWN_TABLES_V2 = new Set([...KNOWN_TABLES_V1, 'spatial_sections']);

const KNOWN_TABLES_V3 = new Set(KNOWN_TABLES_V2);

const KNOWN_TABLES_V4 = new Set([...KNOWN_TABLES_V3, 'action_records', 'spatial_events']);

const KNOWN_TABLES_V5 = new Set([
  ...KNOWN_TABLES_V4,
  'placed_blocks',
  'chunk_visits',
  'portal_traversals',
]);

const KNOWN_TABLES_V6 = new Set(KNOWN_TABLES_V5);

/** v8 adds columns only; the table set is unchanged from v7. */
const KNOWN_TABLES_V8 = new Set(KNOWN_TABLES_V6);

/** v9 adds the semantic-facts domain. No legacy table is removed or rewritten. */
const FACT_TABLES = ['fact_places', 'fact_resources', 'fact_containers', 'fact_domain'] as const;
const KNOWN_TABLES_V9 = new Set([...KNOWN_TABLES_V8, ...FACT_TABLES]);

/** v11 adds the disposable corridor lattice table. */
const KNOWN_TABLES_V11 = new Set([...KNOWN_TABLES_V9, CORRIDOR_LATTICE_TABLE]);

/** Required columns for the disposable measured corridor lattice index. */
const REQUIRED_COLUMNS_CORRIDOR_LATTICE: Record<string, 'INTEGER' | 'TEXT'> = {
  world_id: 'TEXT',
  dim: 'TEXT',
  bx: 'INTEGER',
  by: 'INTEGER',
  bz: 'INTEGER',
  ax: 'INTEGER',
  ay: 'INTEGER',
  az: 'INTEGER',
  out_mask: 'INTEGER',
  hits: 'INTEGER',
  last_visited_at: 'INTEGER',
  flags: 'INTEGER',
};

/** Required columns + the SQLite type affinity the read/write logic relies on (v1). */
const REQUIRED_COLUMNS_V1: Record<string, Record<string, 'INTEGER' | 'TEXT'>> = {
  schema_meta: { key: 'TEXT', value: 'TEXT' },
  checkpoints: {
    checkpoint_id: 'TEXT',
    world_id: 'TEXT',
    fragment_revision: 'INTEGER',
    topology_revision: 'INTEGER',
    seq: 'INTEGER',
  },
  path_fragments: { world_id: 'TEXT', seq: 'INTEGER', id: 'TEXT', payload: 'TEXT' },
  traversal_evidence: { world_id: 'TEXT', seq: 'INTEGER', id: 'TEXT', payload: 'TEXT' },
  spatial_nodes: { world_id: 'TEXT', seq: 'INTEGER', id: 'TEXT', payload: 'TEXT' },
  spatial_edges: { world_id: 'TEXT', seq: 'INTEGER', id: 'TEXT', payload: 'TEXT' },
};

/** Required columns for the v2 schema (adds voxel columns and the sections table). */
const REQUIRED_COLUMNS_V2: Record<string, Record<string, 'INTEGER' | 'TEXT'>> = {
  ...REQUIRED_COLUMNS_V1,
  checkpoints: {
    checkpoint_id: 'TEXT',
    world_id: 'TEXT',
    fragment_revision: 'INTEGER',
    topology_revision: 'INTEGER',
    voxel_revision: 'INTEGER',
    has_voxel: 'INTEGER',
    seq: 'INTEGER',
  },
  spatial_sections: { world_id: 'TEXT', seq: 'INTEGER', id: 'TEXT', payload: 'TEXT' },
};

/** Required columns for the v3 schema (adds per-section committed metadata columns). */
const REQUIRED_COLUMNS_V3: Record<string, Record<string, 'INTEGER' | 'TEXT'>> = {
  ...REQUIRED_COLUMNS_V2,
  spatial_sections: {
    world_id: 'TEXT',
    seq: 'INTEGER',
    id: 'TEXT',
    payload: 'TEXT',
    observed_cells: 'INTEGER',
    palette_entries: 'INTEGER',
    revision: 'INTEGER',
  },
};

/** Required columns for the v4 schema (append-only action/event journal). */
const REQUIRED_COLUMNS_V4: Record<string, Record<string, 'INTEGER' | 'TEXT'>> = {
  ...REQUIRED_COLUMNS_V3,
  checkpoints: {
    checkpoint_id: 'TEXT',
    world_id: 'TEXT',
    fragment_revision: 'INTEGER',
    topology_revision: 'INTEGER',
    voxel_revision: 'INTEGER',
    has_voxel: 'INTEGER',
    journal_revision: 'INTEGER',
    has_journal: 'INTEGER',
    seq: 'INTEGER',
  },
  action_records: {
    world_id: 'TEXT',
    seq: 'INTEGER',
    id: 'TEXT',
    session_id: 'TEXT',
    dim: 'TEXT',
    ts: 'INTEGER',
    payload: 'TEXT',
  },
  spatial_events: {
    world_id: 'TEXT',
    seq: 'INTEGER',
    id: 'TEXT',
    session_id: 'TEXT',
    dim: 'TEXT',
    kind: 'TEXT',
    observed_at: 'INTEGER',
    payload: 'TEXT',
  },
};

/**
 * Required columns for the v5 schema: explicit section coordinates, the ledger
 * checkpoint discriminator, and the three legacy-ledger tables.
 */
const REQUIRED_COLUMNS_V5: Record<string, Record<string, 'INTEGER' | 'TEXT'>> = {
  ...REQUIRED_COLUMNS_V4,
  checkpoints: {
    checkpoint_id: 'TEXT',
    world_id: 'TEXT',
    fragment_revision: 'INTEGER',
    topology_revision: 'INTEGER',
    voxel_revision: 'INTEGER',
    has_voxel: 'INTEGER',
    journal_revision: 'INTEGER',
    has_journal: 'INTEGER',
    ledger_revision: 'INTEGER',
    has_ledger: 'INTEGER',
    seq: 'INTEGER',
  },
  spatial_sections: {
    world_id: 'TEXT',
    seq: 'INTEGER',
    id: 'TEXT',
    payload: 'TEXT',
    observed_cells: 'INTEGER',
    palette_entries: 'INTEGER',
    revision: 'INTEGER',
    dimension: 'TEXT',
    cx: 'INTEGER',
    cz: 'INTEGER',
    sy: 'INTEGER',
  },
  placed_blocks: {
    key: 'TEXT',
    world_id: 'TEXT',
    dim: 'TEXT',
    x: 'INTEGER',
    y: 'INTEGER',
    z: 'INTEGER',
    name: 'TEXT',
    lru_at: 'INTEGER',
    source: 'TEXT',
  },
  chunk_visits: {
    key: 'TEXT',
    world_id: 'TEXT',
    dim: 'TEXT',
    cx: 'INTEGER',
    cz: 'INTEGER',
    count: 'INTEGER',
    source: 'TEXT',
  },
  portal_traversals: {
    id: 'TEXT',
    world_id: 'TEXT',
    kind: 'TEXT',
    direction: 'TEXT',
    from_id: 'TEXT',
    to_id: 'TEXT',
    ts: 'INTEGER',
    from_session: 'TEXT',
    to_session: 'TEXT',
    from_observation: 'INTEGER',
    to_observation: 'INTEGER',
    from_endpoint: 'TEXT',
    to_endpoint: 'TEXT',
    source: 'TEXT',
  },
};

/**
 * Required columns for the v6 schema: the checkpoint row now also carries the
 * low-frequency portal-edge + fragment-merge topology extras.
 */
const REQUIRED_COLUMNS_V6: Record<string, Record<string, 'INTEGER' | 'TEXT'>> = {
  ...REQUIRED_COLUMNS_V5,
  checkpoints: {
    ...REQUIRED_COLUMNS_V5.checkpoints,
    topology_extras: 'TEXT',
  },
};

/**
 * Required columns for the v8 schema: committed voxel rows and voxel checkpoints
 * record the Minecraft game version they were written under (`'unknown'` when the
 * caller never supplied one, never a guessed current version).
 */
const REQUIRED_COLUMNS_V8: Record<string, Record<string, 'INTEGER' | 'TEXT'>> = {
  ...REQUIRED_COLUMNS_V6,
  checkpoints: {
    ...REQUIRED_COLUMNS_V6.checkpoints,
    game_version: 'TEXT',
  },
  spatial_sections: {
    ...REQUIRED_COLUMNS_V5.spatial_sections,
    game_version: 'TEXT',
  },
};

/**
 * Required columns for the v9 schema: the three semantic-fact tables plus the
 * per-world facts-domain metadata. Indexed columns are the query identity; the
 * full record (including stable ids, original times and gone/revoked state) is
 * preserved in `payload`.
 */
const REQUIRED_COLUMNS_V9: Record<string, Record<string, 'INTEGER' | 'TEXT'>> = {
  ...REQUIRED_COLUMNS_V8,
  fact_places: {
    world_id: 'TEXT',
    id: 'TEXT',
    dim: 'TEXT',
    observed_at: 'INTEGER',
    gone: 'INTEGER',
    gone_at: 'INTEGER',
    payload: 'TEXT',
  },
  fact_resources: {
    world_id: 'TEXT',
    id: 'TEXT',
    dim: 'TEXT',
    label: 'TEXT',
    source_x: 'INTEGER',
    source_y: 'INTEGER',
    source_z: 'INTEGER',
    observed_at: 'INTEGER',
    revoked: 'INTEGER',
    revoked_at: 'INTEGER',
    payload: 'TEXT',
  },
  fact_containers: {
    world_id: 'TEXT',
    id: 'TEXT',
    dim: 'TEXT',
    external_ref: 'TEXT',
    x: 'INTEGER',
    y: 'INTEGER',
    z: 'INTEGER',
    observed_at: 'INTEGER',
    gone: 'INTEGER',
    gone_at: 'INTEGER',
    payload: 'TEXT',
  },
  fact_domain: {
    world_id: 'TEXT',
    checkpoint_id: 'TEXT',
    revision: 'INTEGER',
    migration_version: 'INTEGER',
    migration_target: 'TEXT',
  },
};

/**
 * v10 is the current schema: the four retired route tables are optional and are
 * never read or written by this worker. Only the live domains are required.
 */
const REQUIRED_COLUMNS_V10: Record<string, Record<string, 'INTEGER' | 'TEXT'>> = {
  schema_meta: REQUIRED_COLUMNS_V9.schema_meta!,
  checkpoints: {
    checkpoint_id: 'TEXT',
    world_id: 'TEXT',
    fragment_revision: 'INTEGER',
    topology_revision: 'INTEGER',
    voxel_revision: 'INTEGER',
    has_voxel: 'INTEGER',
    journal_revision: 'INTEGER',
    has_journal: 'INTEGER',
    ledger_revision: 'INTEGER',
    has_ledger: 'INTEGER',
    game_version: 'TEXT',
    seq: 'INTEGER',
  },
  spatial_sections: REQUIRED_COLUMNS_V9.spatial_sections!,
  action_records: REQUIRED_COLUMNS_V9.action_records!,
  spatial_events: REQUIRED_COLUMNS_V9.spatial_events!,
  placed_blocks: REQUIRED_COLUMNS_V9.placed_blocks!,
  chunk_visits: REQUIRED_COLUMNS_V9.chunk_visits!,
  portal_traversals: REQUIRED_COLUMNS_V9.portal_traversals!,
  fact_places: REQUIRED_COLUMNS_V9.fact_places!,
  fact_resources: REQUIRED_COLUMNS_V9.fact_resources!,
  fact_containers: REQUIRED_COLUMNS_V9.fact_containers!,
  fact_domain: REQUIRED_COLUMNS_V9.fact_domain!,
};

/** v11 is the current schema: v10 plus the disposable corridor lattice table. */
const REQUIRED_COLUMNS_V11: Record<string, Record<string, 'INTEGER' | 'TEXT'>> = {
  ...REQUIRED_COLUMNS_V10,
  [CORRIDOR_LATTICE_TABLE]: REQUIRED_COLUMNS_CORRIDOR_LATTICE,
};

const SCHEMA_SQL = `
CREATE TABLE schema_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE checkpoints (
  checkpoint_id TEXT PRIMARY KEY,
  world_id TEXT NOT NULL,
  fragment_revision INTEGER NOT NULL,
  topology_revision INTEGER NOT NULL,
  voxel_revision INTEGER NOT NULL DEFAULT 0,
  has_voxel INTEGER NOT NULL DEFAULT 0,
  journal_revision INTEGER NOT NULL DEFAULT 0,
  has_journal INTEGER NOT NULL DEFAULT 0,
  ledger_revision INTEGER NOT NULL DEFAULT 0,
  has_ledger INTEGER NOT NULL DEFAULT 0,
  -- Minecraft game version this checkpoint's voxel rows were written under
  -- ('unknown' when the caller never supplied one).
  game_version TEXT NOT NULL DEFAULT 'unknown',
  seq INTEGER NOT NULL
);
CREATE INDEX checkpoints_world_seq ON checkpoints (world_id, seq);

CREATE TABLE spatial_sections (
  world_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  id TEXT NOT NULL,
  payload TEXT NOT NULL,
  observed_cells INTEGER NOT NULL DEFAULT 0,
  palette_entries INTEGER NOT NULL DEFAULT 0,
  revision INTEGER NOT NULL DEFAULT 0,
  dimension TEXT NOT NULL DEFAULT '',
  cx INTEGER NOT NULL DEFAULT 0,
  cz INTEGER NOT NULL DEFAULT 0,
  sy INTEGER NOT NULL DEFAULT 0,
  -- Minecraft game version this row was written under ('unknown' when the
  -- caller never supplied one; never a guessed current version).
  game_version TEXT NOT NULL DEFAULT 'unknown',
  PRIMARY KEY (world_id, id)
);
CREATE INDEX spatial_sections_world_coords ON spatial_sections (world_id, dimension, cx, cz, sy);

-- Disposable measured corridor lattice. Clearing or rebuilding this table never
-- changes voxel truth; it is a derived index over actually walked transitions.
CREATE TABLE corridor_lattice_cells (
  world_id TEXT NOT NULL,
  dim TEXT NOT NULL,
  bx INTEGER NOT NULL,
  by INTEGER NOT NULL,
  bz INTEGER NOT NULL,
  ax INTEGER NOT NULL,
  ay INTEGER NOT NULL,
  az INTEGER NOT NULL,
  out_mask INTEGER NOT NULL,
  hits INTEGER NOT NULL,
  last_visited_at INTEGER NOT NULL,
  flags INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (world_id, dim, bx, by, bz)
);

CREATE TABLE action_records (
  world_id TEXT NOT NULL,
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  dim TEXT NOT NULL,
  ts INTEGER NOT NULL,
  payload TEXT NOT NULL,
  UNIQUE (world_id, session_id, id)
);
CREATE INDEX action_records_world_seq ON action_records (world_id, seq);
CREATE INDEX action_records_scope_seq ON action_records (world_id, session_id, seq);

CREATE TABLE spatial_events (
  world_id TEXT NOT NULL,
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  dim TEXT NOT NULL,
  kind TEXT NOT NULL,
  observed_at INTEGER NOT NULL,
  payload TEXT NOT NULL,
  UNIQUE (world_id, session_id, id)
);
CREATE INDEX spatial_events_world_seq ON spatial_events (world_id, seq);
CREATE INDEX spatial_events_scope_seq ON spatial_events (world_id, session_id, seq);

CREATE TABLE placed_blocks (
  key TEXT PRIMARY KEY,
  world_id TEXT,
  dim TEXT,
  x INTEGER NOT NULL,
  y INTEGER NOT NULL,
  z INTEGER NOT NULL,
  name TEXT NOT NULL,
  lru_at INTEGER NOT NULL,
  source TEXT NOT NULL,
  CHECK (world_id IS NOT NULL OR dim IS NULL)
);
CREATE INDEX placed_blocks_world_lru ON placed_blocks (world_id, dim, lru_at);

CREATE TABLE chunk_visits (
  key TEXT PRIMARY KEY,
  world_id TEXT NOT NULL,
  dim TEXT NOT NULL,
  cx INTEGER NOT NULL,
  cz INTEGER NOT NULL,
  count INTEGER NOT NULL,
  source TEXT NOT NULL,
  CHECK (count >= 0)
);
CREATE INDEX chunk_visits_world ON chunk_visits (world_id, dim, cx, cz);

CREATE TABLE portal_traversals (
  id TEXT PRIMARY KEY,
  world_id TEXT,
  kind TEXT NOT NULL,
  direction TEXT NOT NULL,
  from_id TEXT NOT NULL,
  to_id TEXT NOT NULL,
  ts INTEGER NOT NULL,
  from_session TEXT NOT NULL,
  to_session TEXT NOT NULL,
  from_observation INTEGER NOT NULL,
  to_observation INTEGER NOT NULL,
  from_endpoint TEXT,
  to_endpoint TEXT,
  source TEXT NOT NULL,
  UNIQUE (kind, from_id, to_id, ts, from_session, to_session, from_observation, to_observation)
);
CREATE INDEX portal_traversals_world_ts ON portal_traversals (world_id, ts);

CREATE TABLE fact_places (
  world_id TEXT NOT NULL,
  id TEXT NOT NULL,
  dim TEXT NOT NULL,
  observed_at INTEGER NOT NULL,
  gone INTEGER NOT NULL DEFAULT 0,
  gone_at INTEGER,
  payload TEXT NOT NULL,
  PRIMARY KEY (world_id, id)
);
CREATE INDEX fact_places_world_observed ON fact_places (world_id, observed_at);

CREATE TABLE fact_resources (
  world_id TEXT NOT NULL,
  id TEXT NOT NULL,
  dim TEXT NOT NULL,
  label TEXT NOT NULL,
  source_x INTEGER NOT NULL,
  source_y INTEGER NOT NULL,
  source_z INTEGER NOT NULL,
  observed_at INTEGER NOT NULL,
  revoked INTEGER NOT NULL DEFAULT 0,
  revoked_at INTEGER,
  payload TEXT NOT NULL,
  PRIMARY KEY (world_id, id)
);
CREATE INDEX fact_resources_world_cell ON fact_resources (world_id, dim, source_x, source_y, source_z);

CREATE TABLE fact_containers (
  world_id TEXT NOT NULL,
  id TEXT NOT NULL,
  dim TEXT NOT NULL,
  external_ref TEXT NOT NULL,
  x INTEGER NOT NULL,
  y INTEGER NOT NULL,
  z INTEGER NOT NULL,
  observed_at INTEGER NOT NULL,
  gone INTEGER NOT NULL DEFAULT 0,
  gone_at INTEGER,
  payload TEXT NOT NULL,
  PRIMARY KEY (world_id, id)
);
CREATE UNIQUE INDEX fact_containers_identity ON fact_containers (world_id, dim, external_ref);

-- One row per world that has ever committed a facts domain, even an empty one.
-- It records the exact committed revision and the facts-model migration target;
-- fact rows absent from the new tables are never reconstructed from old domains.
CREATE TABLE fact_domain (
  world_id TEXT PRIMARY KEY,
  checkpoint_id TEXT NOT NULL,
  revision INTEGER NOT NULL,
  migration_version INTEGER NOT NULL,
  migration_target TEXT NOT NULL
);
`;

interface PreparedVoxelSnapshot {
  sections: {
    id: string;
    dim: string;
    cx: number;
    cz: number;
    sy: number;
    payload: string;
    observedCells: number;
    paletteEntries: number;
    revision: number;
  }[];
  bytes: number;
}

interface PreparedCorridorBatch {
  upserts: CorridorCellRecord[];
  deletes: CorridorCellKey[];
}

interface PreparedAction {
  id: string;
  sessionId: string;
  dim: string;
  ts: number;
  payload: string;
}

interface PreparedEvent {
  id: string;
  sessionId: string;
  dim: string;
  kind: string;
  observedAt: number;
  payload: string;
}

interface PreparedJournal {
  actions: PreparedAction[];
  events: PreparedEvent[];
  bytes: number;
}

/** Validate the disposable lattice batch at the worker boundary. */
function prepareCorridorBatch(batch: {
  upserts: CorridorCellRecord[];
  deletes: CorridorCellKey[];
}): PreparedCorridorBatch {
  const upserts: CorridorCellRecord[] = [];
  for (const record of batch.upserts) {
    const dim = record.dim;
    if (typeof dim !== 'string' || dim.length === 0) {
      throw new Error('corridor record dim must be a non-empty string');
    }
    const coords = [record.bx, record.by, record.bz, record.anchor.x, record.anchor.y, record.anchor.z];
    if (!coords.every((value) => Number.isSafeInteger(value))) {
      throw new Error('corridor record coordinates must be safe integers');
    }
    if (
      Math.floor(record.anchor.x / 2) !== record.bx
      || Math.floor(record.anchor.y / 2) !== record.by
      || Math.floor(record.anchor.z / 2) !== record.bz
    ) {
      throw new Error('corridor record anchor does not lie inside its bucket');
    }
    if (!Number.isSafeInteger(record.outMask) || record.outMask < 0 || record.outMask >= 1 << 26) {
      throw new Error(`corridor record outMask is out of range: ${String(record.outMask)}`);
    }
    if (!Number.isSafeInteger(record.hits) || record.hits < 0 || record.hits > 65_535) {
      throw new Error(`corridor record hits is out of range: ${String(record.hits)}`);
    }
    if (!Number.isSafeInteger(record.lastVisitedAt) || record.lastVisitedAt < 0) {
      throw new Error(`corridor record lastVisitedAt is out of range: ${String(record.lastVisitedAt)}`);
    }
    if (!Number.isSafeInteger(record.flags) || record.flags < 0) {
      throw new Error(`corridor record flags is out of range: ${String(record.flags)}`);
    }
    upserts.push({
      dim,
      bx: record.bx,
      by: record.by,
      bz: record.bz,
      anchor: { x: record.anchor.x, y: record.anchor.y, z: record.anchor.z },
      outMask: record.outMask,
      hits: record.hits,
      lastVisitedAt: record.lastVisitedAt,
      flags: record.flags,
      fromPriorSession: record.fromPriorSession === true,
    });
  }
  const deletes: CorridorCellKey[] = [];
  for (const key of batch.deletes) {
    if (typeof key.dim !== 'string' || key.dim.length === 0) {
      throw new Error('corridor delete dim must be a non-empty string');
    }
    if (![key.bx, key.by, key.bz].every((value) => Number.isSafeInteger(value))) {
      throw new Error('corridor delete bucket coordinates must be safe integers');
    }
    deletes.push({ dim: key.dim, bx: key.bx, by: key.by, bz: key.bz });
  }
  return { upserts, deletes };
}

let db: Database.Database | null = null;
let worldId: string | null = null;
let limits: ResolvedSnapshotLimits | null = null;
let journalLimits: ResolvedJournalLimits | null = null;
let ledgerLimits: ResolvedLedgerLimits = DEFAULT_LEDGER_LIMITS;
interface VoxelCommittedStats {
  sections: number;
  observedCells: number;
  paletteEntries: number;
  payloadBytes: number;
}
/** Committed voxel aggregate, read once at open and updated by each checkpoint delta. */
let voxelStats: VoxelCommittedStats | null = null;
/** Committed journal aggregate, read once at open and updated by appended rows. */
let journalStats: { records: number; bytes: number } | null = null;

function respond(msg: WorkerResponse): void {
  parentPort!.postMessage(msg);
}

/** Open (or validate / upgrade) the database, returning a connection ready for the session's world. */
function openDatabase(databasePath: string): Database.Database {
  const connection = new Database(databasePath);
  connection.pragma('journal_mode = WAL');
  connection.pragma('synchronous = NORMAL');

  const rows = connection
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
    .all() as { name: string }[];
  const names = new Set(rows.map((r) => r.name));

  if (names.size === 0) {
    connection.exec(SCHEMA_SQL);
    connection
      .prepare("INSERT INTO schema_meta (key, value) VALUES ('schema_version', ?)")
      .run(String(SCHEMA_VERSION));
    writeFactMigrationMeta(connection);
    return connection;
  }

  const versionRow = connection
    .prepare("SELECT value FROM schema_meta WHERE key = 'schema_version'")
    .get() as { value: string } | undefined;
  if (versionRow === undefined) {
    connection.close();
    throw new Error('database has existing tables but no schema metadata');
  }
  const version = Number(versionRow.value);
  if (!Number.isInteger(version) || version < 1 || version > SCHEMA_VERSION) {
    connection.close();
    throw new Error(`unsupported schema version "${versionRow.value}"`);
  }

  if (version === 1) {
    validateKnownTables(connection, names, KNOWN_TABLES_V1);
    for (const [table, columns] of Object.entries(REQUIRED_COLUMNS_V1)) {
      assertRequiredColumns(connection, table, columns);
    }
    upgradeV1ToV2(connection, databasePath);
    upgradeV2ToV3(connection, databasePath);
    upgradeV3ToV4(connection, databasePath);
    upgradeV4ToV5(connection, databasePath);
    upgradeV5ToV6(connection, databasePath);
    upgradeV6ToV7(connection, databasePath);
    upgradeV7ToV8(connection, databasePath);
    upgradeV8ToV9(connection, databasePath);
    upgradeV9ToV10(connection, databasePath);
    upgradeV10ToV11(connection, databasePath);
    return connection;
  }

  if (version === 2) {
    validateKnownTables(connection, names, KNOWN_TABLES_V2);
    for (const [table, columns] of Object.entries(REQUIRED_COLUMNS_V2)) {
      assertRequiredColumns(connection, table, columns);
    }
    upgradeV2ToV3(connection, databasePath);
    upgradeV3ToV4(connection, databasePath);
    upgradeV4ToV5(connection, databasePath);
    upgradeV5ToV6(connection, databasePath);
    upgradeV6ToV7(connection, databasePath);
    upgradeV7ToV8(connection, databasePath);
    upgradeV8ToV9(connection, databasePath);
    upgradeV9ToV10(connection, databasePath);
    upgradeV10ToV11(connection, databasePath);
    return connection;
  }

  if (version === 3) {
    validateKnownTables(connection, names, KNOWN_TABLES_V3);
    for (const [table, columns] of Object.entries(REQUIRED_COLUMNS_V3)) {
      assertRequiredColumns(connection, table, columns);
    }
    upgradeV3ToV4(connection, databasePath);
    upgradeV4ToV5(connection, databasePath);
    upgradeV5ToV6(connection, databasePath);
    upgradeV6ToV7(connection, databasePath);
    upgradeV7ToV8(connection, databasePath);
    upgradeV8ToV9(connection, databasePath);
    upgradeV9ToV10(connection, databasePath);
    upgradeV10ToV11(connection, databasePath);
    return connection;
  }

  if (version === 4) {
    validateKnownTables(connection, names, KNOWN_TABLES_V4);
    for (const [table, columns] of Object.entries(REQUIRED_COLUMNS_V4)) {
      assertRequiredColumns(connection, table, columns);
    }
    upgradeV4ToV5(connection, databasePath);
    upgradeV5ToV6(connection, databasePath);
    upgradeV6ToV7(connection, databasePath);
    upgradeV7ToV8(connection, databasePath);
    upgradeV8ToV9(connection, databasePath);
    upgradeV9ToV10(connection, databasePath);
    upgradeV10ToV11(connection, databasePath);
    return connection;
  }

  if (version === 5) {
    validateKnownTables(connection, names, KNOWN_TABLES_V5);
    for (const [table, columns] of Object.entries(REQUIRED_COLUMNS_V5)) {
      assertRequiredColumns(connection, table, columns);
    }
    upgradeV5ToV6(connection, databasePath);
    upgradeV6ToV7(connection, databasePath);
    upgradeV7ToV8(connection, databasePath);
    upgradeV8ToV9(connection, databasePath);
    upgradeV9ToV10(connection, databasePath);
    upgradeV10ToV11(connection, databasePath);
    return connection;
  }

  if (version === 6) {
    validateKnownTables(connection, names, KNOWN_TABLES_V6);
    for (const [table, columns] of Object.entries(REQUIRED_COLUMNS_V6)) {
      assertRequiredColumns(connection, table, columns);
    }
    upgradeV6ToV7(connection, databasePath);
    upgradeV7ToV8(connection, databasePath);
    upgradeV8ToV9(connection, databasePath);
    upgradeV9ToV10(connection, databasePath);
    upgradeV10ToV11(connection, databasePath);
    return connection;
  }

  if (version === 7) {
    validateKnownTables(connection, names, KNOWN_TABLES_V6);
    for (const [table, columns] of Object.entries(REQUIRED_COLUMNS_V6)) {
      assertRequiredColumns(connection, table, columns);
    }
    upgradeV7ToV8(connection, databasePath);
    upgradeV8ToV9(connection, databasePath);
    upgradeV9ToV10(connection, databasePath);
    upgradeV10ToV11(connection, databasePath);
    return connection;
  }

  if (version === 8) {
    validateKnownTables(connection, names, KNOWN_TABLES_V8);
    for (const [table, columns] of Object.entries(REQUIRED_COLUMNS_V8)) {
      assertRequiredColumns(connection, table, columns);
    }
    upgradeV8ToV9(connection, databasePath);
    upgradeV9ToV10(connection, databasePath);
    upgradeV10ToV11(connection, databasePath);
    return connection;
  }

  if (version === 9) {
    // Old v9 databases may carry the retired route tables; they are optional and
    // are never read or written by this worker.
    validateKnownTables(connection, names, KNOWN_TABLES_V9);
    for (const [table, columns] of Object.entries(REQUIRED_COLUMNS_V10)) {
      assertRequiredColumns(connection, table, columns);
    }
    upgradeV9ToV10(connection, databasePath);
    upgradeV10ToV11(connection, databasePath);
    assertFactMigrationMeta(connection);
    return connection;
  }

  if (version === 10) {
    validateKnownTables(connection, names, KNOWN_TABLES_V9);
    for (const [table, columns] of Object.entries(REQUIRED_COLUMNS_V10)) {
      assertRequiredColumns(connection, table, columns);
    }
    upgradeV10ToV11(connection, databasePath);
    assertFactMigrationMeta(connection);
    return connection;
  }

  // version === SCHEMA_VERSION (11).
  validateKnownTables(connection, names, KNOWN_TABLES_V11);
  for (const [table, columns] of Object.entries(REQUIRED_COLUMNS_V11)) {
    assertRequiredColumns(connection, table, columns);
  }
  assertFactMigrationMeta(connection);
  return connection;
}

function validateKnownTables(
  connection: Database.Database,
  names: Set<string>,
  known: Set<string>,
): void {
  for (const name of names) {
    // The corridor lattice is a disposable derived index. A downgraded copy of a
    // newer database may still carry it while its version marker points at an
    // older schema; it is harmless and is never read before the v11 upgrade.
    if (name === CORRIDOR_LATTICE_TABLE) continue;
    if (!known.has(name)) {
      connection.close();
      throw new Error(`unknown table "${name}" in database`);
    }
  }
  for (const required of known) {
    // Retired route tables are tolerated when present and not required when absent:
    // the current worker only reports their row counts as metadata.
    if (RETIRED_ROUTE_TABLES.has(required)) continue;
    if (!names.has(required)) {
      connection.close();
      throw new Error(`missing required table "${required}"`);
    }
  }
}

/**
 * Upgrade a validated v1 database in place: write a consistent backup (including
 * WAL-committed data) first, then add the voxel columns and table and bump the
 * version inside one transaction so a failure rolls back to a still-v1 database.
 */
function upgradeV1ToV2(connection: Database.Database, databasePath: string): void {
  const backupPath = `${databasePath}.pre-v2-${randomUUID()}`;
  connection.prepare('VACUUM INTO ?').run(backupPath);
  const tx = connection.transaction(() => {
    connection.exec('ALTER TABLE checkpoints ADD COLUMN has_voxel INTEGER NOT NULL DEFAULT 0');
    connection.exec('ALTER TABLE checkpoints ADD COLUMN voxel_revision INTEGER NOT NULL DEFAULT 0');
    connection.exec(`
      CREATE TABLE spatial_sections (
        world_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        id TEXT NOT NULL,
        payload TEXT NOT NULL,
        PRIMARY KEY (world_id, id)
      )
    `);
    connection.prepare("UPDATE schema_meta SET value = '2' WHERE key = 'schema_version'").run();
  });
  tx();
}

/**
 * Upgrade a validated v2 database in place: write a consistent backup first, then
 * add the per-section committed metadata columns and backfill them from existing
 * payloads inside one transaction, so a failure rolls back to a still-v2 database.
 *
 * The backfill is bounded by a fixed batch size over a stable `rowid` cursor —
 * never one unbounded `.all()` + decode of the whole table — but it is a *schema
 * migration*, not a per-world capacity check: single-world limits (`maxVoxelSections`,
 * `maxObservedCells`, `maxPaletteEntries`, `maxBytes`) are enforced later, per
 * world, when a specific world is opened. A database holding several worlds may
 * legitimately backfill more sections in total than any one world is allowed.
 */
function upgradeV2ToV3(connection: Database.Database, databasePath: string): void {
  const backupPath = `${databasePath}.pre-v3-${randomUUID()}`;
  connection.prepare('VACUUM INTO ?').run(backupPath);
  const tx = connection.transaction(() => {
    connection.exec('ALTER TABLE spatial_sections ADD COLUMN observed_cells INTEGER NOT NULL DEFAULT 0');
    connection.exec('ALTER TABLE spatial_sections ADD COLUMN palette_entries INTEGER NOT NULL DEFAULT 0');
    connection.exec('ALTER TABLE spatial_sections ADD COLUMN revision INTEGER NOT NULL DEFAULT 0');

    const meta = connection.prepare(
      'SELECT rowid, world_id, id, octet_length(payload) AS bytes FROM spatial_sections WHERE rowid > ? ORDER BY rowid LIMIT ?',
    );
    const load = connection.prepare('SELECT payload FROM spatial_sections WHERE rowid = ?');
    const update = connection.prepare(
      'UPDATE spatial_sections SET observed_cells = ?, palette_entries = ?, revision = ? WHERE world_id = ? AND id = ?',
    );

    let cursor = 0;
    for (;;) {
      // Read only metadata (rowid + octet_length) first, so the byte budget is
      // checked before any payload is materialized or decoded.
      const window = meta.all(cursor, MIGRATION_BATCH_ROWS) as MigrationRowMeta[];
      if (window.length === 0) break;
      // A window that exceeds the byte budget is shrunk, not rejected, so a large
      // but valid database (many sections totalling over the batch budget) is
      // backfilled in multiple passes.
      let offset = 0;
      while (offset < window.length) {
        const batch = selectMigrationBatch(window.slice(offset), MIGRATION_MAX_SECTION_BYTES, MIGRATION_BATCH_BYTES);
        for (const row of batch) {
          const payload = (load.get(row.rowid) as { payload: string }).payload;
          const section = decodeVoxelSection(payload);
          update.run(section.evidence.length, section.palette.length, section.revision, row.world_id, row.id);
        }
        offset += batch.length;
      }
      cursor = window[window.length - 1]!.rowid;
    }

    connection.prepare("UPDATE schema_meta SET value = '3' WHERE key = 'schema_version'").run();
  });
  tx();
}

/**
 * Upgrade a validated v3 database in place: write a consistent backup first,
 * then add the append-only journal tables and the independent journal checkpoint
 * discriminator columns inside one transaction. No existing history/voxel rows
 * are read, rewritten or deleted; an upgraded database starts with an empty
 * journal rather than synthesized events.
 */
function upgradeV3ToV4(connection: Database.Database, databasePath: string): void {
  const backupPath = `${databasePath}.pre-v4-${randomUUID()}`;
  connection.prepare('VACUUM INTO ?').run(backupPath);
  const tx = connection.transaction(() => {
    connection.exec('ALTER TABLE checkpoints ADD COLUMN journal_revision INTEGER NOT NULL DEFAULT 0');
    connection.exec('ALTER TABLE checkpoints ADD COLUMN has_journal INTEGER NOT NULL DEFAULT 0');
    connection.exec(`
      CREATE TABLE action_records (
        world_id TEXT NOT NULL,
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        dim TEXT NOT NULL,
        ts INTEGER NOT NULL,
        payload TEXT NOT NULL,
        UNIQUE (world_id, session_id, id)
      )
    `);
    connection.exec('CREATE INDEX action_records_world_seq ON action_records (world_id, seq)');
    connection.exec('CREATE INDEX action_records_scope_seq ON action_records (world_id, session_id, seq)');
    connection.exec(`
      CREATE TABLE spatial_events (
        world_id TEXT NOT NULL,
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        dim TEXT NOT NULL,
        kind TEXT NOT NULL,
        observed_at INTEGER NOT NULL,
        payload TEXT NOT NULL,
        UNIQUE (world_id, session_id, id)
      )
    `);
    connection.exec('CREATE INDEX spatial_events_world_seq ON spatial_events (world_id, seq)');
    connection.exec('CREATE INDEX spatial_events_scope_seq ON spatial_events (world_id, session_id, seq)');
    connection.prepare("UPDATE schema_meta SET value = '4' WHERE key = 'schema_version'").run();
  });
  tx();
}

/**
 * Upgrade a validated v4 database in place: write a consistent backup first, then
 * add the explicit section coordinate columns, the ledger checkpoint
 * discriminator and the three legacy-ledger tables inside one transaction.
 *
 * The section coordinates are backfilled from the existing `id` JSON in bounded
 * `rowid` windows; the versioned payload is left untouched. The payload's
 * dimension/coordinates remain self-contained for backward compatibility, but
 * these columns are now the indexed query identity. No history/voxel/journal row
 * is rewritten or deleted, and an upgraded database starts with an empty ledger
 * rather than synthesizing placements, visits or crossings.
 */
function upgradeV4ToV5(connection: Database.Database, databasePath: string): void {
  const backupPath = `${databasePath}.pre-v5-${randomUUID()}`;
  connection.prepare('VACUUM INTO ?').run(backupPath);
  const tx = connection.transaction(() => {
    connection.exec('ALTER TABLE checkpoints ADD COLUMN ledger_revision INTEGER NOT NULL DEFAULT 0');
    connection.exec('ALTER TABLE checkpoints ADD COLUMN has_ledger INTEGER NOT NULL DEFAULT 0');
    connection.exec("ALTER TABLE spatial_sections ADD COLUMN dimension TEXT NOT NULL DEFAULT ''");
    connection.exec('ALTER TABLE spatial_sections ADD COLUMN cx INTEGER NOT NULL DEFAULT 0');
    connection.exec('ALTER TABLE spatial_sections ADD COLUMN cz INTEGER NOT NULL DEFAULT 0');
    connection.exec('ALTER TABLE spatial_sections ADD COLUMN sy INTEGER NOT NULL DEFAULT 0');

    const meta = connection.prepare(
      'SELECT rowid, id FROM spatial_sections WHERE rowid > ? ORDER BY rowid LIMIT ?',
    );
    const update = connection.prepare(
      'UPDATE spatial_sections SET dimension = ?, cx = ?, cz = ?, sy = ? WHERE rowid = ?',
    );
    let cursor = 0;
    for (;;) {
      const window = meta.all(cursor, MIGRATION_BATCH_ROWS) as { rowid: number; id: string }[];
      if (window.length === 0) break;
      for (const row of window) {
        const [dim, cx, cz, sy] = parseSectionId(row.id);
        update.run(dim, cx, cz, sy, row.rowid);
      }
      cursor = window[window.length - 1]!.rowid;
    }
    connection.exec(
      'CREATE INDEX spatial_sections_world_coords ON spatial_sections (world_id, dimension, cx, cz, sy)',
    );

    connection.exec(`
      CREATE TABLE placed_blocks (
        key TEXT PRIMARY KEY,
        world_id TEXT,
        dim TEXT,
        x INTEGER NOT NULL,
        y INTEGER NOT NULL,
        z INTEGER NOT NULL,
        name TEXT NOT NULL,
        lru_at INTEGER NOT NULL,
        source TEXT NOT NULL,
        CHECK ((world_id IS NULL AND dim IS NULL) OR (world_id IS NOT NULL AND dim IS NOT NULL))
      )
    `);
    connection.exec('CREATE INDEX placed_blocks_world_lru ON placed_blocks (world_id, dim, lru_at)');
    connection.exec(`
      CREATE TABLE chunk_visits (
        key TEXT PRIMARY KEY,
        world_id TEXT NOT NULL,
        dim TEXT NOT NULL,
        cx INTEGER NOT NULL,
        cz INTEGER NOT NULL,
        count INTEGER NOT NULL,
        source TEXT NOT NULL,
        CHECK (count >= 0)
      )
    `);
    connection.exec('CREATE INDEX chunk_visits_world ON chunk_visits (world_id, dim, cx, cz)');
    connection.exec(`
      CREATE TABLE portal_traversals (
        id TEXT PRIMARY KEY,
        world_id TEXT,
        kind TEXT NOT NULL,
        direction TEXT NOT NULL,
        from_id TEXT NOT NULL,
        to_id TEXT NOT NULL,
        ts INTEGER NOT NULL,
        from_session TEXT NOT NULL,
        to_session TEXT NOT NULL,
        from_observation INTEGER NOT NULL,
        to_observation INTEGER NOT NULL,
        from_endpoint TEXT,
        to_endpoint TEXT,
        source TEXT NOT NULL,
        UNIQUE (kind, from_id, to_id, ts, from_session, to_session, from_observation, to_observation)
      )
    `);
    connection.exec('CREATE INDEX portal_traversals_world_ts ON portal_traversals (world_id, ts)');

    connection.prepare("UPDATE schema_meta SET value = '5' WHERE key = 'schema_version'").run();
  });
  tx();
}

/**
 * Upgrade a validated v5 database in place: add the checkpoint column that
 * carries portal edges and evidence-backed fragment merges. Older checkpoints
 * default to `{}` (no extras); no existing row is rewritten or deleted.
 */
function upgradeV5ToV6(connection: Database.Database, databasePath: string): void {
  const backupPath = `${databasePath}.pre-v6-${randomUUID()}`;
  connection.prepare('VACUUM INTO ?').run(backupPath);
  const tx = connection.transaction(() => {
    const columns = connection.prepare('PRAGMA table_info(checkpoints)').all() as { name: string }[];
    // Idempotent: a downgraded but not column-stripped fixture may already have it.
    if (!columns.some((column) => column.name === 'topology_extras')) {
      connection.exec("ALTER TABLE checkpoints ADD COLUMN topology_extras TEXT NOT NULL DEFAULT '{}'");
    }
    connection.prepare("UPDATE schema_meta SET value = '6' WHERE key = 'schema_version'").run();
  });
  tx();
}

/**
 * Upgrade a validated v6 database in place: allow a placement row to carry its
 * owning world without a known dimension (legacy `.placed` sidecars have no
 * dimension), and record the schema-7 guard. The table rebuild preserves every
 * existing row, key and LRU serial.
 */
function upgradeV6ToV7(connection: Database.Database, databasePath: string): void {
  const backupPath = `${databasePath}.pre-v7-${randomUUID()}`;
  connection.prepare('VACUUM INTO ?').run(backupPath);
  const tx = connection.transaction(() => {
    connection.exec(`
      CREATE TABLE placed_blocks_v7 (
        key TEXT PRIMARY KEY,
        world_id TEXT,
        dim TEXT,
        x INTEGER NOT NULL,
        y INTEGER NOT NULL,
        z INTEGER NOT NULL,
        name TEXT NOT NULL,
        lru_at INTEGER NOT NULL,
        source TEXT NOT NULL,
        CHECK (world_id IS NOT NULL OR dim IS NULL)
      );
      INSERT INTO placed_blocks_v7 (key, world_id, dim, x, y, z, name, lru_at, source)
        SELECT key, world_id, dim, x, y, z, name, lru_at, source FROM placed_blocks;
      DROP TABLE placed_blocks;
      ALTER TABLE placed_blocks_v7 RENAME TO placed_blocks;
      CREATE INDEX placed_blocks_world_lru ON placed_blocks (world_id, dim, lru_at);
    `);
    connection.prepare("UPDATE schema_meta SET value = '7' WHERE key = 'schema_version'").run();
  });
  tx();
}

/**
 * Upgrade a validated v7 database in place: add the explicit Minecraft game
 * version to committed voxel rows and checkpoint rows. Rows written before the
 * column existed get the recorded marker `'unknown'` — they are never backfilled
 * with a guessed current version. No other row is rewritten or deleted.
 */
function upgradeV7ToV8(connection: Database.Database, databasePath: string): void {
  const backupPath = `${databasePath}.pre-v8-${randomUUID()}`;
  connection.prepare('VACUUM INTO ?').run(backupPath);
  const tx = connection.transaction(() => {
    const hasColumn = (table: string): boolean => {
      const columns = connection.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
      return columns.some((column) => column.name === 'game_version');
    };
    // Idempotent: a downgraded but not column-stripped fixture may already have it.
    if (!hasColumn('checkpoints')) {
      connection.exec("ALTER TABLE checkpoints ADD COLUMN game_version TEXT NOT NULL DEFAULT 'unknown'");
    }
    if (!hasColumn('spatial_sections')) {
      connection.exec("ALTER TABLE spatial_sections ADD COLUMN game_version TEXT NOT NULL DEFAULT 'unknown'");
    }
    connection.prepare("UPDATE schema_meta SET value = '8' WHERE key = 'schema_version'").run();
  });
  tx();
}

/**
 * Upgrade a validated v8 database in place: write a consistent backup first,
 * then add the semantic-facts tables and the facts migration-version record.
 * Existing topology/fragment/voxel rows are neither read nor rewritten — the
 * facts domain starts explicitly empty, never synthesized from old domains.
 */
function upgradeV8ToV9(connection: Database.Database, databasePath: string): void {
  const backupPath = `${databasePath}.pre-v9-${randomUUID()}`;
  connection.prepare('VACUUM INTO ?').run(backupPath);
  const tx = connection.transaction(() => {
    connection.exec(`
      CREATE TABLE IF NOT EXISTS fact_places (
        world_id TEXT NOT NULL,
        id TEXT NOT NULL,
        dim TEXT NOT NULL,
        observed_at INTEGER NOT NULL,
        gone INTEGER NOT NULL DEFAULT 0,
        gone_at INTEGER,
        payload TEXT NOT NULL,
        PRIMARY KEY (world_id, id)
      );
      CREATE INDEX IF NOT EXISTS fact_places_world_observed ON fact_places (world_id, observed_at);

      CREATE TABLE IF NOT EXISTS fact_resources (
        world_id TEXT NOT NULL,
        id TEXT NOT NULL,
        dim TEXT NOT NULL,
        label TEXT NOT NULL,
        source_x INTEGER NOT NULL,
        source_y INTEGER NOT NULL,
        source_z INTEGER NOT NULL,
        observed_at INTEGER NOT NULL,
        revoked INTEGER NOT NULL DEFAULT 0,
        revoked_at INTEGER,
        payload TEXT NOT NULL,
        PRIMARY KEY (world_id, id)
      );
      CREATE INDEX IF NOT EXISTS fact_resources_world_cell ON fact_resources (world_id, dim, source_x, source_y, source_z);

      CREATE TABLE IF NOT EXISTS fact_containers (
        world_id TEXT NOT NULL,
        id TEXT NOT NULL,
        dim TEXT NOT NULL,
        external_ref TEXT NOT NULL,
        x INTEGER NOT NULL,
        y INTEGER NOT NULL,
        z INTEGER NOT NULL,
        observed_at INTEGER NOT NULL,
        gone INTEGER NOT NULL DEFAULT 0,
        gone_at INTEGER,
        payload TEXT NOT NULL,
        PRIMARY KEY (world_id, id)
      );
      CREATE UNIQUE INDEX IF NOT EXISTS fact_containers_identity ON fact_containers (world_id, dim, external_ref);

      CREATE TABLE IF NOT EXISTS fact_domain (
        world_id TEXT PRIMARY KEY,
        checkpoint_id TEXT NOT NULL,
        revision INTEGER NOT NULL,
        migration_version INTEGER NOT NULL,
        migration_target TEXT NOT NULL
      );
    `);
    writeFactMigrationMeta(connection);
    connection.prepare("UPDATE schema_meta SET value = '9' WHERE key = 'schema_version'").run();
  });
  tx();
}

/**
 * Upgrade a validated v9 database in place to the current schema.
 *
 * The retired route tables are deliberately left byte-identical: no row is read,
 * rewritten or deleted. The schema bump only records that a fresh database no
 * longer creates those tables and that the worker will never write them.
 */
function upgradeV9ToV10(connection: Database.Database, databasePath: string): void {
  const backupPath = `${databasePath}.pre-v10-${randomUUID()}`;
  connection.prepare('VACUUM INTO ?').run(backupPath);
  const tx = connection.transaction(() => {
    connection.prepare("UPDATE schema_meta SET value = '10' WHERE key = 'schema_version'").run();
  });
  tx();
}

/**
 * Add the disposable corridor lattice index. No existing domain is read,
 * rewritten or deleted; clearing this table never changes voxel truth.
 */
function upgradeV10ToV11(connection: Database.Database, databasePath: string): void {
  const backupPath = `${databasePath}.pre-v11-${randomUUID()}`;
  connection.prepare('VACUUM INTO ?').run(backupPath);
  const tx = connection.transaction(() => {
    connection.exec(`
      CREATE TABLE IF NOT EXISTS corridor_lattice_cells (
        world_id TEXT NOT NULL,
        dim TEXT NOT NULL,
        bx INTEGER NOT NULL,
        by INTEGER NOT NULL,
        bz INTEGER NOT NULL,
        ax INTEGER NOT NULL,
        ay INTEGER NOT NULL,
        az INTEGER NOT NULL,
        out_mask INTEGER NOT NULL,
        hits INTEGER NOT NULL,
        last_visited_at INTEGER NOT NULL,
        flags INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (world_id, dim, bx, by, bz)
      )
    `);
    connection.prepare("UPDATE schema_meta SET value = '11' WHERE key = 'schema_version'").run();
  });
  tx();
}

/** Record the facts-model migration version/target in the same schema authority. */
function writeFactMigrationMeta(connection: Database.Database): void {
  const write = connection.prepare(
    'INSERT INTO schema_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
  );
  write.run('fact_migration_version', String(FACT_MIGRATION_VERSION));
  write.run('fact_migration_target', FACT_MIGRATION_TARGET);
}

function readSchemaMeta(connection: Database.Database, key: string): string | undefined {
  const row = connection.prepare('SELECT value FROM schema_meta WHERE key = ?').get(key) as
    | { value: string }
    | undefined;
  return row?.value;
}

/** Next section `seq` to allocate for one world (monotonic across deletes). */
function voxelSeqMetaKey(wId: string): string {
  return `voxel_next_seq:${wId}`;
}

function readVoxelNextSeq(connection: Database.Database, wId: string): number {
  const raw = readSchemaMeta(connection, voxelSeqMetaKey(wId));
  const parsed = raw === undefined ? Number.NaN : Number(raw);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : 0;
}

function writeVoxelNextSeq(connection: Database.Database, wId: string, next: number): void {
  connection
    .prepare('INSERT INTO schema_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .run(voxelSeqMetaKey(wId), String(next));
}

/**
 * The facts migration record is required for a v9 database. Its absence is
 * corruption/partial migration, never a reason to consult old domains.
 */
function assertFactMigrationMeta(connection: Database.Database): void {
  let meta: { version: number; target: string };
  try {
    meta = readFactMigrationMeta(connection);
  } catch (err) {
    connection.close();
    throw err;
  }
  if (meta.version !== FACT_MIGRATION_VERSION || meta.target !== FACT_MIGRATION_TARGET) {
    connection.close();
    throw new Error(
      `unsupported facts migration record: version ${meta.version}, target "${meta.target}"`,
    );
  }
}

function readFactMigrationMeta(connection: Database.Database): { version: number; target: string } {
  const rawVersion = readSchemaMeta(connection, 'fact_migration_version');
  const rawTarget = readSchemaMeta(connection, 'fact_migration_target');
  if (rawVersion === undefined || rawTarget === undefined) {
    throw new Error('database is missing the facts migration-version record');
  }
  const version = Number(rawVersion);
  if (!Number.isSafeInteger(version) || version < 1) {
    throw new Error(`invalid facts migration version "${rawVersion}"`);
  }
  return { version, target: rawTarget };
}

/** Reject a table missing a required column, or whose column has the wrong type affinity. */
function assertRequiredColumns(
  connection: Database.Database,
  table: string,
  required: Record<string, 'INTEGER' | 'TEXT'>,
): void {
  // Retired route tables are optional in every schema version: the current
  // worker neither reads nor writes them, so an upgrade must not fail just
  // because a fixture or compacted database omits them.
  if (RETIRED_ROUTE_TABLES.has(table)) return;
  const cols = connection.prepare(`PRAGMA table_info(${table})`).all() as { name: string; type: string }[];
  const byName = new Map(cols.map((c) => [c.name, c]));
  for (const [column, affinity] of Object.entries(required)) {
    const col = byName.get(column);
    if (col === undefined) {
      connection.close();
      throw new Error(`table "${table}" is missing required column "${column}"`);
    }
    if (affinityOf(col.type) !== affinity) {
      connection.close();
      throw new Error(
        `table "${table}" column "${column}" must have ${affinity} affinity, got "${col.type}"`,
      );
    }
  }
}

/** Map a declared SQLite column type to its storage affinity (see SQLite §3.1). */
function affinityOf(declaredType: string): 'INTEGER' | 'TEXT' | 'REAL' | 'BLOB' | 'NUMERIC' {
  const t = declaredType.toUpperCase();
  if (t.includes('INT')) return 'INTEGER';
  if (t.includes('CHAR') || t.includes('CLOB') || t.includes('TEXT')) return 'TEXT';
  if (t.includes('BLOB') || t === '') return 'BLOB';
  if (t.includes('REAL') || t.includes('FLOA') || t.includes('DOUB')) return 'REAL';
  return 'NUMERIC';
}

function stringifyRecord(record: unknown): string {
  return JSON.stringify(record);
}

/**
 * Encode a voxel section into its versioned JSON payload.
 *
 * v3 stores the section key, palette, packed cells and history bitmaps in JSON.
 * The evidence columns are compressed separately and reference the palette for
 * block state.
 *
 * `gameVersion` is an explicit value handed in by the caller; when absent the
 * payload records `'unknown'`, never a guessed current version.
 */
function encodeVoxelSection(section: VoxelSectionSnapshot, gameVersion: string): string {
  // Delegate to the versioned voxel serializer: palette + packed cells + the
  // history/risk bitmaps + compact per-cell evidence. Keeping one encoder avoids
  // silently diverging snapshot formats between the map and the worker.
  return JSON.stringify(encodeVoxelSectionPayload(section, gameVersion));
}

/** Stable id for one voxel section row. */
function voxelSectionId(section: VoxelSectionSnapshot): string {
  return JSON.stringify([section.dim, section.cx, section.cz, section.sy]);
}

/** Stable id for a section key (for load requests). */
function voxelSectionIdFromKey(key: { dim: string; cx: number; cz: number; sy: number }): string {
  return JSON.stringify([key.dim, key.cx, key.cz, key.sy]);
}

function prepareVoxelSnapshot(snapshot: VoxelCheckpointSnapshot, gameVersion: string): PreparedVoxelSnapshot {
  const sections = snapshot.sections.map((section) => {
    const payload = encodeVoxelSection(section, gameVersion);
    return {
      id: voxelSectionId(section),
      dim: section.dim,
      cx: section.cx,
      cz: section.cz,
      sy: section.sy,
      payload,
      observedCells: section.evidence.length,
      paletteEntries: section.palette.length,
      revision: section.revision,
    };
  });
  let bytes = VOXEL_FRAME_BYTES + Buffer.byteLength(JSON.stringify(snapshot.worldId), 'utf8');
  bytes += Math.max(0, sections.length - 1);
  for (const section of sections) bytes += Buffer.byteLength(section.payload, 'utf8');
  return { sections, bytes };
}

/**
 * Encode and bound one captured journal batch. The caller already validated and
 * canonicalized the records on the main thread; the worker re-canonicalizes at
 * this process/DB boundary so durable idempotency never depends on object-key
 * insertion order and every column value is re-derived from the record itself.
 */
function prepareJournalBatch(
  batch: { actions: ActionRecord[]; events: SpatialEvent[] },
  wId: string,
  resolved: ResolvedJournalLimits,
): PreparedJournal {
  const total = batch.actions.length + batch.events.length;
  if (total > resolved.maxBatchRecords) {
    throw new Error(`journal batch exceeds maxBatchRecords (${total})`);
  }
  const prepared: PreparedJournal = { actions: [], events: [], bytes: 0 };
  const addBytes = (bytes: number): void => {
    prepared.bytes += bytes;
    if (prepared.bytes > resolved.maxBatchBytes) {
      throw new Error(`journal batch exceeds maxBatchBytes (${prepared.bytes})`);
    }
  };
  const requireString = (value: unknown, what: string): string => {
    if (typeof value !== 'string' || value.length === 0) {
      throw new Error(`journal ${what} must be a non-empty string`);
    }
    return value;
  };
  for (const action of batch.actions) {
    if (action.worldId !== wId) throw new Error('journal action worldId does not match session worldId');
    if (typeof action.ts !== 'number' || !Number.isFinite(action.ts)) {
      throw new Error('journal action ts must be a finite number');
    }
    const canonical = canonicalizeJournalRecord(action, resolved);
    addBytes(canonical.bytes);
    prepared.actions.push({
      id: requireString(action.id, 'action id'),
      sessionId: requireString(action.sessionId, 'action sessionId'),
      dim: requireString(action.dim, 'action dim'),
      ts: action.ts,
      payload: canonical.json,
    });
  }
  for (const event of batch.events) {
    if (event.worldId !== wId) throw new Error('journal event worldId does not match session worldId');
    if (typeof event.observedAt !== 'number' || !Number.isFinite(event.observedAt)) {
      throw new Error('journal event observedAt must be a finite number');
    }
    const canonical = canonicalizeJournalRecord(event, resolved);
    addBytes(canonical.bytes);
    prepared.events.push({
      id: requireString(event.id, 'event id'),
      sessionId: requireString(event.sessionId, 'event sessionId'),
      dim: requireString(event.dim, 'event dim'),
      kind: requireString(event.kind, 'event kind'),
      observedAt: event.observedAt,
      payload: canonical.json,
    });
  }
  return prepared;
}


function writeCheckpoint(
  connection: Database.Database,
  checkpointId: string,
  wId: string,
  gameVersion: string,
  voxel: { mode: VoxelSaveMode; voxelRevision: number; sections: PreparedVoxelSnapshot['sections'] },
  journal: { mode: 'none' | 'append'; revision: number; prepared: PreparedJournal },
  ledger: { mode: 'none' | 'full' | 'delta'; revision: number; prepared: PreparedLedgerWrite | null },
  facts: { mode: 'none' | 'full'; prepared: PreparedFacts | null; completeLegacyMigration?: boolean },
  corridor: { mode: 'none' | 'delta'; prepared: PreparedCorridorBatch | null },
  resolved: ResolvedSnapshotLimits,
  resolvedJournal: ResolvedJournalLimits,
): {
  ledgerStats: LedgerStats | null;
  voxelStats: VoxelCommittedStats;
  voxelMaxSeq: number;
  journalStats: { records: number; bytes: number };
  factsCommitted: boolean;
  factsDeferred?: FactSourceGap;
} {
  const tx = connection.transaction((): {
    ledgerStats: LedgerStats | null;
    voxelStats: VoxelCommittedStats;
    voxelMaxSeq: number;
    journalStats: { records: number; bytes: number };
    factsCommitted: boolean;
    factsDeferred?: FactSourceGap;
  } => {
    const nextSeqRow = connection
      .prepare('SELECT COALESCE(MAX(seq), 0) + 1 AS n FROM checkpoints WHERE world_id = ?')
      .get(wId) as { n: number };
    const nextSeq = nextSeqRow.n;

    // Retired route tables are never read or written here. Their existing rows
    // stay byte-identical across every new checkpoint.

    // `none` never touches spatial_sections, so an existing voxel baseline
    // survives. `full` replaces the whole set (first save baseline). `incremental`
    // upserts only the included sections — a missing key is never a deletion.
    let nextVoxelStats: VoxelCommittedStats;
    if (voxel.mode === 'full') {
      connection.prepare('DELETE FROM spatial_sections WHERE world_id = ?').run(wId);
      const insertSection = connection.prepare(
        'INSERT INTO spatial_sections (world_id, seq, id, payload, observed_cells, palette_entries, revision, dimension, cx, cz, sy, game_version) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      );
      nextVoxelStats = { sections: 0, observedCells: 0, paletteEntries: 0, payloadBytes: 0 };
      voxel.sections.forEach((s, i) => {
        insertSection.run(
          wId,
          i,
          s.id,
          s.payload,
          s.observedCells,
          s.paletteEntries,
          s.revision,
          s.dim,
          s.cx,
          s.cz,
          s.sy,
          gameVersion,
        );
        nextVoxelStats.sections += 1;
        nextVoxelStats.observedCells += s.observedCells;
        nextVoxelStats.paletteEntries += s.paletteEntries;
        nextVoxelStats.payloadBytes += Buffer.byteLength(s.payload, 'utf8');
      });
      // A full baseline restarts seq at 0..n-1; the next allocation starts at n.
      writeVoxelNextSeq(connection, wId, voxel.sections.length);
    } else if (voxel.mode === 'incremental') {
      if (voxelStats === null) throw new Error('voxel committed stats are not initialized');
      nextVoxelStats = { ...voxelStats };
      const readSectionStats = connection.prepare(
        'SELECT observed_cells, palette_entries, octet_length(payload) AS bytes '
        + 'FROM spatial_sections WHERE world_id = ? AND id = ?',
      );
      // Existing rows keep their `seq` (stable order); new rows are appended at the
      // world's monotonic watermark, in batch order. Deriving the base from MAX(seq)
      // would reuse a pruned section's seq and break stable pagination.
      const baseSeq = readVoxelNextSeq(connection, wId);
      const upsertSection = connection.prepare(
        'INSERT INTO spatial_sections (world_id, seq, id, payload, observed_cells, palette_entries, revision, dimension, cx, cz, sy, game_version) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ' +
          'ON CONFLICT(world_id, id) DO UPDATE SET payload = excluded.payload, observed_cells = excluded.observed_cells, palette_entries = excluded.palette_entries, revision = excluded.revision, dimension = excluded.dimension, cx = excluded.cx, cz = excluded.cz, sy = excluded.sy, game_version = excluded.game_version',
      );
      voxel.sections.forEach((s, i) => {
        const old = readSectionStats.get(wId, s.id) as
          { observed_cells: number; palette_entries: number; bytes: number } | undefined;
        if (old === undefined) {
          nextVoxelStats.sections += 1;
        } else {
          nextVoxelStats.observedCells -= old.observed_cells;
          nextVoxelStats.paletteEntries -= old.palette_entries;
          nextVoxelStats.payloadBytes -= old.bytes;
        }
        upsertSection.run(
          wId,
          baseSeq + i + 1,
          s.id,
          s.payload,
          s.observedCells,
          s.paletteEntries,
          s.revision,
          s.dim,
          s.cx,
          s.cz,
          s.sy,
          gameVersion,
        );
        nextVoxelStats.observedCells += s.observedCells;
        nextVoxelStats.paletteEntries += s.paletteEntries;
        nextVoxelStats.payloadBytes += Buffer.byteLength(s.payload, 'utf8');
      });
      writeVoxelNextSeq(connection, wId, baseSeq + voxel.sections.length);
    } else {
      nextVoxelStats = voxelStats ?? readVoxelStats(connection, wId);
    }
    // The resulting full set must still re-open under the same limits: reject
    // (and roll back) before commit if the increments accumulate past capacity.
    assertVoxelFullSetWithinLimits(nextVoxelStats, wId, resolved);

    // The journal is append-only. `none` never touches rows or the journal
    // baseline; `append` inserts the captured batch (possibly empty) and records
    // the captured local revision. An empty append never deletes committed rows.
    let nextJournalStats = journalStats ?? { records: 0, bytes: 0 };
    if (journal.mode === 'append') {
      nextJournalStats = appendJournal(connection, wId, journal.prepared, resolvedJournal, nextJournalStats);
    }

    // `none` never touches ledger rows; `full` replaces this world's ledger rows
    // (unattributed `world_id IS NULL` legacy rows are not this world's facts);
    // `delta` upserts/removes only the changed keys and then checks the resulting
    // full set. A delta never writes `world_id IS NULL` rows either.
    let ledgerStats: LedgerStats | null = null;
    if (ledger.mode !== 'none') {
      // Fail closed: a `full`/`delta` save without its prepared set must never
      // fall back to an empty `full`, which would read as "delete every row".
      if (ledger.prepared === null) throw new Error('ledger save mode requires a prepared ledger set');
      const preparedLedger = ledger.prepared;
      writeLedger(connection, wId, preparedLedger);
      ledgerStats =
        ledger.mode === 'delta'
          ? assertLedgerFullSetWithinLimits(connection, wId, ledgerLimits)
          : {
              placed: preparedLedger.placed.length,
              visits: preparedLedger.visits.length,
              traversals: preparedLedger.traversals.length,
              bytes: preparedLedger.bytes,
            };
    }

    // `none` never touches fact rows or the domain record. `full` replaces this
    // world's complete capture (including gone/revoked records) and records the
    // exact captured revision in the same transaction.
    let factsCommitted = false;
    let factsDeferred: FactSourceGap | undefined;
    if (facts.mode === 'full') {
      if (facts.prepared === null) throw new Error('facts save mode requires a prepared facts set');
      // Check the post-write transaction state, not Section/global save revisions.
      // One bounded voxel batch may omit a resource's dirty source section. Keep
      // facts pending in that case while allowing this voxel batch to make progress.
      const sources = new Map<string, { id: string; index: number; expectedVersion: number }[]>();
      for (const resource of facts.prepared.resources) {
        if (resource.revoked !== 0 || resource.sourceCellVersion === undefined) continue;
        const { cx, cz, sy, lx, ly, lz } = blockToSection(resource.sourceX, resource.sourceY, resource.sourceZ);
        const key = JSON.stringify([resource.dim, cx, cz, sy]);
        const entries = sources.get(key) ?? [];
        entries.push({
          id: resource.id,
          index: [resource.sourceX, resource.sourceY, resource.sourceZ].every(Number.isInteger)
            ? cellIndex(lx, ly, lz)
            : -1,
          expectedVersion: resource.sourceCellVersion,
        });
        sources.set(key, entries);
      }
      const readSource = connection.prepare('SELECT payload FROM spatial_sections WHERE world_id = ? AND id = ?');
      for (const [key, entries] of sources) {
        const row = readSource.get(wId, key) as { payload: string } | undefined;
        // Decode each referenced page once; do not retain a second decoded map.
        const versions = new Map(row === undefined ? [] : decodeVoxelSection(row.payload).evidence
          .map((cell) => [cell.index, cell.evidence.revision]));
        const mismatch = entries.find((entry) => versions.get(entry.index) !== entry.expectedVersion);
        if (mismatch === undefined) continue;
        const actualVersion = versions.get(mismatch.index);
        factsDeferred = {
          resourceId: mismatch.id,
          reason: actualVersion === undefined ? 'source_unobserved' : 'source_version_mismatch',
          expectedVersion: mismatch.expectedVersion,
          ...(actualVersion === undefined ? {} : { actualVersion }),
        };
        break;
      }
      if (factsDeferred === undefined) {
        writeFacts(connection, wId, checkpointId, facts.prepared);
        factsCommitted = true;
        if (facts.completeLegacyMigration === true) {
          connection.prepare('INSERT INTO schema_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
            .run('curio_semantic_migration_v1:' + wId, '1');
        }
      }
    }

    // The corridor lattice is a disposable derived index: deletes then upserts
    // in the same transaction. No voxel, fact, ledger or journal row depends on
    // it, so a rebuild can never corrupt voxel truth.
    if (corridor.mode === 'delta') {
      if (corridor.prepared === null) throw new Error('corridor save mode requires a prepared batch');
      const deleteCell = connection.prepare(
        'DELETE FROM corridor_lattice_cells WHERE world_id = ? AND dim = ? AND bx = ? AND by = ? AND bz = ?',
      );
      for (const key of corridor.prepared.deletes) {
        deleteCell.run(wId, key.dim, key.bx, key.by, key.bz);
      }
      const upsertCell = connection.prepare(
        'INSERT INTO corridor_lattice_cells '
        + '(world_id, dim, bx, by, bz, ax, ay, az, out_mask, hits, last_visited_at, flags) '
        + 'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) '
        + 'ON CONFLICT(world_id, dim, bx, by, bz) DO UPDATE SET '
        + 'ax = excluded.ax, ay = excluded.ay, az = excluded.az, out_mask = excluded.out_mask, '
        + 'hits = excluded.hits, last_visited_at = excluded.last_visited_at, flags = excluded.flags',
      );
      for (const record of corridor.prepared.upserts) {
        upsertCell.run(
          wId,
          record.dim,
          record.bx,
          record.by,
          record.bz,
          record.anchor.x,
          record.anchor.y,
          record.anchor.z,
          record.outMask,
          record.hits,
          record.lastVisitedAt,
          record.flags,
        );
      }
    }

    connection
      .prepare(
        'INSERT INTO checkpoints (checkpoint_id, world_id, fragment_revision, topology_revision, voxel_revision, has_voxel, journal_revision, has_journal, ledger_revision, has_ledger, game_version, seq) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      )
      .run(
        checkpointId,
        wId,
        0,
        0,
        voxel.mode === 'none' ? 0 : voxel.voxelRevision,
        voxel.mode === 'none' ? 0 : 1,
        journal.mode === 'none' ? 0 : journal.revision,
        journal.mode === 'none' ? 0 : 1,
        ledger.mode === 'none' ? 0 : ledger.revision,
        ledger.mode === 'none' ? 0 : 1,
        gameVersion,
        nextSeq,
      );
    const voxelMaxSeqRow = connection
      .prepare('SELECT COALESCE(MAX(seq), -1) AS n FROM spatial_sections WHERE world_id = ?')
      .get(wId) as { n: number };
    return {
      ledgerStats,
      voxelStats: nextVoxelStats,
      voxelMaxSeq: voxelMaxSeqRow.n,
      journalStats: nextJournalStats,
      factsCommitted,
      ...(factsDeferred === undefined ? {} : { factsDeferred }),
    };
  });
  return tx();
}

/**
 * Append one captured journal batch, detecting conflicts inside the transaction.
 * A replay of an identical scoped id is a no-op (no quota growth, no overwrite);
 * different content throws and rolls back every domain in the checkpoint.
 */
function appendJournal(
  connection: Database.Database,
  wId: string,
  prepared: PreparedJournal,
  resolved: ResolvedJournalLimits,
  stats: { records: number; bytes: number },
): { records: number; bytes: number } {
  const next = { ...stats };
  const existingAction = connection.prepare(
    'SELECT payload FROM action_records WHERE world_id = ? AND session_id = ? AND id = ?',
  );
  const existingEvent = connection.prepare(
    'SELECT payload FROM spatial_events WHERE world_id = ? AND session_id = ? AND id = ?',
  );
  const insertAction = connection.prepare(
    'INSERT INTO action_records (world_id, id, session_id, dim, ts, payload) VALUES (?, ?, ?, ?, ?, ?)',
  );
  const insertEvent = connection.prepare(
    'INSERT INTO spatial_events (world_id, id, session_id, dim, kind, observed_at, payload) VALUES (?, ?, ?, ?, ?, ?, ?)',
  );

  const batchSeen = new Map<string, string>();
  for (const action of prepared.actions) {
    const key = JSON.stringify([action.sessionId, action.id]);
    const prior = batchSeen.get(key);
    if (prior !== undefined) {
      if (prior !== action.payload) {
        throw new JournalConflictError(
          `journal action conflict for session "${action.sessionId}" id "${action.id}": batch content differs`,
        );
      }
      continue;
    }
    batchSeen.set(key, action.payload);
    const existing = existingAction.get(wId, action.sessionId, action.id) as { payload: string } | undefined;
    if (existing !== undefined) {
      if (existing.payload !== action.payload) {
        throw new JournalConflictError(
          `journal action conflict for session "${action.sessionId}" id "${action.id}": committed content differs`,
        );
      }
      continue;
    }
    insertAction.run(wId, action.id, action.sessionId, action.dim, action.ts, action.payload);
    next.records += 1;
    next.bytes += Buffer.byteLength(action.payload, 'utf8');
  }

  const batchSeenEvents = new Map<string, string>();
  for (const event of prepared.events) {
    const key = JSON.stringify([event.sessionId, event.id]);
    const prior = batchSeenEvents.get(key);
    if (prior !== undefined) {
      if (prior !== event.payload) {
        throw new JournalConflictError(
          `journal event conflict for session "${event.sessionId}" id "${event.id}": batch content differs`,
        );
      }
      continue;
    }
    batchSeenEvents.set(key, event.payload);
    const existing = existingEvent.get(wId, event.sessionId, event.id) as { payload: string } | undefined;
    if (existing !== undefined) {
      if (existing.payload !== event.payload) {
        throw new JournalConflictError(
          `journal event conflict for session "${event.sessionId}" id "${event.id}": committed content differs`,
        );
      }
      continue;
    }
    insertEvent.run(wId, event.id, event.sessionId, event.dim, event.kind, event.observedAt, event.payload);
    next.records += 1;
    next.bytes += Buffer.byteLength(event.payload, 'utf8');
  }

  // Duplicate replays do not grow these counts, so a full-capacity replay still
  // succeeds. A genuinely new row is rejected (and the whole checkpoint rolls
  // back) rather than evicting old facts.
  if (next.records > resolved.maxCommittedRecords) {
    throw new Error(`journal exceeds maxCommittedRecords (${next.records})`);
  }
  if (next.bytes > resolved.maxCommittedBytes) {
    throw new Error(`journal exceeds maxCommittedBytes (${next.bytes})`);
  }
  return next;
}

/**
 * Verify the *post-increment* full voxel set still fits within the same limits a
 * fresh open would enforce, so a sequence of small increments can never build a
 * database that fails to re-open. Runs inside the checkpoint transaction; a throw
 * rolls back history + voxel + metadata together.
 */
function assertVoxelFullSetWithinLimits(
  stats: VoxelCommittedStats,
  wId: string,
  resolved: ResolvedSnapshotLimits,
): void {
  if (stats.sections > resolved.maxVoxelSections) {
    throw new Error(`snapshot exceeds maxVoxelSections (${stats.sections})`);
  }
  if (stats.observedCells > resolved.maxObservedCells) {
    throw new Error(`snapshot exceeds maxObservedCells (${stats.observedCells})`);
  }
  if (stats.paletteEntries > resolved.maxPaletteEntries) {
    throw new Error(`snapshot exceeds maxPaletteEntries (${stats.paletteEntries})`);
  }
  const voxelBytes =
    stats.payloadBytes +
    VOXEL_FRAME_BYTES +
    Buffer.byteLength(JSON.stringify(wId), 'utf8') +
    Math.max(0, stats.sections - 1);
  if (voxelBytes > resolved.maxBytes) {
    throw new Error(`snapshot exceeds maxBytes (${voxelBytes})`);
  }
}

function countRows(connection: Database.Database, table: string, wId: string): number {
  const row = connection
    .prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE world_id = ?`)
    .get(wId) as { n: number };
  return row.n;
}

function sumPayloadBytes(connection: Database.Database, table: string, wId: string): number {
  const row = connection
    .prepare(`SELECT COALESCE(SUM(octet_length(payload)), 0) AS n FROM ${table} WHERE world_id = ?`)
    .get(wId) as { n: number };
  return row.n;
}

// --- placement / chunk-visit / portal ledger --------------------------------

const PORTAL_ENDPOINT_KINDS = new Set(['nether_portal', 'end_portal', 'end_gateway']);
const PORTAL_TRAVERSAL_KINDS = new Set(['traversal', 'gateway']);
const PORTAL_DIRECTIONS = new Set(['outbound', 'return', 'unclassified']);

interface PreparedTraversal extends PortalTraversalRecord {
  fromEndpointJson: string | null;
  toEndpointJson: string | null;
}

interface PreparedLedger {
  placed: PlacedBlockRecord[];
  visits: ChunkVisitRecord[];
  traversals: PreparedTraversal[];
  bytes: number;
}

/** A fully validated ledger set to write: a complete replacement or a delta. */
interface PreparedLedgerWrite {
  mode: 'full' | 'delta';
  placed: PlacedBlockRecord[];
  visits: ChunkVisitRecord[];
  traversals: PreparedTraversal[];
  placedRemovals: string[];
  visitRemovals: string[];
  /** Serialized size of the sent set; for `full` this is the full-set figure. */
  bytes: number;
}

/** Committed ledger row counts and full-set serialized size, reported in the ACK. */
interface LedgerStats {
  placed: number;
  visits: number;
  traversals: number;
  bytes: number;
}

interface PreparedFactPlace {
  id: string;
  dim: string;
  observedAt: number;
  gone: number;
  goneAt: number | null;
  payload: string;
}

interface PreparedFactResource {
  id: string;
  dim: string;
  label: string;
  sourceX: number;
  sourceY: number;
  sourceZ: number;
  sourceCellVersion?: number;
  observedAt: number;
  revoked: number;
  revokedAt: number | null;
  payload: string;
}

interface PreparedFactContainer {
  id: string;
  dim: string;
  externalRef: string;
  x: number;
  y: number;
  z: number;
  observedAt: number;
  gone: number;
  goneAt: number | null;
  payload: string;
}

/** A validated facts-domain capture ready to write inside the checkpoint transaction. */
interface PreparedFacts {
  revision: number;
  places: PreparedFactPlace[];
  resources: PreparedFactResource[];
  containers: PreparedFactContainer[];
  bytes: number;
}

function ledgerInvalid(message: string): Error {
  return new Error(message);
}

function requireLedgerString(value: unknown, what: string): string {
  if (typeof value !== 'string' || value.length === 0) throw ledgerInvalid(`ledger ${what} must be a non-empty string`);
  return value;
}

function validateLedgerEndpoint(
  raw: PortalEndpointEvidence | null,
  what: string,
  wId: string,
  maxBytes: number,
): string | null {
  if (raw === null) return null;
  if (typeof raw !== 'object' || Array.isArray(raw)) throw ledgerInvalid(`ledger ${what} must be an object`);
  if (raw.worldId !== wId) throw ledgerInvalid(`ledger ${what}.worldId does not match "${wId}"`);
  requireLedgerString(raw.id, `${what}.id`);
  requireLedgerString(raw.dim, `${what}.dim`);
  if (!PORTAL_ENDPOINT_KINDS.has(raw.kind)) throw ledgerInvalid(`ledger ${what}.kind is not known`);
  if (typeof raw.portalObserved !== 'boolean') throw ledgerInvalid(`ledger ${what}.portalObserved must be a boolean`);
  if (!Number.isFinite(raw.observedAt)) throw ledgerInvalid(`ledger ${what}.observedAt must be finite`);
  if (!Number.isFinite(raw.pos?.x) || !Number.isFinite(raw.pos?.y) || !Number.isFinite(raw.pos?.z)) {
    throw ledgerInvalid(`ledger ${what}.pos must be finite`);
  }
  const json = JSON.stringify(raw);
  const bytes = Buffer.byteLength(json, 'utf8');
  if (bytes > maxBytes) throw ledgerInvalid(`ledger ${what} exceeds maxEndpointBytes (${bytes})`);
  return json;
}

/**
 * Re-validate and bound a complete ledger snapshot at the process/DB boundary,
 * independently of the main-thread store. The worker never trusts the session's
 * ordering or capacity checks: a checkpoint either commits a fully valid,
 * world-scoped ledger or rolls back with the rest of the batch.
 */
function prepareLedger(snapshot: LedgerSnapshot, wId: string, resolved: ResolvedLedgerLimits): PreparedLedger {
  if (snapshot === null || typeof snapshot !== 'object' || Array.isArray(snapshot)) {
    throw ledgerInvalid('ledger snapshot must be an object');
  }
  if (snapshot.worldId !== wId) throw ledgerInvalid('ledger snapshot worldId does not match session worldId');
  if (!Array.isArray(snapshot.placed) || !Array.isArray(snapshot.visits) || !Array.isArray(snapshot.traversals)) {
    throw ledgerInvalid('ledger snapshot arrays are malformed');
  }
  if (snapshot.placed.length > resolved.maxPlacedBlocks) {
    throw ledgerInvalid(`ledger exceeds maxPlacedBlocks (${snapshot.placed.length})`);
  }
  if (snapshot.visits.length > resolved.maxChunkVisits) {
    throw ledgerInvalid(`ledger exceeds maxChunkVisits (${snapshot.visits.length})`);
  }
  if (snapshot.traversals.length > resolved.maxPortalTraversals) {
    throw ledgerInvalid(`ledger exceeds maxPortalTraversals (${snapshot.traversals.length})`);
  }
  const bytes = Buffer.byteLength(JSON.stringify(snapshot), 'utf8');
  if (bytes > resolved.maxBytes) throw ledgerInvalid(`ledger exceeds maxBytes (${bytes})`);

  const placed: PlacedBlockRecord[] = [];
  const placedKeys = new Set<string>();
  for (const raw of snapshot.placed) {
    if (raw === null || typeof raw !== 'object') throw ledgerInvalid('ledger placed record must be an object');
    if (raw.worldId !== wId) throw ledgerInvalid('ledger placed record belongs to another world');
    const dim = raw.dim === null ? null : requireLedgerString(raw.dim, 'placed dim');
    if (!Number.isSafeInteger(raw.pos?.x) || !Number.isSafeInteger(raw.pos?.y) || !Number.isSafeInteger(raw.pos?.z)) {
      throw ledgerInvalid('ledger placed position must be integer grid coordinates');
    }
    const key = placedBlockKey(wId, dim, raw.pos.x, raw.pos.y, raw.pos.z);
    if (raw.key !== key) throw ledgerInvalid(`ledger placed key "${String(raw.key)}" does not match its coordinates`);
    if (placedKeys.has(key)) throw ledgerInvalid(`duplicate ledger placed key "${key}"`);
    placedKeys.add(key);
    requireLedgerString(raw.name, 'placed name');
    if (!Number.isSafeInteger(raw.lruAt) || raw.lruAt < 0) throw ledgerInvalid('ledger placed lruAt must be non-negative');
    if (raw.source !== 'legacy' && raw.source !== 'live') throw ledgerInvalid('ledger placed source is not known');
    placed.push({ ...raw, key, worldId: wId, dim, pos: { x: raw.pos.x, y: raw.pos.y, z: raw.pos.z } });
  }

  const visits: ChunkVisitRecord[] = [];
  const visitKeys = new Set<string>();
  for (const raw of snapshot.visits) {
    if (raw === null || typeof raw !== 'object') throw ledgerInvalid('ledger visit record must be an object');
    if (raw.worldId !== wId) throw ledgerInvalid('ledger visit record belongs to another world');
    const dim = requireLedgerString(raw.dim, 'visit dim');
    if (!Number.isSafeInteger(raw.cx) || !Number.isSafeInteger(raw.cz)) {
      throw ledgerInvalid('ledger visit chunk coordinates must be integers');
    }
    if (!Number.isSafeInteger(raw.count) || raw.count < 0) throw ledgerInvalid('ledger visit count must be non-negative');
    const key = chunkVisitKey(wId, dim, raw.cx, raw.cz);
    if (raw.key !== key) throw ledgerInvalid(`ledger visit key "${String(raw.key)}" does not match its coordinates`);
    if (visitKeys.has(key)) throw ledgerInvalid(`duplicate ledger visit key "${key}"`);
    visitKeys.add(key);
    if (raw.source !== 'legacy' && raw.source !== 'live') throw ledgerInvalid('ledger visit source is not known');
    visits.push({ ...raw, key, worldId: wId, dim });
  }

  const traversals: PreparedTraversal[] = [];
  const traversalIds = new Set<string>();
  for (const raw of snapshot.traversals) {
    if (raw === null || typeof raw !== 'object') throw ledgerInvalid('ledger traversal record must be an object');
    if (raw.worldId !== wId) throw ledgerInvalid('ledger traversal record belongs to another world');
    requireLedgerString(raw.fromId, 'traversal fromId');
    requireLedgerString(raw.toId, 'traversal toId');
    if (!Number.isFinite(raw.ts)) throw ledgerInvalid('ledger traversal ts must be finite');
    requireLedgerString(raw.fromSession, 'traversal fromSession');
    requireLedgerString(raw.toSession, 'traversal toSession');
    if (!Number.isSafeInteger(raw.fromObservation) || !Number.isSafeInteger(raw.toObservation)) {
      throw ledgerInvalid('ledger traversal observation ids must be integers');
    }
    if (!PORTAL_TRAVERSAL_KINDS.has(raw.kind)) throw ledgerInvalid('ledger traversal kind is not known');
    if (!PORTAL_DIRECTIONS.has(raw.direction)) throw ledgerInvalid('ledger traversal direction is not known');
    if (raw.source !== 'legacy' && raw.source !== 'live') throw ledgerInvalid('ledger traversal source is not known');
    const fromEndpointJson = validateLedgerEndpoint(raw.fromEndpoint, 'traversal fromEndpoint', wId, resolved.maxEndpointBytes);
    const toEndpointJson = validateLedgerEndpoint(raw.toEndpoint, 'traversal toEndpoint', wId, resolved.maxEndpointBytes);
    if (raw.fromEndpoint !== null && raw.fromEndpoint.id !== raw.fromId) {
      throw ledgerInvalid('ledger traversal fromEndpoint.id does not match fromId');
    }
    if (raw.toEndpoint !== null && raw.toEndpoint.id !== raw.toId) {
      throw ledgerInvalid('ledger traversal toEndpoint.id does not match toId');
    }
    const id = portalTraversalIdentity({ ...raw, kind: raw.kind });
    if (raw.id !== id) throw ledgerInvalid(`ledger traversal id "${String(raw.id)}" does not match its evidence`);
    if (traversalIds.has(id)) throw ledgerInvalid(`duplicate ledger traversal id "${id}"`);
    traversalIds.add(id);
    traversals.push({ ...raw, id, worldId: wId, fromEndpointJson, toEndpointJson });
  }

  return { placed, visits, traversals, bytes };
}

/**
 * Apply this world's ledger rows inside the checkpoint transaction. `full`
 * replaces the whole set; `delta` replaces/removes only the changed keys and
 * appends crossings. A crossing is never deleted, so a `delta` never describes
 * a portal row removal.
 */
function writeLedger(connection: Database.Database, wId: string, ledger: PreparedLedgerWrite): void {
  if (ledger.mode === 'full') {
    connection.prepare('DELETE FROM placed_blocks WHERE world_id = ?').run(wId);
    connection.prepare('DELETE FROM chunk_visits WHERE world_id = ?').run(wId);
    connection.prepare('DELETE FROM portal_traversals WHERE world_id = ?').run(wId);
  } else {
    const deletePlaced = connection.prepare('DELETE FROM placed_blocks WHERE world_id = ? AND key = ?');
    for (const key of ledger.placedRemovals) deletePlaced.run(wId, key);
    const deleteVisit = connection.prepare('DELETE FROM chunk_visits WHERE world_id = ? AND key = ?');
    for (const key of ledger.visitRemovals) deleteVisit.run(wId, key);
  }

  const upsertPlaced = connection.prepare(
    'INSERT INTO placed_blocks (key, world_id, dim, x, y, z, name, lru_at, source) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ' +
      'ON CONFLICT(key) DO UPDATE SET dim = excluded.dim, x = excluded.x, y = excluded.y, z = excluded.z, ' +
      'name = excluded.name, lru_at = excluded.lru_at, source = excluded.source',
  );
  for (const record of ledger.placed) {
    upsertPlaced.run(
      record.key,
      wId,
      record.dim,
      record.pos.x,
      record.pos.y,
      record.pos.z,
      record.name,
      record.lruAt,
      record.source,
    );
  }

  const upsertVisit = connection.prepare(
    'INSERT INTO chunk_visits (key, world_id, dim, cx, cz, count, source) VALUES (?, ?, ?, ?, ?, ?, ?) ' +
      'ON CONFLICT(key) DO UPDATE SET dim = excluded.dim, cx = excluded.cx, cz = excluded.cz, ' +
      'count = excluded.count, source = excluded.source',
  );
  for (const record of ledger.visits) {
    upsertVisit.run(record.key, wId, record.dim, record.cx, record.cz, record.count, record.source);
  }

  const upsertTraversal = connection.prepare(
    'INSERT INTO portal_traversals (id, world_id, kind, direction, from_id, to_id, ts, from_session, to_session, from_observation, to_observation, from_endpoint, to_endpoint, source) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ' +
      'ON CONFLICT(id) DO UPDATE SET kind = excluded.kind, direction = excluded.direction, ' +
      'from_id = excluded.from_id, to_id = excluded.to_id, ts = excluded.ts, ' +
      'from_session = excluded.from_session, to_session = excluded.to_session, ' +
      'from_observation = excluded.from_observation, to_observation = excluded.to_observation, ' +
      'from_endpoint = excluded.from_endpoint, to_endpoint = excluded.to_endpoint, source = excluded.source',
  );
  for (const record of ledger.traversals) {
    upsertTraversal.run(
      record.id,
      wId,
      record.kind,
      record.direction,
      record.fromId,
      record.toId,
      record.ts,
      record.fromSession,
      record.toSession,
      record.fromObservation,
      record.toObservation,
      record.fromEndpointJson,
      record.toEndpointJson,
      record.source,
    );
  }
}

/**
 * Enforce the post-write ledger row capacities and byte bound by reading the
 * committed set back inside the checkpoint transaction, so an incremental
 * sequence cannot accumulate past the limits. This checks counts and the
 * canonical serialized size only; per-record and endpoint validation happened
 * when each row was first prepared. Throws (rolling the transaction back) on
 * overflow; the committed figures are also returned for the ACK.
 */
function assertLedgerFullSetWithinLimits(
  connection: Database.Database,
  wId: string,
  resolved: ResolvedLedgerLimits,
): LedgerStats {
  const snapshot = readLedgerRows(connection, wId);
  if (snapshot.placed.length > resolved.maxPlacedBlocks) {
    throw new Error(`ledger exceeds maxPlacedBlocks (${snapshot.placed.length})`);
  }
  if (snapshot.visits.length > resolved.maxChunkVisits) {
    throw new Error(`ledger exceeds maxChunkVisits (${snapshot.visits.length})`);
  }
  if (snapshot.traversals.length > resolved.maxPortalTraversals) {
    throw new Error(`ledger exceeds maxPortalTraversals (${snapshot.traversals.length})`);
  }
  const bytes = Buffer.byteLength(JSON.stringify(snapshot), 'utf8');
  if (bytes > resolved.maxBytes) throw new Error(`ledger exceeds maxBytes (${bytes})`);
  return {
    placed: snapshot.placed.length,
    visits: snapshot.visits.length,
    traversals: snapshot.traversals.length,
    bytes,
  };
}

/**
 * Read this world's committed ledger rows into the same canonical snapshot shape
 * a checkpoint sends. Every recorded field is a stored column, so this is a
 * plain reconstruction, not an opaque decode.
 */
function readLedgerRows(connection: Database.Database, wId: string): LedgerSnapshot {
  const placed = (connection
    .prepare('SELECT key, world_id, dim, x, y, z, name, lru_at, source FROM placed_blocks WHERE world_id = ? ORDER BY lru_at, key')
    .all(wId) as {
      key: string;
      world_id: string;
      dim: string | null;
      x: number;
      y: number;
      z: number;
      name: string;
      lru_at: number;
      source: 'legacy' | 'live';
    }[]).map((row) => ({
      key: row.key,
      worldId: row.world_id,
      dim: row.dim,
      pos: { x: row.x, y: row.y, z: row.z },
      name: row.name,
      lruAt: row.lru_at,
      source: row.source,
    }));

  const visits = (connection
    .prepare('SELECT key, world_id, dim, cx, cz, count, source FROM chunk_visits WHERE world_id = ? ORDER BY key')
    .all(wId) as {
      key: string;
      world_id: string;
      dim: string;
      cx: number;
      cz: number;
      count: number;
      source: 'legacy' | 'live';
    }[]).map((row) => ({
      key: row.key,
      worldId: row.world_id,
      dim: row.dim,
      cx: row.cx,
      cz: row.cz,
      count: row.count,
      source: row.source,
    }));

  const traversals = (connection
    .prepare(
      'SELECT id, world_id, kind, direction, from_id, to_id, ts, from_session, to_session, from_observation, to_observation, from_endpoint, to_endpoint, source FROM portal_traversals WHERE world_id = ? ORDER BY ts, id',
    )
    .all(wId) as {
      id: string;
      world_id: string;
      kind: PortalTraversalRecord['kind'];
      direction: PortalTraversalRecord['direction'];
      from_id: string;
      to_id: string;
      ts: number;
      from_session: string;
      to_session: string;
      from_observation: number;
      to_observation: number;
      from_endpoint: string | null;
      to_endpoint: string | null;
      source: 'legacy' | 'live';
    }[]).map((row) => ({
      id: row.id,
      worldId: row.world_id,
      kind: row.kind,
      direction: row.direction,
      fromId: row.from_id,
      toId: row.to_id,
      ts: row.ts,
      fromSession: row.from_session,
      toSession: row.to_session,
      fromObservation: row.from_observation,
      toObservation: row.to_observation,
      fromEndpoint: parseStoredEndpoint(row.from_endpoint, 'traversal fromEndpoint'),
      toEndpoint: parseStoredEndpoint(row.to_endpoint, 'traversal toEndpoint'),
      source: row.source,
    }));

  return { worldId: wId, placed, visits, traversals };
}

/**
 * Encode and validate one captured ledger delta. The delta's shape and world
 * scope are checked here, then each sent row goes through `prepareLedger`; its
 * upserts are keyed and cannot repeat a key that is also removed, so a delta
 * never describes a deletion of something it also writes. The post-merge full
 * set is checked inside the transaction from the committed rows, never from
 * the delta alone.
 */
function prepareLedgerDelta(delta: LedgerDelta, wId: string, resolved: ResolvedLedgerLimits): PreparedLedgerWrite {
  if (delta === null || typeof delta !== 'object' || Array.isArray(delta)) {
    throw ledgerInvalid('ledger delta must be an object');
  }
  if (delta.worldId !== wId) throw ledgerInvalid('ledger delta worldId does not match session worldId');
  if (
    !Array.isArray(delta.placedUpserts) ||
    !Array.isArray(delta.placedRemovals) ||
    !Array.isArray(delta.visitUpserts) ||
    !Array.isArray(delta.visitRemovals) ||
    !Array.isArray(delta.traversals)
  ) {
    throw ledgerInvalid('ledger delta arrays are malformed');
  }
  // Shape/world validation above; per-record validation and the byte bound for
  // the sent rows happen in `prepareLedger`. The authoritative full-set
  // capacity/byte check runs inside the transaction after the merge.
  const prepared = prepareLedger(
    {
      worldId: wId,
      placed: delta.placedUpserts,
      visits: delta.visitUpserts,
      traversals: delta.traversals,
    },
    wId,
    resolved,
  );
  const placedUpsertKeys = new Set(prepared.placed.map((record) => record.key));
  const visitUpsertKeys = new Set(prepared.visits.map((record) => record.key));
  const placedRemovals = delta.placedRemovals.map((key) => {
    requireLedgerString(key, 'placed removal key');
    if (placedUpsertKeys.has(key)) throw ledgerInvalid(`ledger placed key "${key}" is both written and removed`);
    return key;
  });
  const visitRemovals = delta.visitRemovals.map((key) => {
    requireLedgerString(key, 'visit removal key');
    if (visitUpsertKeys.has(key)) throw ledgerInvalid(`ledger visit key "${key}" is both written and removed`);
    return key;
  });
  return { mode: 'delta', ...prepared, placedRemovals, visitRemovals };
}

function parseStoredEndpoint(raw: string | null, what: string): PortalEndpointEvidence | null {
  if (raw === null) return null;
  const parsed = JSON.parse(raw) as unknown;
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw ledgerInvalid(`corrupt ${what} payload`);
  }
  return parsed as PortalEndpointEvidence;
}

/**
 * Read this world's committed ledger. Payloads are bounded by count before decode;
 * a world with ledger rows but no ledger baseline is corruption, never an empty
 * ledger (a later full checkpoint would otherwise erase real rows).
 */
function loadLedger(
  connection: Database.Database,
  wId: string,
  resolved: ResolvedLedgerLimits,
): { baselineCheckpointId: string | null; snapshot: LedgerSnapshot | null; bytes: number } {
  const cp = connection
    .prepare('SELECT checkpoint_id FROM checkpoints WHERE world_id = ? AND has_ledger = 1 ORDER BY seq DESC LIMIT 1')
    .get(wId) as { checkpoint_id: string } | undefined;

  const placedRows = countRows(connection, 'placed_blocks', wId);
  const visitRows = countRows(connection, 'chunk_visits', wId);
  const traversalRows = countRows(connection, 'portal_traversals', wId);
  if (cp === undefined) {
    if (placedRows + visitRows + traversalRows > 0) {
      throw new Error('world has ledger rows but no ledger checkpoint metadata');
    }
    return { baselineCheckpointId: null, snapshot: null, bytes: 0 };
  }
  if (placedRows > resolved.maxPlacedBlocks) throw new Error(`ledger exceeds maxPlacedBlocks (${placedRows})`);
  if (visitRows > resolved.maxChunkVisits) throw new Error(`ledger exceeds maxChunkVisits (${visitRows})`);
  if (traversalRows > resolved.maxPortalTraversals) {
    throw new Error(`ledger exceeds maxPortalTraversals (${traversalRows})`);
  }

  const snapshot = readLedgerRows(connection, wId);
  // Re-validate everything read from disk through the same boundary as a write.
  const prepared = prepareLedger(snapshot, wId, resolved);
  return { baselineCheckpointId: cp.checkpoint_id, snapshot, bytes: prepared.bytes };
}

// --- semantic facts domain ---------------------------------------------------

function factBytes(value: string): number {
  return Buffer.byteLength(value, 'utf8');
}

/**
 * Re-validate and bound a facts-domain capture at the process/DB boundary. The
 * worker never trusts the session's capture: a checkpoint either commits a fully
 * valid, world-scoped facts domain or rolls back with the rest of the batch.
 */
function prepareFactsSnapshot(
  snapshot: FactCheckpointSnapshot,
  wId: string,
  resolved: ResolvedSnapshotLimits,
): PreparedFacts {
  const validated = validateFactCheckpointSnapshot(snapshot, wId);
  const total = validated.places.length + validated.resources.length + validated.containers.length;
  if (total > resolved.maxFacts) throw new Error(`facts exceed maxFacts (${total})`);

  let bytes = 0;
  const places = validated.places.map((record): PreparedFactPlace => {
    const payload = stringifyRecord(record);
    bytes += factBytes(payload);
    return {
      id: record.id,
      dim: record.dim,
      observedAt: record.observedAt,
      gone: record.gone ? 1 : 0,
      goneAt: record.goneAt ?? null,
      payload,
    };
  });
  const resources = validated.resources.map((record): PreparedFactResource => {
    const payload = stringifyRecord(record);
    bytes += factBytes(payload);
    return {
      id: record.id,
      dim: record.dim,
      label: record.label,
      sourceX: record.sourceCell.x,
      sourceY: record.sourceCell.y,
      sourceZ: record.sourceCell.z,
      ...(record.sourceCellVersion === undefined ? {} : { sourceCellVersion: record.sourceCellVersion }),
      observedAt: record.observedAt,
      revoked: record.revoked ? 1 : 0,
      revokedAt: record.revokedAt ?? null,
      payload,
    };
  });
  const containers = validated.containers.map((record): PreparedFactContainer => {
    const payload = stringifyRecord(record);
    bytes += factBytes(payload);
    return {
      id: record.id,
      dim: record.dim,
      externalRef: record.externalRef,
      x: record.pos.x,
      y: record.pos.y,
      z: record.pos.z,
      observedAt: record.observedAt,
      gone: record.gone ? 1 : 0,
      goneAt: record.goneAt ?? null,
      payload,
    };
  });
  if (bytes > resolved.maxFactBytes) {
    throw new Error(`facts exceed maxFactBytes (${bytes})`);
  }
  return { revision: validated.revision, places, resources, containers, bytes };
}

/**
 * Replace this world's facts rows and record the exact committed revision in the
 * same checkpoint transaction. Gone/revoked records are written, not deleted:
 * the default query projection is the only thing that hides them.
 */
function writeFacts(
  connection: Database.Database,
  wId: string,
  checkpointId: string,
  prepared: PreparedFacts,
): void {
  connection.prepare('DELETE FROM fact_places WHERE world_id = ?').run(wId);
  connection.prepare('DELETE FROM fact_resources WHERE world_id = ?').run(wId);
  connection.prepare('DELETE FROM fact_containers WHERE world_id = ?').run(wId);

  const insertPlace = connection.prepare(
    'INSERT INTO fact_places (world_id, id, dim, observed_at, gone, gone_at, payload) VALUES (?, ?, ?, ?, ?, ?, ?)',
  );
  for (const record of prepared.places) {
    insertPlace.run(
      wId,
      record.id,
      record.dim,
      record.observedAt,
      record.gone,
      record.goneAt,
      record.payload,
    );
  }

  const insertResource = connection.prepare(
    'INSERT INTO fact_resources (world_id, id, dim, label, source_x, source_y, source_z, observed_at, revoked, revoked_at, payload) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
  );
  for (const record of prepared.resources) {
    insertResource.run(
      wId,
      record.id,
      record.dim,
      record.label,
      record.sourceX,
      record.sourceY,
      record.sourceZ,
      record.observedAt,
      record.revoked,
      record.revokedAt,
      record.payload,
    );
  }

  const insertContainer = connection.prepare(
    'INSERT INTO fact_containers (world_id, id, dim, external_ref, x, y, z, observed_at, gone, gone_at, payload) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
  );
  for (const record of prepared.containers) {
    insertContainer.run(
      wId,
      record.id,
      record.dim,
      record.externalRef,
      record.x,
      record.y,
      record.z,
      record.observedAt,
      record.gone,
      record.goneAt,
      record.payload,
    );
  }

  connection
    .prepare(
      'INSERT INTO fact_domain (world_id, checkpoint_id, revision, migration_version, migration_target) VALUES (?, ?, ?, ?, ?) '
        + 'ON CONFLICT(world_id) DO UPDATE SET checkpoint_id = excluded.checkpoint_id, revision = excluded.revision, '
        + 'migration_version = excluded.migration_version, migration_target = excluded.migration_target',
    )
    .run(wId, checkpointId, prepared.revision, FACT_MIGRATION_VERSION, FACT_MIGRATION_TARGET);
}

function parseFactPayload<T>(payload: string, what: string): T {
  const parsed = JSON.parse(payload) as unknown;
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`corrupt ${what} payload`);
  }
  return parsed as T;
}

function sameStoredBoolean(value: number, expected: boolean, what: string): void {
  if (value !== (expected ? 1 : 0)) throw new Error(`corrupt ${what} state column`);
}

/**
 * Read this world's committed facts domain. Payloads are bounded before decode;
 * a world with fact rows but no domain record is corruption, never an empty
 * domain. A missing facts domain is returned as empty/null — this function never
 * reads topology, fragments or legacy JSON as a fallback.
 */
function loadFacts(
  connection: Database.Database,
  wId: string,
  resolved: ResolvedSnapshotLimits,
): {
  factsBaselineCheckpointId: string | null;
  factsSnapshot: FactCheckpointSnapshot | null;
  factsMigration: FactMigrationState;
} {
  const meta = readFactMigrationMeta(connection);
  const domain = connection
    .prepare(
      'SELECT checkpoint_id, revision, migration_version, migration_target FROM fact_domain WHERE world_id = ?',
    )
    .get(wId) as
    | {
        checkpoint_id: string;
        revision: number;
        migration_version: number;
        migration_target: string;
      }
    | undefined;

  const placeRows = countRows(connection, 'fact_places', wId);
  const resourceRows = countRows(connection, 'fact_resources', wId);
  const containerRows = countRows(connection, 'fact_containers', wId);
  const total = placeRows + resourceRows + containerRows;

  if (domain === undefined) {
    if (total > 0) throw new Error('world has fact rows but no facts domain metadata');
    return {
      factsBaselineCheckpointId: null,
      factsSnapshot: null,
      factsMigration: { version: meta.version, target: meta.target, committed: false },
    };
  }
  if (
    typeof domain.checkpoint_id !== 'string' ||
    domain.checkpoint_id.length === 0 ||
    !Number.isSafeInteger(domain.revision) ||
    domain.revision < 0 ||
    domain.migration_version !== meta.version ||
    domain.migration_target !== meta.target
  ) {
    throw new Error('corrupt facts domain metadata');
  }
  if (total > resolved.maxFacts) throw new Error(`facts exceed maxFacts (${total})`);

  const bytes =
    sumPayloadBytes(connection, 'fact_places', wId) +
    sumPayloadBytes(connection, 'fact_resources', wId) +
    sumPayloadBytes(connection, 'fact_containers', wId);
  if (bytes > resolved.maxFactBytes) throw new Error(`facts exceed maxFactBytes (${bytes})`);

  const places = (connection
    .prepare(
      'SELECT id, dim, observed_at, gone, gone_at, payload FROM fact_places WHERE world_id = ? ORDER BY id',
    )
    .all(wId) as {
    id: string;
    dim: string;
    observed_at: number;
    gone: number;
    gone_at: number | null;
    payload: string;
  }[]).map((row) => {
    const record = parseFactPayload<PlaceFact>(row.payload, 'fact place');
    if (
      record.id !== row.id ||
      record.worldId !== wId ||
      record.dim !== row.dim ||
      record.observedAt !== row.observed_at ||
      (record.goneAt ?? null) !== row.gone_at
    ) {
      throw new Error('corrupt fact place identity: payload disagrees with row columns');
    }
    sameStoredBoolean(row.gone, record.gone, 'fact place gone');
    return record;
  });

  const resources = (connection
    .prepare(
      'SELECT id, dim, label, source_x, source_y, source_z, observed_at, revoked, revoked_at, payload '
        + 'FROM fact_resources WHERE world_id = ? ORDER BY id',
    )
    .all(wId) as {
    id: string;
    dim: string;
    label: string;
    source_x: number;
    source_y: number;
    source_z: number;
    observed_at: number;
    revoked: number;
    revoked_at: number | null;
    payload: string;
  }[]).map((row) => {
    const record = parseFactPayload<ResourceAnchorFact>(row.payload, 'fact resource');
    if (
      record.id !== row.id ||
      record.worldId !== wId ||
      record.dim !== row.dim ||
      record.label !== row.label ||
      record.sourceCell.x !== row.source_x ||
      record.sourceCell.y !== row.source_y ||
      record.sourceCell.z !== row.source_z ||
      record.observedAt !== row.observed_at ||
      (record.revokedAt ?? null) !== row.revoked_at
    ) {
      throw new Error('corrupt fact resource identity: payload disagrees with row columns');
    }
    sameStoredBoolean(row.revoked, record.revoked, 'fact resource revoked');
    return record;
  });

  const containers = (connection
    .prepare(
      'SELECT id, dim, external_ref, x, y, z, observed_at, gone, gone_at, payload '
        + 'FROM fact_containers WHERE world_id = ? ORDER BY id',
    )
    .all(wId) as {
    id: string;
    dim: string;
    external_ref: string;
    x: number;
    y: number;
    z: number;
    observed_at: number;
    gone: number;
    gone_at: number | null;
    payload: string;
  }[]).map((row) => {
    const record = parseFactPayload<ContainerAnchorFact>(row.payload, 'fact container');
    if (
      record.id !== row.id ||
      record.worldId !== wId ||
      record.dim !== row.dim ||
      record.externalRef !== row.external_ref ||
      record.pos.x !== row.x ||
      record.pos.y !== row.y ||
      record.pos.z !== row.z ||
      record.observedAt !== row.observed_at ||
      (record.goneAt ?? null) !== row.gone_at
    ) {
      throw new Error('corrupt fact container identity: payload disagrees with row columns');
    }
    sameStoredBoolean(row.gone, record.gone, 'fact container gone');
    return record;
  });

  const factsSnapshot: FactCheckpointSnapshot = {
    worldId: wId,
    revision: domain.revision,
    places,
    resources,
    containers,
  };
  // Re-validate the reconstructed capture through the same boundary as a write.
  validateFactCheckpointSnapshot(factsSnapshot, wId);
  return {
    factsBaselineCheckpointId: domain.checkpoint_id,
    factsSnapshot,
    factsMigration: {
      version: domain.migration_version,
      target: domain.migration_target,
      committed: true,
    },
  };
}

/** Reject checkpoint rows whose ordering/identity/revision metadata is corrupt or out of range. */
function assertValidCheckpointMetadata(connection: Database.Database, wId: string): void {
  const bad = connection
    .prepare(
      `SELECT COUNT(*) AS n FROM checkpoints
       WHERE world_id = ?
         AND (typeof(seq) != 'integer' OR seq < 1
              OR typeof(fragment_revision) != 'integer' OR fragment_revision < 0
              OR typeof(topology_revision) != 'integer' OR topology_revision < 0
              OR typeof(checkpoint_id) != 'text'
              OR checkpoint_id = ''
              OR typeof(has_voxel) != 'integer' OR (has_voxel != 0 AND has_voxel != 1)
              OR typeof(voxel_revision) != 'integer' OR voxel_revision < 0
              OR typeof(has_journal) != 'integer' OR (has_journal != 0 AND has_journal != 1)
              OR typeof(journal_revision) != 'integer' OR journal_revision < 0
              OR typeof(has_ledger) != 'integer' OR (has_ledger != 0 AND has_ledger != 1)
              OR typeof(ledger_revision) != 'integer' OR ledger_revision < 0
              OR typeof(game_version) != 'text' OR game_version = '')`,
    )
    .get(wId) as { n: number };
  if (bad.n > 0) {
    throw new Error('corrupt checkpoint metadata');
  }
}

/** True when the database still carries one of the retired route tables. */
function hasTable(connection: Database.Database, name: string): boolean {
  return connection
    .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1")
    .get(name) !== undefined;
}

/**
 * Read only the row counts and old cutover marker of the retired route domains.
 * Payloads are never decoded or restored, and a fresh database without those
 * tables reports zero. This is the sole old-table read path.
 */
function loadLegacyStoreSummary(
  connection: Database.Database,
  wId: string,
): LegacyStoreSummary {
  assertValidCheckpointMetadata(connection, wId);
  const count = (table: string): number =>
    hasTable(connection, table) ? countRows(connection, table, wId) : 0;
  const fragments = count('path_fragments');
  const traversals = count('traversal_evidence');
  const nodes = count('spatial_nodes');
  const edges = count('spatial_edges');
  // The older cutover marker is one indexed point lookup, not a topology read.
  // The facts migration receipt (`curio_semantic_migration_v1:<worldId>`) is a
  // different record and never answers this question.
  const migrationMarker = hasTable(connection, 'spatial_nodes')
    && connection
      .prepare("SELECT 1 FROM spatial_nodes WHERE world_id = ? AND id = 'curio:migration' LIMIT 1")
      .get(wId) !== undefined;
  return { fragments, traversals, nodes, edges, migrationMarker };
}


/**
 * Decode one voxel section payload through the shared versioned decoder.
 *
 * The caller checks stored bytes before reading. For v3, charge any additional
 * expanded bytes against the remaining budget before retaining the snapshot.
 */
function decodeVoxelSection(payload: string, budget?: { remaining: number }): VoxelSectionSnapshot {
  const parsed = JSON.parse(payload) as { v?: unknown } | null;
  const section = decodeVoxelSectionPayload(parsed);
  if (budget !== undefined && parsed?.v === VOXEL_SECTION_PAYLOAD_VERSION) {
    const expansion = estimateVoxelSectionSnapshotBytes(section) - Buffer.byteLength(payload, 'utf8');
    budget.remaining -= Math.max(0, expansion);
    if (budget.remaining < 0) throw new Error('decoded voxel snapshot exceeds maxBytes');
  }
  return section;
}

function loadVoxel(
  connection: Database.Database,
  wId: string,
  resolved: ResolvedSnapshotLimits,
  byteBudget: number,
): { voxelBaselineCheckpointId: string | null; voxelSnapshot: VoxelCheckpointSnapshot | null; bytes: number } {
  const cp = connection
    .prepare('SELECT checkpoint_id FROM checkpoints WHERE world_id = ? AND has_voxel = 1 ORDER BY seq DESC LIMIT 1')
    .get(wId) as { checkpoint_id: string } | undefined;
  if (cp === undefined) {
    // Corruption guard: voxel rows without a voxel checkpoint must not read as
    // "never saved" (the next empty combined checkpoint would otherwise erase them).
    if (countRows(connection, 'spatial_sections', wId) > 0) {
      throw new Error('world has voxel rows but no voxel checkpoint metadata');
    }
    return { voxelBaselineCheckpointId: null, voxelSnapshot: null, bytes: 0 };
  }

  const sections = countRows(connection, 'spatial_sections', wId);
  const bytes =
    sumPayloadBytes(connection, 'spatial_sections', wId) +
    VOXEL_FRAME_BYTES +
    Buffer.byteLength(JSON.stringify(wId), 'utf8') +
    Math.max(0, sections - 1);
  if (sections > resolved.maxVoxelSections) {
    throw new Error(`snapshot exceeds maxVoxelSections (${sections})`);
  }
  // The remaining byte budget (history already consumed) is enforced here, before
  // any payload is read or decoded, so the shared combined budget is respected
  // without first materializing the voxel records.
  if (bytes > byteBudget) {
    throw new Error(`snapshot exceeds maxBytes (${bytes})`);
  }

  const rows = connection
    .prepare(
      'SELECT id, dimension, cx, cz, sy, payload FROM spatial_sections WHERE world_id = ? ORDER BY seq',
    )
    .all(wId) as {
    id: string;
    dimension: string;
    cx: number;
    cz: number;
    sy: number;
    payload: string;
  }[];
  const decoded: VoxelSectionSnapshot[] = [];
  const expandedBudget = { remaining: byteBudget - bytes };
  let observedCells = 0;
  let paletteEntries = 0;
  for (const row of rows) {
    // The explicit columns are the indexed identity; they must agree with the id
    // JSON on every read, not only in manual directory loading.
    sectionIdentity(row);
    const section = decodeVoxelSection(row.payload, expandedBudget);
    if (
      section.dim !== row.dimension ||
      section.cx !== row.cx ||
      section.cz !== row.cz ||
      section.sy !== row.sy
    ) {
      throw new Error('corrupt section identity: payload coordinates disagree with row columns');
    }
    observedCells += section.evidence.length;
    paletteEntries += section.palette.length;
    if (observedCells > resolved.maxObservedCells) {
      throw new Error(`snapshot exceeds maxObservedCells (${observedCells})`);
    }
    if (paletteEntries > resolved.maxPaletteEntries) {
      throw new Error(`snapshot exceeds maxPaletteEntries (${paletteEntries})`);
    }
    decoded.push(section);
  }
  return { voxelBaselineCheckpointId: cp.checkpoint_id, voxelSnapshot: { worldId: wId, sections: decoded }, bytes };
}

/**
 * Read only the committed section directory (manual loading): identity, stable
 * order, committed payload byte size, and the committed observed-cell/palette/
 * revision metadata — never the payloads. The byte/count budget is checked before
 * any row is materialized, so a manual open never decodes a single payload.
 */
function readVoxelStats(connection: Database.Database, wId: string): VoxelCommittedStats {
  const row = connection
    .prepare(
      'SELECT COUNT(*) AS sections, COALESCE(SUM(observed_cells), 0) AS observed_cells, '
      + 'COALESCE(SUM(palette_entries), 0) AS palette_entries, COALESCE(SUM(octet_length(payload)), 0) AS payload_bytes '
      + 'FROM spatial_sections WHERE world_id = ?',
    )
    .get(wId) as { sections: number; observed_cells: number; palette_entries: number; payload_bytes: number };
  return {
    sections: row.sections,
    observedCells: row.observed_cells,
    paletteEntries: row.palette_entries,
    payloadBytes: row.payload_bytes,
  };
}

/** Serialized directory size, identical to the open-path watermark. */
function voxelDirectoryBytes(stats: VoxelCommittedStats, wId: string): number {
  return stats.payloadBytes
    + VOXEL_FRAME_BYTES
    + Buffer.byteLength(JSON.stringify(wId), 'utf8')
    + Math.max(0, stats.sections - 1);
}

function loadVoxelDirectory(
  connection: Database.Database,
  wId: string,
  resolved: ResolvedSnapshotLimits,
  byteBudget: number,
): {
  voxelBaselineCheckpointId: string | null;
  voxelDirectoryKeys: SectionKey[];
  voxelDirectorySummary: VoxelDirectorySummary;
  bytes: number;
} {
  const empty: VoxelDirectorySummary = {
    sections: 0, observedCells: 0, paletteEntries: 0, bytes: 0, maxSeq: -1,
  };
  const cp = connection
    .prepare('SELECT checkpoint_id FROM checkpoints WHERE world_id = ? AND has_voxel = 1 ORDER BY seq DESC LIMIT 1')
    .get(wId) as { checkpoint_id: string } | undefined;
  if (cp === undefined) {
    if (countRows(connection, 'spatial_sections', wId) > 0) {
      throw new Error('world has voxel rows but no voxel checkpoint metadata');
    }
    return {
      voxelBaselineCheckpointId: null,
      voxelDirectoryKeys: [],
      voxelDirectorySummary: empty,
      bytes: 0,
    };
  }

  const totals = connection
    .prepare(
      'SELECT COUNT(*) AS sections, COALESCE(SUM(observed_cells), 0) AS observed_cells, '
      + 'COALESCE(SUM(palette_entries), 0) AS palette_entries, COALESCE(SUM(octet_length(payload)), 0) AS payload_bytes, '
      + 'COALESCE(MAX(seq), -1) AS max_seq FROM spatial_sections WHERE world_id = ?',
    )
    .get(wId) as { sections: number; observed_cells: number; palette_entries: number; payload_bytes: number; max_seq: number };
  const sections = totals.sections;
  const bytes = voxelDirectoryBytes(
    {
      sections: totals.sections,
      observedCells: totals.observed_cells,
      paletteEntries: totals.palette_entries,
      payloadBytes: totals.payload_bytes,
    },
    wId,
  );
  if (sections > resolved.maxVoxelSections) {
    throw new Error(`snapshot exceeds maxVoxelSections (${sections})`);
  }
  if (totals.observed_cells > resolved.maxObservedCells) {
    throw new Error(`snapshot exceeds maxObservedCells (${totals.observed_cells})`);
  }
  if (totals.palette_entries > resolved.maxPaletteEntries) {
    throw new Error(`snapshot exceeds maxPaletteEntries (${totals.palette_entries})`);
  }
  if (bytes > byteBudget) {
    throw new Error(`snapshot exceeds maxBytes (${bytes})`);
  }

  const rows = connection
    .prepare('SELECT id, dimension, cx, cz, sy FROM spatial_sections WHERE world_id = ? ORDER BY seq')
    .all(wId) as { id: string; dimension: string; cx: number; cz: number; sy: number }[];
  const voxelDirectoryKeys: SectionKey[] = rows.map((row) => {
    const [dim, cx, cz, sy] = sectionIdentity(row);
    return { worldId: wId, dim, cx, cz, sy };
  });
  return {
    voxelBaselineCheckpointId: cp.checkpoint_id,
    voxelDirectoryKeys,
    voxelDirectorySummary: {
      sections,
      observedCells: totals.observed_cells,
      paletteEntries: totals.palette_entries,
      bytes,
      maxSeq: totals.max_seq,
    },
    bytes,
  };
}

/**
 * Read only the committed journal baseline/count metadata for this world —
 * payloads are never decoded or loaded. This still scans committed metadata for
 * this world (`COUNT(*)` plus `SUM(octet_length(payload))` over both tables), so
 * reopen work grows with the number of committed rows, not with payload size or
 * decode cost.
 */
function loadJournalMeta(
  connection: Database.Database,
  wId: string,
  resolved: ResolvedJournalLimits,
): {
  baselineCheckpointId: string | null;
  revision: number;
  recordCount: number;
  recordBytes: number;
} {
  const cp = connection
    .prepare(
      'SELECT checkpoint_id, journal_revision FROM checkpoints WHERE world_id = ? AND has_journal = 1 ORDER BY seq DESC LIMIT 1',
    )
    .get(wId) as { checkpoint_id: string; journal_revision: number } | undefined;
  const recordCount = countRows(connection, 'action_records', wId) + countRows(connection, 'spatial_events', wId);
  const recordBytes =
    sumPayloadBytes(connection, 'action_records', wId) + sumPayloadBytes(connection, 'spatial_events', wId);
  if (cp === undefined) {
    // Corruption guard: rows must not read as an empty journal when their
    // checkpoint baseline is missing.
    if (recordCount > 0) throw new Error('world has journal rows but no journal checkpoint metadata');
    return { baselineCheckpointId: null, revision: 0, recordCount, recordBytes };
  }
  if (recordCount > resolved.maxCommittedRecords) {
    throw new Error(`journal exceeds maxCommittedRecords (${recordCount})`);
  }
  if (recordBytes > resolved.maxCommittedBytes) {
    throw new Error(`journal exceeds maxCommittedBytes (${recordBytes})`);
  }
  return { baselineCheckpointId: cp.checkpoint_id, revision: cp.journal_revision, recordCount, recordBytes };
}

/** Parse a stable section id (`JSON.stringify([dim, cx, cz, sy])`) back into its parts. */
function parseSectionId(id: string): [string, number, number, number] {
  const arr = JSON.parse(id) as unknown;
  if (
    !Array.isArray(arr) ||
    arr.length !== 4 ||
    typeof arr[0] !== 'string' ||
    !Number.isInteger(arr[1]) ||
    !Number.isInteger(arr[2]) ||
    !Number.isInteger(arr[3])
  ) {
    throw new Error('corrupt section id');
  }
  return [arr[0], arr[1] as number, arr[2] as number, arr[3] as number];
}

/**
 * Resolve one section's identity from its explicit columns and verify it against
 * the legacy `id` JSON. A mismatch is corruption, never a silent preference for
 * one copy: mixing a column-sourced dimension with a payload from another cell
 * would otherwise smuggle facts across sections/dimensions.
 */
function sectionIdentity(row: {
  id: string;
  dimension: string;
  cx: number;
  cz: number;
  sy: number;
}): [string, number, number, number] {
  const [dim, cx, cz, sy] = parseSectionId(row.id);
  if (dim !== row.dimension || cx !== row.cx || cz !== row.cz || sy !== row.sy) {
    throw new Error('corrupt section identity: explicit coordinates disagree with id');
  }
  return [dim, cx, cz, sy];
}

/** Read this world's committed corridor lattice rows. Never decoded or derived. */
function loadCorridorCells(connection: Database.Database, wId: string): CorridorCellRecord[] {
  const rows = connection
    .prepare(
      'SELECT dim, bx, by, bz, ax, ay, az, out_mask, hits, last_visited_at, flags '
      + 'FROM corridor_lattice_cells WHERE world_id = ? ORDER BY dim, bx, by, bz',
    )
    .all(wId) as {
      dim: string;
      bx: number;
      by: number;
      bz: number;
      ax: number;
      ay: number;
      az: number;
      out_mask: number;
      hits: number;
      last_visited_at: number;
      flags: number;
    }[];
  return rows.map((row) => ({
    dim: row.dim,
    bx: row.bx,
    by: row.by,
    bz: row.bz,
    anchor: { x: row.ax, y: row.ay, z: row.az },
    outMask: row.out_mask,
    hits: row.hits,
    lastVisitedAt: row.last_visited_at,
    flags: row.flags,
    fromPriorSession: true,
  }));
}

function handleOpen(msg: WorkerRequest & { type: 'open' }): void {
  const connection = openDatabase(msg.databasePath);
  db = connection;
  worldId = msg.worldId;
  limits = msg.limits;
  journalLimits = msg.journalLimits;
  ledgerLimits = msg.ledgerLimits ?? DEFAULT_LEDGER_LIMITS;
  try {
    const legacyStore = loadLegacyStoreSummary(connection, msg.worldId);
    const journal = loadJournalMeta(connection, msg.worldId, msg.journalLimits);
    voxelStats = readVoxelStats(connection, msg.worldId);
    // The seq watermark is monotonic across deletes: initialize it for databases
    // written before the watermark existed, and never derive allocation from
    // MAX(seq) again (a pruned max seq must not be reused by a new section).
    writeVoxelNextSeq(
      connection,
      msg.worldId,
      Math.max(readVoxelNextSeq(connection, msg.worldId), voxelStats.sections === 0
        ? 0
        : ((connection
            .prepare('SELECT COALESCE(MAX(seq), -1) AS n FROM spatial_sections WHERE world_id = ?')
            .get(msg.worldId) as { n: number }).n + 1)),
    );
    journalStats = { records: journal.recordCount, bytes: journal.recordBytes };
    // The Minecraft game version of the voxel baseline this open restores from.
    // It is read from the latest *voxel* checkpoint (`has_voxel = 1`), never from
    // an older row that wrote no voxel data. `'unknown'` means the rows never
    // recorded one (pre-v8 rows); a world with no voxel baseline is reported null.
    const voxelBaselineCheckpoint = connection
      .prepare('SELECT game_version FROM checkpoints WHERE world_id = ? AND has_voxel = 1 ORDER BY seq DESC LIMIT 1')
      .get(msg.worldId) as { game_version: string } | undefined;
    let voxelBaselineCheckpointId: string | null = null;
    let voxelSnapshot: VoxelCheckpointSnapshot | null = null;
    let voxelDirectoryKeys: SectionKey[] = [];
    let voxelDirectorySummary: VoxelDirectorySummary = {
      sections: 0, observedCells: 0, paletteEntries: 0, bytes: 0, maxSeq: -1,
    };
    let ledgerBaselineCheckpointId: string | null = null;
    let ledgerSnapshot: LedgerSnapshot | null = null;
    // A missing facts domain stays empty; it is never reconstructed from the
    // retired route tables.
    const facts = loadFacts(connection, msg.worldId, msg.limits);
    // The byte budget is checked against `octet_length` *before* any voxel
    // payload is read or decoded.
    if (msg.voxelLoading === 'manual') {
      const voxel = loadVoxelDirectory(connection, msg.worldId, msg.limits, msg.limits.maxBytes);
      voxelBaselineCheckpointId = voxel.voxelBaselineCheckpointId;
      voxelDirectoryKeys = voxel.voxelDirectoryKeys;
      voxelDirectorySummary = voxel.voxelDirectorySummary;
    } else {
      const voxel = loadVoxel(connection, msg.worldId, msg.limits, msg.limits.maxBytes);
      voxelBaselineCheckpointId = voxel.voxelBaselineCheckpointId;
      voxelSnapshot = voxel.voxelSnapshot;
    }
    const ledger = loadLedger(connection, msg.worldId, ledgerLimits);
    ledgerBaselineCheckpointId = ledger.baselineCheckpointId;
    ledgerSnapshot = ledger.snapshot;
    const corridorCells = loadCorridorCells(connection, msg.worldId);
    respond({
      type: 'open_ok',
      requestId: msg.requestId,
      voxelBaselineCheckpointId,
      voxelSnapshot,
      voxelDirectoryKeys,
      voxelDirectorySummary,
      journalBaselineCheckpointId: journal.baselineCheckpointId,
      journalRevision: journal.revision,
      journalRecordCount: journal.recordCount,
      journalRecordBytes: journal.recordBytes,
      ledgerBaselineCheckpointId,
      ledgerSnapshot,
      factsBaselineCheckpointId: facts.factsBaselineCheckpointId,
      factsSnapshot: facts.factsSnapshot,
      factsMigration: facts.factsMigration,
      legacyFactsMigrationVersion: readSchemaMeta(db!, 'curio_semantic_migration_v1:' + msg.worldId) === '1' ? 1 : 0,
      legacyStore,
      gameVersion: voxelBaselineCheckpoint?.game_version ?? null,
      corridorCells,
    });
  } catch (err) {
    db = null;
    worldId = null;
    limits = null;
    journalLimits = null;
    ledgerLimits = DEFAULT_LEDGER_LIMITS;
    voxelStats = null;
    journalStats = null;
    connection.close();
    const message = (err as Error).message;
    const kind = /exceeds/.test(message) ? 'capacity' : 'data';
    respond({ type: 'error', requestId: msg.requestId, kind, message });
  }
}

function handleCheckpoint(msg: WorkerRequest & { type: 'checkpoint' }): void {
  if (db === null || worldId === null || limits === null || journalLimits === null) {
    respond({ type: 'error', requestId: msg.requestId, kind: 'invalid_argument', message: 'worker is not open' });
    return;
  }
  if (msg.worldId !== worldId) {
    respond({ type: 'error', requestId: msg.requestId, kind: 'invalid_argument', message: 'checkpoint worldId does not match session worldId' });
    return;
  }
  if (msg.journalMode !== 'none' && msg.journalMode !== 'append') {
    respond({ type: 'error', requestId: msg.requestId, kind: 'invalid_argument', message: 'invalid journal save mode' });
    return;
  }
  if (!Number.isSafeInteger(msg.journalRevision) || msg.journalRevision < 0) {
    respond({ type: 'error', requestId: msg.requestId, kind: 'invalid_argument', message: 'journal revision must be a non-negative safe integer' });
    return;
  }
  if (msg.journalMode === 'none' && (msg.journalBatch.actions.length > 0 || msg.journalBatch.events.length > 0)) {
    respond({ type: 'error', requestId: msg.requestId, kind: 'invalid_argument', message: 'journal mode none must not carry records' });
    return;
  }
  const ledgerMode = msg.ledgerMode ?? 'none';
  if (ledgerMode !== 'none' && ledgerMode !== 'full' && ledgerMode !== 'delta') {
    respond({ type: 'error', requestId: msg.requestId, kind: 'invalid_argument', message: 'invalid ledger save mode' });
    return;
  }
  const ledgerRevision = msg.ledgerRevision ?? 0;
  if (!Number.isSafeInteger(ledgerRevision) || ledgerRevision < 0) {
    respond({ type: 'error', requestId: msg.requestId, kind: 'invalid_argument', message: 'ledger revision must be a non-negative safe integer' });
    return;
  }
  if (ledgerMode === 'none' && (msg.ledgerSnapshot !== undefined || msg.ledgerDelta !== undefined)) {
    respond({ type: 'error', requestId: msg.requestId, kind: 'invalid_argument', message: 'ledger mode none must not carry a snapshot or delta' });
    return;
  }
  if (ledgerMode === 'full' && msg.ledgerSnapshot === undefined) {
    respond({ type: 'error', requestId: msg.requestId, kind: 'invalid_argument', message: 'ledger mode full requires a snapshot' });
    return;
  }
  if (ledgerMode === 'delta' && msg.ledgerDelta === undefined) {
    respond({ type: 'error', requestId: msg.requestId, kind: 'invalid_argument', message: 'ledger mode delta requires a delta' });
    return;
  }
  if (msg.completeLegacyFactsMigration !== undefined && typeof msg.completeLegacyFactsMigration !== 'boolean') {
    respond({ type: 'error', requestId: msg.requestId, kind: 'invalid_argument', message: 'invalid migration receipt' });
    return;
  }
  if (msg.completeLegacyFactsMigration === true && msg.factsMode !== 'full') {
    respond({ type: 'error', requestId: msg.requestId, kind: 'invalid_argument', message: 'migration requires a complete facts capture' });
    return;
  }
  const factsMode = msg.factsMode ?? 'none';
  if (factsMode !== 'none' && factsMode !== 'full') {
    respond({ type: 'error', requestId: msg.requestId, kind: 'invalid_argument', message: 'invalid facts save mode' });
    return;
  }
  const factsRevision = msg.factsRevision ?? 0;
  if (!Number.isSafeInteger(factsRevision) || factsRevision < 0) {
    respond({ type: 'error', requestId: msg.requestId, kind: 'invalid_argument', message: 'facts revision must be a non-negative safe integer' });
    return;
  }
  if (factsMode === 'none' && msg.factsSnapshot !== undefined) {
    respond({ type: 'error', requestId: msg.requestId, kind: 'invalid_argument', message: 'facts mode none must not carry a snapshot' });
    return;
  }
  if (factsMode === 'full' && msg.factsSnapshot === undefined) {
    respond({ type: 'error', requestId: msg.requestId, kind: 'invalid_argument', message: 'facts mode full requires a snapshot' });
    return;
  }
  const gameVersion = msg.gameVersion === undefined ? UNKNOWN_GAME_VERSION : msg.gameVersion;
  if (typeof gameVersion !== 'string' || gameVersion.length === 0) {
    respond({ type: 'error', requestId: msg.requestId, kind: 'invalid_argument', message: 'game version must be a non-empty string' });
    return;
  }
  const corridorMode = msg.corridorMode ?? 'none';
  if (corridorMode !== 'none' && corridorMode !== 'delta') {
    respond({ type: 'error', requestId: msg.requestId, kind: 'invalid_argument', message: 'invalid corridor save mode' });
    return;
  }
  const corridorRevision = msg.corridorRevision ?? 0;
  if (!Number.isSafeInteger(corridorRevision) || corridorRevision < 0) {
    respond({ type: 'error', requestId: msg.requestId, kind: 'invalid_argument', message: 'corridor revision must be a non-negative safe integer' });
    return;
  }
  if (corridorMode === 'none' && msg.corridorBatch !== undefined) {
    respond({ type: 'error', requestId: msg.requestId, kind: 'invalid_argument', message: 'corridor mode none must not carry a batch' });
    return;
  }
  if (corridorMode === 'delta' && msg.corridorBatch === undefined) {
    respond({ type: 'error', requestId: msg.requestId, kind: 'invalid_argument', message: 'corridor mode delta requires a batch' });
    return;
  }

  let preparedVoxel: PreparedVoxelSnapshot | null = null;
  let preparedJournal: PreparedJournal;
  let preparedLedger: PreparedLedgerWrite | null = null;
  let preparedFacts: PreparedFacts | null = null;
  let preparedCorridor: PreparedCorridorBatch | null = null;
  try {
    if (msg.voxelMode !== 'none') {
      if (msg.voxelSnapshot.worldId !== worldId) {
        throw new Error('voxel snapshot worldId does not match session worldId');
      }
      preparedVoxel = prepareVoxelSnapshot(msg.voxelSnapshot, gameVersion);
      if (preparedVoxel.sections.length > limits.maxVoxelSections) {
        throw new Error(`snapshot exceeds maxVoxelSections (${preparedVoxel.sections.length})`);
      }
      if (preparedVoxel.bytes > limits.maxBytes) {
        throw new Error(`snapshot exceeds maxBytes (${preparedVoxel.bytes})`);
      }
    }
    preparedJournal =
      msg.journalMode === 'none'
        ? { actions: [], events: [], bytes: 0 }
        : prepareJournalBatch(msg.journalBatch, worldId, journalLimits);
    if (ledgerMode === 'full') {
      preparedLedger = {
        mode: 'full',
        ...prepareLedger(msg.ledgerSnapshot!, worldId, ledgerLimits),
        placedRemovals: [],
        visitRemovals: [],
      };
    } else if (ledgerMode === 'delta') {
      preparedLedger = prepareLedgerDelta(msg.ledgerDelta!, worldId, ledgerLimits);
    }
    if (factsMode === 'full') {
      preparedFacts = prepareFactsSnapshot(msg.factsSnapshot!, worldId, limits);
      if (preparedFacts.revision !== factsRevision) {
        throw new Error('facts revision does not match the captured snapshot revision');
      }
    }
    if (corridorMode === 'delta') {
      preparedCorridor = prepareCorridorBatch(msg.corridorBatch!);
    }
  } catch (err) {
    respond({
      type: 'error',
      requestId: msg.requestId,
      kind: err instanceof Error && /exceeds/.test(err.message) ? 'capacity' : 'data',
      message: (err as Error).message,
    });
    return;
  }
  let committedLedger: LedgerStats | null = null;
  let committedVoxelMaxSeq = -1;
  let factsCommitted = false;
  let factsDeferred: FactSourceGap | undefined;
  try {
    const committed = writeCheckpoint(db, msg.checkpointId, msg.worldId, gameVersion, {
      mode: msg.voxelMode,
      voxelRevision: msg.voxelRevision,
      sections: preparedVoxel?.sections ?? [],
    }, {
      mode: msg.journalMode,
      revision: msg.journalRevision,
      prepared: preparedJournal,
    }, {
      mode: ledgerMode,
      revision: ledgerRevision,
      prepared: preparedLedger,
    }, {
      mode: factsMode,
      prepared: preparedFacts,
      completeLegacyMigration: msg.completeLegacyFactsMigration,
    }, {
      mode: corridorMode,
      prepared: preparedCorridor,
    }, limits, journalLimits);
    committedLedger = committed.ledgerStats;
    voxelStats = committed.voxelStats;
    committedVoxelMaxSeq = committed.voxelMaxSeq;
    journalStats = committed.journalStats;
    factsCommitted = committed.factsCommitted;
    factsDeferred = committed.factsDeferred;
  } catch (err) {
    // Capacity/conflict rejections raised inside the transaction roll the whole
    // batch back; a conflict is never reported as a generic SQL fault.
    const message = (err as Error).message;
    const kind =
      err instanceof JournalConflictError ? 'conflict' : /exceeds/.test(message) ? 'capacity' : 'sql';
    respond({ type: 'error', requestId: msg.requestId, kind, message });
    return;
  }
  const voxelBytes = (preparedVoxel?.sections ?? []).map((s) => {
    const [dim, cx, cz, sy] = parseSectionId(s.id);
    return { dim, cx, cz, sy, bytes: Buffer.byteLength(s.payload, 'utf8') };
  });
  respond({
    type: 'checkpoint_ok',
    requestId: msg.requestId,
    checkpointId: msg.checkpointId,
    voxelBytes,
    voxelMaxSeq: committedVoxelMaxSeq,
    journalRecordCount: journalStats?.records ?? 0,
    journalRecordBytes: journalStats?.bytes ?? 0,
    factsCommitted,
    ...(factsDeferred === undefined ? {} : { factsDeferred }),
    ...(committedLedger === null
      ? {}
      : {
          ledgerRecordCount: committedLedger.placed + committedLedger.visits + committedLedger.traversals,
          ledgerRecordBytes: committedLedger.bytes,
        }),
  });
}

function handleDirectoryPage(msg: WorkerRequest & { type: 'directory_page' }): void {
  if (db === null || worldId === null) {
    respond({ type: 'error', requestId: msg.requestId, kind: 'invalid_argument', message: 'worker is not open' });
    return;
  }
  if (msg.worldId !== worldId) {
    respond({ type: 'error', requestId: msg.requestId, kind: 'invalid_argument', message: 'directory worldId does not match session worldId' });
    return;
  }
  if (!Number.isSafeInteger(msg.limit) || msg.limit < 1 || msg.limit > 1024) {
    respond({ type: 'error', requestId: msg.requestId, kind: 'invalid_argument', message: 'directory limit must be an integer in 1..1024' });
    return;
  }
  if (msg.after !== undefined && (!Number.isSafeInteger(msg.after) || msg.after < 0)) {
    respond({ type: 'error', requestId: msg.requestId, kind: 'invalid_argument', message: 'directory after must be a non-negative safe integer' });
    return;
  }
  const rows = db
    .prepare(
      'SELECT id, seq, octet_length(payload) AS bytes, observed_cells, palette_entries, revision, dimension, cx, cz, sy '
      + 'FROM spatial_sections WHERE world_id = ? AND seq > ? ORDER BY seq LIMIT ?',
    )
    .all(worldId, msg.after ?? -1, msg.limit + 1) as {
      id: string;
      seq: number;
      bytes: number;
      observed_cells: number;
      palette_entries: number;
      revision: number;
      dimension: string;
      cx: number;
      cz: number;
      sy: number;
    }[];
  const hasMore = rows.length > msg.limit;
  const items = rows.slice(0, msg.limit).map((row) => {
    const [dim, cx, cz, sy] = sectionIdentity(row);
    return {
      key: { worldId: msg.worldId, dim, cx, cz, sy },
      seq: row.seq,
      bytes: row.bytes,
      observedCells: row.observed_cells,
      paletteEntries: row.palette_entries,
      revision: row.revision,
    };
  });
  const nextAfter = hasMore ? items.at(-1)?.seq : undefined;
  respond({
    type: 'directory_page_ok',
    requestId: msg.requestId,
    page: nextAfter === undefined ? { items } : { items, nextAfter },
  });
}

function handlePruneSections(msg: WorkerRequest & { type: 'prune_sections' }): void {
  if (db === null || worldId === null) {
    respond({ type: 'error', requestId: msg.requestId, kind: 'invalid_argument', message: 'worker is not open' });
    return;
  }
  if (msg.worldId !== worldId) {
    respond({ type: 'error', requestId: msg.requestId, kind: 'invalid_argument', message: 'prune worldId does not match session worldId' });
    return;
  }
  // Key shape is validated once by the session at the public boundary; the worker
  // still owns its own batch bound so one message cannot schedule unbounded work.
  if (!Array.isArray(msg.keys) || msg.keys.length === 0 || msg.keys.length > MAX_PRUNE_SECTIONS) {
    respond({ type: 'error', requestId: msg.requestId, kind: 'invalid_argument', message: `prune requires 1..${MAX_PRUNE_SECTIONS} keys` });
    return;
  }
  const active = db;
  const activeWorld = worldId;
  const keys = msg.keys;
  try {
    const result = active.transaction(() => {
      const remove = active.prepare('DELETE FROM spatial_sections WHERE world_id = ? AND id = ?');
      const maxBefore = (active
        .prepare('SELECT COALESCE(MAX(seq), -1) AS n FROM spatial_sections WHERE world_id = ?')
        .get(activeWorld) as { n: number }).n;
      const deleted: SectionKey[] = [];
      const notFound: SectionKey[] = [];
      for (const key of keys) {
        const out = remove.run(activeWorld, voxelSectionIdFromKey(key));
        if (out.changes === 1) deleted.push({ worldId: activeWorld, ...key });
        else notFound.push({ worldId: activeWorld, ...key });
      }
      const stats = readVoxelStats(active, activeWorld);
      // Deleting never lowers the allocation watermark: a later section must not
      // reuse a forgotten seq (stable pagination / seq→key identity).
      writeVoxelNextSeq(active, activeWorld, Math.max(readVoxelNextSeq(active, activeWorld), maxBefore + 1));
      const maxRow = active
        .prepare('SELECT COALESCE(MAX(seq), -1) AS n FROM spatial_sections WHERE world_id = ?')
        .get(activeWorld) as { n: number };
      return { deleted, notFound, stats, maxSeq: maxRow.n };
    })();
    // Apply the new committed stats only after the transaction committed: a rolled
    // back delete must never advance the checkpoint capacity accounting.
    voxelStats = result.stats;
    respond({
      type: 'prune_sections_ok',
      requestId: msg.requestId,
      deleted: result.deleted,
      notFound: result.notFound,
      totals: {
        sections: result.stats.sections,
        observedCells: result.stats.observedCells,
        paletteEntries: result.stats.paletteEntries,
        bytes: voxelDirectoryBytes(result.stats, activeWorld),
        maxSeq: result.maxSeq,
      },
    });
  } catch (error) {
    respond({
      type: 'error',
      requestId: msg.requestId,
      kind: 'sql',
      message: `prune failed: ${error instanceof Error ? error.message : String(error)}`,
    });
  }
}

function handleLoadSections(msg: WorkerRequest & { type: 'load_sections' }): void {
  if (db === null || worldId === null || limits === null) {
    respond({ type: 'error', requestId: msg.requestId, kind: 'invalid_argument', message: 'worker is not open' });
    return;
  }
  if (msg.worldId !== worldId) {
    respond({ type: 'error', requestId: msg.requestId, kind: 'invalid_argument', message: 'load worldId does not match session worldId' });
    return;
  }
  try {
    const metaStmt = db.prepare('SELECT octet_length(payload) AS bytes FROM spatial_sections WHERE world_id = ? AND id = ?');
    const loadStmt = db.prepare(
      'SELECT id, dimension, cx, cz, sy, payload FROM spatial_sections WHERE world_id = ? AND id = ?',
    );
    const existing: { id: string; bytes: number }[] = [];
    const missing: { dim: string; cx: number; cz: number; sy: number }[] = [];
    let totalBytes = 0;
    for (const key of msg.keys) {
      const id = voxelSectionIdFromKey(key);
      const row = metaStmt.get(worldId, id) as { bytes: number } | undefined;
      if (row === undefined) {
        missing.push(key);
        continue;
      }
      totalBytes += row.bytes;
      existing.push({ id, bytes: row.bytes });
    }
    if (totalBytes > limits.maxBytes) {
      throw new Error(`snapshot exceeds maxBytes (${totalBytes})`);
    }
    const expandedBudget = { remaining: limits.maxBytes - totalBytes };
    const sections = existing.map((entry) => {
      const row = loadStmt.get(worldId, entry.id) as {
        id: string;
        dimension: string;
        cx: number;
        cz: number;
        sy: number;
        payload: string;
      };
      sectionIdentity(row);
      const section = decodeVoxelSection(row.payload, expandedBudget);
      if (
        section.dim !== row.dimension ||
        section.cx !== row.cx ||
        section.cz !== row.cz ||
        section.sy !== row.sy
      ) {
        throw new Error('corrupt section identity: payload coordinates disagree with row columns');
      }
      return section;
    });
    respond({ type: 'load_ok', requestId: msg.requestId, sections, missing });
  } catch (err) {
    const message = (err as Error).message;
    respond({ type: 'error', requestId: msg.requestId, kind: /exceeds/.test(message) ? 'capacity' : 'data', message });
  }
}

interface JournalMetaRow {
  seq: number;
  bytes: number;
}

/**
 * Shared committed-journal paging. Metadata (including `octet_length`) is read
 * before any payload, the page budget is enforced before decode, and a record
 * whose own payload exceeds the page budget is rejected explicitly instead of
 * being silently skipped. Ordering is storage insertion sequence.
 */
function readJournalPage<T>(
  connection: Database.Database,
  table: 'action_records' | 'spatial_events',
  wId: string,
  afterSeq: number,
  maxRecords: number,
  maxBytes: number,
  filters: { dim?: string; sessionId?: string; id?: string; kind?: string },
): { records: T[]; nextCursor: string | null; hasMore: boolean } {
  const conditions = ['world_id = ?', 'seq > ?'];
  const params: (string | number)[] = [wId, afterSeq];
  if (filters.dim !== undefined) {
    conditions.push('dim = ?');
    params.push(filters.dim);
  }
  if (filters.sessionId !== undefined) {
    conditions.push('session_id = ?');
    params.push(filters.sessionId);
  }
  if (filters.id !== undefined) {
    conditions.push('id = ?');
    params.push(filters.id);
  }
  if (filters.kind !== undefined) {
    conditions.push('kind = ?');
    params.push(filters.kind);
  }
  const rows = connection
    .prepare(
      `SELECT seq, octet_length(payload) AS bytes FROM ${table} WHERE ${conditions.join(' AND ')} ORDER BY seq ASC LIMIT ?`,
    )
    .all(...params, maxRecords + 1) as JournalMetaRow[];

  const selected: JournalMetaRow[] = [];
  let bytes = 0;
  for (const row of rows) {
    if (selected.length >= maxRecords) break;
    if (row.bytes > maxBytes) {
      if (selected.length === 0) {
        throw new Error(`journal record exceeds maxPageBytes (${row.bytes})`);
      }
      break;
    }
    if (bytes + row.bytes > maxBytes) {
      if (selected.length === 0) {
        throw new Error(`journal page exceeds maxPageBytes (${row.bytes})`);
      }
      break;
    }
    selected.push(row);
    bytes += row.bytes;
  }
  const hasMore = selected.length < rows.length;
  if (selected.length === 0) {
    return { records: [], nextCursor: null, hasMore: false };
  }

  const load = connection.prepare(`SELECT payload FROM ${table} WHERE seq = ?`);
  const records = selected.map((row) => {
    const payload = load.get(row.seq) as { payload: string } | undefined;
    if (payload === undefined) throw new Error(`journal row ${row.seq} disappeared while paging`);
    return JSON.parse(payload.payload) as T;
  });
  const last = selected[selected.length - 1]!;
  return { records, nextCursor: hasMore ? String(last.seq) : null, hasMore };
}

function assertQueryBounds(
  msg: WorkerRequest & { type: 'query_actions' | 'query_events' },
  resolved: ResolvedJournalLimits,
): void {
  if (msg.worldId !== worldId) {
    throw new Error('journal query worldId does not match session worldId');
  }
  if (!Number.isSafeInteger(msg.afterSeq) || msg.afterSeq < 0) {
    throw new Error('journal query cursor must be a non-negative safe integer');
  }
  if (!Number.isSafeInteger(msg.maxRecords) || msg.maxRecords < 1 || msg.maxRecords > resolved.maxPageRecords) {
    throw new Error(`journal query maxRecords must be within 1..${resolved.maxPageRecords}`);
  }
  if (!Number.isSafeInteger(msg.maxBytes) || msg.maxBytes < 1 || msg.maxBytes > resolved.maxPageBytes) {
    throw new Error(`journal query maxBytes must be within 1..${resolved.maxPageBytes}`);
  }
}

function handleQueryActions(msg: WorkerRequest & { type: 'query_actions' }): void {
  if (db === null || worldId === null || journalLimits === null) {
    respond({ type: 'error', requestId: msg.requestId, kind: 'invalid_argument', message: 'worker is not open' });
    return;
  }
  try {
    assertQueryBounds(msg, journalLimits);
    const page = readJournalPage<ActionRecord>(db, 'action_records', worldId, msg.afterSeq, msg.maxRecords, msg.maxBytes, {
      dim: msg.dim,
      sessionId: msg.sessionId,
      id: msg.actionId,
    });
    respond({ type: 'query_actions_ok', requestId: msg.requestId, ...page });
  } catch (err) {
    const message = (err as Error).message;
    const kind = /exceeds/.test(message) ? 'capacity' : /worldId|cursor|maxRecords|maxBytes/.test(message) ? 'invalid_argument' : 'data';
    respond({ type: 'error', requestId: msg.requestId, kind, message });
  }
}

function handleQueryEvents(msg: WorkerRequest & { type: 'query_events' }): void {
  if (db === null || worldId === null || journalLimits === null) {
    respond({ type: 'error', requestId: msg.requestId, kind: 'invalid_argument', message: 'worker is not open' });
    return;
  }
  try {
    assertQueryBounds(msg, journalLimits);
    const page = readJournalPage<SpatialEvent>(db, 'spatial_events', worldId, msg.afterSeq, msg.maxRecords, msg.maxBytes, {
      dim: msg.dim,
      sessionId: msg.sessionId,
      id: msg.eventId,
      kind: msg.kind,
    });
    respond({ type: 'query_events_ok', requestId: msg.requestId, ...page });
  } catch (err) {
    const message = (err as Error).message;
    const kind = /exceeds/.test(message) ? 'capacity' : /worldId|cursor|maxRecords|maxBytes/.test(message) ? 'invalid_argument' : 'data';
    respond({ type: 'error', requestId: msg.requestId, kind, message });
  }
}

function handleClose(msg: WorkerRequest & { type: 'close' }): void {
  if (db !== null) {
    db.close();
    db = null;
  }
  voxelStats = null;
  journalStats = null;
  respond({ type: 'closed', requestId: msg.requestId });
  parentPort!.close();
}

parentPort!.on('message', (msg: WorkerRequest) => {
  switch (msg.type) {
    case 'open':
      try {
        handleOpen(msg);
      } catch (err) {
        respond({
          type: 'error',
          requestId: msg.requestId,
          kind: 'schema',
          message: (err as Error).message,
        });
      }
      break;
    case 'checkpoint':
      handleCheckpoint(msg);
      break;
    case 'directory_page':
      handleDirectoryPage(msg);
      break;
    case 'prune_sections':
      handlePruneSections(msg);
      break;
    case 'load_sections':
      handleLoadSections(msg);
      break;
    case 'query_actions':
      handleQueryActions(msg);
      break;
    case 'query_events':
      handleQueryEvents(msg);
      break;
    case 'close':
      handleClose(msg);
      break;
  }
});
