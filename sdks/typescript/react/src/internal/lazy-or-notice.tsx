import { lazy, type ComponentType } from "react";
import { ChalkButton } from "../components/chalk-ui";

/**
 * A component whose code arrives on its own, or `Unavailable` in its place when `load` cannot fetch it, so that does not
 * take the call view down with it. After a deploy the chunk this page knows is gone, and a browser never asks again for
 * one that failed: only a new page can load it, so the notice offers `RefreshPage`.
 */
export const lazyOrNotice = <Props extends object>(load: () => Promise<ComponentType<Props>>, Unavailable: ComponentType<Props>) =>
  lazy(() =>
    load().then(
      (component) => ({ default: component }),
      () => ({ default: Unavailable }),
    ),
  );

export const RefreshPage = () => (
  <ChalkButton variant="outline" onClick={() => globalThis.location.reload()}>
    Refresh
  </ChalkButton>
);
