/** Starts the daily production check on GitHub. Cloudflare keeps the time; a GitHub schedule started it hours late, in class time. */

export interface DailyCheckEnv {
  /** Fine-grained GitHub token for Q9Labs/chalk only, with Actions write. */
  DAILY_CHECK_GITHUB_TOKEN?: string;
}

/** 06:00 in Dubai, when no class runs. wrangler.toml lists the same cron. */
export const DAILY_CHECK_CRON = "0 2 * * *";
const DISPATCH_URL = "https://api.github.com/repos/Q9Labs/chalk/actions/workflows/daily-production-check.yml/dispatches";
const ATTEMPTS = 3;

/** Why GitHub did not start the check, or nothing when it did. `again` says whether another try can help. */
async function dispatch(token: string): Promise<{ readonly refused?: string; readonly again?: boolean }> {
  try {
    const response = await fetch(DISPATCH_URL, {
      method: "POST",
      redirect: "manual",
      signal: AbortSignal.timeout(15_000),
      headers: { Accept: "application/vnd.github+json", Authorization: `Bearer ${token}`, "Content-Type": "application/json", "User-Agent": "Chalk-Uptime/1.0" },
      body: JSON.stringify({ ref: "master" }),
    });
    await response.body?.cancel();
    return response.ok ? {} : { refused: `GitHub answered HTTP ${response.status}`, again: response.status >= 500 };
  } catch {
    return { refused: "GitHub did not answer", again: true };
  }
}

export async function startDailyCheck(env: DailyCheckEnv, notify: (message: string) => Promise<void>, pauseMs = 10_000): Promise<void> {
  let refused: string | undefined = "DAILY_CHECK_GITHUB_TOKEN is not set";
  if (env.DAILY_CHECK_GITHUB_TOKEN) {
    for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
      const outcome = await dispatch(env.DAILY_CHECK_GITHUB_TOKEN);
      refused = outcome.refused;
      if (!refused) return;
      if (!outcome.again) break;
      if (attempt < ATTEMPTS) await new Promise((resolve) => setTimeout(resolve, pauseMs));
    }
  }
  await notify(`Chalk's daily production check did not start: ${refused}. Production was not checked today.`);
}
