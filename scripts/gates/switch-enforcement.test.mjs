import assert from "node:assert/strict";
import { test } from "node:test";
import { checkSwitches, readContract, readSources } from "./switch-enforcement.mjs";

const one = { capabilities: ["endEpisode"], reservedCapabilities: [] };
const isEnforced = (path, text) => checkSwitches(one, [{ path, text }]).length === 0;

test("every switch in the contract is enforced or reserved", () => {
  assert.deepEqual(checkSwitches(readContract(), readSources()), []);
});

test("a switch added to the contract alone fails", () => {
  const contract = readContract();
  const problems = checkSwitches({ ...contract, capabilities: [...contract.capabilities, "pinOthers"] }, readSources());
  assert.equal(problems.length, 1);
  assert.match(problems[0], /^pinOthers does nothing/u);
});

test("a reserved switch that gains a check must leave the reserved list", () => {
  const problems = checkSwitches({ ...one, reservedCapabilities: ["endEpisode"] }, [{ path: "apps/a.go", text: `slices.Contains(r.Capabilities, "endEpisode")` }]);
  assert.match(problems.join("\n"), /endEpisode is reserved, but apps\/a\.go checks it/u);
});

test("asking about one switch counts", () => {
  for (const [path, text] of [
    ["a.go", `teacher: slices.Contains(folded[index].Capabilities, "endEpisode"),`],
    ["a.sql", "and participant.capabilities @> array['endEpisode']::text[]"],
    ["a.ex", "when 'hosts' then 'endEpisode' = any(participant.capabilities)"],
    ["a.ex", `"endEpisode" not in (identity.capabilities || [])`],
    ["a.ex", `:ok <- Store.require_capability(authority, "endEpisode"),`],
    ["a.ex", `defp required_capability(name)\n     when name in [:end_episode],\n     do: "endEpisode"`],
  ]) {
    assert.ok(isEnforced(path, text), text);
  }
});

test("naming a switch without asking about it does not count", () => {
  for (const [path, text] of [
    ["a.go", `var list = []string{"endEpisode"}`],
    ["a.go", `return Post("/end", "endEpisode", decode)`],
    ["a.go", `\t// slices.Contains(r.Capabilities, "endEpisode")`],
    ["a.sql", "array['endEpisode', 'subscribe']::text[]"],
    ["a.ex", `Enum.filter(capabilities, &(&1 in ["endEpisode"]))`],
    ["a.ex", `defp required_capability(:leave), do: "self"\n\n  def label(:end), do: "endEpisode"`],
  ]) {
    assert.ok(!isEnforced(path, text), text);
  }
});
