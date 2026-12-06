import { writeFileSync } from "node:fs";
import { Effect } from "effect";
import { pastMutation } from "../../apps/web/server/past-session";

const out = process.env.CHALK_PLAYBACK_EVENT_OUT;
if (!out) throw new Error("CHALK_PLAYBACK_EVENT_OUT is required");
const at = Number(process.env.CHALK_PLAYBACK_EVENT_AT ?? "0");
if (!at) throw new Error("CHALK_PLAYBACK_EVENT_AT is required");

Date.now = () => at;
Object.defineProperty(crypto, "randomUUID", { value: () => "55555555-5555-4555-8555-555555555555", configurable: true });

const rows: unknown[] = [];
const warn = console.warn;
console.warn = (value: unknown) => {
  if (typeof value === "string") rows.push(JSON.parse(value));
};

const recording = {
  space_id: "22222222-2222-4222-8222-222222222222",
  episode_id: "33333333-3333-4333-8333-333333333333",
  export: { job_id: "77777777-7777-4777-8777-777777777777" },
};
const engine = {
  tenantId: "11111111-1111-4111-8111-111111111111",
  dashboardOrigin: "http://dashboard.test",
  mcpUrl: "http://api.test/mcp",
  api: { recordings: { getRecording: () => Effect.succeed(recording) } },
};

try {
  await pastMutation(engine, {
    action: "playback-event",
    spaceId: "22222222-2222-4222-8222-222222222222",
    episodeId: "33333333-3333-4333-8333-333333333333",
    recordingId: "44444444-4444-4444-8444-444444444444",
    name: "playback.media_error",
    playerId: "66666666-6666-4666-8666-666666666666",
    mediaErrorCode: 2,
    urlAgeMs: 360000,
    urlLifetimeMs: 300000,
    mintCount: 1,
    canPlayMp4: "probably",
  });
} finally {
  console.warn = warn;
}
writeFileSync(out, rows.map((row) => JSON.stringify(row)).join("\n") + "\n", { mode: 0o600 });
