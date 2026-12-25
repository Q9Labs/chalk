// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { createPreviewClient, createSnapshot } from "../../test-support/preview-client";
import { Chalk } from "./Chalk";

afterEach(() => {
  vi.restoreAllMocks();
  document.body.replaceChildren();
});

it("tells a person whose network drops while they join that they are offline, until it is back", () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const network = vi.spyOn(navigator, "onLine", "get").mockReturnValue(true);
  const base = createSnapshot();
  const client = createPreviewClient({ ...base, connection: { ...base.connection, status: "joining" } });
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  const change = (online: boolean) =>
    act(() => {
      network.mockReturnValue(online);
      window.dispatchEvent(new Event(online ? "online" : "offline"));
    });
  act(() => root.render(<Chalk client={client} spaceName="Design review" />));
  expect(document.body.textContent).toContain("Joining Design review…");

  change(false);
  expect(document.body.textContent).toContain("You’re offline");
  expect(document.body.textContent).not.toContain("Joining Design review…");

  change(true);
  expect(document.body.textContent).toContain("Joining Design review…");
  act(() => root.unmount());
});
