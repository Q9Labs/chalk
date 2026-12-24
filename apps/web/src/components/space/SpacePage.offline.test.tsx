/* @vitest-environment jsdom */

import { act } from "react";
import { createRoot } from "react-dom/client";
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from "@tanstack/react-router";
import { afterAll, afterEach, beforeEach, expect, it, vi } from "vitest";
import { ThemeProvider } from "../../lib/theme-context";
import { SpacePage } from "./SpacePage";

const restoreCanvas = vi.hoisted(() => {
  const descriptor = Object.getOwnPropertyDescriptor(HTMLCanvasElement.prototype, "getContext");
  if (!descriptor) throw new Error("Missing canvas browser boundary");
  Object.defineProperty(HTMLCanvasElement.prototype, "getContext", { configurable: true, value: () => ({ filter: "none" }) });
  return () => Object.defineProperty(HTMLCanvasElement.prototype, "getContext", descriptor);
});
afterAll(restoreCanvas);
const pending = { state: "pending", arrival_handle: "knock", identity: "guest", retry_after: 0, space: { name: "Design Lab", slug: "design-lab", admission_mode: "approval" } };
let view: ReturnType<typeof createRoot> | undefined;
let online = true;
let requests: string[] = [];

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal(
    "AudioContext",
    class {
      readonly state = "running";
      close() {
        return Promise.resolve();
      }
    },
  );
  vi.spyOn(navigator, "onLine", "get").mockImplementation(() => online);
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const { method, url } = new Request(new URL(String(input instanceof Request ? input.url : input), window.location.href), init);
    if (!online) throw new TypeError("Failed to fetch");
    const path = new URL(url).pathname;
    if (path === "/v1/public/space-invite-arrivals") requests.push("arrive");
    else if (path === "/v1/public/space-invite-arrival" && method === "GET") requests.push("status");
    else if (path !== "/v1/public/space-invite-arrival") return Response.json({ error: { code: "auth.unauthorized", message: "Sign in required" } }, { status: 401 });
    return Response.json(pending, { status: path.endsWith("s") ? 201 : 200 });
  });
  online = true;
  requests = [];
  sessionStorage.clear();
  localStorage.clear();
  localStorage.setItem("chalk.display-name", "Ada");
  window.history.replaceState({}, "", "/space/design-lab#spaceInviteToken=cspi1.fixture"); // gitleaks:allow - inert invite fixture, not a credential
});
afterEach(async () => {
  await network(true);
  await act(async () => view?.unmount());
  document.body.replaceChildren();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function network(next: boolean) {
  online = next;
  await act(async () => void window.dispatchEvent(new Event(next ? "online" : "offline")));
}
async function open() {
  const root = createRootRoute({
    component: () => (
      <ThemeProvider>
        <SpacePage slug="design-lab" />
      </ThemeProvider>
    ),
  });
  const router = createRouter({ routeTree: root, history: createMemoryHistory({ initialEntries: [window.location.pathname + window.location.hash] }) });
  view = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => view?.render(<RouterProvider router={router} />));
}
const join = () => act(async () => [...document.querySelectorAll("button")].find((button) => button.textContent === "Join call")?.click());
const shows = (text: string) =>
  vi.waitFor(async () => {
    await act(async () => undefined);
    expect(document.body.textContent).toContain(text);
  });

it("says a guest who presses Join without a network is offline, and joins by itself once it is back", async () => {
  await open();
  await network(false);
  await join();
  await shows("You’re offline");
  expect(requests).toEqual([]);

  await network(true);
  await shows("Asking to join");
  expect(document.body.textContent).not.toContain("You’re offline");
  expect(requests.filter((request) => request === "arrive")).toHaveLength(1);
});

it("keeps the request to join of a guest whose network drops while the host decides", async () => {
  await open();
  await join();
  await shows("Asking to join");
  await network(false);
  await shows("You’re offline");

  const asked = requests.length;
  await network(true);
  await shows("Asking to join");
  await vi.waitFor(() => expect(requests.length).toBeGreaterThan(asked), { timeout: 5000 });
  expect(requests.filter((request) => request === "arrive")).toHaveLength(1);
});
