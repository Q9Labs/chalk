import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { repositoryRoot } from "../lib/repository.mjs";
import { screenShareManifest, screenShareWiringErrors } from "./screen-share-wiring.mjs";

const manifest = readFileSync(join(repositoryRoot, screenShareManifest), "utf8");

test("the checked-in manifest starts a screen share", () => {
  assert.deepEqual(screenShareWiringErrors(manifest), []);
});

test("a missing, commented-out or wrongly typed projection service fails", () => {
  const service = /<service\s+android:name="\.ChalkScreenProjectionService"[^>]*>/u;
  assert.match(manifest, service);
  assert.match(screenShareWiringErrors(manifest.replace(service, ""))[0], /declare <service/u);
  assert.match(screenShareWiringErrors(manifest.replace(service, (tag) => `<!-- ${tag} -->`))[0], /declare <service/u);
  assert.match(screenShareWiringErrors(manifest.replace('="mediaProjection"', '="camera"'))[0], /needs android:foregroundServiceType/u);
  assert.deepEqual(screenShareWiringErrors(manifest.replace('="mediaProjection"', '="microphone|mediaProjection"')), []);
});

test("a missing projection permission fails", () => {
  assert.match(screenShareWiringErrors(manifest.replace("FOREGROUND_SERVICE_MEDIA_PROJECTION", "OTHER"))[0], /FOREGROUND_SERVICE_MEDIA_PROJECTION/u);
});
