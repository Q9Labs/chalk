// @ts-check
/** Runs the production emitters the slice-10 fault scenarios prove, returning their rows. */
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { T0 } from "./fault.helper.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const lines = (path) =>
  readFileSync(path, "utf8")
    .split("\n")
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line));

/** Kernel/slog transport fields are delivery metadata, not evidence; fixture rows keep the event's measurements. */
function evidenceRow(row, index, at) {
  const event = row.name ?? row.event;
  const copy = { ...row };
  for (const field of ["time", "level", "msg", "seq", "source_id", "schema_ver"]) delete copy[field];
  return { ...copy, event_id: `${event}|production-${index}`, est_server_ms: at };
}

function run(command, args, cwd, env) {
  execFileSync(command, args, { cwd, env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"] });
}

/** The API's mint row and the dashboard server-owned media_error row for one expired playback URL. */
export function playbackProductionRows() {
  const dir = mkdtempSync(join(tmpdir(), "chalk-s10-emit-playback-"));
  const mint = join(dir, "mint.jsonl");
  const error = join(dir, "media-error.jsonl");
  run("go", ["test", "./internal/httpapi", "-run", "^TestPlaybackURLMintedEmitter$", "-count=1"], join(ROOT, "apps", "api"), { CHALK_PLAYBACK_MINT_OUT: mint });
  run("pnpm", ["exec", "tsx", "scripts/recording-pipeline/emit-playback-event.ts"], ROOT, { CHALK_PLAYBACK_EVENT_OUT: error, CHALK_PLAYBACK_EVENT_AT: String(T0 + 720000) });
  return {
    api: lines(mint).map((row, index) => evidenceRow(row, index, Number(row.playback_signed_ms))),
    web: lines(error),
  };
}

/** The recorder's empty-capture row after drop_rtp, plus the SFU's production account of the same media. */
export function emptyCaptureProductionRows() {
  const dir = mkdtempSync(join(tmpdir(), "chalk-s10-emit-empty-"));
  const recorder = join(dir, "capture-finished.jsonl");
  const sfu = join(dir, "sfu.jsonl");
  run("go", ["test", "-tags", "faultinject", "./internal/recorderworker", "-run", "^TestRecordingEmptyCaptureEmitter$", "-count=1"], join(ROOT, "apps", "api"), { CHALK_CAPTURE_FINISHED_OUT: recorder, CHALK_RECORDER_FAULT: "drop_rtp" });
  run("go", ["test", "./internal/media", "-run", "^TestRecordingEmptySFUEmitter$", "-count=1"], join(ROOT, "features", "media", "sfu"), { CHALK_SFU_ROWS_OUT: sfu, CHALK_SFU_ROW_BASE_MS: String(T0 + 62000) });
  return {
    recorder: lines(recorder).map((row, index) => evidenceRow(row, index, T0 + 560000)),
    sfu: lines(sfu),
  };
}
