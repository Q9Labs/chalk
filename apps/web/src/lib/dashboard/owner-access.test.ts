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
