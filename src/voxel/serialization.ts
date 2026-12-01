/**
 * Versioned SQLite JSON payload of one voxel section (design §4 / §9).
 *
 * v3 retains the v2 palette, packed cells and bitmaps, and compresses the
 * evidence columns. Block states are reconstructed from the palette on restore.
 * The decoder still accepts v1 (observations with inline state) and both forms
 * of v2 (nested observations or short per-cell metadata objects).
 */

import { deflateRawSync, inflateRawSync } from 'node:zlib';
import {
  SECTION_CELL_COUNT,
  VOXEL_SECTION_PAYLOAD_VERSION,
} from '../constants.js';
import type { EvidenceKind, Freshness, ObservationSource } from '../observation/types.js';
import { serializeBlockState } from './blockstate.js';
import { bitsRequired, readCell, setBit } from './palette.js';
import type { SectionKey } from './section.js';
import type {
  VoxelCellEvidenceSnapshot,
  VoxelCellSnapshot,
  VoxelSectionSnapshot,
} from './snapshot.js';

/** Persisted cell metadata; the state lives in the palette. */
export interface VoxelCellPayloadV2 {
  /** Local cell index. */
  i: number;
  /** `stateComplete`. */
  sc: boolean;
  /** Evidence kind. */
  e: EvidenceKind;
  /** observedAt. */
  at: number;
  /** observedWorldTick (present only when actually observed). */
  wt?: number;
  /** Observation source. */
  s: ObservationSource;
  /** Session id. */
  ses: string;
  /** originObservationId. */
  oid?: number;
  /** Boundary receive sequence. */
  seq: number;
  /** Confirmed action id, only for confirmed_effect evidence. */
  act?: string;
  /** Cell evidence revision. */
  r: number;
  /** Freshness. */
  f: Freshness;
  /** Stale reason. */
  sr?: VoxelCellEvidenceSnapshot['staleReason'];
  /** Evidence validity ceiling. */
  vu: number;
}

/** Persisted v2 section payload. */
export interface VoxelSectionPayloadV2 {
  v: 2;
  /**
   * Minecraft game version this section was written under, or
   * `UNKNOWN_GAME_VERSION` when the caller supplied no explicit version. Payloads
   * written before this field existed have no `gv` at all; read those through
   * `readVoxelSectionGameVersion`, which reports "never recorded" as `null`.
   */
  gv: string;
  dim: string;
  cx: number;
  cz: number;
  sy: number;
  palette: string[];
  bits: number;
  /** base64 of the bit-packed cell stream. */
  cells: string;
  /** base64 4096-bit bitmaps. */
  explored: string;
  traversed: string;
  stale: string;
  risk: string;
  modified: string;
  evidence: VoxelCellPayloadV2[];
  revision: number;
  /** Revision retired by observation retention; absent means 0. */
  rr?: number;
}

/** Persisted v3 section payload. */
export interface VoxelSectionPayloadV3 extends Omit<VoxelSectionPayloadV2, 'v' | 'evidence'> {
  v: typeof VOXEL_SECTION_PAYLOAD_VERSION;
  evidence: {
    /** Interned session, source, evidence kind, action, freshness and stale reason strings. */
    strings: string[];
    /** Base64 of raw DEFLATE over the fixed-width little-endian columns below. */
    columns: string;
  };
}

const BITMAP_BYTES = SECTION_CELL_COUNT / 8;

// Each offset is multiplied by the cell count. Adjacent values of one column
// are stored together, in snapshot order. String indices are int16 (-1 denotes
// absence); optional float64s use NaN. Float64 preserves finite JS numbers
// exactly, including fractional times, large integers and signed zero.
const COLUMN = {
  index: 0,           // uint16
  stateComplete: 2,   // uint8
  kind: 3,            // int16
  source: 5,
  sessionId: 7,
  actionId: 9,
  freshness: 11,
  staleReason: 13,
  observedAt: 15,     // float64
  worldTick: 23,
  observationId: 31,
  sequence: 39,
  revision: 47,
  validUntil: 55,
} as const;
const EVIDENCE_BYTES_PER_CELL = COLUMN.validUntil + 8;
const STRING_COLUMNS = 6;

/**
 * Explicit marker for a payload/record whose Minecraft game version was never
 * supplied. It is a recorded fact ("unknown"), never a guess; readers must keep
 * it distinct from any real version string.
 */
export const UNKNOWN_GAME_VERSION = 'unknown';

