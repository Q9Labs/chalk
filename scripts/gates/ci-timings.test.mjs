import assert from "node:assert/strict";
import test from "node:test";
import { taskTimes } from "./ci-timings.mjs";

test("q9gate's per-task lines are read from a timestamped, colored job log, and skipped tasks are not measured", () => {
  const log = [
    "2026-12-09T04:33:45.1Z \u001b[32mpassed\u001b[0m     secrets              1791 ms",
    "2026-12-09T04:33:45.2Z failed     release-contracts    305485 ms",
    "2026-12-09T04:33:45.3Z skipped    services             84 ms",
    "2026-12-09T04:33:45.4Z 31 passed, 0 failed, 3 skipped in 338897 ms",
  ].join("\n");
  assert.deepEqual(taskTimes(log), { secrets: 1.791, "release-contracts": 305.485 });
});
