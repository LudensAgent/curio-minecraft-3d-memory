import { bitsRequired, getBit, readCell } from '../../../../src/voxel/palette.ts';
import type {
  VoxelCellEvidenceSnapshot,
  VoxelCellSnapshot,
  VoxelSectionSnapshot,
} from '../../../../src/voxel/snapshot.ts';

const CELL_COUNT = 4096;
const BITMAP_BYTES = CELL_COUNT / 8;
const V3_COLUMN = {
  index: 0,
  stateComplete: 2,
  kind: 3,
  source: 5,
  sessionId: 7,
  actionId: 9,
  freshness: 11,
  staleReason: 13,
  observedAt: 15,
  worldTick: 23,
  observationId: 31,
  sequence: 39,
  revision: 47,
  validUntil: 55,
} as const;
const EVIDENCE_BYTES_PER_CELL = V3_COLUMN.validUntil + 8;
const EVIDENCE_STRING_COLUMNS = 6;

const EVIDENCE_KINDS = ['seen', 'contact', 'confirmed_effect'] as const;
const OBSERVATION_SOURCES = ['vision', 'agent_action', 'local_rescan'] as const;
const FRESHNESS_KINDS = ['FRESH', 'STALE'] as const;
const STALE_REASONS = ['unloaded', 'observation_gap', 'expired', 'pending_effect', 'conflict'] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function readString(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new Error(`${label} 必须为非空字符串`);
  }
  return value;
}

function readInteger(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    throw new Error(`${label} 必须为整数`);
  }
  return value;
}

function readNumber(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new Error(`${label} 必须为有限数值`);
  }
  return value;
}

function readChoice<T extends string>(value: unknown, label: string, choices: readonly T[]): T {
  const choice = choices.find((entry) => entry === value);
  if (choice === undefined) throw new Error(`${label} 必须为 ${choices.join('、')} 之一`);
  return choice;
}

function decodeBase64(value: unknown, label: string): Uint8Array<ArrayBuffer> {
  const encoded = readString(value, label);
  if (encoded.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(encoded)) {
    throw new Error(`${label} 不是有效的 Base64`);
  }
  return Uint8Array.from(atob(encoded), (character) => character.charCodeAt(0));
}

function decodeBitmap(value: unknown, label: string): Uint8Array {
  const bytes = decodeBase64(value, label);
  if (bytes.length !== BITMAP_BYTES) {
    throw new Error(`${label} 位图长度为 ${bytes.length} 字节，应为 ${BITMAP_BYTES} 字节`);
  }
  return bytes;
}

async function inflateV3Evidence(raw: unknown) {
  if (!isRecord(raw) || !Array.isArray(raw.strings)) {
    throw new Error('v3 evidence 必须包含字符串表及压缩列');
  }
  const encoded = decodeBase64(raw.columns, 'evidence.columns');
  const reader = new Blob([encoded]).stream()
    .pipeThrough(new DecompressionStream('deflate-raw'))
    .getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > CELL_COUNT * EVIDENCE_BYTES_PER_CELL) {
      await reader.cancel();
      throw new Error('v3 evidence 解压后超过区块段的最大长度');
    }
    chunks.push(value);
  }
  const count = size / EVIDENCE_BYTES_PER_CELL;
  if (!Number.isInteger(count) || raw.strings.length > count * EVIDENCE_STRING_COLUMNS) {
    throw new Error('v3 evidence 列长度或字符串表大小无效');
  }
  const strings = raw.strings.map((value) => readString(value, 'evidence.strings'));
  const data = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    data.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { view: new DataView(data.buffer), count, strings };
}

