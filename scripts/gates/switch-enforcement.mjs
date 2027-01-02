#!/usr/bin/env node
// Every capability in contract/schema/sync-v1.json is a switch a customer can take away from a role. A switch that no code
// asks about does nothing when it is taken away, so this fails when the API and Sync hold no check for one. A switch listed in
// `reservedCapabilities` is known to do nothing yet; it fails the other way, once a check exists.
//
// Only code that asks about one switch counts. A list that names it, a comment and an operation with the same name do not.
import { readdirSync, readFileSync } from "node:fs";
import { extname, join } from "node:path";
import { repositoryRoot } from "../lib/repository.mjs";

const roots = ["apps/api/internal", "apps/api/db/queries", "apps/sync/lib"];
const isGenerated = (path) => /\/sqlc\/|\.gen\.go$|\/contract\/generated\w*\.ex$/u.test(path);

const sqlForms = (name) => [String.raw`'${name}'\s*=\s*any\s*\([\w.]*capabilities\)`, String.raw`capabilities\s*@>\s*array\['${name}'\]`];
/** How each language asks whether a role holds one switch. */
const forms = {
  ".go": (name) => [String.raw`slices\.Contains\([\w.[\]]*Capabilities,\s*"${name}"\)`],
  ".sql": sqlForms,
  ".ex": (name) => [
    String.raw`"${name}"\s+(?:not\s+)?in\s+[\w.(]*capabilities`,
    String.raw`\b(?:authorize|require_capability|loses\?)\([^()]*"${name}"\)`,
    // `defp required_capability(:end_episode), do: "endEpisode"`, on one line or several.
    String.raw`\bdefp?\s+\w*capability\((?:(?!\bdefp?\s)[^])*?\bdo:\s*"${name}"`,
    ...sqlForms(name),
  ],
};

const escaped = (name) => name.replaceAll(".", String.raw`\.`);
const withoutComments = (text) => text.replace(/^\s*(?:#|\/\/|--).*$/gmu, "");

/**
 * @param {{ capabilities: string[], reservedCapabilities: string[] }} contract
 * @param {{ path: string, text: string }[]} sources
 * @returns {string[]} one line per switch whose state in the contract does not match the code
 */
export function checkSwitches({ capabilities, reservedCapabilities }, sources) {
  const code = sources.map(({ path, text }) => ({ path, text: withoutComments(text), formsFor: forms[extname(path)] }));
  const enforcedIn = (name) => code.find(({ text, formsFor }) => text.includes(name) && formsFor(escaped(name)).some((form) => new RegExp(form, "u").test(text)))?.path;
  return capabilities.flatMap((name) => {
    const path = enforcedIn(name);
    const reserved = reservedCapabilities.includes(name);
    if (!path && !reserved) return [`${name} does nothing: no API or Sync code checks it. Enforce it, or add it to reservedCapabilities in contract/schema/sync-v1.json.`];
    if (path && reserved) return [`${name} is reserved, but ${path} checks it. Remove it from reservedCapabilities in contract/schema/sync-v1.json.`];
    return [];
  });
}

export function readSources() {
  return roots.flatMap((root) =>
    readdirSync(join(repositoryRoot, root), { recursive: true })
      .map((file) => `${root}/${file.replaceAll("\\", "/")}`)
      .filter((path) => extname(path) in forms && !path.endsWith("_test.go") && !isGenerated(path))
      .map((path) => ({ path, text: readFileSync(join(repositoryRoot, path), "utf8") })),
  );
}

export const readContract = () => JSON.parse(readFileSync(join(repositoryRoot, "contract/schema/sync-v1.json"), "utf8"));

if (import.meta.main) {
  const problems = checkSwitches(readContract(), readSources());
  for (const problem of problems) console.error(problem);
  if (problems.length > 0) {
    console.error("A check written in a new form must be added to `forms` in scripts/gates/switch-enforcement.mjs.");
    process.exitCode = 1;
  }
}
