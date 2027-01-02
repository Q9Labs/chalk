import { expect, it } from "vitest";
import { SFUError } from "../media";
import type { ConnectionMediaFactoryInput } from "./dependencies";
import { joinWithTerminalControl, terminalTestClient, terminalTestPlatform } from "../space-client/terminal.test.helpers";

// A pull can reach the API just after the host took "See and hear" away, before the client hears about it.
it("keeps the call when a pull is refused because of the seat's role", async () => {
  const base = terminalTestPlatform();
  let onFailure: ConnectionMediaFactoryInput["onFailure"] = () => {};
  const platform = {
    ...base,
    dependencies: {
      ...base.dependencies,
      createMediaClient: (input: ConnectionMediaFactoryInput) => {
        onFailure = input.onFailure;
        return base.dependencies.createMediaClient(input);
      },
    },
  };
  const { client } = terminalTestClient(platform);
  try {
    await joinWithTerminalControl(client, platform);
    const before = client.getSnapshot().connection.status;
    onFailure(new SFUError("Pull refused", "signaling_failed", { status: 403, refusalCode: "participant.capability_denied" }));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(client.getSnapshot().connection.status).toBe(before);
  } finally {
    client.dispose();
  }
});
