import { CAPACITY_WAIT_CODE } from "@q9labsai/chalk-client";
import { expect, it } from "vitest";
import { DashboardRequestError } from "./client";
import { dashboardAccessFailure } from "./owner-access";

it("hands the call SDK the wait the dashboard asked for while room for an owner's call starts", async () => {
  const response = dashboardAccessFailure(new DashboardRequestError(503, "capacity_wait", 12));
  expect(response.status).toBe(503);
  expect(response.headers.get("Retry-After")).toBe("12");
  expect(await response.json()).toMatchObject({ error: { code: CAPACITY_WAIT_CODE } });
});

it("still treats any other unavailable answer as an outage", () => {
  expect(() => dashboardAccessFailure(new DashboardRequestError(503, "service_unavailable"))).toThrow(DashboardRequestError);
});

it("tells the call SDK an owner's call is full", async () => {
  const response = dashboardAccessFailure(new DashboardRequestError(409, "call_full"));
  expect(response.status).toBe(409);
  expect(await response.json()).toEqual({ error: { code: "episode.participant_limit_reached" } });
});
