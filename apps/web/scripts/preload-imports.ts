/** The parts of Vite's build manifest this reads. */
export type Chunk = { readonly file: string; readonly name?: string; readonly isEntry?: boolean; readonly imports?: readonly string[] };
export type Chunks = Readonly<Record<string, Chunk>>;

/** The build's chunk of that name. A rename stops the build here, rather than quietly costing visitors a round trip. */
export function chunkNamed(chunks: Chunks, name: string): Chunk {
  const found = Object.values(chunks).find((chunk) => chunk.name === name);
  if (!found) throw new Error("The build has no chunk named " + name);
  return found;
}

/**
 * Preloads everything `roots` import, however deep. TanStack Start lists only a route's direct imports, so the browser
 * learned of the files behind those one round trip at a time, each only after the one before had arrived.
 */
export function preloadImports(html: string, chunks: Chunks, roots: readonly Chunk[]): string {
  const files = new Set<string>();
  const visit = (chunk: Chunk | undefined) => {
    if (!chunk || files.has(chunk.file)) return;
    files.add(chunk.file);
    for (const key of chunk.imports ?? []) visit(chunks[key]);
  };
  for (const root of roots) visit(root);
  const missing = [...files].map((file) => `<link rel="modulepreload" href="/${file}"/>`).filter((link) => !html.includes(link));
  const last = html.lastIndexOf('<link rel="modulepreload"');
  if (last === -1) throw new Error("The built page preloads nothing, so there is no place to add to");
  return `${html.slice(0, last)}${missing.join("")}${html.slice(last)}`;
}
