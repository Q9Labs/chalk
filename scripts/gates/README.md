# Gate operations

The Gate is the repository's proof planner. Its script names, lane lists, workflow inputs, environment variables and exact commands belong in the planner and workflow code; this file keeps the operating judgment.

## Selection judgment

The Gate should prove what a change can affect and no more. Selection is evidence economics: running everything for every edit trains people to bypass the Gate, while selecting too narrowly lets integration regressions reach master.

Use the planner's explanation before overriding it. A target or file list is a statement about the change's real inputs, not a way to make the run cheaper. Documentation-only edits are the rare case where a narrow proof is correct; behavior, generated inputs and release wiring need the lanes that consume them.

Local mode sizes its parallelism to the developer's machine and stays serial on a small one. CI favors bounded parallelism across groups. Those are different trade-offs, so do not copy one concurrency policy onto the other.

## Checks register judgment

A required check is a promise that every merge depends on it. Demote a check only when its failure no longer predicts a real regression or when it cannot be made reliable enough to act on. Advisory status is for learning, not for permanently ignoring a check nobody trusts.

When a new rule is added, prove that it catches a violation before requiring it. A check that cannot fail is documentation, not enforcement.

## Heavy runs

Heavy Linux lanes belong on the remote runner path when the local machine cannot run them honestly. Cost matters, but memory size is chosen by correctness: use the small runner that fits and scale up only for evidence of memory failure.

Do not parallelize away resource contention and then call the result a pass. If a lane needs exclusive CPU, browser, database or media resources, serialize it.

## Test policy judgment

Mock and network rules exist to keep unit proof deterministic. Prefer proving seams through fakes owned by the test over intercepting broad global behavior. Baselines are debt inventory, not permission to add more.

A formatting, lint or architecture ratchet is useful only when its message tells the author what to do instead. Otherwise it becomes noise people learn to suppress.

## Windows and platform parity

Entry points need to be platform-correct before they are clever. Shell wrappers, command shims and line endings are part of the Gate's public interface because contributors run them outside CI. A lane that cannot run on a platform should fail or skip explicitly, not depend on shell accidents.

## Documentation checks

Documentation checks catch mechanical drift: broken links, missing ownership, invalid examples and stale inventory. They are not proof that prose is true. Claims about behavior still need code, contracts or tests behind them.
