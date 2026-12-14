import { useCallback, useRef, useState } from "react";
import { admitImages, prepareReportImage, type ReportImage } from "./report-attachments";

/** The attached images, their previews, and the shrinking still in flight. */
export function useReportImages(busy: boolean) {
  const [list, setList] = useState<readonly ReportImage[]>([]);
  const [notice, setNotice] = useState("");
  // The source of truth, updated as each image lands, so Send reads every finished image without waiting for a render.
  const latest = useRef<readonly ReportImage[]>(list);
  const [pending] = useState(() => new Set<Promise<void>>());
  const queue = useRef<Promise<void>>(Promise.resolve());
  const commit = (next: readonly ReportImage[]) => {
    latest.current = next;
    setList(next);
  };
  const add = (files: readonly File[]) => {
    if (!files.length || busy) return;
    const { accepted, notice: rejected } = admitImages(latest.current.length + pending.size, files);
    setNotice(rejected ?? "");
    for (const file of accepted) {
      // Images shrink one after another, so they land in the order they were pasted or picked.
      const job: Promise<void> = queue.current
        .then(() => prepareReportImage(file))
        .catch(() => file)
        .then((prepared) => {
          if (!pending.delete(job)) return;
          commit([...latest.current, { id: `${Date.now()}-${Math.random().toString(36).slice(2)}`, file: prepared, url: URL.createObjectURL(prepared) }]);
        });
      pending.add(job);
      queue.current = job;
    }
  };
  const remove = (id: string) => {
    setNotice("");
    const gone = latest.current.find((image) => image.id === id);
    if (gone) URL.revokeObjectURL(gone.url);
    commit(latest.current.filter((image) => image.id !== id));
  };
  const releaseAll = useCallback(() => {
    pending.clear();
    for (const image of latest.current) URL.revokeObjectURL(image.url);
  }, [pending]);
  const settled = async () => {
    await Promise.all(pending);
    return latest.current.map((image) => image.file);
  };
  return { list, notice, add, remove, releaseAll, settled };
}
