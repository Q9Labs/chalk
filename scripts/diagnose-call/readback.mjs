// @ts-check
/**
 * R2 readback for the slice-10 recording checks: one readback per committed Recording per check.
 * HEAD + ffprobe + a null-muxer decode against the committed db account, or a HEAD per committed
 * bundle. Reads come from CHALK_R2_READ_ENDPOINT/BUCKET/ACCESS_KEY_ID/SECRET_ACCESS_KEY (SigV4
 * via aws4fetch) or, for the isolated local world, from CHALK_DIAGNOSE_R2_DIR holding objects under
 * their db keys. Nothing sensitive is ever emitted: no object key, signed URL, signed headers or
 * credentials appear in any row.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

const PROBE_TIMEOUT_MS = 60_000;

const ffprobe = (target) => {
  try {
    const out = execFileSync("ffprobe", ["-v", "error", "-show_entries", "format=duration:stream=codec_type", "-of", "json", target], { timeout: PROBE_TIMEOUT_MS, encoding: "utf8" });
    return JSON.parse(out);
  } catch {
    return null;
  }
};

const decodes = (target) => {
  try {
    execFileSync("ffmpeg", ["-v", "error", "-i", target, "-f", "null", "-"], { timeout: PROBE_TIMEOUT_MS, stdio: "pipe" });
    return true;
  } catch {
    return false;
  }
};

/** The one artifact verifier: size, checksum, container, video stream, duration and decode. */
function verifyArtifact({ target, size, sha256 }, expected) {
  const evidence = { recording_size_bytes: size };
  if (expected.byte_size !== undefined && size !== expected.byte_size) return { ...evidence, recording_r2_result: "size_mismatch" };
  if (expected.checksum_hex === undefined) return { ...evidence, recording_r2_result: "checksum_absent" };
  if (sha256 === undefined) return { ...evidence, recording_r2_result: "checksum_absent" };
  if (sha256 !== expected.checksum_hex) return { ...evidence, recording_r2_result: "checksum_mismatch", recording_sha_match: false };
  const matched = { ...evidence, recording_sha_match: true };
  const probe = ffprobe(target);
  if (!probe) return { ...matched, recording_r2_result: "decode_failed" };
  if (!(probe.streams ?? []).some((stream) => stream.codec_type === "video")) return { ...matched, recording_r2_result: "no_video" };
  const durationMs = Math.round(Number(probe.format?.duration ?? 0) * 1000);
  const withDuration = { ...matched, recording_probe_duration_ms: durationMs };
  if (expected.duration_millis !== undefined && Math.abs(durationMs - expected.duration_millis) > 2000) return { ...withDuration, recording_r2_result: "duration_mismatch" };
  if (!decodes(target)) return { ...withDuration, recording_r2_result: "decode_failed" };
  return { ...withDuration, recording_r2_result: "ok" };
}

/** A local object under CHALK_DIAGNOSE_R2_DIR: file path, bytes and sha, or null when absent. */
function localObject(key) {
  const dir = process.env.CHALK_DIAGNOSE_R2_DIR;
  if (!dir) return null;
  const path = join(dir, key);
  if (!existsSync(path)) return { missing: true };
  const bytes = readFileSync(path);
  return { target: path, sha256: createHash("sha256").update(bytes).digest("hex"), size: statSync(path).size };
}

/**
 * One artifact readback row for a committed Recording. `expected` is the db account:
 * { byte_size, checksum_hex, duration_millis, expires_ms }. The key is used only to read.
 */
export async function artifactReadback(recordingId, key, expected, now_ms) {
  const base = { event: "recording.artifact_readback", recording_id: recordingId, est_server_ms: now_ms };
  if (!key) return { ...base, recording_r2_result: "not_found" };
  const obj = localObject(key);
  if (obj) {
    if (obj.missing) return { ...base, recording_r2_result: "not_found" };
    return { ...base, ...verifyArtifact(obj, expected) };
  }
  const remote = await remoteObject(key, { artifact: true });
  if (!remote.ok) return { ...base, recording_r2_result: remote.result };
  return { ...base, ...verifyArtifact(remote, expected) };
}

/** One HEAD row per committed bundle object. */
export async function bundleHead(recordingId, key, sequence, now_ms) {
  const base = { event: "recording.r2.bundle_head", recording_id: recordingId, recording_bundle_sequence: sequence, est_server_ms: now_ms };
  const obj = localObject(key);
  if (obj) return { ...base, recording_head_result: obj.missing ? "not_found" : "ok" };
  const remote = await remoteObject(key, { artifact: false });
  return { ...base, recording_head_result: remote.ok ? "ok" : remote.result };
}

/** Remote SigV4 access: metadata at the edge, then the presigned object only into the verifier. */
async function remoteObject(key, { artifact }) {
  const client = await remoteClient();
  if (!client) return { ok: false, result: "error" };
  const url = `${process.env.CHALK_R2_READ_ENDPOINT.replace(/\/$/, "")}/${process.env.CHALK_R2_READ_BUCKET}/${key}`;
  try {
    const head = await client.fetch(url, { method: "HEAD", headers: artifact ? { "x-amz-checksum-mode": "ENABLED" } : {} });
    if (head.status === 404) return { ok: false, result: "not_found" };
    if (!head.ok) return { ok: false, result: "error" };
    if (!artifact) return { ok: true };
    const size = Number(head.headers.get("content-length") ?? -1);
    const checksum = head.headers.get("x-amz-checksum-sha256");
    const sha256 = checksum ? Buffer.from(checksum, "base64").toString("hex") : (head.headers.get("x-amz-meta-chalk-sha256") ?? undefined);
    const signed = await client.sign(url, { method: "GET", signQuery: true });
    return { ok: true, size, sha256, target: signed.url };
  } catch {
    return { ok: false, result: "error" };
  }
}

async function remoteClient() {
  const { AwsClient } = await import("aws4fetch");
  const env = process.env;
  if (!env.CHALK_R2_READ_ENDPOINT || !env.CHALK_R2_READ_BUCKET || !env.CHALK_R2_READ_ACCESS_KEY_ID || !env.CHALK_R2_READ_SECRET_ACCESS_KEY) return null;
  return new AwsClient({ accessKeyId: env.CHALK_R2_READ_ACCESS_KEY_ID, secretAccessKey: env.CHALK_R2_READ_SECRET_ACCESS_KEY, service: "s3", region: "auto" });
}

export default { artifactReadback, bundleHead };
