// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { createPreviewClient, createSnapshot } from "../../test-support/preview-client";
import { Chalk } from "./Chalk";

afterEach(() => document.body.replaceChildren());

function joiningText(capacityWait?: { readonly waitedMs: number; readonly nextAttemptMs: number }): string {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const base = createSnapshot();
  const client = createPreviewClient({ ...base, connection: { ...base.connection, status: "joining", ...(capacityWait ? { capacityWait } : {}) } });
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  act(() => root.render(<Chalk client={client} spaceName="Design review" />));
  const text = document.body.textContent ?? "";
  act(() => root.unmount());
  return text;
}

it("tells a person waiting for room that their call is getting ready, not that joining is stuck", () => {
  const waiting = joiningText({ waitedMs: 4000, nextAttemptMs: 15000 });
  expect(waiting).toContain("Getting your call ready…");
  expect(waiting).toContain("This usually takes under a minute.");
  expect(waiting).not.toContain("Joining Design review…");
  expect(joiningText()).toContain("Joining Design review…");
});
