/** Screenshots and images attached to a problem report. */

export const MAX_REPORT_IMAGES = 4;
/** The largest image a person can pick. Anything accepted is shrunk well below this before it is sent. */
export const MAX_REPORT_IMAGE_INPUT_BYTES = 25 * 1024 * 1024;
/** Long edge after shrinking: enough to read small UI text on a full-screen screenshot. */
export const REPORT_IMAGE_MAX_EDGE = 2560;
/** Images already at or under this size and edge are sent untouched. */
const REPORT_IMAGE_KEEP_BYTES = 1.5 * 1024 * 1024;
const REPORT_IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);

export type ReportImage = { readonly id: string; readonly file: File; readonly url: string };

export function admitImages(currentCount: number, incoming: readonly File[]): { readonly accepted: File[]; readonly notice?: string } {
  const accepted: File[] = [];
  let notice: string | undefined;
  for (const file of incoming) {
    if (!REPORT_IMAGE_TYPES.has(file.type)) {
      notice ??= "Only images can be attached. Use PNG, JPEG, WebP or GIF.";
      continue;
    }
    if (file.size > MAX_REPORT_IMAGE_INPUT_BYTES) {
      notice ??= `${file.name || "That image"} is over 25 MB.`;
      continue;
    }
    if (currentCount + accepted.length >= MAX_REPORT_IMAGES) {
      notice = `You can attach up to ${MAX_REPORT_IMAGES} images.`;
      break;
    }
    accepted.push(file);
  }
  return notice ? { accepted, notice } : { accepted };
}

/** The image files on a paste or drop, if there are any. Text pastes return none, so they type normally. */
export function filesFrom(data: DataTransfer | null): File[] {
  if (!data) return [];
  const files = [...data.files];
  if (files.length) return files;
  return [...data.items].flatMap((item) => (item.kind === "file" ? [item.getAsFile()].filter((file): file is File => file !== null) : []));
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function fitWithin(width: number, height: number, maxEdge = REPORT_IMAGE_MAX_EDGE): { readonly width: number; readonly height: number } {
  const scale = Math.min(1, maxEdge / Math.max(width, height));
  return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) };
}

/**
 * Shrinks a large screenshot so four of them stay a quick upload on a classroom connection. GIFs keep their animation,
 * small images are sent as they are, and an image the browser cannot decode is sent as picked.
 */
export async function prepareReportImage(file: File): Promise<File> {
  if (file.type === "image/gif" || typeof createImageBitmap !== "function" || typeof document === "undefined") return file;
  let bitmap: ImageBitmap;
  try {
    bitmap = await createImageBitmap(file);
  } catch {
    return file;
  }
  try {
    if (file.size <= REPORT_IMAGE_KEEP_BYTES && Math.max(bitmap.width, bitmap.height) <= REPORT_IMAGE_MAX_EDGE) return file;
    const size = fitWithin(bitmap.width, bitmap.height);
    const canvas = document.createElement("canvas");
    canvas.width = size.width;
    canvas.height = size.height;
    const context = canvas.getContext("2d");
    if (!context) return file;
    context.drawImage(bitmap, 0, 0, size.width, size.height);
    // Safari cannot encode WebP from a canvas and quietly returns PNG, so fall back to JPEG there.
    let blob = await encode(canvas, "image/webp");
    if (blob?.type !== "image/webp") blob = await encode(canvas, "image/jpeg");
    const oversized = Math.max(bitmap.width, bitmap.height) > REPORT_IMAGE_MAX_EDGE;
    if (!blob || (!oversized && blob.size >= file.size)) return file;
    const extension = blob.type === "image/webp" ? "webp" : "jpg";
    return new File([blob], `${baseName(file.name) || "screenshot"}.${extension}`, { type: blob.type, lastModified: file.lastModified });
  } finally {
    bitmap.close();
  }
}

function encode(canvas: HTMLCanvasElement, type: string): Promise<Blob | null> {
  return new Promise((resolve) => canvas.toBlob(resolve, type, 0.86));
}

function baseName(name: string): string {
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(0, dot) : name;
}
