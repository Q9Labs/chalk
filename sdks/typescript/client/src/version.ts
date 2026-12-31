import type { BuildInfo } from "./obs/kernel";

/** This SDK's release version. The release bump rewrites it with every package.json; version.test.ts holds them equal. */
export const CHALK_SDK_VERSION = "6.6.11";

/** What the SDK's telemetry stamps as its build. A native host lays its platform and app version over it. */
export const SDK_BUILD: BuildInfo = { module: "sdk", env: "production", platform: "web", sdk_version: CHALK_SDK_VERSION };
