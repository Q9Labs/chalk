import { expect, it } from "vitest";

import { annotationRejectionMessage } from "../src/index";

it.each([
  ["paused", "Annotations are paused."],
  ["forbidden", "You don't have permission to draw."],
  ["rate_limited", "Too many marks at once. Wait a moment and try again."],
  ["capacity", "This page has reached its mark limit."],
  ["stale_fence", "The page updated. Try drawing again."],
  ["stale_layer", "The page updated. Try drawing again."],
  ["invalid_target", "The mark could not be applied."],
] as const)("says why a command refused with %s was not applied", (reason, message) => {
  expect(annotationRejectionMessage({ kind: "rejected", reason })).toBe(message);
});

it("falls back for a command that got no answer or threw", () => {
  expect(annotationRejectionMessage({ kind: "delivery_unknown" })).toBe("The mark could not be applied.");
  expect(annotationRejectionMessage(null, "The annotation action could not be applied.")).toBe("The annotation action could not be applied.");
});