function decodeCompactCell(raw: unknown): VoxelCellSnapshot {
  if (!isRecord(raw) || typeof raw.sc !== 'boolean') {
    throw new Error('单格 evidence 必须为对象，且 sc 必须为布尔值');
  }
  const evidence: VoxelCellEvidenceSnapshot = {
    stateComplete: raw.sc,
    evidence: readChoice(raw.e, 'e', EVIDENCE_KINDS),
    observedAt: readNumber(raw.at, 'at'),
    observedWorldTick: raw.wt === undefined ? undefined : readNumber(raw.wt, 'wt'),
    source: readChoice(raw.s, 's', OBSERVATION_SOURCES),
    sessionId: readString(raw.ses, 'ses'),
    originObservationId: raw.oid === undefined ? undefined : readInteger(raw.oid, 'oid'),
    sequence: readNumber(raw.seq, 'seq'),
    actionId: raw.act === undefined ? undefined : readString(raw.act, 'act'),
    revision: readInteger(raw.r, 'r'),
    freshness: readChoice(raw.f, 'f', FRESHNESS_KINDS),
    staleReason: raw.sr === undefined ? undefined : readChoice(raw.sr, 'sr', STALE_REASONS),
    validUntil: readNumber(raw.vu, 'vu'),
  };
  return {
    index: readInteger(raw.i, 'i'),
    evidence,
  };
}

async function decodeV3Evidence(raw: unknown): Promise<VoxelCellSnapshot[]> {
  const { view, count, strings } = await inflateV3Evidence(raw);
  // Column offsets are per cell and scaled by the number of rows.
  const stringAt = (column: number, row: number, optional = false) => {
    const index = view.getInt16(column * count + row * 2, true);
    if (optional && index === -1) return undefined;
    const value = strings[index];
    if (value === undefined) throw new Error(`v3 evidence 字符串索引 ${index} 超出范围`);
    return value;
  };
  return Array.from({ length: count }, (_, row) => {
    const stateComplete = view.getUint8(V3_COLUMN.stateComplete * count + row);
    if (stateComplete > 1) throw new Error('v3 stateComplete 必须为 0 或 1');
    const numberAt = (column: number) => view.getFloat64(column * count + row * 8, true);
    const worldTick = numberAt(V3_COLUMN.worldTick);
    const observationId = numberAt(V3_COLUMN.observationId);
    return decodeCompactCell({
      i: view.getUint16(V3_COLUMN.index * count + row * 2, true),
      sc: stateComplete === 1,
      e: stringAt(V3_COLUMN.kind, row),
      s: stringAt(V3_COLUMN.source, row),
      ses: stringAt(V3_COLUMN.sessionId, row),
      act: stringAt(V3_COLUMN.actionId, row, true),
      f: stringAt(V3_COLUMN.freshness, row),
      sr: stringAt(V3_COLUMN.staleReason, row, true),
      at: numberAt(V3_COLUMN.observedAt),
      wt: Number.isNaN(worldTick) ? undefined : worldTick,
      oid: Number.isNaN(observationId) ? undefined : observationId,
      seq: numberAt(V3_COLUMN.sequence),
      r: numberAt(V3_COLUMN.revision),
      vu: numberAt(V3_COLUMN.validUntil),
    });
  });
}

function decodeLegacyCell(
  raw: unknown,
  section: { cells: Uint8Array; bits: number; palette: string[] },
  requireState: boolean,
): VoxelCellSnapshot {
  if (!isRecord(raw) || !isRecord(raw.e)) throw new Error('旧版单格 evidence 必须为对象');
  const stored = raw.e;
  const observation = stored.observation;
  if (observation === undefined && !('stateComplete' in stored || 'observedAt' in stored)) {
    return decodeCompactCell({ ...stored, i: raw.i });
  }
  if (observation !== undefined && !isRecord(observation)) {
    throw new Error('旧版 observation 必须为对象');
  }
  const observed = observation ?? stored;
  const cell = decodeCompactCell({
    i: raw.i,
    sc: observed.stateComplete,
    e: observed.evidence,
    at: observed.observedAt,
    wt: observed.observedWorldTick,
    s: observed.source,
    ses: observed.sessionId,
    oid: observed.originObservationId,
    seq: observed.sequence,
    act: observed.actionId,
    r: stored.revision,
    f: stored.freshness,
    sr: stored.staleReason,
    vu: stored.validUntil,
  });
  const state = observation?.state;
  if (state === undefined) {
    if (observation !== undefined && requireState) throw new Error('v1 observation 缺少方块状态');
    return cell;
  }
  let serialized: string;
  if (isRecord(state)) {
    const name = readString(state.name, 'state.name');
    const canonicalName = name === 'air' ? 'minecraft:air' : name;
    const properties = isRecord(state.properties) ? state.properties : {};
    const keys = Object.keys(properties).sort();
    serialized = keys.length === 0
      ? canonicalName
      : `${canonicalName}[${keys.map((key) => `${key}=${String(properties[key])}`).join(',')}]`;
  } else {
    serialized = readString(state, 'state');
  }
  if (section.palette[readCell(section.cells, section.bits, cell.index)] !== serialized) {
    throw new Error(`格 ${cell.index} 的观测方块状态与调色板不一致`);
  }
  return cell;
}

