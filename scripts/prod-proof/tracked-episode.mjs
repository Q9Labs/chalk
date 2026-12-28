import { saveOwnership } from "./runtime.mjs";
import { checkSfuNode } from "./sfu-node.mjs";

// Records the Episode for cleanup first, so one that started on another node than the run asked for is ended too.
export async function trackEpisode(run, space, episode) {
  run.ownership.episodes = [...(run.ownership.episodes ?? []), { space_id: space.id, id: episode.id }];
  await saveOwnership(run);
  checkSfuNode(run.config, episode);
}

// Starts an Episode in the Space and records it for cleanup; path is the Space's Episode collection.
export async function startTrackedEpisode(run, space) {
  const path = `${run.tenantPath}/spaces/${space.id}/episodes`;
  const episode = await run.apiRequest("POST", path, { metadata: { proof_run_id: run.runId } });
  await trackEpisode(run, space, episode);
  return { path, episode };
}