/**
 * The Minecraft game version recorded in one persisted section payload, or
 * `null` when the payload never recorded one (every v1 payload and v2 payloads
 * written before the field existed). A payload recording
 * `UNKNOWN_GAME_VERSION` returns that marker, so "never recorded" and
 * "recorded as unknown" stay distinguishable.
 *
 * The payload version tag `v` is *not* this value and must not be read as it.
 */
export function readVoxelSectionGameVersion(payload: unknown): string | null {
  if (payload === null || typeof payload !== 'object') return null;
  const raw = payload as { v?: unknown; gv?: unknown };
  if (raw.v !== 2 && raw.v !== VOXEL_SECTION_PAYLOAD_VERSION) return null;
  if (raw.gv === undefined) return null;
  return requireString(raw.gv, 'gv');
}

/**
 * Encode one snapshot section as its v3 persisted payload.
 *
 * `gameVersion` is the Minecraft game version the caller observed the section
 * under. When it is omitted the payload records `UNKNOWN_GAME_VERSION` rather
 * than assuming the library's target version.
 */
export function encodeVoxelSectionPayload(
  section: VoxelSectionSnapshot,
  gameVersion?: string,
): VoxelSectionPayloadV3 {
  const explored = new Uint8Array(BITMAP_BYTES);
  const stale = new Uint8Array(BITMAP_BYTES);
  const count = section.evidence.length;
  if (count > SECTION_CELL_COUNT) {
    throw new Error('voxel section payload has too many evidence cells');
  }
  const columns = Buffer.allocUnsafe(count * EVIDENCE_BYTES_PER_CELL);
  const strings = new Map<string, number>();
  const intern = (value: string | undefined) => {
    if (value === undefined) return -1;
    const known = strings.get(value);
    if (known !== undefined) return known;
    const index = strings.size;
    strings.set(value, index);
    return index;
  };
  for (const [row, { index, evidence }] of section.evidence.entries()) {
    setBit(explored, index, true);
    if (evidence.freshness === 'STALE') setBit(stale, index, true);
    const narrow = row * 2;
    const wide = row * 8;
    columns.writeUInt16LE(index, COLUMN.index * count + narrow);
    columns.writeUInt8(Number(evidence.stateComplete), COLUMN.stateComplete * count + row);
    columns.writeInt16LE(intern(evidence.evidence), COLUMN.kind * count + narrow);
    columns.writeInt16LE(intern(evidence.source), COLUMN.source * count + narrow);
    columns.writeInt16LE(intern(evidence.sessionId), COLUMN.sessionId * count + narrow);
    columns.writeInt16LE(intern(evidence.actionId), COLUMN.actionId * count + narrow);
    columns.writeInt16LE(intern(evidence.freshness), COLUMN.freshness * count + narrow);
    columns.writeInt16LE(intern(evidence.staleReason), COLUMN.staleReason * count + narrow);
    columns.writeDoubleLE(evidence.observedAt, COLUMN.observedAt * count + wide);
    columns.writeDoubleLE(evidence.observedWorldTick ?? NaN, COLUMN.worldTick * count + wide);
    columns.writeDoubleLE(evidence.originObservationId ?? NaN, COLUMN.observationId * count + wide);
    columns.writeDoubleLE(evidence.sequence, COLUMN.sequence * count + wide);
    columns.writeDoubleLE(evidence.revision, COLUMN.revision * count + wide);
    columns.writeDoubleLE(evidence.validUntil, COLUMN.validUntil * count + wide);
  }
  return {
    v: VOXEL_SECTION_PAYLOAD_VERSION,
    gv: gameVersion ?? UNKNOWN_GAME_VERSION,
    dim: section.dim,
    cx: section.cx,
    cz: section.cz,
    sy: section.sy,
    palette: [...section.palette],
    bits: section.bits,
    cells: encodeBase64(section.cells),
    explored: encodeBase64(explored),
    traversed: encodeBase64(section.traversed ?? new Uint8Array(BITMAP_BYTES)),
    stale: encodeBase64(stale),
    risk: encodeBase64(section.risk ?? new Uint8Array(BITMAP_BYTES)),
    modified: encodeBase64(section.modified ?? new Uint8Array(BITMAP_BYTES)),
    evidence: {
      strings: [...strings.keys()],
      columns: deflateRawSync(columns, { level: 1 }).toString('base64'),
    },
    revision: section.revision,
    ...(section.retiredRevision ? { rr: section.retiredRevision } : {}),
  };
}

