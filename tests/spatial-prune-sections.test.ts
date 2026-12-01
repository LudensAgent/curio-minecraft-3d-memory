import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { Observation, SectionKey } from '../dist/index.js';
import { openSpatialSession } from '../dist/storage/sqlite/index.js';

const WORLD = 'world';
const DIM = 'overworld';
const stone = { name: 'minecraft:stone', properties: {} };

const tempDirs: string[] = [];

function makeDbPath(): string {
  const dir = mkdtempSync(join(tmpdir(), 'spatial-prune-'));
  tempDirs.push(dir);
  return join(dir, 'spatial.db');
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

function keyAt(cx: number): SectionKey {
  return { worldId: WORLD, dim: DIM, cx, cz: 0, sy: 4 };
}

function obs(x: number, sequence = 1): Observation {
  return {
    worldId: WORLD, dim: DIM, sessionId: 's1', observedAt: 1000, sequence,
    source: 'vision', evidence: 'seen', stateComplete: true, state: stone,
    pos: { x, y: 64, z: 0 },
  };
}

/** Commit one observed cell in each of the given chunk columns. */
async function seed(dbPath: string, columns: readonly number[]): Promise<void> {
  const session = await openSpatialSession({ databasePath: dbPath, worldId: WORLD });
  session.voxel.beginSession('s1');
  for (const cx of columns) session.voxel.observe(obs(cx * 16));
  session.ledger.putPlaced(DIM, { x: 0, y: 64, z: 0 }, 'stone');
  await session.checkpoint();
  await session.close();
}

async function manual(dbPath: string) {
  return openSpatialSession({ databasePath: dbPath, worldId: WORLD, voxelLoading: 'manual' });
}

async function directoryKeys(session: Awaited<ReturnType<typeof manual>>): Promise<string[]> {
  const page = await session.directoryPage({ limit: 100 });
  return page.items.map((entry) => `${entry.key.dim}:${entry.key.cx}:${entry.key.cz}:${entry.key.sy}`).sort();
}

describe('SpatialSession.pruneSections', () => {
  it('deletes a committed non-resident section, updates totals, and the next checkpoint/open agree', async () => {
    const dbPath = makeDbPath();
    await seed(dbPath, [0, 1, 2]);
    const session = await manual(dbPath);
    let prunedKey: SectionKey | undefined;
    let prunedSeq = -1;
    try {
      expect(await directoryKeys(session)).toEqual(['overworld:0:0:4', 'overworld:1:0:4', 'overworld:2:0:4']);
      const before = await session.directoryPage({ limit: 10 });
      const highest = before.items.reduce((a, b) => (a.seq > b.seq ? a : b));
      prunedKey = highest.key;
      prunedSeq = highest.seq;
      const result = await session.pruneSections([highest.key]);
      expect(result.deleted).toEqual([highest.key]);
      expect(result.rejected).toEqual([]);
      expect(result.totals.sections).toBe(2);
      expect(result.totals.observedCells).toBe(2);
      const after = await session.directoryPage({ limit: 10 });
      expect(result.totals.maxSeq).toBe(Math.max(...after.items.map((entry) => entry.seq)));
      expect(session.voxelDirectoryStats()).toEqual(result.totals);
      expect(session.ledger.placedBlocks()).toHaveLength(1);
      expect(after.items.map((entry) => entry.key.cx).sort()).toEqual(
        before.items.filter((entry) => entry.key.cx !== highest.key.cx).map((entry) => entry.key.cx).sort(),
      );
      expect(session.sectionResidency(highest.key).residency).toBe('no_record');
      // The worker recomputed committed stats, so a follow-up checkpoint still fits
      // — and the new section must not reuse the forgotten seq.
      session.voxel.beginSession('s2');
      session.voxel.observe({ ...obs(48, 2), sessionId: 's2', pos: { x: 48, y: 64, z: 0 } });
      const checkpoint = await session.checkpoint();
      expect(checkpoint.voxelRevision).toBeGreaterThan(0);
      const committed = await session.directoryPage({ limit: 10 });
      const added = committed.items.find((entry) => entry.key.cx === 3)!;
      expect(added.seq).toBeGreaterThan(prunedSeq);
    } finally {
      await session.close();
    }
    const reopened = await manual(dbPath);
    try {
      expect((await directoryKeys(reopened)).length).toBe(3);
      expect(reopened.sectionResidency(prunedKey!).residency).toBe('no_record');
    } finally {
      await reopened.close();
    }
  });

  it('rejects resident, dirty, pinned and unknown keys with a reason', async () => {
    const dbPath = makeDbPath();
    await seed(dbPath, [0]);
    const session = await manual(dbPath);
    try {
      await session.loadSections([keyAt(0)]);
      expect((await session.pruneSections([keyAt(0)])).rejected).toEqual([{ key: keyAt(0), reason: 'resident' }]);

      session.voxel.beginSession('s2');
      session.voxel.observe({ ...obs(1, 2), sessionId: 's2', pos: { x: 1, y: 64, z: 0 } });
      expect((await session.pruneSections([keyAt(0)])).rejected).toEqual([{ key: keyAt(0), reason: 'dirty' }]);
      await session.checkpoint();
      session.unloadSections([keyAt(0)]);

      const lease = session.pinSections([keyAt(0)]);
      expect((await session.pruneSections([keyAt(0)])).rejected).toEqual([{ key: keyAt(0), reason: 'pinned' }]);
      session.releasePins([lease.token]);

      expect((await session.pruneSections([keyAt(9)])).rejected).toEqual([{ key: keyAt(9), reason: 'not_found' }]);
      expect((await session.pruneSections([keyAt(0)])).deleted).toEqual([keyAt(0)]);
      const missing = await session.pruneSections([keyAt(0)]);
      expect(missing.rejected).toEqual([{ key: keyAt(0), reason: 'not_found' }]);
      expect(missing.totals).toEqual(session.voxelDirectoryStats());
      expect(missing.totals.maxSeq).toBe(-1);
      session.acquireWorkingSetOperation();
      try {
        await expect(session.pruneSections([keyAt(3)])).rejects.toMatchObject({ kind: 'busy' });
      } finally {
        session.releaseWorkingSetOperation();
      }
    } finally {
      await session.close();
    }
  });

  it('requires manual loading and a bounded batch', async () => {
    const dbPath = makeDbPath();
    await seed(dbPath, [0]);
    const eager = await openSpatialSession({ databasePath: dbPath, worldId: WORLD });
    try {
      expect(eager.voxelDirectoryStats()).toEqual({ sections: 0, observedCells: 0, paletteEntries: 0, bytes: 0, maxSeq: -1 });
      await expect(eager.pruneSections([keyAt(0)])).rejects.toMatchObject({ kind: 'invalid_argument' });
    } finally {
      await eager.close();
    }
    const session = await manual(dbPath);
    try {
      const keys = Array.from({ length: 513 }, (_, i) => keyAt(i + 10));
      await expect(session.pruneSections(keys)).rejects.toMatchObject({ kind: 'invalid_argument' });
      await expect(session.pruneSections([{ ...keyAt(0), cx: 1.5 }])).rejects.toMatchObject({ kind: 'invalid_argument' });
      await expect(session.pruneSections([{ ...keyAt(0), worldId: 'other' }])).rejects.toMatchObject({ kind: 'invalid_argument' });
    } finally {
      await session.close();
    }
  });
});
