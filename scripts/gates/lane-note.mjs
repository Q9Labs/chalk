#!/usr/bin/env node
// `pnpm lint` and `pnpm test` each run one slice of the Gate. This prints which one, so passing it is never taken for passing the Gate.
const lane = { lint: "oxlint rules and each package's own lint", test: "the unit tests of each package" }[process.argv[2]];
if (lane) console.error(`pnpm ${process.argv[2]} runs ${lane}, not the Gate. Before you hand work back, run \`pnpm gate\`: it picks every check your change needs.`);