/**
 * Decode v1, v2 or v3 into the current in-memory snapshot form.
 * Structural validation happens here; semantic
 * validation (scope, canonical state, revision sums) happens once in
 * `restoreVoxelSection`.
 */
export function decodeVoxelSectionPayload(payload: unknown): VoxelSectionSnapshot {
  if (payload === null || typeof payload !== 'object') {
    throw new Error('voxel section payload must be an object');
  }
  const raw = payload as Record<string, unknown>;
  if (raw.v === 1) return migrateV1Payload(raw);
  if (raw.v !== 2 && raw.v !== VOXEL_SECTION_PAYLOAD_VERSION) {
    throw new Error(`unsupported voxel section payload version: ${String(raw.v)}`);
  }
  // Older 0.8.x builds wrote a v2 payload without the explicit explored/stale
  // bitmaps and with `e.observation` nested under each cell. It is still a v2
  // row, so migrate it rather than rejecting a database the agent already has.
  if (raw.v === 2 && raw.explored === undefined) return migrateLegacyV2Payload(raw);
  const dim = requireString(raw.dim, 'dim');
  const cx = requireInteger(raw.cx, 'cx');
  const cz = requireInteger(raw.cz, 'cz');
  const sy = requireInteger(raw.sy, 'sy');
  const palette = requireStringArray(raw.palette, 'palette');
  const bits = requireInteger(raw.bits, 'bits');
  const revision = requireInteger(raw.revision, 'revision');
  const cells = decodeBase64(requireString(raw.cells, 'cells'));
  const explored = decodeBase64(requireString(raw.explored, 'explored'));
  const traversed = decodeBase64(requireString(raw.traversed, 'traversed'));
  const stale = decodeBase64(requireString(raw.stale, 'stale'));
  const risk = decodeBase64(requireString(raw.risk, 'risk'));
  const modified = decodeBase64(requireString(raw.modified, 'modified'));
  assertBitmapLength(explored, 'explored');
  assertBitmapLength(traversed, 'traversed');
  assertBitmapLength(stale, 'stale');
  assertBitmapLength(risk, 'risk');
  assertBitmapLength(modified, 'modified');
  if (bits !== bitsRequired(palette.length)) {
    throw new Error(`voxel section payload bits ${bits} does not match palette length ${palette.length}`);
  }
  if (cells.length !== Math.ceil((SECTION_CELL_COUNT * bits) / 8)) {
    throw new Error(`voxel section payload cells length ${cells.length} does not match bits ${bits}`);
  }
  const evidence = raw.v === 2 ? decodeV2Evidence(raw.evidence) : decodeV3Evidence(raw.evidence);
  const retiredRevision = raw.rr === undefined ? 0 : requireInteger(raw.rr, 'rr');
  return {
    dim,
    cx,
    cz,
    sy,
    palette,
    bits,
    cells,
    evidence,
    revision,
    traversed,
    modified,
    risk,
    ...(retiredRevision > 0 ? { retiredRevision } : {}),
  };
}

