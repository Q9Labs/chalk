import "./lib/camera-effects";
import "./lib/noise-suppression";
import { createRouter } from "@tanstack/react-router";
import { removeEntranceFrame } from "./entrance-boot/entrance-frame";
import { routeTree } from "./routeTree.gen";
export const getRouter = () => {
  const router = createRouter({ routeTree, context: {}, scrollRestoration: true, defaultPreloadStaleTime: 0 });
  // The entrance takes the frame over itself. This covers a page that turned out to be something else, such as an invite address that names no call.
  router.subscribe("onRendered", removeEntranceFrame);
  return router;
};
