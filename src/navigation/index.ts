/**
 * Navigation primitives for the voxel-first library.
 *
 * The current route search is `searchLandRoute` / `searchLandRouteAsync` over a
 * `VoxelMap`. Route planning registries, historical walk search and the old
 * compatibility pipeline are retired; the host executes a selected route with
 * its own `navigate_to` / `advance` body actions.
 *
 * This module also re-exports the shared delegation/result contracts
 * (`NavResult`, `NavProblem`, `ActionRecord`) used by the execution layer and
 * the journal.
 */

export type {
  ActionRecord,
  ArrivalSpec,
  LastObservation,
  NavOutcome,
  NavProblem,
  NavResult,
} from './types.js';

export {
  CORRIDOR_BUCKET_SIZE,
  CORRIDOR_CONTINUITY_MAX_GAP_MS,
  CORRIDOR_EDGE_COOLDOWN_MS,
  CORRIDOR_FLAG_DOORWAY,
  CORRIDOR_HITS_SATURATION,
  CORRIDOR_HIT_THROTTLE_MS,
  CorridorLattice,
  createCorridorLattice,
  DEFAULT_CORRIDOR_DEEP_SHAFT_PRUNE_TTL_MS,
  DEFAULT_CORRIDOR_MAX_HOPS,
  DEFAULT_CORRIDOR_MAX_NODES,
  DEFAULT_CORRIDOR_MAX_SPACING_METERS,
  DEFAULT_CORRIDOR_PRUNE_DEEP_SPAN_Y,
  DEFAULT_CORRIDOR_PRUNE_MAX_DETOUR_HOPS,
  DEFAULT_CORRIDOR_PRUNE_MIN_CELLS,
  DEFAULT_CORRIDOR_PRUNE_TTL_MS,
  MAX_CORRIDOR_CELLS_PER_DIM,
  corridorBucketCoords,
  corridorBucketKey,
} from './corridor-lattice.js';
export type {
  CorridorBlockedRequest,
  CorridorCellKey,
  CorridorCellRecord,
  CorridorEntriesRequest,
  CorridorEntryFact,
  CorridorLatticeDirtyBatch,
  CorridorLatticeOptions,
  CorridorLatticeSnapshot,
  CorridorMeasuredTransitionInput,
  CorridorMeasuredTransitionResult,
  CorridorNearestRequest,
  CorridorProximityFact,
  CorridorPruneOptions,
  CorridorPruneResult,
  CorridorRelayPlan,
  CorridorRelayRequest,
} from './corridor-lattice.js';
export { DEFAULT_LAND_SEARCH_MAX_EDGES, DEFAULT_LAND_SEARCH_MAX_NODES, searchLandRoute, searchLandRouteAsync } from './land-search.js';
export type {
  LandSearchArrival,
  LandSearchBoundary,
  LandSearchBoundaryStatus,
  LandSearchBudget,
  LandSearchCorridor,
  LandSearchEdgePolicy,
  LandSearchKind,
  LandSearchPolicyCell,
  LandSearchPolicyDecision,
  LandSearchPolicyEdge,
  LandSearchPolicyRead,
  LandSearchPolicyRejection,
  LandSearchPolicySummary,
  LandSearchPrefix,
  LandSearchRequest,
  LandSearchResult,
  LandSearchStatus,
  LandSearchTransition,
} from './land-search.js';
