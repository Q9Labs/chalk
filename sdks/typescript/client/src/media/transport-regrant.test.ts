import { expect, it } from "vitest";
import { createSFUHTTPTransport } from "./transport";

const ids = { tenantId: "tenant-1", spaceId: "space-1", episodeId: "episode-1", participantId: "participant-1" };

/** Answers with `statuses` in turn, keeping the last one, and records the credential each request carried. */
function transportAnswering(statuses: readonly number[], code?: string) {
  const sent: (string | null)[] = [];
  let refreshed = 0;
  const transport = createSFUHTTPTransport({
    ...ids,
    apiBaseURL: "https://api.chalk.test",
    credential: () => "held",
    refreshCredential: async () => `fresh-${++refreshed}`,
    fetch: async (_url, init) => {
      sent.push(new Headers(init?.headers).get("Authorization"));
      const status = statuses[Math.min(sent.length, statuses.length) - 1]!;
      return Response.json(code ? { error: { code } } : { publications: [], revision: 0 }, { status });
    },
  });
  return { transport, sent };
}

// A dead seat answers 403 to media before its Sync socket has said anything the client can trust.
it("asks for fresh access after one 403 and sends the request again with it", async () => {
  const { transport, sent } = transportAnswering([403, 200]);
  await transport.listPublications();
  expect(sent).toEqual(["Bearer held", "Bearer fresh-1"]);
});

it("gives up when the fresh credential is refused too", async () => {
  const { transport, sent } = transportAnswering([403]);
  await expect(transport.listPublications()).rejects.toMatchObject({ options: { status: 403 } });
  expect(sent).toEqual(["Bearer held", "Bearer fresh-1"]);
});

// The seat's role refused the request, so fresh access would be refused the same way.
it("does not ask for fresh access when the role may not receive others", async () => {
  const { transport, sent } = transportAnswering([403], "participant.capability_denied");
  await expect(transport.listPublications()).rejects.toMatchObject({ options: { status: 403, refusalCode: "participant.capability_denied" } });
  expect(sent).toEqual(["Bearer held"]);
});
