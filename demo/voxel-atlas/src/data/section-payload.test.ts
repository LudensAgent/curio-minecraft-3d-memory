import { describe, expect, it } from 'vitest';
import { deflateRawSync } from 'node:zlib';
import { encodeVoxelSectionPayload } from '../../../../src/voxel/serialization.ts';
import type { VoxelSectionSnapshot } from '../../../../src/voxel/snapshot.ts';
import { decodeSectionPayload } from './section-payload.ts';

const base = {
  gv: '1.20.1',
  dim: 'the_nether',
  cx: -2,
  cz: 4,
  sy: 0,
  palette: ['minecraft:air', 'minecraft:oak_log[axis=y,waterlogged=false]'],
  bits: 1,
  cells: Buffer.from([0b00000100, ...new Uint8Array(511)]).toString('base64'),
  revision: 7,
};
const bitmap = (firstByte: number) => Buffer.from([firstByte, ...new Uint8Array(511)]).toString('base64');
const modern = {
  ...base,
  v: 2,
  explored: bitmap(0b00000101),
  traversed: bitmap(0b00000001),
  stale: bitmap(0b00000100),
  risk: bitmap(0b00000100),
  modified: bitmap(0b00000100),
};
const fresh = {
  stateComplete: true,
  evidence: 'seen' as const,
  observedAt: 1740.25,
  observedWorldTick: undefined,
  source: 'vision' as const,
  sessionId: 'survey',
  originObservationId: undefined,
  sequence: 4,
  actionId: undefined,
  revision: 7,
  freshness: 'FRESH' as const,
  staleReason: undefined,
  validUntil: 2300,
};
const stale = {
  ...fresh,
  stateComplete: false,
  evidence: 'confirmed_effect' as const,
  observedAt: 1720.5,
  observedWorldTick: 64.5,
  source: 'agent_action' as const,
  originObservationId: 80,
  sequence: 3,
  actionId: 'dig-4',
  revision: 6,
  freshness: 'STALE' as const,
  staleReason: 'expired' as const,
  validUntil: 2200,
};
const compactFresh = {
  i: 0,
  sc: true,
  e: 'seen',
  at: 1740.25,
  s: 'vision',
  ses: 'survey',
  seq: 4,
  r: 7,
  f: 'FRESH',
  vu: 2300,
};
const compactStale = {
  i: 2,
  sc: false,
  e: 'confirmed_effect',
  at: 1720.5,
  wt: 64.5,
  s: 'agent_action',
  ses: 'survey',
  oid: 80,
  seq: 3,
  act: 'dig-4',
  r: 6,
  f: 'STALE',
  sr: 'expired',
  vu: 2200,
};
const v2 = { ...modern, evidence: [compactFresh, compactStale] };
const legacyEvidence = { revision: 7, freshness: 'FRESH', validUntil: 2300, observation: fresh };
const v3Strings = [
  'seen', 'confirmed_effect', 'vision', 'agent_action', 'survey',
  'dig-4', 'FRESH', 'STALE', 'expired',
];

function v3Evidence(edit?: (columns: Buffer) => void) {
  const columns = Buffer.alloc(126);
  columns.writeUInt16LE(2, 2);
  columns.set([1, 0], 4);
  [0, 1, 2, 3, 4, 4, -1, 5, 6, 7, -1, 8].forEach((value, index) =>
    columns.writeInt16LE(value, 6 + index * 2),
  );
  [
    1740.25, 1720.5, NaN, 64.5, NaN, 80, 4, 3, 7, 6, 2300, 2200,
  ].forEach((value, index) => columns.writeDoubleLE(value, 30 + index * 8));
  edit?.(columns);
  return { strings: v3Strings, columns: deflateRawSync(columns).toString('base64') };
}

const v3 = { ...modern, v: 3, rr: 1, evidence: v3Evidence() };

