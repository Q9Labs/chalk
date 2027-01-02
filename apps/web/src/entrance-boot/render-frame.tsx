import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from "@tanstack/react-router";
import { useLayoutEffect } from "react";
import { createRoot } from "react-dom/client";
import { SpacePage } from "../components/space/SpacePage";
import { ThemeProvider } from "../lib/theme-context";

declare global {
  interface Window {
    frameRendered?: (frame: { readonly html: string; readonly css: string }) => void;
  }
}

// Runs only while the site is built, in the stand-in browser `scripts/entrance-boot.ts` opens.
const container = document.getElementById("frame");
const route = createRootRoute({
  component: () => (
    <ThemeProvider>
      <FirstCommit />
    </ThemeProvider>
  ),
});
if (container) createRoot(container).render(<RouterProvider router={createRouter({ routeTree: route, history: createMemoryHistory({ initialEntries: ["/space/"] }) })} />);

/** Hands over the entrance's first commit, before any effect has asked the browser about devices or the API about people. */
function FirstCommit() {
  useLayoutEffect(() => {
    const css = Array.from(document.querySelectorAll("style"), (style) => style.textContent).join("");
    window.frameRendered?.({ html: container?.innerHTML ?? "", css });
  }, []);
  return <SpacePage />;
}
