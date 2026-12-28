// fallow-ignore-file complexity -- drawing code is checked by rendering the fixture lesson (`pnpm run fixture`) and looking at its pictures, which the CRAP estimate cannot see.
import { cp, mkdir, readdir } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";
import { EXCALIDRAW_FONTS } from "./src/compose/excalidraw-fonts.ts";
import { CJK_FONT, SCRIPT_FONTS } from "./src/compose/script-fonts.ts";

const source = (path: string): string => fileURLToPath(new URL(path, import.meta.url));
const nativeExternals = ["@napi-rs/canvas", "happy-dom"];
const excalidrawRoot = dirname(createRequire(source("../../packages/whiteboard/package.json")).resolve("@excalidraw/excalidraw"));

// `--mode fixture` builds only the dev and benchmark fixture generator, so the shipped bundle never carries it.
export default defineConfig(({ mode }) => ({
  build: {
    ssr: true,
    outDir: mode === "fixture" ? "dist/fixture" : "dist/node",
    emptyOutDir: true,
    rollupOptions: {
      external: nativeExternals,
      input: mode === "fixture" ? { "compose-fixture": "src/compose-fixture.ts" } : { compose: "src/compose-cli.ts" },
      output: {
        entryFileNames: "[name].js",
      },
    },
  },
  plugins:
    mode === "fixture"
      ? []
      : [
          {
            // The compositor paints text without a browser, so it carries its own fonts.
            name: "compose-fonts",
            async closeBundle() {
              const fonts = source("dist/node/fonts");
              await mkdir(join(fonts, "Figtree"), { recursive: true });
              for (const file of await readdir(source("src/compose/font-assets"))) {
                if (file.endsWith(".woff2")) await cp(join(source("src/compose/font-assets"), file), join(fonts, "Figtree", file));
              }
              await cp(createRequire(import.meta.url).resolve("@q9labsai/chalk-screen-annotation/fonts/Figtree-SemiBold.ttf"), join(fonts, "Figtree-SemiBold.ttf"));
              const require = createRequire(import.meta.url);
              for (const [family, subset] of SCRIPT_FONTS) {
                const file = `${family}-${subset}-wght-normal.woff2`;
                await cp(require.resolve(`@fontsource-variable/${family}/files/${file}`), join(fonts, "scripts", file));
              }
              await cp(join(excalidrawRoot, "fonts", CJK_FONT), join(fonts, "cjk"), { recursive: true });
              for (const [folder] of EXCALIDRAW_FONTS) {
                await cp(join(excalidrawRoot, "fonts", folder), join(fonts, "excalidraw", folder), { recursive: true });
              }
            },
          },
        ],
  resolve: {
    alias: {
      "@q9labsai/chalk-screen-annotation": source("../../packages/screen-annotation/src/index.ts"),
      "@q9labsai/facehash": source("../../packages/facehash/src/index.ts"),
      "@q9labsai/recording-presentation": source("../../packages/recording-presentation/src/index.ts"),
      "@q9labsai/chalk-react/headless": source("../../sdks/typescript/react/src/headless.ts"),
      "@q9labsai/chalk-whiteboard": source("../../packages/whiteboard/src/index.ts"),
    },
    tsconfigPaths: true,
  },
  ssr: {
    // Bundle transitive dependencies too: chunks resolve imports from the renderer,
    // not from the original package's pnpm dependency directory.
    noExternal: true,
    external: nativeExternals,
  },
}));
