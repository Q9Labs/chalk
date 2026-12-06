import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    alias: {
      // Tests resolve the workspace client from source, so they run without a build first.
      "@q9labsai/chalk-client": fileURLToPath(new URL("../../sdks/typescript/client/src/index.ts", import.meta.url)),
      "@q9labsai/chalk-screen-annotation": fileURLToPath(new URL("../screen-annotation/src/index.ts", import.meta.url)),
    },
  },
});
