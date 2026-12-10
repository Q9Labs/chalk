#!/usr/bin/env python3
"""The cross-platform proof a promotion needs: the bad-network mixes in Chromium, Firefox and WebKit through a stack built from
the cut (.github/workflows/nightly-cross-engine.yml). A passed record covers a cut whose SHA descends from the proved one with no
cross-platform path changed since, so Promote reads a record instead of running the browser matrix inline."""

import argparse
import os
import re

import proof_cover
from github_release import GitHub, held_candidates, outputs, require
from latency_paths import latency_paths
from records import payload

TASK = 'nightly-cross-platform'
# Beyond the media paths the latency kit watches: the whole SDK client the guests bundle, the API and Sync they join through,
# the workflow that runs the proof, and the lockfile that pins the SDK's dependencies and the Playwright version (so the browsers).
EXTRA_PATHS = ('sdks/typescript/client', 'apps/api', 'apps/sync', '.github/workflows/nightly-cross-engine.yml', 'pnpm-lock.yaml')


def cross_platform_paths():
    return latency_paths() + EXTRA_PATHS


def covering_cross_platform(github, target):
    return proof_cover.covering_record(github, target, TASK, cross_platform_paths())


def with_cross_platform(github, info, production_sha):
    """not-required when nothing the proof exercises changed since production, passed with a covering record, else failed
    when this SHA has only a failed record and cross-platform-missing when it has none."""
    target = info['target_sha']
    merged = dict(info)
    if not proof_cover.paths_changed(production_sha, target, cross_platform_paths()):
        merged['cross_platform_result'] = 'not-required'
    elif covering_cross_platform(github, target):
        merged['cross_platform_result'] = 'passed'
    else:
        exact = github.deployments('nightly', TASK, sha=target, passed_only=False)
        merged['cross_platform_result'] = 'failed' if exact else 'cross-platform-missing'
    return merged


def require_cross_platform(info):
    result = info.get('cross_platform_result', 'missing')
    require(result in ('passed', 'not-required'),
            f"cannot promote SHA {info['target_sha']}: cross_platform_result={result}; a passed Nightly cross-engine run covering "
            'the media, SDK client, API and Sync paths changed since production is required (run Nightly cross-engine bad network, '
            'or promote with a scorecard override that names this result)')


def target(github):
    """The newest held cut that no passed record covers, or nothing. CROSS_PLATFORM_FORCE=true (the daily run, a dispatch) takes
    the newest held cut whatever covers it, so an engine change no diff shows still surfaces within a day."""
    held = held_candidates(github.deployments('nightly'))
    sha = payload(held[0]).get('target_sha', '') if held else ''
    force = os.environ.get('CROSS_PLATFORM_FORCE') == 'true'
    outputs({'sha': sha if sha and (force or covering_cross_platform(github, sha) is None) else ''})


def record(github):
    sha = os.environ['TARGET_SHA']
    require(re.fullmatch('[0-9a-f]{40}', sha), 'target_sha must be a full lowercase commit SHA')
    result = 'passed' if os.environ.get('CROSS_PLATFORM_RESULT') == 'passed' else 'failed'
    info = dict(channel=TASK, target_sha=sha, run_id=os.environ['GITHUB_RUN_ID'], result=result)
    outputs({'deployment_id': github.record_proof(sha, TASK, info)})


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('command', choices=('target', 'record'))
    args = parser.parse_args()
    {'target': target, 'record': record}[args.command](GitHub())


if __name__ == '__main__':
    main()
