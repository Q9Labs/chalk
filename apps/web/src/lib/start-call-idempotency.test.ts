import { describe, expect, it, vi } from "vitest";
import type { ChalkPublicClient } from "@q9labsai/chalk-client";
import { arriveAtSpace } from "../components/space/arrival";

const created = { arrival: {}, space: { slug: "s", name: "S" }, invite_link: "https://chalk.live/s" };

function fakeClient(create: ReturnType<typeof vi.fn>): ChalkPublicClient {
  return { create } as unknown as ChalkPublicClient;
}
const press = (client: ChalkPublicClient, displayName: string) => arriveAtSpace(client, { displayName, slug: undefined, inviteToken: undefined }).catch(() => undefined);
const keys = (create: ReturnType<typeof vi.fn>) => create.mock.calls.map(([, options]) => options.idempotencyKey);

describe("Start call", () => {
  it("sends one request key for a double press and for a retry after a failure", async () => {
    const create = vi.fn().mockRejectedValueOnce(new Error("answer lost")).mockRejectedValueOnce(new Error("answer lost")).mockResolvedValue(created);
    const client = fakeClient(create);
    await Promise.all([press(client, "Ada"), press(client, "Ada")]);
    await press(client, "Ada");
    expect(create).toHaveBeenCalledTimes(3);
    expect(new Set(keys(create)).size).toBe(1);
  });

  it("sends a new request key for the next call after one started, and for another name", async () => {
    const create = vi.fn().mockResolvedValue(created);
    const client = fakeClient(create);
    await press(client, "Ada");
    await press(client, "Ada");
    await press(client, "Grace");
    expect(new Set(keys(create)).size).toBe(3);
  });
});
