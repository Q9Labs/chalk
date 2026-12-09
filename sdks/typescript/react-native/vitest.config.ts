import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";
export default defineConfig({
  test: { setupFiles: [fileURLToPath(new URL("../../../scripts/test/no-network.mjs", import.meta.url))] },
  resolve: {
    alias: [
      { find: "@q9labsai/chalk-client/effect", replacement: fileURLToPath(new URL("../client/src/effect.ts", import.meta.url)) },
      { find: "@q9labsai/chalk-client/invites", replacement: fileURLToPath(new URL("../client/src/public-invites/index.ts", import.meta.url)) },
      { find: "@q9labsai/chalk-client", replacement: fileURLToPath(new URL("../client/src/index.ts", import.meta.url)) },
      { find: "@q9labsai/chalk-screen-annotation", replacement: fileURLToPath(new URL("../../../packages/screen-annotation/src/index.ts", import.meta.url)) },
      { find: "@q9labsai/chalk-whiteboard/annotation", replacement: fileURLToPath(new URL("../../../packages/whiteboard/src/annotation/index.ts", import.meta.url)) },
      { find: "@q9labsai/chalk-whiteboard/embedded", replacement: fileURLToPath(new URL("../../../packages/whiteboard/src/embedded/index.ts", import.meta.url)) },
      { find: "expo-crypto", replacement: fileURLToPath(new URL("./test/expo-crypto.ts", import.meta.url)) },
      { find: "expo-network", replacement: fileURLToPath(new URL("./test/expo-network.ts", import.meta.url)) },
      { find: "@q9labsai/facehash/react-native", replacement: fileURLToPath(new URL("../../../packages/facehash/src/index.native.ts", import.meta.url)) },
      { find: /^@q9labsai\/facehash$/, replacement: fileURLToPath(new URL("../../../packages/facehash/src/index.native.ts", import.meta.url)) },
    ],
  },
});
