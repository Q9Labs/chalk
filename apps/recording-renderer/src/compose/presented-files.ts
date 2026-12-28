import { exactKeys, field, integerField, literalField, objectValue, stringField } from "../validation.js";

/** The page of a presented file that the Board showed from `atMs` on. No page means no file was up, or its picture was never made. */
export interface PresentedMoment {
  readonly atMs: number;
  readonly page?: PresentedPage;
}

export interface PresentedPage {
  readonly assetId: string;
  /** When the file went up, on the capture clock. It is negative for a file already up when the Recording began. */
  readonly startedAtMs: number;
  /** What part of the page was on screen. No view is the whole page. */
  readonly view?: PageView;
}

export interface PageView {
  /** The page's width as a percentage of the area it is shown in. */
  readonly zoom: number;
  /** The middle of what was on screen, 0 to 65,535 across the page. Without one, the page is at its top. */
  readonly center?: { readonly x: number; readonly y: number };
}

export interface PresentedFilesBinding {
  readonly recordingId: string;
  readonly episodeId: string;
  readonly originAuthorityId: string;
  readonly captureEpoch: number;
  /** The page pictures frozen with the Recording. */
  readonly pageAssetIds: ReadonlySet<string>;
}

const LABEL = "recording presented files";
const MAXIMUM_MOMENTS = 100_000;

export function parsePresentedFiles(value: unknown, binding: PresentedFilesBinding): readonly PresentedMoment[] {
  const root = objectValue(value, LABEL);
  exactKeys(root, ["version", "recordingId", "episodeId", "originAuthorityId", "captureEpoch", "moments"], LABEL);
  const expected = { version: 1, recordingId: binding.recordingId, episodeId: binding.episodeId, originAuthorityId: binding.originAuthorityId, captureEpoch: binding.captureEpoch };
  for (const [key, wanted] of Object.entries(expected)) literalField(root, key, wanted, `${LABEL} have a mismatched ${key}`);
  const moments = field(root, "moments");
  if (!Array.isArray(moments) || moments.length > MAXIMUM_MOMENTS) throw new TypeError(`${LABEL} moments are invalid`);
  let previousMs = 0;
  return moments.map((moment): PresentedMoment => {
    const parsed = parseMoment(moment, previousMs, binding.pageAssetIds);
    previousMs = parsed.atMs;
    return parsed;
  });
}

function parseMoment(value: unknown, earliestMs: number, pageAssetIds: ReadonlySet<string>): PresentedMoment {
  const moment = objectValue(value, LABEL);
  exactKeys(moment, ["atMs", "page"], LABEL);
  const atMs = integerField(moment, "atMs", earliestMs, Number.MAX_SAFE_INTEGER, LABEL);
  if (field(moment, "page") === null) return { atMs };
  const page = objectValue(field(moment, "page"), LABEL);
  const view = field(page, "view") === undefined ? undefined : parseView(field(page, "view"));
  exactKeys(page, ["assetId", "startedAtMs", ...(view === undefined ? [] : ["view"])], LABEL);
  const assetId = stringField(page, "assetId", LABEL, 512);
  if (!pageAssetIds.has(assetId)) throw new TypeError(`${LABEL} name a page that was not frozen`);
  return { atMs, page: { assetId, startedAtMs: integerField(page, "startedAtMs", -Number.MAX_SAFE_INTEGER, atMs, LABEL), ...(view === undefined ? {} : { view }) } };
}

function parseView(value: unknown): PageView {
  const view = objectValue(value, LABEL);
  exactKeys(view, ["zoom", "center"], LABEL);
  const zoom = integerField(view, "zoom", 25, 400, LABEL);
  if (field(view, "center") === null) return { zoom };
  const center = objectValue(field(view, "center"), LABEL);
  exactKeys(center, ["x", "y"], LABEL);
  return { zoom, center: { x: integerField(center, "x", 0, 65_535, LABEL), y: integerField(center, "y", 0, 65_535, LABEL) } };
}

/** Answers for times that only move forward. */
export function createPresentedPageCursor(moments: readonly PresentedMoment[]): (elapsedMs: number) => PresentedPage | undefined {
  let next = 0;
  return (elapsedMs) => {
    while (next < moments.length && moments[next]!.atMs <= elapsedMs) next += 1;
    return moments[next - 1]?.page;
  };
}
