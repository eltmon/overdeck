/**
 * Resources route barrel — Effect HttpRouter.Layer (PAN-2464 routes-split)
 *
 * Composes all /api/resources/* route layers and preserves the public exports
 * that external callers historically imported from routes/resources.js.
 */

export {
  getDockerStatsCollector,
  resetCurrentDockerStatsReaderForTests,
  setCurrentDockerStatsReaderForTests,
} from './resources/shared.js';
export {
  buildResourcesPayloadEffect,
  ensureFreshResourcesSnapshot,
  getResourcesEffect,
  getResourcesRoute,
  getResourcesSnapshotEffect,
  noteResourcesViewer,
  recordIdleResourcesSample,
  refreshResourcesSnapshot,
  resetResourcesSnapshotForTests,
  RESOURCES_IDLE_INTERVAL_MS,
  RESOURCES_STALE_AFTER_MS,
  RESOURCES_VIEWER_TTL_MS,
  startResourcesSnapshotService,
  stopResourcesSnapshotService,
} from './resources/snapshot.js';
export {
  getContainerHistoryRoute,
  getContainerDetailsRoute,
  deleteDockerContainerRoute,
  postPauseContainerRoute,
  postRestartContainerRoute,
  postStartContainerRoute,
  postStopContainerRoute,
  postUnpauseContainerRoute,
  getContainerLogsRoute,
  dockerActionErrorPayload,
  dockerContainerActionEffect,
  resetDockerContainerExecForTests,
  setDockerContainerExecForTests,
} from './resources/containers.js';
export {
  postPruneContainersRoute,
  deleteDockerNetworkRoute,
  deleteDockerVolumeRoute,
  postPruneVolumesRoute,
} from './resources/prune.js';
export {
  buildHostVitalsSnapshot,
  resetHostVitalsForTests,
  type HostVitalsAgent,
  type HostVitalsAgentFleet,
  type HostVitalsContainer,
  type HostVitalsOptions,
  type HostVitalsSnapshot,
} from './resources/host-vitals.js';
export {
  enrichContainersWithLimits,
  getMemoryLimitLevel,
  recordContainerOomEventsForTests,
  resetContainerOomEventsForTests,
  type ContainerLimitFields,
  type ContainerLimitInput,
  type ContainerOomEvent,
  type MemoryLimitLevel,
} from './resources/limits.js';
export {
  buildAgentStatsSnapshot,
  getAgentStatsSnapshotEffect,
  listAgentPanes,
  parseProcessTable,
  resetAgentStatsCachesForTests,
  type AgentCostEvent,
  type AgentProcessRecord,
  type AgentResourceRow,
  type AgentSessionRoot,
  type AgentStatsSnapshot,
  type AgentStatsSnapshotDeps,
  type MinimalAgentState,
} from './resources/agents-stats.js';
export {
  buildCapacityForecast,
  persistStackForecastPeak,
  recordStackForecastSample,
  resetCapacityForecastForTests,
  setForecastStateFileForTests,
  type CapacityForecastPayload,
  type StackForecastRow,
  type StackPeakRecord,
} from './resources/forecast.js';
export {
  buildCoreServices,
  getCoreServicesSnapshot,
  type CoreServiceRow,
  type CoreServicesDeaconStatus,
  type CoreServicesProcess,
} from './resources/core-services.js';
export {
  buildHostProcesses,
  getHostProcessesSnapshot,
  resetHostProcessRetention,
  type AgentSessionProcess,
  type HostProcessRecord,
  type HostProcessRow,
  type SpikeAnnotation,
} from './resources/host-processes.js';
export {
  buildResourceHistoryResponse,
  getResourceHistoryEffect,
  getResourceHistoryRoute,
  recordResourceHistorySample,
  resetResourceHistorySamples,
} from './resources/history.js';
export {
  buildReclaimPayload,
  deleteResourceVenvEffect,
  deleteResourceVenvRoute,
  isClosedStack,
  listReclaimVenvIssueIds,
  loadClosedIssueIds,
  resetReclaimForTests,
  setReclaimIssueClosedReaderForTests,
  setReclaimProjectRootForTests,
  setReclaimVenvCandidatesForTests,
  setReclaimVenvDeleteForTests,
  type ReclaimAgentLike,
  type ReclaimCandidate,
  type ReclaimPayload,
  type ReclaimVenvCandidate,
} from './resources/reclaim.js';
export {
  getResourcesHealthEvidenceEffect,
  getSpawnGatePayloadEffect,
  mapSpawnGateDecision,
  resetSpawnGateHealthEvidenceReaderForTests,
  setSpawnGateHealthEvidenceReaderForTests,
  type SpawnGatePayload,
  type SpawnGateState,
} from './resources/spawn-gate.js';
export {
  buildResourceStacks,
  getResourceStacks,
  loadStackIssueStates,
  type ResourceStack,
  type StackContainerResource,
} from './resources/stacks.js';
export {
  dockerStackVerbEffect,
  postPauseStackRoute,
  postStartStackRoute,
  postStopStackRoute,
  resetDockerStackVerbExecForTests,
  setDockerStackVerbExecForTests,
  type StackVerbResult,
} from './resources/stack-verbs.js';
export {
  getStackTeardownEstimateEffect,
  getStackTeardownEstimateRoute,
  postStackTeardownEffect,
  postStackTeardownRoute,
  resetStackTeardownForTests,
  setStackTeardownActivityEmitterForTests,
  setStackTeardownDockerExecForTests,
  setStackTeardownTokenGeneratorForTests,
  type StackTeardownEstimate,
  type StackTeardownInput,
} from './resources/teardown.js';
export {
  resourcesRouteLayer,
  default,
} from './resources/index.js';
