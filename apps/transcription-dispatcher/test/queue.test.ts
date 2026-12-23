import { describe, expect, it } from "vitest";
import { BACKLOG_WINDOW_MS, drainBacklog, drainQueue, splitBudget, type JobQueue } from "../src/queue.js";
import type { DispatcherContext, DispatcherDependencies, JourneyContext } from "../src/types.js";

const journey: JourneyContext = { journeyId: "journey" };
const dependencies = { config: { timeoutReserveMs: 1000 } } as DispatcherDependencies;

function queueOf(assignments: string[], outcomes: Record<string, "completed" | "failed">) {
  const released: string[] = [];
  const queue: JobQueue<string> = {
    logPrefix: "test",
    claim: async (limit) => assignments.slice(0, limit),
    process: async (assignment) => outcomes[assignment] ?? "completed",
    release: async (assignment) => void released.push(assignment),
  };
  return { queue, released };
}

describe("draining a job queue", () => {
  it("counts what each assignment ended as", async () => {
    const { queue } = queueOf(["a", "b", "c"], { b: "failed" });
    const context: DispatcherContext = { getRemainingTimeInMillis: () => 60_000 };
    expect(await drainQueue(queue, 5, journey, context, dependencies)).toEqual({ claimed: 3, completed: 2, failed: 1 });
  });

  it("claims nothing once only the timeout reserve is left", async () => {
    const { queue } = queueOf(["a"], {});
    const context: DispatcherContext = { getRemainingTimeInMillis: () => 500 };
    expect(await drainQueue(queue, 5, journey, context, dependencies)).toEqual({ claimed: 0, completed: 0, failed: 0 });
  });

  it("hands back the assignments it claimed but ran out of time for", async () => {
    const { queue, released } = queueOf(["a", "b"], {});
    let remaining = 60_000;
    const context: DispatcherContext = { getRemainingTimeInMillis: () => remaining };
    const slowQueue: JobQueue<string> = {
      ...queue,
      claim: async (limit) => {
        const claimed = await queue.claim(limit, journey);
        remaining = 500;
        return claimed;
      },
    };
    expect(await drainQueue(slowQueue, 2, journey, context, dependencies)).toEqual({ claimed: 2, completed: 0, failed: 2 });
    expect(released).toEqual(["a", "b"]);
  });
});

describe("draining a backlog", () => {
  // Each claim takes the next assignments and each processed one costs tickMs of the invocation.
  function backlogOf(size: number, tickMs: number, failing: ReadonlySet<number> = new Set()) {
    let next = 0;
    let remaining = 840_000;
    const context: DispatcherContext = { getRemainingTimeInMillis: () => remaining };
    const queue: JobQueue<number> = {
      logPrefix: "test",
      claim: async (limit) => {
        const batch = Array.from({ length: Math.min(limit, size - next) }, (_, index) => next + index);
        next += batch.length;
        return batch;
      },
      process: async (assignment) => {
        remaining -= tickMs;
        return failing.has(assignment) ? "failed" : "completed";
      },
      release: async () => undefined,
    };
    return { queue, context };
  }

  it("claims again until the queue is empty", async () => {
    const { queue, context } = backlogOf(7, 10);
    expect(await drainBacklog(queue, 2, journey, context, dependencies)).toEqual({ claimed: 7, completed: 7, failed: 0 });
  });

  it("stops at the first failed batch, because a provider that refused one chunk refuses the next", async () => {
    const { queue, context } = backlogOf(20, 10, new Set([3]));
    expect(await drainBacklog(queue, 2, journey, context, dependencies)).toEqual({ claimed: 4, completed: 3, failed: 1 });
  });

  it("stops claiming when the window is over, so the next minute's run takes the rest", async () => {
    const { queue, context } = backlogOf(1000, BACKLOG_WINDOW_MS / 10);
    expect(await drainBacklog(queue, 2, journey, context, dependencies)).toEqual({ claimed: 10, completed: 10, failed: 0 });
  });

  it("claims nothing without a budget", async () => {
    const { queue, context } = backlogOf(5, 10);
    expect(await drainBacklog(queue, 0, journey, context, dependencies)).toEqual({ claimed: 0, completed: 0, failed: 0 });
  });
});

describe("splitting a claim budget across queues", () => {
  it("gives the first queue the remainder and never loses a claim", () => {
    expect(splitBudget(7, 3)).toEqual([3, 2, 2]);
    expect(splitBudget(1, 3)).toEqual([1, 0, 0]);
    expect(splitBudget(0, 3)).toEqual([0, 0, 0]);
  });
});
