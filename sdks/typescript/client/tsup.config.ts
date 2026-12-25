import { createRequire } from "node:module";
import { defineConfig } from "tsup";

const require = createRequire(import.meta.url);

// Metro does not tree-shake, so an `import { Effect } from "effect"` in the built SDK puts every module that effect's index
// re-exports in each customer's phone app, including 5 MB of API documentation pages. Source keeps the short import; the
// built files name each module instead. Web bundles tree-shake either way.
const effectIndexImport = /^import \{([^}]*)\} from "(effect(?:\/unstable\/[a-z]+)?)";$/gmu;
const effectIndexSpecifier = /["']effect(?:\/unstable\/[a-z]+)?["']/u;

function importModules(names: string, index: string): string {
  return names
    .split(",")
    .map((name) => name.trim().split(" as "))
    .map(([module, local = module]) => {
      const specifier = `${index}/${module}`;
      require.resolve(specifier); // Fails the build for a name that is not a module, such as pipe.
      return `import * as ${local} from "${specifier}";`;
    })
    .join("\n");
}

export default defineConfig({
  plugins: [
    {
      name: "effect-module-imports",
      renderChunk(code, chunk) {
        const rewritten = code.replace(effectIndexImport, (_, names: string, index: string) => importModules(names, index));
        if (effectIndexSpecifier.test(rewritten)) throw new Error(`${chunk.path} still loads a whole effect index`);
        return { code: rewritten, map: chunk.map };
      },
    },
  ],
});