describe('demo/voxel-atlas section-payload decoder', () => {
  it('round-trips a v3 payload produced by encodeVoxelSectionPayload', async () => {
    const snapshot: VoxelSectionSnapshot = {
      dim: 'the_nether',
      cx: -2,
      cz: 4,
      sy: 0,
      palette: ['minecraft:air', 'minecraft:oak_log[axis=y,waterlogged=false]'],
      bits: 1,
      cells: new Uint8Array([0b00000100, ...new Uint8Array(511)]),
      revision: 7,
      retiredRevision: 1,
      traversed: new Uint8Array([0b00000001, ...new Uint8Array(511)]),
      risk: new Uint8Array([0b00000100, ...new Uint8Array(511)]),
      modified: new Uint8Array([0b00000100, ...new Uint8Array(511)]),
      evidence: [
        { index: 0, evidence: fresh },
        { index: 2, evidence: stale },
      ],
    };

    const encoded = encodeVoxelSectionPayload(snapshot, '1.20.1');
    const decoded = await decodeSectionPayload(JSON.parse(JSON.stringify(encoded)));

    expect(decoded).toEqual(snapshot);
  });

  it('decodes modern v2, v3, and empty v3 sections', async () => {
    for (const raw of [v2, v3]) {
      const section = await decodeSectionPayload(raw);
      expect([section.dim, section.cx, section.cz, section.sy, section.bits, section.revision]).toEqual([
        'the_nether', -2, 4, 0, 1, 7,
      ]);
      expect(section.palette).toEqual(['minecraft:air', 'minecraft:oak_log[axis=y,waterlogged=false]']);
      expect(section.cells.length).toBe(512);
      expect(section.cells[0]).toBe(0b00000100);
      expect(section.traversed?.[0]).toBe(0b00000001);
      expect(section.risk?.[0]).toBe(0b00000100);
      expect(section.modified?.[0]).toBe(0b00000100);
      expect(section.evidence).toEqual([
        { index: 0, evidence: fresh },
        { index: 2, evidence: stale },
      ]);
    }
    const empty = await decodeSectionPayload({
      ...v3,
      explored: bitmap(0),
      evidence: { strings: [], columns: deflateRawSync(Buffer.alloc(0)).toString('base64') },
    });
    expect(empty.evidence).toEqual([]);
  });

  it('decodes legacy v1 and v2 observations', async () => {
    const { i, ...shortFields } = compactFresh;
    const cases = [
      { v: 1, i: 0, e: { ...legacyEvidence, observation: { ...fresh, state: { name: 'air' } } }, expected: fresh },
      {
        v: 1,
        i: 2,
        e: {
          revision: 6,
          freshness: 'STALE',
          staleReason: 'expired',
          validUntil: 2200,
          observation: { ...stale, state: { name: 'minecraft:oak_log', properties: { waterlogged: false, axis: 'y' } } },
        },
        expected: stale,
      },
      { v: 2, i: 0, e: legacyEvidence, expected: fresh },
      { v: 2, i: 0, e: { ...legacyEvidence, observation: { ...fresh, state: 'minecraft:air' } }, expected: fresh },
      { v: 1, i: 0, e: fresh, expected: fresh },
      { v: 1, i, e: shortFields, expected: fresh },
    ];
    for (const entry of cases) {
      const section = await decodeSectionPayload({ ...base, v: entry.v, evidence: [{ i: entry.i, e: entry.e }] });
      expect(section.evidence).toEqual([{ index: entry.i, evidence: entry.expected }]);
      expect(section.traversed).toBeUndefined();
    }
  });

  it('rejects malformed v3 columns and explored/evidence mismatches', async () => {
    const cases: Array<{ name: string; raw: unknown; pattern: RegExp }> = [
      { name: 'unsupported version', raw: { ...v2, v: 99 }, pattern: /99/ },
      { name: 'invalid v3 evidence shape', raw: { ...v3, evidence: null }, pattern: /evidence/ },
      { name: 'truncated base64', raw: { ...v3, evidence: { ...v3.evidence, columns: 'AA=' } }, pattern: /Base64/ },
      {
        name: 'decompressed byte cap',
        raw: { ...v3, evidence: { ...v3.evidence, columns: deflateRawSync(Buffer.alloc(4096 * 63 + 1)).toString('base64') } },
        pattern: /最大长度/,
      },
      {
        name: 'misaligned columns',
        raw: { ...v3, evidence: { ...v3.evidence, columns: deflateRawSync(Buffer.alloc(127)).toString('base64') } },
        pattern: /列长度/,
      },
      {
        name: 'out-of-range string index',
        raw: { ...v3, evidence: v3Evidence((bytes) => bytes.writeInt16LE(42, 6)) },
        pattern: /字符串索引 42/,
      },
      {
        name: 'invalid stateComplete',
        raw: { ...v3, evidence: v3Evidence((bytes) => bytes.writeUInt8(2, 4)) },
        pattern: /stateComplete/,
      },
      { name: 'explored lacks evidence bit', raw: { ...v3, explored: bitmap(1) }, pattern: /未标记/ },
      { name: 'explored has extra bit', raw: { ...v3, explored: bitmap(0b00000111) }, pattern: /explored 位图有 3 格/ },
    ];
    for (const { raw, pattern } of cases) {
      await expect(decodeSectionPayload(raw)).rejects.toThrow(pattern);
    }
  });
});
