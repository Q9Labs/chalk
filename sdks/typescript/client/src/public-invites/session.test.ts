import { afterEach, expect, it, vi } from "vitest";
import { opaqueAccessGrant } from "../space-client/core.test.helpers";
import { createPublicSpaceSession } from "./session";
import type { ChalkPublicClient } from "./types";

afterEach(() => {
  vi.useRealTimers();
});

// The client counts a grant's lifetime from the moment it asks for it, so a grant that waited would be renewed too late.
it.each([
  ["hands over the first grant to a join right after the admission", 20_000, "first"],
  ["renews a first grant that waited too long for the join", 120_000, "renewed"],
])("%s", async (_, waitedMs, expected) => {
  vi.useFakeTimers();
  const grants = { first: opaqueAccessGrant(1), renewed: opaqueAccessGrant(2) };
  const refreshSpacePublicInviteAccess = vi.fn(async () => grants.renewed);
  const session = createPublicSpaceSession({ refreshSpacePublicInviteAccess } as unknown as ChalkPublicClient, { arrivalHandle: "arrival", access: grants.first });

  vi.advanceTimersByTime(waitedMs);
  expect(await session.connectionAccess({ reason: "join", replaceMediaConnection: true })).toBe(grants[expected as keyof typeof grants]);
  expect(refreshSpacePublicInviteAccess).toHaveBeenCalledTimes(expected === "first" ? 0 : 1);
});