function decodeV3Evidence(raw: unknown): VoxelCellSnapshot[] {
  if (raw === null || typeof raw !== 'object') {
    throw new Error('voxel section v3 evidence must be an object');
  }
  const { columns, strings } = raw as { columns?: unknown; strings?: unknown };
  const encoded = requireString(columns, 'evidence.columns');
  // The maximum decoded byte length follows directly from the section geometry.
  const data = inflateRawSync(requireBase64(encoded), {
    maxOutputLength: SECTION_CELL_COUNT * EVIDENCE_BYTES_PER_CELL,
  });
  const count = data.length / EVIDENCE_BYTES_PER_CELL;
  if (!Number.isInteger(count)) {
    throw new Error('voxel section v3 evidence columns have an invalid length');
  }
  if (!Array.isArray(strings) || strings.length > count * STRING_COLUMNS) {
    throw new Error('voxel section v3 evidence has an invalid string table');
  }
  const table = strings.map((value) => requireString(value, 'evidence.strings entry'));
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const readString = (column: number, row: number, optional = false) => {
    const index = view.getInt16(column * count + row * 2, true);
    if (optional && index === -1) return undefined;
    const value = table[index];
    if (value === undefined) throw new Error('voxel section v3 evidence string index is out of range');
    return value;
  };

  return Array.from({ length: count }, (_, row) => {
    const stateComplete = view.getUint8(COLUMN.stateComplete * count + row);
    if (stateComplete > 1) throw new Error('voxel section v3 stateComplete must be 0 or 1');
    const wide = row * 8;
    const worldTick = view.getFloat64(COLUMN.worldTick * count + wide, true);
    const observationId = view.getFloat64(COLUMN.observationId * count + wide, true);
    return {
      index: view.getUint16(COLUMN.index * count + row * 2, true),
      evidence: {
        stateComplete: stateComplete === 1,
        evidence: readString(COLUMN.kind, row) as EvidenceKind,
        observedAt: requireNumber(view.getFloat64(COLUMN.observedAt * count + wide, true), 'at'),
        observedWorldTick: Number.isNaN(worldTick) ? undefined : requireNumber(worldTick, 'wt'),
        source: readString(COLUMN.source, row) as ObservationSource,
        sessionId: readString(COLUMN.sessionId, row)!,
        originObservationId: Number.isNaN(observationId) ? undefined : requireInteger(observationId, 'oid'),
        sequence: requireNumber(view.getFloat64(COLUMN.sequence * count + wide, true), 'seq'),
        actionId: readString(COLUMN.actionId, row, true),
        revision: requireInteger(view.getFloat64(COLUMN.revision * count + wide, true), 'r'),
        freshness: readString(COLUMN.freshness, row) as Freshness,
        staleReason: readString(COLUMN.staleReason, row, true) as VoxelCellEvidenceSnapshot['staleReason'],
        validUntil: requireNumber(view.getFloat64(COLUMN.validUntil * count + wide, true), 'vu'),
      },
    };
  });
}

function decodeV2Evidence(raw: unknown): VoxelCellSnapshot[] {
  if (!Array.isArray(raw)) {
    throw new Error('voxel section payload evidence must be an array');
  }
  return raw.map((cell) => decodeV2Cell(cell));
}

function decodeV2Cell(raw: unknown): VoxelCellSnapshot {
  if (raw === null || typeof raw !== 'object') {
    throw new Error('voxel cell payload must be an object');
  }
  const c = raw as Record<string, unknown>;
  const evidence: VoxelCellEvidenceSnapshot = {
    stateComplete: requireBoolean(c.sc, 'sc'),
    evidence: requireString(c.e, 'e') as EvidenceKind,
    observedAt: requireNumber(c.at, 'at'),
    observedWorldTick: optionalNumber(c.wt, 'wt'),
    source: requireString(c.s, 's') as ObservationSource,
    sessionId: requireString(c.ses, 'ses'),
    originObservationId: optionalInteger(c.oid, 'oid'),
    sequence: requireNumber(c.seq, 'seq'),
    actionId: c.act === undefined ? undefined : requireString(c.act, 'act'),
    revision: requireInteger(c.r, 'r'),
    freshness: requireString(c.f, 'f') as Freshness,
    staleReason: c.sr === undefined ? undefined : requireString(c.sr, 'sr') as VoxelCellEvidenceSnapshot['staleReason'],
    validUntil: requireNumber(c.vu, 'vu'),
  };
  return { index: requireInteger(c.i, 'i'), evidence };
}

/**
 * Migrate the legacy 0.8.x v2 payload: no explicit bitmaps, and each cell's
 * evidence still nested as `e.observation`. The state is reconstructed from the
 * palette on restore (and validated here when the legacy payload still carried
 * it). History bitmaps did not exist in that format, so they start empty.
 */
