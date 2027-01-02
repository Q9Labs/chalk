// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { createPreviewClient, createSnapshot } from "../../test-support/preview-client";
import { Chalk } from "./Chalk";

afterEach(() => document.body.replaceChildren());

function shownText(connection: Partial<ReturnType<typeof createSnapshot>["connection"]>): string {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const base = createSnapshot();
  const client = createPreviewClient({ ...base, connection: { ...base.connection, ...connection } });
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  act(() => root.render(<Chalk client={client} spaceName="Design review" />));
  const text = document.body.textContent ?? "";
  act(() => root.unmount());
  return text;
}

it("tells a person waiting for room that their call is getting ready, not that joining is stuck", () => {
  const waiting = shownText({ status: "joining", capacityWait: { waitedMs: 4000, nextAttemptMs: 15000 } });
  expect(waiting).toContain("Getting your call ready…");
  expect(waiting).toContain("This usually takes under a minute.");
  expect(waiting).not.toContain("Joining Design review…");
  expect(shownText({ status: "joining" })).toContain("Joining Design review…");
});

it("shows the full-call page when the call had no room, without naming a number of people", () => {
  const full = shownText({ status: "failed", lastError: { code: "episode.participant_limit_reached", recoverable: false, message: "This call is full" } });
  expect(full).toContain("This call is full");
  expect(full).toContain("Ask the host to make room, then try again.");
  expect(full).toContain("Try again");
  expect(full).not.toMatch(/\d+ people/);
});
