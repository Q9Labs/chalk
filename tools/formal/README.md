# Formal models

Each folder here holds one TLA+ model of a Chalk flow that breaks only in rare orderings. `manifest.json` lists the models, the code each one covers and how CI runs it. Each model's `.tla` file states its rules and actions, and its `README.md` holds what is specific to it.

Every model has a run script. It needs Java 11 or later and curl. It downloads the pinned TLA+ tools once into `~/.cache/chalk-tla`. It checks the code anchors, runs every rule on the real code (`Break = "none"`), then runs each broken variant and needs its rule to break, which proves the check can still fail. The last line prints the folder with the full TLC logs.

## Read a failure

Read a TLC result through the model's view file where it has one. It turns a violation into the shortest path in plain words.

**An anchor fails.** Someone changed code that a model action mirrors. Read the diff against that action. If the guard only moved or was reformatted with the same meaning, update the fragment in `anchors`. If the meaning changed, change the action to match the new code, then run again. Never edit a fragment just to make it match without reading the code.

**A rule breaks on the real code.** Replay the path against the real code before you call it a bug; the model's README says how. If the replay shows the bug, report it with the path in Chalk's words and leave the rule as it is. If the replay does not show it, the model is wrong: find the step whose guard differs from the code and fix the step.

**A finding is reported as fixed.** The rule no longer breaks. Move the rule into `INVARIANTS` of the model's `.cfg` and delete its line from `findings`.

**A broken variant no longer breaks its rule.** The model drifted so that the guard that variant removes no longer matters. Usually an action lost a condition it should have. Compare the action with its code and with the variant's line before you change anything. Do not delete the variant.

## Change a model on purpose

1. Change the matching action so that it says what the new code does, with the function names in its comment.
2. Update `anchors` to the new fragments.
3. If the change removes or adds a guard, add a variant that removes the guard, and the rule it protects, to `breaks` (or `runs`).
4. Run the model's run script. Every rule must hold on the real code and every variant must break.
5. Read every covered function at the new commit, update "What each action covers" in the model's README, then move the sync commit in the model's skill.

Never weaken a rule or drop a variant to make the check pass. A rule that fails on the real code is a finding.
