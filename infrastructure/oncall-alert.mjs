export function oncallPayload(incidents, { drill }) {
  return { source: "oncall-poller", ...(drill ? { drill: true } : {}), incidents: incidents.map((incident) => ({ app: "chalk", kind: "new", ...incident })) };
}

/**
 * postToOncall sends the incidents to the Oncall webhook. A transport error names no URL, because the URL is a secret.
 * Each caller fails its own run for the incidents themselves, so delivery only decides what the log says.
 */
export async function postToOncall({ fetchImpl, url, incidents, drill, log = console.log }) {
  let response;
  try {
    response = await fetchImpl(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(oncallPayload(incidents, { drill })) });
  } catch {
    throw new Error("Oncall webhook request failed");
  }
  // T3 answers 409 when the Oncall task is disabled: nothing is listening, and no incident is open. Oncall is off on purpose,
  // so that is not a failure of its own; the run still fails for the incidents. The status alone names it, so a refusal never waits on its body.
  // A drill exists to prove delivery, so a drill that delivered nothing still fails.
  if (response.status === 409 && drill) throw new Error("Oncall webhook answered HTTP 409 (the Oncall task is disabled)");
  if (response.status === 409) {
    log(`Oncall disabled, alert not delivered (${incidents.length} incident${incidents.length === 1 ? "" : "s"})`);
    return;
  }
  if (!response.ok) throw new Error(`Oncall webhook answered HTTP ${response.status}`);
}
