import { documentAnnotationFor } from "@q9labsai/chalk-client";
import { useCallback, useMemo, useSyncExternalStore } from "react";
import { useSpaceClient } from "../context/space-client-context";
import type { Frame } from "../motion/MovingFrame";
import { AnnotationCanvas } from "../screen-annotation/AnnotationCanvas";
import { useAnnotationRendererUrl } from "../screen-annotation/renderer-url";

export type PageInkProps = {
  readonly documentId: string;
  readonly page: number;
  /** Where the page lies in the tile. */
  readonly frame: Frame;
  readonly width: number;
  readonly height: number;
  readonly selfId: string | null;
};

const ignore = () => undefined;

/** What people wrote on this page, over its picture. Nothing shows when Sync does not offer drawing on files. */
export function PageInk({ documentId, page, frame, width, height, selfId }: PageInkProps): React.JSX.Element | null {
  const space = useSpaceClient();
  const client = useMemo(() => documentAnnotationFor(space), [space]);
  // Sync sends the marks of one watched page per connection, so the page is watched for as long as this view reads them.
  const subscribe = useCallback(
    (listener: () => void) => {
      const watch = client.watch({ document_id: documentId, page });
      const stop = client.subscribe(listener);
      return () => {
        stop();
        watch.release();
      };
    },
    [client, documentId, page],
  );
  const getSnapshot = useCallback(() => client.getSnapshot(), [client]);
  const snapshot = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  const rendererUrl = useAnnotationRendererUrl();

  const ready = snapshot.status === "ready" ? snapshot : null;
  const state = ready?.state?.layer.document_id === documentId && ready.state.layer.page === page ? ready.state : null;
  const scene = useMemo(() => state && { rect: frame, clip: { x: 0, y: 0, width, height }, marks: state.marks, revision: state.revision, paused: state.paused, sharerId: state.layer.sharer_id, namePens: selfId ? { except: selfId } : {} }, [state, frame, width, height, selfId]);
  if (!ready || !scene || !rendererUrl) return null;
  return <AnnotationCanvas nowMs={client.serverNowMs()} onBakedInk={ignore} onHit={ignore} onReady={ignore} presence={ready.presence} rendererUrl={rendererUrl} scene={scene} />;
}