export async function decodeSectionPayload(raw: unknown): Promise<VoxelSectionSnapshot> {
  if (!isRecord(raw)) throw new Error('区块段 payload 必须为对象');
  const { v: version } = raw;
  if (version !== 1 && version !== 2 && version !== 3) {
    throw new Error(`不支持的区块段 payload 版本 ${String(version)}`);
  }
  if (!Array.isArray(raw.palette) || raw.palette.length === 0) {
    throw new Error('palette 必须为非空数组');
  }
  const palette = raw.palette.map((state) => readString(state, 'palette'));
  const bits = readInteger(raw.bits, 'bits');
  const cells = decodeBase64(raw.cells, 'cells');
  if (bits !== bitsRequired(palette.length) || cells.length !== Math.ceil((CELL_COUNT * bits) / 8)) {
    throw new Error('调色板大小、位宽或单格数据长度不一致');
  }
  const revision = readInteger(raw.revision, 'revision');
  const section = {
    dim: readString(raw.dim, 'dim'),
    cx: readInteger(raw.cx, 'cx'),
    cz: readInteger(raw.cz, 'cz'),
    sy: readInteger(raw.sy, 'sy'),
    palette,
    bits,
    cells,
    revision,
  };
  const modern = version === 3 || (version === 2 && raw.explored !== undefined);
  let evidence: VoxelCellSnapshot[];
  if (version === 3) {
    evidence = await decodeV3Evidence(raw.evidence);
  } else {
    if (!Array.isArray(raw.evidence)) throw new Error('evidence 必须为数组');
    evidence = raw.evidence.map((cell) => modern
      ? decodeCompactCell(cell)
      : decodeLegacyCell(cell, section, version === 1));
  }
  if (!modern) {
    return { ...section, evidence };
  }

  const retiredRevision = raw.rr === undefined ? undefined : readInteger(raw.rr, 'rr');
  const explored = decodeBitmap(raw.explored, 'explored');
  const traversed = decodeBitmap(raw.traversed, 'traversed');
  decodeBitmap(raw.stale, 'stale');
  const risk = decodeBitmap(raw.risk, 'risk');
  const modified = decodeBitmap(raw.modified, 'modified');
  const seen = new Set<number>();
  for (const { index } of evidence) {
    if (index < 0 || index >= CELL_COUNT) throw new Error(`evidence 索引 ${index} 超出 0-4095 范围`);
    if (seen.has(index)) throw new Error(`evidence 包含重复格 ${index}`);
    if (!getBit(explored, index)) throw new Error(`explored 位图未标记 evidence 格 ${index}`);
    seen.add(index);
  }
  let exploredCount = 0;
  for (let index = 0; index < CELL_COUNT; index += 1) {
    if (getBit(explored, index)) exploredCount += 1;
  }
  if (exploredCount !== seen.size) {
    throw new Error(`explored 位图有 ${exploredCount} 格，evidence 有 ${seen.size} 格`);
  }
  return {
    ...section,
    evidence,
    traversed,
    risk,
    modified,
    ...(retiredRevision === undefined ? {} : { retiredRevision }),
  };
}
