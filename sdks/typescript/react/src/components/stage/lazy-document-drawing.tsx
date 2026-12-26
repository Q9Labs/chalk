import { lazyOrNotice } from "../../internal/lazy-or-notice";
import { cn } from "../../utils/cn";
import { DrawingUnavailable } from "../screen-annotation/lazy-drawing";
import { boardFloat } from "./DocumentToolbar";

export const lazyDocumentDrawing = (load: () => Promise<Pick<typeof import("../screen-annotation/DocumentAnnotationSurface"), "default">>) =>
  lazyOrNotice(
    () => load().then((module) => module.default),
    ({ hosts }) => <DrawingUnavailable host={hosts.dock} className={cn(boardFloat, "chalk-ann-float rounded-full p-1 pl-4")} />,
  );

export const DocumentDrawing = lazyDocumentDrawing(() => import("../screen-annotation/DocumentAnnotationSurface"));
