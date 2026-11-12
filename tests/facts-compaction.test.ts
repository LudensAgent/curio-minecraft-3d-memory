import { describe, expect, it } from 'vitest';

import { InMemoryFactStore, PersistentFactStore } from '../src/index.js';
import type {
  ContainerAnchorFact,
  PlaceFact,
  ResourceAnchorFact,
} from '../src/index.js';

const WORLD = 'world-1';
const DIM = 'overworld';
const SOURCE = { source: 'vision_scan' } as const;

function place(id: string, overrides: Partial<PlaceFact> = {}): PlaceFact {
  return {
    id,
    kind: 'place',
    label: `place ${id}`,
    worldId: WORLD,
    dim: DIM,
    location: { kind: 'exact', pos: { x: 0, y: 64, z: 0 } },
    observedAt: 100,
    source: { ...SOURCE },
    gone: false,
    ...overrides,
  };
}

function resource(id: string, overrides: Partial<ResourceAnchorFact> = {}): ResourceAnchorFact {
  return {
    id,
    worldId: WORLD,
    dim: DIM,
    label: 'iron_ore',
    sourceCell: { x: 0, y: 64, z: 0 },
    observedAt: 100,
    source: { ...SOURCE },
    revoked: false,
    ...overrides,
  };
}

function container(id: string, overrides: Partial<ContainerAnchorFact> = {}): ContainerAnchorFact {
  return {
    id,
    worldId: WORLD,
    dim: DIM,
    pos: { x: 0, y: 64, z: 0 },
    externalRef: 'chest:base:1',
    observedAt: 100,
    source: { ...SOURCE },
    gone: false,
    ...overrides,
  };
}

describe('facts compaction', () => {
  it('keeps the newest gone records per kind and never touches live facts', () => {
    const store = new InMemoryFactStore();
    store.upsertPlace(place('live'));
    store.upsertResource(resource('live-r', { sourceCell: { x: 99, y: 64, z: 0 } }));
    store.upsertContainer(container('live-c', { externalRef: 'chest:live' }));

    for (const [index, at] of [200, 300, 400, 500].entries()) {
      store.upsertPlace(place(`p${index}`));
      store.markPlaceGone(`p${index}`, { observedAt: at, source: SOURCE });
      store.upsertResource(resource(`r${index}`, { sourceCell: { x: index, y: 64, z: 0 } }));
      store.revokeResource(`r${index}`, { observedAt: at, source: SOURCE });
      store.upsertContainer(container(`c${index}`, { externalRef: `chest:${index}` }));
      store.markContainerGone(`c${index}`, { observedAt: at, source: SOURCE });
    }
    const revision = store.revision;

    const removed = store.compactGone({ keepGonePlaces: 2, keepGoneResources: 1, keepGoneContainers: 0 });
    expect(removed).toEqual({ places: 2, resources: 3, containers: 4 });
    expect(store.revision).toBe(revision + 1);

    const places = store.places({ includeGone: true, limit: 50 }).items;
    expect(places.map((item) => item.id)).toEqual(['live', 'p2', 'p3']);
    expect(store.resources({ includeGone: true, limit: 50 }).items.map((item) => item.id)).toEqual(['live-r', 'r3']);
    expect(store.containers({ includeGone: true, limit: 50 }).items.map((item) => item.id)).toEqual(['live-c']);

    const capture = store.captureSnapshot();
    expect(capture.places).toHaveLength(3);
    expect(capture.resources).toHaveLength(2);
    expect(capture.containers).toHaveLength(1);
  });

  it('leaves a kind untouched when its retention count is omitted', () => {
    const store = new InMemoryFactStore();
    for (const at of [200, 300]) {
      store.upsertPlace(place(`p${at}`));
      store.markPlaceGone(`p${at}`, { observedAt: at, source: SOURCE });
    }
    expect(store.compactGone({ keepGonePlaces: 1 })).toEqual({ places: 1, resources: 0, containers: 0 });
    expect(store.places({ includeGone: true }).total).toBe(1);
  });

  it('is a no-op when nothing exceeds retention and does not advance the revision', () => {
    const store = new InMemoryFactStore();
    store.upsertPlace(place('p'));
    store.markPlaceGone('p', { observedAt: 200, source: SOURCE });
    const revision = store.revision;
    expect(store.compactGone({ keepGonePlaces: 1 })).toEqual({ places: 0, resources: 0, containers: 0 });
    expect(store.revision).toBe(revision);
  });

  it('orders retention by gone/revoked time, falling back to observation time', () => {
    const store = new InMemoryFactStore();
    store.upsertPlace(place('older', { observedAt: 100 }));
    store.markPlaceGone('older', { observedAt: 200, source: SOURCE });
    store.upsertPlace(place('newer', { observedAt: 150 }));
    store.markPlaceGone('newer', { observedAt: 400, source: SOURCE });
    store.upsertPlace(place('no-gone-time', { observedAt: 350, gone: true }));
    expect(store.compactGone({ keepGonePlaces: 2 })).toEqual({ places: 1, resources: 0, containers: 0 });
    expect(store.places({ includeGone: true }).items.map((item) => item.id)).toEqual(['newer', 'no-gone-time']);
  });

  it('rejects invalid retention counts', () => {
    const store = new InMemoryFactStore();
    expect(() => store.compactGone({ keepGonePlaces: -1 })).toThrow(/non-negative safe integer/);
    expect(() => store.compactGone({ keepGoneResources: 1.5 })).toThrow(/non-negative safe integer/);
  });

  it('advances the persistent revision so the next capture carries the smaller domain', () => {
    const store = new PersistentFactStore({ worldId: WORLD });
    for (const at of [200, 300]) {
      store.upsertPlace(place(`p${at}`));
      store.markPlaceGone(`p${at}`, { observedAt: at, source: SOURCE });
    }
    const revision = store.revision;
    expect(store.compactGone({ keepGonePlaces: 1 })).toEqual({ places: 1, resources: 0, containers: 0 });
    expect(store.revision).toBe(revision + 1);
    expect(store.checkpointSnapshot().places).toHaveLength(1);
  });
});