function migrateLegacyV2Payload(raw: Record<string, unknown>): VoxelSectionSnapshot {
  const dim = requireString(raw.dim, 'dim');
  const cx = requireInteger(raw.cx, 'cx');
  const cz = requireInteger(raw.cz, 'cz');
  const sy = requireInteger(raw.sy, 'sy');
  const palette = requireStringArray(raw.palette, 'palette');
  const bits = requireInteger(raw.bits, 'bits');
  const revision = requireInteger(raw.revision, 'revision');
  if (bits !== bitsRequired(palette.length)) {
    throw new Error(`voxel section payload bits ${bits} does not match palette length ${palette.length}`);
  }
  const cells = decodeBase64(requireString(raw.cells, 'cells'));
  if (!Array.isArray(raw.evidence)) {
    throw new Error('voxel section payload evidence must be an array');
  }
  const evidence: VoxelCellSnapshot[] = raw.evidence.map((cell) => {
    if (cell === null || typeof cell !== 'object') {
      throw new Error('voxel cell payload must be an object');
    }
    const c = cell as { i?: unknown; e?: unknown };
    const index = requireInteger(c.i, 'i');
    const stored = c.e;
    if (stored === null || typeof stored !== 'object') {
      throw new Error('legacy voxel cell evidence must be an object');
    }
    const legacy = stored as {
      observation?: {
        state?: Parameters<typeof serializeBlockState>[0];
        stateComplete?: unknown;
        evidence?: unknown;
        observedAt?: unknown;
        observedWorldTick?: unknown;
        source?: unknown;
        sessionId?: unknown;
        originObservationId?: unknown;
        sequence?: unknown;
        actionId?: unknown;
      };
      revision?: unknown;
      freshness?: unknown;
      staleReason?: unknown;
      validUntil?: unknown;
    };
    const observation = legacy.observation;
    if (observation === undefined) {
      throw new Error('legacy voxel cell evidence is missing its observation');
    }
    if (observation.state !== undefined) {
      const paletteIndex = readCell(cells, bits, index);
      if (palette[paletteIndex] !== serializeBlockState(observation.state)) {
        throw new Error(`voxel cell ${index} palette/evidence disagree`);
      }
    }
    const compact: VoxelCellEvidenceSnapshot = {
      stateComplete: observation.stateComplete as boolean,
      evidence: observation.evidence as EvidenceKind,
      observedAt: observation.observedAt as number,
      observedWorldTick: observation.observedWorldTick as number | undefined,
      source: observation.source as ObservationSource,
      sessionId: observation.sessionId as string,
      originObservationId: observation.originObservationId as number | undefined,
      sequence: observation.sequence as number,
      actionId: observation.actionId as string | undefined,
      revision: requireInteger(legacy.revision, 'revision'),
      freshness: legacy.freshness as Freshness,
      staleReason: legacy.staleReason as VoxelCellEvidenceSnapshot['staleReason'],
      validUntil: legacy.validUntil as number,
    };
    return { index, evidence: compact };
  });
  if (cells.length !== Math.ceil((SECTION_CELL_COUNT * bits) / 8)) {
    throw new Error(`voxel section payload cells length ${cells.length} does not match bits ${bits}`);
  }
  return { dim, cx, cz, sy, palette, bits, cells, evidence, revision };
}

/**
 * Migrate a previous v1 payload. v1 embedded the full observation in each
 * evidence record; its state must agree with the palette (checked here, while
 * the state is still present), after which it is dropped.
 */
