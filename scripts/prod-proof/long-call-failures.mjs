/** Each failed signaling request as `G<guest> <operation> <browser error> at +<s>s`. The network records are sealed evidence, so this line is often all a public log can say about a failure. */
export function failedSignalingRequests(networks, startedAtMs) {
  return networks.flatMap((network, guest) => network.filter((event) => event.type === "request-failed").map((event) => `G${guest + 1} ${event.operation} ${event.error} at +${Math.round((Date.parse(event.at) - startedAtMs) / 1000)}s`));
}
