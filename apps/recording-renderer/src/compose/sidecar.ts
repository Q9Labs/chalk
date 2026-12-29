import { exactKeys, field, literalField, objectValue } from "../validation.js";

/** The Recording a frozen file must belong to. */
export interface SidecarBinding {
  readonly recordingId: string;
  readonly episodeId: string;
  readonly originAuthorityId: string;
  readonly captureEpoch: number;
}

/** The moments of a file frozen with this Recording. */
export function sidecarMoments(value: unknown, binding: SidecarBinding, maximum: number, label: string): readonly unknown[] {
  const root = objectValue(value, label);
  exactKeys(root, ["version", "recordingId", "episodeId", "originAuthorityId", "captureEpoch", "moments"], label);
  const expected = { version: 1, recordingId: binding.recordingId, episodeId: binding.episodeId, originAuthorityId: binding.originAuthorityId, captureEpoch: binding.captureEpoch };
  for (const [key, wanted] of Object.entries(expected)) literalField(root, key, wanted, `${label} have a mismatched ${key}`);
  const moments = field(root, "moments");
  if (!Array.isArray(moments) || moments.length > maximum) throw new TypeError(`${label} moments are invalid`);
  return moments as readonly unknown[];
}
