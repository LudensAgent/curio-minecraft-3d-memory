import { deflateRawSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { decodeVoxelSectionPayload, encodeVoxelSectionPayload } from '../src/voxel/serialization.js';
import type { VoxelCellSnapshot, VoxelSectionSnapshot } from '../src/voxel/snapshot.js';

const section = {
  dim: 'the_nether',
  cx: -3,
  cz: 2,
  sy: -1,
  palette: ['minecraft:air', 'minecraft:stone'],
  bits: 1,
  cells: Uint8Array.from({ length: 512 }, (_, i) => i % 256),
  traversed: Uint8Array.from({ length: 512 }, (_, i) => i === 0 ? 2 : 0),
  modified: Uint8Array.from({ length: 512 }, (_, i) => i === 127 ? 4 : 0),
  risk: Uint8Array.from({ length: 512 }, (_, i) => i === 511 ? 128 : 0),
};

const seen = {
  stateComplete: true,
  evidence: 'seen',
  observedAt: 1796090940090,
  source: 'vision',
  sessionId: 'minecraft-spatial:default:83:epoch-83:3583b033-fab6-4b7f-ad63-7235f63b1a6f:session-83',
  sequence: 6438304,
  revision: 1,
  freshness: 'FRESH',
  validUntil: 1796091000090,
} as const;

describe('voxel section v3 payload', () => {
  it('preserves rich evidence, order, palette, bitmaps and retired revision across JSON', () => {
    const evidence: VoxelCellSnapshot[] = [
      { index: 4095, evidence: seen },
      {
        index: 19,
        evidence: {
          stateComplete: false,
          evidence: 'confirmed_effect',
          observedAt: 1796090940091.25,
          observedWorldTick: 0,
          source: 'agent_action',
          sessionId: 'a second session "§🧱"\n',
          originObservationId: -91,
          sequence: Number.MAX_SAFE_INTEGER,
          actionId: 'place: "石"\n',
          revision: 7,
          freshness: 'STALE',
          staleReason: 'pending_effect',
          validUntil: 1796090940093.75,
        },
      },
      {
        index: 0,
        evidence: {
          ...seen,
          evidence: 'contact',
          source: 'local_rescan',
          observedAt: Number.MIN_VALUE,
          observedWorldTick: -0,
          originObservationId: 0,
          sequence: 0,
          revision: 5,
          freshness: 'STALE',
          staleReason: 'observation_gap',
          validUntil: Number.MAX_VALUE,
        },
      },
    ];
    const snapshot: VoxelSectionSnapshot = { ...section, evidence, revision: 24, retiredRevision: 11 };
    const payload = JSON.parse(JSON.stringify(encodeVoxelSectionPayload(snapshot, '1.20.1')));

    expect(payload.v).toBe(3);
    const restored = decodeVoxelSectionPayload(payload);
    expect(restored).toEqual(snapshot);
    expect(restored.evidence[2]?.evidence.observedWorldTick).toBe(-0);
  });

  it('round-trips a section with no evidence', () => {
    const snapshot = { ...section, evidence: [], revision: 9, retiredRevision: 9 };
    expect(decodeVoxelSectionPayload(JSON.parse(JSON.stringify(encodeVoxelSectionPayload(snapshot))))).toEqual(snapshot);
  });

  it('rejects malformed or oversized v3 evidence', () => {
    const payload = encodeVoxelSectionPayload({ ...section, evidence: [{ index: 0, evidence: seen }], revision: 1 });
    const cases = [
      { label: 'invalid base64', evidence: { ...payload.evidence, columns: 'abc!' } },
      { label: 'invalid length', evidence: { ...payload.evidence, columns: deflateRawSync('x').toString('base64') } },
      { label: 'string index is out of range', evidence: { ...payload.evidence, strings: [] } },
    ];
    for (const { label, evidence } of cases) {
      expect(() => decodeVoxelSectionPayload({ ...payload, evidence })).toThrow(label);
    }
    const oversized = deflateRawSync(Buffer.alloc(1024 * 1024)).toString('base64');
    expect(() => decodeVoxelSectionPayload({
      ...payload, evidence: { ...payload.evidence, columns: oversized },
    })).toThrow(expect.objectContaining({ code: 'ERR_BUFFER_TOO_LARGE' }));
  });

  it('shrinks a 3,500-cell section by more than 90% against v2 JSON', () => {
    const evidence = Array.from({ length: 3500 }, (_, i) => {
      const scan = Math.floor(i / 59);
      const observedAt = seen.observedAt + scan * 210 + i % 7;
      return {
        index: (i * 103) % 4096,
        evidence: {
          ...seen,
          observedAt,
          validUntil: observedAt + 60_000,
          sequence: seen.sequence + i * 3 + scan * 23,
          sessionId: scan < 34 ? seen.sessionId : seen.sessionId.replaceAll('83', '84'),
        },
      };
    });
    const snapshot = { ...section, evidence, revision: 3500 };
    const payload = encodeVoxelSectionPayload(snapshot);
    const v2 = {
      ...payload,
      v: 2,
      evidence: evidence.map(({ index, evidence: cell }) => ({
        i: index, sc: cell.stateComplete, e: cell.evidence, at: cell.observedAt,
        s: cell.source, ses: cell.sessionId, seq: cell.sequence, r: cell.revision,
        f: cell.freshness, vu: cell.validUntil,
      })),
    };
    expect(Buffer.byteLength(JSON.stringify(payload))).toBeLessThan(
      Buffer.byteLength(JSON.stringify(v2)) * 0.1,
    );
    expect(decodeVoxelSectionPayload(payload)).toEqual(snapshot);
  });
});
