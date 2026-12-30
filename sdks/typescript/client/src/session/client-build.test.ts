import { afterEach, expect, it } from "vitest";
import { CHALK_SDK_VERSION } from "../version";
import { clientBuild, requestContextHeaders, setClientBuild, setSessionSource } from ".";

const SESSION = "7c9e6679-7425-40de-944b-e07fc1f90ae7";

afterEach(() => {
  setClientBuild({});
  setSessionSource(() => undefined);
});

it("names the SDK version of a web client, which names no host app", () => {
  setSessionSource(() => SESSION);
  expect(requestContextHeaders().baggage).toBe(`session.id=${SESSION},sdk_version=${CHALK_SDK_VERSION}`);
});

it("names a native host app and versions on API baggage", () => {
  setSessionSource(() => SESSION);
  setClientBuild({ hostAppId: "com.chalkmeet.app", appVersion: "2.4.1" });
  expect(requestContextHeaders().baggage).toBe(`session.id=${SESSION},host_app_id=com.chalkmeet.app,app_version=2.4.1,sdk_version=${CHALK_SDK_VERSION}`);
  expect(clientBuild()).toEqual([
    ["host_app_id", "com.chalkmeet.app"],
    ["app_version", "2.4.1"],
    ["sdk_version", CHALK_SDK_VERSION],
  ]);
});

it("leaves out a value that is not a bundle ID or version, so no free text reaches a header", () => {
  setSessionSource(() => SESSION);
  setClientBuild({ hostAppId: "My App, Inc", appVersion: "2.4.1;x=1" });
  expect(requestContextHeaders().baggage).toBe(`session.id=${SESSION},sdk_version=${CHALK_SDK_VERSION}`);
});

it("sends nothing where there is no app session", () => {
  setClientBuild({ hostAppId: "com.chalkmeet.app" });
  expect(requestContextHeaders()).toEqual({});
});