function migrateV1Payload(raw: Record<string, unknown>): VoxelSectionSnapshot {
  const dim = requireString(raw.dim, 'dim');
  const cx = requireInteger(raw.cx, 'cx');
  const cz = requireInteger(raw.cz, 'cz');
  const sy = requireInteger(raw.sy, 'sy');
  const palette = requireStringArray(raw.palette, 'palette');
  const bits = requireInteger(raw.bits, 'bits');
  const revision = requireInteger(raw.revision, 'revision');
  if (bits !== bitsRequired(palette.length)) {
    throw new Error(`voxel section payload bits ${bits} does not match palette length ${palette.length}`);
  }
  const cells = decodeBase64(requireString(raw.cells, 'cells'));
  if (!Array.isArray(raw.evidence)) {
    throw new Error('voxel section payload evidence must be an array');
  }
  const evidence: VoxelCellSnapshot[] = raw.evidence.map((cell) => {
    if (cell === null || typeof cell !== 'object') {
      throw new Error('voxel cell payload must be an object');
    }
    const c = cell as { i?: unknown; e?: unknown };
    const index = requireInteger(c.i, 'i');
    const e = c.e;
    if (e === null || typeof e !== 'object') {
      throw new Error('voxel cell payload evidence must be an object');
    }
    const legacy = e as {
      observation?: {
        state?: Parameters<typeof serializeBlockState>[0];
        stateComplete?: unknown;
        evidence?: unknown;
        observedAt?: unknown;
        observedWorldTick?: unknown;
        source?: unknown;
        sessionId?: unknown;
        originObservationId?: unknown;
        sequence?: unknown;
        actionId?: unknown;
      };
      revision?: unknown;
      freshness?: unknown;
      staleReason?: unknown;
      validUntil?: unknown;
    };
    const observation = legacy.observation;
    if (observation === undefined) {
      // Already-compact v1 record written by the new snapshot through the old
      // worker. It uses the in-memory field names, not the short v2 payload names.
      const compact = e as Partial<VoxelCellEvidenceSnapshot>;
      if ('stateComplete' in compact || 'observedAt' in compact) {
        return {
          index,
          evidence: decodeV2Cell({
            i: index,
            sc: compact.stateComplete,
            e: compact.evidence,
            at: compact.observedAt,
            wt: compact.observedWorldTick,
            s: compact.source,
            ses: compact.sessionId,
            oid: compact.originObservationId,
            seq: compact.sequence,
            act: compact.actionId,
            r: compact.revision,
            f: compact.freshness,
            sr: compact.staleReason,
            vu: compact.validUntil,
          }).evidence,
        };
      }
      return decodeV2Cell({ ...(e as Record<string, unknown>), i: index });
    }
    if (observation.state === undefined) {
      throw new Error('voxel v1 cell evidence is missing its observation state');
    }
    const paletteIndex = readCell(cells, bits, index);
    if (palette[paletteIndex] !== serializeBlockState(observation.state)) {
      throw new Error(`voxel cell ${index} palette/evidence disagree`);
    }
    const compact: VoxelCellEvidenceSnapshot = {
      stateComplete: observation.stateComplete as boolean,
      evidence: observation.evidence as EvidenceKind,
      observedAt: observation.observedAt as number,
      observedWorldTick: observation.observedWorldTick as number | undefined,
      source: observation.source as ObservationSource,
      sessionId: observation.sessionId as string,
      originObservationId: observation.originObservationId as number | undefined,
      sequence: observation.sequence as number,
      actionId: observation.actionId as string | undefined,
      revision: requireInteger(legacy.revision, 'revision'),
      freshness: legacy.freshness as Freshness,
      staleReason: legacy.staleReason as VoxelCellEvidenceSnapshot['staleReason'],
      validUntil: legacy.validUntil as number,
    };
    return { index, evidence: compact };
  });
  if (cells.length !== Math.ceil((SECTION_CELL_COUNT * bits) / 8)) {
    throw new Error(`voxel section payload cells length ${cells.length} does not match bits ${bits}`);
  }
  return { dim, cx, cz, sy, palette, bits, cells, evidence, revision };
}

// --- small structural helpers -------------------------------------------------

function requireString(value: unknown, what: string): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new Error(`voxel section payload ${what} must be a non-empty string`);
  }
  return value;
}

function requireBoolean(value: unknown, what: string): boolean {
  if (typeof value !== 'boolean') {
    throw new Error(`voxel section payload ${what} must be a boolean`);
  }
  return value;
}

function requireInteger(value: unknown, what: string): number {
  if (!Number.isInteger(value)) {
    throw new Error(`voxel section payload ${what} must be an integer`);
  }
  return value as number;
}

function optionalInteger(value: unknown, what: string): number | undefined {
  return value === undefined ? undefined : requireInteger(value, what);
}

function requireNumber(value: unknown, what: string): number {
  if (!Number.isFinite(value)) {
    throw new Error(`voxel section payload ${what} must be a finite number`);
  }
  return value as number;
}

function optionalNumber(value: unknown, what: string): number | undefined {
  return value === undefined ? undefined : requireNumber(value, what);
}

function requireStringArray(value: unknown, what: string): string[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw new Error(`voxel section payload ${what} must be a non-empty array`);
  }
  return value.map((entry) => requireString(entry, `${what} entry`));
}

function assertBitmapLength(bytes: Uint8Array, what: string): void {
  if (bytes.length !== BITMAP_BYTES) {
    throw new Error(`voxel section payload ${what} bitmap must be ${BITMAP_BYTES} bytes`);
  }
}

/** Stable string id for one section within a world (used by the storage layer). */
export function voxelSectionPayloadId(key: SectionKey): string {
  return JSON.stringify([key.dim, key.cx, key.cz, key.sy]);
}

function encodeBase64(bytes: Uint8Array): string {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64');
}

function decodeBase64(text: string): Uint8Array {
  return Uint8Array.from(requireBase64(text));
}

function requireBase64(text: string): Buffer {
  if (text.length % 4 !== 0 || /[^A-Za-z0-9+/=]|=[^=]|={3}/.test(text)) {
    throw new Error('voxel section payload has invalid base64');
  }
  return Buffer.from(text, 'base64');
}
