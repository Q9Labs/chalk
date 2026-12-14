import { expect, it } from "vitest";
import type { SpaceClient } from "../space-client";
import { adoptAnnotation, documentAnnotationFor, registerAnnotationSession, screenAnnotationFor, type DocumentAnnotationClient, type ScreenAnnotationClient } from "./index";

const ready = { status: "ready", state: null, presence: [] } as const;
const session: ScreenAnnotationClient = { getSnapshot: () => ready, subscribe: () => () => undefined, serverNowMs: Date.now, dispatch: async () => ({ kind: "unavailable" }), setPresence: () => undefined };
const documents: DocumentAnnotationClient = { ...session, watch: () => ({ show: () => undefined, release: () => undefined }) };
const spaceClient = () => ({}) as SpaceClient;

it("gives a wrapper the annotation of the client it wraps", () => {
  const client = spaceClient();
  const wrapper = spaceClient();
  registerAnnotationSession(client, session, documents);
  expect(screenAnnotationFor(wrapper).getSnapshot().status).toBe("unavailable");

  adoptAnnotation(wrapper, client);

  expect(screenAnnotationFor(wrapper)).toBe(session);
  expect(documentAnnotationFor(wrapper)).toBe(documents);
});

it("leaves a wrapper unavailable when the wrapped client has no annotation", () => {
  const wrapper = spaceClient();

  adoptAnnotation(wrapper, spaceClient());

  expect(screenAnnotationFor(wrapper).getSnapshot().status).toBe("unavailable");
  expect(documentAnnotationFor(wrapper).getSnapshot().status).toBe("unavailable");
});
