// Runs a proof's calls on one named Chalk SFU node, such as fra1-a, while the other nodes keep serving.
//
// The API starts an Episode on a node a request names only for the operator token, and refuses it when that node cannot take
// it. An API from before that rule ignores the name, and a node that dies has its calls moved, so the proof also reads which node
// each Episode is bound to, when it starts and once the proofs are done, and fails on any other.
import { check, command } from "./checks.mjs";

const nodeName = /^[a-z][a-z0-9-]{0,63}$/;

async function operatorToken(source, environment) {
  if (source === "env") return environment.CHALK_OPERATOR_READ_TOKEN;
  return (await command("op", ["read", "op://dev/chalk - prod - API token - operator-read/credential"])).trim();
}

// The configuration fields that name the node, or none when the run leaves placement to the fleet.
export async function sfuNodeConfig(source, apiUrl, environment = process.env) {
  const node = environment.CHALK_PROOF_SFU_NODE;
  if (!node) return {};
  check(nodeName.test(node), "The SFU node must be a node name, such as fra1-a", "configuration");
  const { protocol, hostname } = new URL(apiUrl);
  check(protocol === "https:" || hostname === "127.0.0.1", "The operator token is sent only over https", "configuration");
  const token = await operatorToken(source, environment);
  check(token, "Naming an SFU node needs the operator token (CHALK_OPERATOR_READ_TOKEN)", "configuration");
  return { sfu_node: node, operator_token: token };
}

export function sfuNodeHeaders(config, method, path) {
  if (!config.sfu_node || method !== "POST" || !/\/spaces\/[^/]+\/episodes$/.test(path)) return {};
  return { "X-Chalk-Operator-Node": config.sfu_node, "X-Chalk-Operator-Token": config.operator_token };
}

export function checkSfuNode(config, episode) {
  if (!config?.sfu_node) return;
  const node = episode.config_snapshot?.media_plane_binding?.node;
  check(node === config.sfu_node, `The Episode runs on ${nodeName.test(node ?? "") ? node : "an unknown node"}, not on ${config.sfu_node}`);
}

// Once the proofs are done: every Episode the run started is still bound to the node, and there was one.
export async function checkEpisodesStayedOnSfuNode(run) {
  if (!run.config.sfu_node) return undefined;
  const episodes = run.ownership.episodes ?? [];
  check(episodes.length > 0, `No Episode of this run was started on ${run.config.sfu_node}`);
  for (const { space_id: space, id } of episodes) checkSfuNode(run.config, await run.apiRequest("GET", `${run.tenantPath}/spaces/${space}/episodes/${id}`));
  console.log(`Every Episode of this run ran on ${run.config.sfu_node}`);
  return { node: run.config.sfu_node, episodes: episodes.length };
}
