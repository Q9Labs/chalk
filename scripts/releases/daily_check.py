"""Decides whether the daily production check may take a recording place now. It may only while nobody is in a call."""
import os
import sys

import live_calls


def main():
    calls = live_calls.read_configured()
    if isinstance(calls, live_calls.Unknown):
        # An API that does not answer is a fault this check exists to show, so the run turns red instead of skipping.
        sys.exit(f'Daily production check stopped: {live_calls.describe(calls)}')
    running = isinstance(calls, live_calls.Busy)
    line = 'Skipped today: people are in calls, and the check would take a recording place from them.' if running else 'No live calls. The check runs.'
    print(line)
    with open(os.environ['GITHUB_STEP_SUMMARY'], 'a', encoding='utf-8') as summary:
        summary.write(line + '\n')
    with open(os.environ['GITHUB_OUTPUT'], 'a', encoding='utf-8') as output:
        output.write(f'running={"true" if running else "false"}\n')


if __name__ == '__main__':
    main()
