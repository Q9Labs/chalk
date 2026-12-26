"""Refuses to put a recorder (the capture worker) in front of an API older than itself.

A recorder needs what the API of its release tells it. An older API never says when a track ended, so a newer recorder
drops the sound before each mute and at the end of every class. `infrastructure/sfu/deploy production <address>
--worker-only` runs this before it changes anything:

  recorder_ahead.py --recorder-sha SHA [--repository PATH] [--api-url URL]

It asks the live API itself, not GitHub, which commit it was built from (`revision` on /readyz), because a failover or a
hand rollback leaves another release live than the last one that shipped. The recorder may go in when that commit has
the last change to the recorder's source. An API that does not answer, or does not name its commit, counts as older."""
import argparse
import json
import sys
import urllib.error
import urllib.request
from pathlib import Path

from sfu_nodes import REPOSITORY, NodeError, has_source, worker_source_commit

API_URL = 'https://api.chalkmeet.com'
TIMEOUT_SECONDS = 10


def live_revision(api_url):
    request = urllib.request.Request(f'{api_url.rstrip("/")}/readyz', headers={'User-Agent': 'chalk-release/1.0'})
    try:
        with urllib.request.urlopen(request, timeout=TIMEOUT_SECONDS) as response:
            ready = json.load(response)
    except (OSError, ValueError) as error:
        raise NodeError(f'the live API at {api_url} did not say which build it is: {error}') from error
    revision = ready.get('revision') if isinstance(ready, dict) else None
    if not isinstance(revision, str) or not revision:
        raise NodeError(f'the live API at {api_url} does not name its build, so nothing shows that it supports this recorder')
    return revision


def check(repository, recorder_sha, api_url):
    verdict = has_source(repository, worker_source_commit(repository, recorder_sha), live_revision(api_url), 'recorder source')
    if not verdict.current:
        raise NodeError(f'the live API is older than this recorder: {verdict.why}')
    return verdict.why


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__.split('\n')[0])
    parser.add_argument('--recorder-sha', required=True)
    parser.add_argument('--repository', type=Path, default=REPOSITORY, help='a checkout with full history that holds both builds')
    parser.add_argument('--api-url', default=API_URL)
    args = parser.parse_args(argv)
    try:
        print(f'the live API has what this recorder needs: {check(args.repository, args.recorder_sha, args.api_url)}')
    except NodeError as error:
        print(f'error: {error}', file=sys.stderr)
        return 1
    return 0


if __name__ == '__main__':
    sys.exit(main())
