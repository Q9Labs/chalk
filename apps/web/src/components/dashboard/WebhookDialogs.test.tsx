/* @vitest-environment jsdom */
/// <reference types="vitest/jsdom" />

import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { WebhookDTO } from "../../lib/dashboard/contracts";
import { ToastProvider } from "./kit";
import { EndpointDialog } from "./WebhookDialogs";

const endpoint: WebhookDTO = {
  id: "00000000-0000-4000-8000-000000000101",
  name: "Recording cleanup",
  url: "https://example.com/chalk/webhooks",
  enabled: true,
  revision: 1,
  eventTypes: ["recording.completed", "recording.deleted", "transcript.deleted"],
};

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

let view: ReturnType<typeof createRoot> | undefined;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
});

afterEach(async () => {
  await act(async () => view?.unmount());
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

it("keeps deletion event subscriptions when saving an endpoint", async () => {
  const requests: unknown[] = [];
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url === "/auth/session") return json(200, { csrfToken: "csrf", profile: { id: "p1", name: "Alex" } });
    if (url === "/dashboard-api/developer" && init?.method === "POST") {
      requests.push(JSON.parse(String(init.body)));
      return json(200, { webhook: { ...endpoint, revision: 2 } });
    }
    return json(404, { error: { code: "not_found" } });
  });
  const saved: WebhookDTO[] = [];
  const host = document.body.appendChild(document.createElement("div"));
  view = createRoot(host);
  await act(async () =>
    view?.render(
      <ToastProvider>
        <EndpointDialog webhook={endpoint} onClose={() => {}} onSaved={(webhook) => saved.push(webhook)} />
      </ToastProvider>,
    ),
  );

  const save = [...host.querySelectorAll("button")].find((button) => button.textContent === "Save events");
  expect(save).toBeDefined();
  await act(async () => save!.click());
  await act(async () => vi.waitFor(() => expect(saved).toHaveLength(1)));

  expect(requests).toHaveLength(1);
  expect(requests[0]).toMatchObject({ action: "update-webhook", webhookId: endpoint.id, eventTypes: endpoint.eventTypes });
});
