import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

const source = (path: string) => fileURLToPath(new URL(path, import.meta.url));

// Tests resolve the workspace packages from source, so they run without a build first.
export default defineConfig({
  test: { setupFiles: [source("../../../scripts/test/no-network.mjs")] },
  resolve: {
    alias: [
      { find: "@q9labsai/chalk-client", replacement: source("../client/src/index.ts") },
      { find: "@q9labsai/chalk-screen-annotation", replacement: source("../../../packages/screen-annotation/src/index.ts") },
      { find: "@q9labsai/chalk-assets", replacement: source("../../../packages/assets/src/index.ts") },
      { find: "@q9labsai/chalk-ui/reactions", replacement: source("../../../packages/ui/src/reactions.ts") },
      { find: "@q9labsai/chalk-ui/theme", replacement: source("../../../packages/ui/src/lib/theme.ts") },
      { find: "@q9labsai/chalk-ui", replacement: source("../../../packages/ui/src/index.ts") },
      { find: "@q9labsai/chalk-whiteboard/media-query", replacement: source("../../../packages/whiteboard/src/media-query.ts") },
      { find: "@q9labsai/chalk-whiteboard/react", replacement: source("../../../packages/whiteboard/src/react/index.ts") },
      { find: "@q9labsai/chalk-whiteboard/surface", replacement: source("../../../packages/whiteboard/src/surface.ts") },
      { find: "@q9labsai/facehash/react", replacement: source("../../../packages/facehash/src/react.ts") },
    ],
  },
});
